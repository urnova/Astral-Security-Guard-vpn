// Moteur FPS ETW 100% natif Rust propulsé par `ferrisetw` (in-process, zéro exécutable externe, zéro injection DLL).
// Écoute les providers officiels Windows avec les mots-clés canal Win11 25H2 (comme Intel PresentMon) :
//   - Microsoft-Windows-DXGI     ({CA11C036-0102-4A2D-A6AD-F03CFED5D3C9}) kw=0x8000_0000_0000_0002 lvl=5 : Present_Start (42), PresentMultiplaneOverlay_Start (55)
//   - Microsoft-Windows-D3D9     ({783ACA0A-790E-4D7F-8451-AA850511C6B9}) kw=0x8000_0000_0000_0002 lvl=5 : Present_Start (1)
//   - Microsoft-Windows-DxgKrnl  ({802EC45A-1E99-4B83-9920-87C98277BA9D}) kw=0x4000_0000_0800_0001 lvl=5 : Present_Info (184), PresentHistory_Start (171),
//     PresentHistoryDetailed_Start (215), Blit_Info (166), Flip_Info (168), IndependentFlip_Info (266), FlipMultiPlaneOverlay_Info (252)

use crate::win_util;
use ferrisetw::parser::Parser;
use ferrisetw::provider::{EventFilter, Provider};
use ferrisetw::trace::{ClockType, LoggingMode, TraceProperties};
use ferrisetw::{
    EventRecord, GUID, SchemaLocator, UserTrace, query_running_trace_names, stop_trace_by_name,
};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const DXGI_GUID: GUID = GUID::from_u128(0xca11c036_0102_4a2d_a6ad_f03cfed5d3c9);
const D3D9_GUID: GUID = GUID::from_u128(0x783aca0a_790e_4d7f_8451_aa850511c6b9);
const DXGKRNL_GUID: GUID = GUID::from_u128(0x802ec45a_1e99_4b83_9920_87c98277ba9d);

// Mots-clés complets incluant les bits de canal Windows 11 24H2/25H2 (bit 63 Analytic, bit 62 Performance, bit 27 Win11 Present)
const DXGI_KW_PRESENT: u64 = 0x8000_0000_0000_0002;
const D3D9_KW_PRESENT: u64 = 0x8000_0000_0000_0002;
const DXGKRNL_KW_PRESENT: u64 = 0x4000_0000_0800_0001;
const TRACE_LEVEL_VERBOSE: u8 = 5;

const DXGI_EVENT_PRESENT_START: u16 = 42;
const DXGI_EVENT_PRESENT_MPO_START: u16 = 55;
const D3D9_EVENT_PRESENT_START: u16 = 1;
const DXGKRNL_EVENT_PRESENT_INFO: u16 = 184;
const DXGKRNL_EVENT_PRESENT_HISTORY_START: u16 = 171;
const DXGKRNL_EVENT_PRESENT_HISTORY_DETAILED_START: u16 = 215;
const DXGKRNL_EVENT_BLIT_INFO: u16 = 166;
const DXGKRNL_EVENT_FLIP_INFO: u16 = 168;
const DXGKRNL_EVENT_INDEPENDENT_FLIP_INFO: u16 = 266;
const DXGKRNL_EVENT_FLIP_MPO_INFO: u16 = 252;

const EVENT_HEADER_FLAG_32_BIT_HEADER: u16 = 0x0020;
const DXGI_PRESENT_TEST_FLAG: u32 = 1;

// `UserTrace` de ferrisetw n'active pas PROCESS_TRACE_MODE_RAW_TIMESTAMP : Windows fournit FILETIME 100 ns (10 MHz)
const FILETIME_TICKS_PER_SEC: f64 = 10_000_000.0;

const MAX_SAMPLES: usize = 180;
const FPS_WINDOW: Duration = Duration::from_millis(850);
const MAX_WINDOW_SAMPLES: usize = 60;
const STALE_PID_TIMEOUT: Duration = Duration::from_millis(3000);
const ACTIVE_DISPLAY_TIMEOUT: Duration = Duration::from_millis(2000);

const IGNORED_FPS_PROCESSES: &[&str] = &[
    "dwm.exe",
    "csrss.exe",
    "vanguard-core.exe",
    "vanguard core.exe",
    "presentmon-x64.exe",
    "explorer.exe",
    "searchhost.exe",
    "shellexperiencehost.exe",
    "startmenuexperiencehost.exe",
    "applicationframehost.exe",
    "textinputhost.exe",
    "epicgameslauncher.exe",
    "epicwebhelper.exe",
    "steamwebhelper.exe",
    "steam.exe",
    "eadesktop.exe",
    "ubisoftconnect.exe",
    "upc.exe",
    "battle.net.exe",
    "riotclientux.exe",
    "chrome.exe",
    "msedge.exe",
    "msedgewebview2.exe",
    "webview2.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "opera_gx.exe",
    "vivaldi.exe",
    "discord.exe",
    "discord_clips.exe",
    "nvidia overlay.exe",
    "nvcontainer.exe",
    "rtss.exe",
    "wallpaper32.exe",
    "wallpaper64.exe",
    "obs64.exe",
    "code.exe",
    "antigravity ide.exe",
    "windows terminal.exe",
    "windowsterminal.exe",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FrameSource {
    Dxgi,
    D3d9,
    DxgKrnl(u16),
}

impl FrameSource {
    fn is_user_mode(self) -> bool {
        matches!(self, Self::Dxgi | Self::D3d9)
    }

    fn label(self) -> &'static str {
        match self {
            Self::Dxgi => "DXGI",
            Self::D3d9 => "D3D9",
            Self::DxgKrnl(DXGKRNL_EVENT_PRESENT_INFO) => "DxgKrnl:Present",
            Self::DxgKrnl(DXGKRNL_EVENT_PRESENT_HISTORY_START) => "DxgKrnl:History",
            Self::DxgKrnl(DXGKRNL_EVENT_PRESENT_HISTORY_DETAILED_START) => "DxgKrnl:HistoryDet",
            Self::DxgKrnl(DXGKRNL_EVENT_BLIT_INFO) => "DxgKrnl:Blit",
            Self::DxgKrnl(DXGKRNL_EVENT_FLIP_INFO) => "DxgKrnl:Flip",
            Self::DxgKrnl(DXGKRNL_EVENT_INDEPENDENT_FLIP_INFO) => "DxgKrnl:IFlip",
            Self::DxgKrnl(DXGKRNL_EVENT_FLIP_MPO_INFO) => "DxgKrnl:FlipMPO",
            Self::DxgKrnl(_) => "DxgKrnl",
        }
    }
}

fn dxgkrnl_priority(event_id: u16) -> u8 {
    match event_id {
        DXGKRNL_EVENT_PRESENT_INFO => 7,
        DXGKRNL_EVENT_PRESENT_HISTORY_START => 6,
        DXGKRNL_EVENT_PRESENT_HISTORY_DETAILED_START => 5,
        DXGKRNL_EVENT_BLIT_INFO => 4,
        DXGKRNL_EVENT_FLIP_INFO => 3,
        DXGKRNL_EVENT_INDEPENDENT_FLIP_INFO => 2,
        DXGKRNL_EVENT_FLIP_MPO_INFO => 1,
        _ => 0,
    }
}

fn is_supported_dxgkrnl_event(event_id: u16) -> bool {
    dxgkrnl_priority(event_id) > 0
}

#[allow(dead_code)]
fn classify_dxgi_flags(event_flags: u16, user_data: &[u8]) -> Option<u32> {
    let offset = if (event_flags & EVENT_HEADER_FLAG_32_BIT_HEADER) != 0 {
        4
    } else {
        8
    };
    if user_data.len() < offset + 4 {
        return None;
    }
    Some(u32::from_le_bytes([
        user_data[offset],
        user_data[offset + 1],
        user_data[offset + 2],
        user_data[offset + 3],
    ]))
}

#[derive(Debug, Clone)]
struct PidFrameBuffer {
    proc_name: String,
    last_um_at: Option<Instant>,
    locked_kernel_event: Option<u16>,
    last_tick: i64,
    last_frame_at: Instant,
    last_source: FrameSource,
    samples: VecDeque<(Instant, f64)>,
}

impl PidFrameBuffer {
    fn new(proc_name: String, source: FrameSource, tick: i64, now: Instant) -> Self {
        Self {
            proc_name,
            last_um_at: if source.is_user_mode() { Some(now) } else { None },
            locked_kernel_event: match source {
                FrameSource::DxgKrnl(id) => Some(id),
                _ => None,
            },
            last_tick: tick,
            last_frame_at: now,
            last_source: source,
            samples: VecDeque::with_capacity(MAX_SAMPLES),
        }
    }

    fn record(&mut self, source: FrameSource, tick: i64, tick_freq: f64, now: Instant) -> bool {
        match source {
            FrameSource::Dxgi | FrameSource::D3d9 => {
                // Bascule propre depuis DxgKrnl vers DXGI/D3D9 sans mélanger les horodatages
                if !self.last_source.is_user_mode() {
                    self.samples.clear();
                    self.last_tick = tick;
                    self.last_source = source;
                    self.last_um_at = Some(now);
                    self.last_frame_at = now;
                    return false;
                }
                self.last_um_at = Some(now);
                self.locked_kernel_event = None;
            }
            FrameSource::DxgKrnl(ev_id) => {
                // Anti-double-comptage : ignorer DxgKrnl si DXGI/D3D9 est actif sur ce PID depuis <= 1.5s
                if let Some(um_at) = self.last_um_at {
                    if now.duration_since(um_at) <= Duration::from_millis(1500) {
                        return false;
                    }
                }
                match self.locked_kernel_event {
                    None => {
                        self.locked_kernel_event = Some(ev_id);
                        self.samples.clear();
                        self.last_tick = tick;
                        self.last_source = source;
                        self.last_frame_at = now;
                        return false;
                    }
                    Some(cur_id) if cur_id != ev_id => {
                        if dxgkrnl_priority(ev_id) > dxgkrnl_priority(cur_id) {
                            self.locked_kernel_event = Some(ev_id);
                            self.samples.clear();
                            self.last_tick = tick;
                            self.last_source = source;
                            self.last_frame_at = now;
                        }
                        return false;
                    }
                    Some(_) => {}
                }
            }
        }

        let prev_tick = self.last_tick;
        self.last_tick = tick;
        self.last_source = source;
        self.last_frame_at = now;

        if prev_tick <= 0 || tick <= prev_tick || tick_freq <= 0.0 {
            return false;
        }
        let dt_ms = ((tick - prev_tick) as f64 / tick_freq) * 1000.0;
        if !(0.1..=5000.0).contains(&dt_ms) {
            return false;
        }

        self.samples.push_back((now, dt_ms));
        while self.samples.len() > MAX_SAMPLES {
            self.samples.pop_front();
        }
        true
    }

    fn compute_metrics(&self, now: Instant) -> Option<(u32, f64, Option<u32>, usize)> {
        if self.samples.is_empty() || now.duration_since(self.last_frame_at) > ACTIVE_DISPLAY_TIMEOUT {
            return None;
        }
        let cutoff = now.checked_sub(FPS_WINDOW).unwrap_or(now);
        let mut sum = 0.0f64;
        let mut count = 0usize;
        for (t, dt) in self.samples.iter().rev().take(MAX_WINDOW_SAMPLES) {
            if *t >= cutoff {
                sum += *dt;
                count += 1;
            }
        }
        let avg_ms = if count > 0 {
            sum / count as f64
        } else {
            self.samples.back()?.1
        };
        if avg_ms <= 0.0 {
            return None;
        }
        let fps = (1000.0 / avg_ms).round().clamp(1.0, 9999.0) as u32;
        let ft = (avg_ms * 100.0).round() / 100.0;
        let one_pct = if self.samples.len() >= 30 {
            let mut sorted: Vec<f64> = self.samples.iter().map(|(_, v)| *v).collect();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let idx = ((sorted.len() as f64) * 0.99).floor() as usize;
            let p99 = sorted[idx.min(sorted.len() - 1)];
            if p99 > 0.05 {
                Some((1000.0 / p99).round().clamp(1.0, 9999.0) as u32)
            } else {
                None
            }
        } else {
            None
        };
        Some((fps, ft, one_pct, self.samples.len()))
    }
}

struct FpsEngineState {
    status: String,
    status_message: String,
    is_capturing: bool,
    target_pid: Option<u32>,
    target_name: Option<String>,
    first_frame_logged: bool,
    last_purge: Instant,
    tick_freq: f64,
    proc_name_cache: HashMap<u32, (Instant, String, bool)>,
    pids: HashMap<u32, PidFrameBuffer>,
}

impl Default for FpsEngineState {
    fn default() -> Self {
        Self {
            status: "En attente".into(),
            status_message: "En attente de trames 3D…".into(),
            is_capturing: false,
            target_pid: None,
            target_name: None,
            first_frame_logged: false,
            last_purge: Instant::now(),
            tick_freq: FILETIME_TICKS_PER_SEC,
            proc_name_cache: HashMap::new(),
            pids: HashMap::new(),
        }
    }
}

impl FpsEngineState {
    fn is_ignored_name(name: &str) -> bool {
        if name.is_empty() {
            return false;
        }
        IGNORED_FPS_PROCESSES.contains(&name.to_lowercase().as_str())
    }

    fn resolve_proc(&mut self, pid: u32, now: Instant) -> (String, bool) {
        if let Some((cached_at, name, ignored)) = self.proc_name_cache.get(&pid) {
            if now.duration_since(*cached_at) < Duration::from_secs(10) {
                return (name.clone(), *ignored);
            }
        }
        let name = query_process_basename(pid).unwrap_or_default();
        let ignored = Self::is_ignored_name(&name);
        if self.proc_name_cache.len() > 512 {
            self.proc_name_cache.retain(|_, (t, _, _)| now.duration_since(*t) < Duration::from_secs(20));
        }
        self.proc_name_cache.insert(pid, (now, name.clone(), ignored));
        (name, ignored)
    }

    fn record_event_with_name(&mut self, pid: u32, proc_name: &str, source: FrameSource, tick: i64, now: Instant) -> bool {
        if pid == 0 || pid == std::process::id() {
            return false;
        }
        if Self::is_ignored_name(proc_name) {
            return false;
        }
        if now.duration_since(self.last_purge) > Duration::from_secs(2) {
            self.last_purge = now;
            self.pids.retain(|_, b| now.duration_since(b.last_frame_at) <= STALE_PID_TIMEOUT);
        }
        let freq = self.tick_freq;
        let accepted = match self.pids.get_mut(&pid) {
            Some(buf) => {
                if buf.proc_name.is_empty() && !proc_name.is_empty() {
                    buf.proc_name = proc_name.to_string();
                }
                buf.record(source, tick, freq, now)
            }
            None => {
                let buf = PidFrameBuffer::new(proc_name.to_string(), source, tick, now);
                self.pids.insert(pid, buf);
                false
            }
        };
        if accepted {
            ACCEPTED_FRAMES.fetch_add(1, Ordering::Relaxed);
            if !self.first_frame_logged {
                if let Some(buf) = self.pids.get(&pid) {
                    if let Some((fps, ft, _, _)) = buf.compute_metrics(now) {
                        self.first_frame_logged = true;
                        let label = if buf.proc_name.is_empty() { "<protected>" } else { &buf.proc_name };
                        append_diag(&format!(
                            "first_frame source={} pid={pid} proc={label} fps={fps} ms={ft:.2}",
                            source.label()
                        ));
                    }
                }
            }
        }
        accepted
    }

    fn pick_best_pid(&self, fg_pid: Option<u32>, now: Instant) -> Option<(u32, &PidFrameBuffer)> {
        let is_live = |buf: &&PidFrameBuffer| {
            !buf.samples.is_empty() && now.duration_since(buf.last_frame_at) <= ACTIVE_DISPLAY_TIMEOUT
        };

        if let Some(tpid) = self.target_pid {
            if let Some(buf) = self.pids.get(&tpid) {
                if is_live(&buf) {
                    return Some((tpid, buf));
                }
            }
        }

        if let Some(fpid) = fg_pid {
            if let Some(buf) = self.pids.get(&fpid) {
                if is_live(&buf) {
                    return Some((fpid, buf));
                }
            }
        }

        self.pids
            .iter()
            .filter(|(_, b)| is_live(b))
            .max_by_key(|(_, b)| {
                b.samples
                    .iter()
                    .rev()
                    .take(60)
                    .filter(|(t, _)| now.duration_since(*t) <= ACTIVE_DISPLAY_TIMEOUT)
                    .count()
            })
            .map(|(pid, buf)| (*pid, buf))
    }

    fn snapshot_json(&self, fg_pid: Option<u32>, now: Instant) -> Value {
        if let Some((pid, buf)) = self.pick_best_pid(fg_pid, now) {
            if let Some((fps, ft, one_pct, sample_count)) = buf.compute_metrics(now) {
                let proc_display = if !buf.proc_name.is_empty() {
                    buf.proc_name.clone()
                } else if self.target_pid == Some(pid) {
                    self.target_name.clone().unwrap_or_else(|| "Jeu actif".into())
                } else {
                    "Jeu actif".into()
                };
                return json!({
                    "status": "Capture en cours",
                    "statusMessage": format!("ETW natif ({})", buf.last_source.label()),
                    "fps": fps,
                    "frametimeMs": ft,
                    "onePercentLowFps": one_pct,
                    "gameProcessName": proc_display,
                    "gamePid": pid,
                    "isCapturing": true,
                    "sampleCount": sample_count,
                    "source": buf.last_source.label()
                });
            }
        }
        json!({
            "status": self.status,
            "statusMessage": self.status_message,
            "fps": Value::Null,
            "frametimeMs": Value::Null,
            "onePercentLowFps": Value::Null,
            "gameProcessName": self.target_name,
            "gamePid": self.target_pid,
            "isCapturing": self.is_capturing,
            "sampleCount": 0
        })
    }
}

static STATE: OnceLock<Mutex<FpsEngineState>> = OnceLock::new();
static ACTIVE_TRACE: OnceLock<Mutex<Option<UserTrace>>> = OnceLock::new();
static RUNNING: AtomicBool = AtomicBool::new(false);
static GENERATION: AtomicU64 = AtomicU64::new(0);

static RAW_TOTAL: AtomicU64 = AtomicU64::new(0);
static RAW_DXGI: AtomicU64 = AtomicU64::new(0);
static RAW_D3D9: AtomicU64 = AtomicU64::new(0);
static RAW_DXGKRNL: AtomicU64 = AtomicU64::new(0);
static IGNORED_EVENTS: AtomicU64 = AtomicU64::new(0);
static ACCEPTED_FRAMES: AtomicU64 = AtomicU64::new(0);

fn state() -> &'static Mutex<FpsEngineState> {
    STATE.get_or_init(|| Mutex::new(FpsEngineState::default()))
}

fn active_trace_slot() -> &'static Mutex<Option<UserTrace>> {
    ACTIVE_TRACE.get_or_init(|| Mutex::new(None))
}

fn reset_counters() {
    RAW_TOTAL.store(0, Ordering::Relaxed);
    RAW_DXGI.store(0, Ordering::Relaxed);
    RAW_D3D9.store(0, Ordering::Relaxed);
    RAW_DXGKRNL.store(0, Ordering::Relaxed);
    IGNORED_EVENTS.store(0, Ordering::Relaxed);
    ACCEPTED_FRAMES.store(0, Ordering::Relaxed);
}

fn diag_path() -> PathBuf {
    win_util::app_data_dir().join("fps-engine-diag.log")
}

fn reset_diag(line: &str) {
    let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    let _ = fs::write(diag_path(), format!("[{ts}] {line}\n"));
}

fn append_diag(line: &str) {
    use std::io::Write;
    let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(diag_path()) {
        let _ = writeln!(f, "[{ts}] {line}");
        let _ = f.flush();
    }
}

fn query_process_basename(pid: u32) -> Option<String> {
    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        };
        use windows_core::PWSTR;
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 520];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().map(|s| s.to_string())
    }
}

fn foreground_window_pid() -> Option<u32> {
    static FG_CACHE: OnceLock<Mutex<(Instant, Option<u32>)>> = OnceLock::new();
    let cache = FG_CACHE.get_or_init(|| Mutex::new((Instant::now() - Duration::from_secs(1), None)));
    if let Ok(mut g) = cache.lock() {
        if g.0.elapsed() < Duration::from_millis(250) {
            return g.1;
        }
        let pid = unsafe {
            use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                None
            } else {
                let mut out_pid = 0u32;
                let _ = GetWindowThreadProcessId(hwnd, Some(&mut out_pid));
                if out_pid > 0 { Some(out_pid) } else { None }
            }
        };
        *g = (Instant::now(), pid);
        pid
    } else {
        None
    }
}

fn cleanup_stale_sessions() {
    if let Ok(names) = query_running_trace_names() {
        for os_name in names {
            let s = os_name.to_string_lossy();
            if s.starts_with("VanguardFpsEtw_") {
                let _ = stop_trace_by_name(s.as_ref());
            }
        }
    }
}

fn record_parsed_event(pid: u32, source: FrameSource, tick: i64) {
    if pid == 0 || pid == std::process::id() {
        IGNORED_EVENTS.fetch_add(1, Ordering::Relaxed);
        return;
    }
    let now = Instant::now();
    if let Ok(mut st) = state().lock() {
        let (name, ignored) = st.resolve_proc(pid, now);
        if ignored {
            IGNORED_EVENTS.fetch_add(1, Ordering::Relaxed);
        } else {
            st.record_event_with_name(pid, &name, source, tick, now);
        }
    }
}

fn build_providers(with_event_id_filter: bool) -> (Provider, Provider, Provider) {
    let mut dxgi_builder = Provider::by_guid(DXGI_GUID)
        .any(DXGI_KW_PRESENT)
        .level(TRACE_LEVEL_VERBOSE)
        .add_callback(|record: &EventRecord, schema_locator: &SchemaLocator| {
            RAW_TOTAL.fetch_add(1, Ordering::Relaxed);
            RAW_DXGI.fetch_add(1, Ordering::Relaxed);
            let ev_id = record.event_id();
            if ev_id != DXGI_EVENT_PRESENT_START && ev_id != DXGI_EVENT_PRESENT_MPO_START {
                return;
            }
            // Ignorer DXGI_PRESENT_TEST (bit 0) en utilisant le schéma TDH (gère 32-bit WOW64 et 64-bit automatiquement)
            if let Ok(schema) = schema_locator.event_schema(record) {
                let parser = Parser::create(record, &schema);
                if let Ok(flags) = parser.try_parse::<u32>("Flags") {
                    if (flags & DXGI_PRESENT_TEST_FLAG) != 0 {
                        IGNORED_EVENTS.fetch_add(1, Ordering::Relaxed);
                        return;
                    }
                }
            }
            record_parsed_event(record.process_id(), FrameSource::Dxgi, record.raw_timestamp());
        });

    let mut d3d9_builder = Provider::by_guid(D3D9_GUID)
        .any(D3D9_KW_PRESENT)
        .level(TRACE_LEVEL_VERBOSE)
        .add_callback(|record: &EventRecord, _: &SchemaLocator| {
            RAW_TOTAL.fetch_add(1, Ordering::Relaxed);
            RAW_D3D9.fetch_add(1, Ordering::Relaxed);
            if record.event_id() != D3D9_EVENT_PRESENT_START {
                return;
            }
            record_parsed_event(record.process_id(), FrameSource::D3d9, record.raw_timestamp());
        });

    let mut dxgkrnl_builder = Provider::by_guid(DXGKRNL_GUID)
        .any(DXGKRNL_KW_PRESENT)
        .level(TRACE_LEVEL_VERBOSE)
        .add_callback(|record: &EventRecord, _: &SchemaLocator| {
            RAW_TOTAL.fetch_add(1, Ordering::Relaxed);
            RAW_DXGKRNL.fetch_add(1, Ordering::Relaxed);
            let ev_id = record.event_id();
            if !is_supported_dxgkrnl_event(ev_id) {
                return;
            }
            record_parsed_event(
                record.process_id(),
                FrameSource::DxgKrnl(ev_id),
                record.raw_timestamp(),
            );
        });

    if with_event_id_filter {
        dxgi_builder = dxgi_builder.add_filter(EventFilter::ByEventIds(vec![
            DXGI_EVENT_PRESENT_START,
            DXGI_EVENT_PRESENT_MPO_START,
        ]));
        d3d9_builder = d3d9_builder.add_filter(EventFilter::ByEventIds(vec![D3D9_EVENT_PRESENT_START]));
        dxgkrnl_builder = dxgkrnl_builder.add_filter(EventFilter::ByEventIds(vec![
            DXGKRNL_EVENT_PRESENT_HISTORY_START,
            DXGKRNL_EVENT_PRESENT_HISTORY_DETAILED_START,
            DXGKRNL_EVENT_PRESENT_INFO,
            DXGKRNL_EVENT_BLIT_INFO,
            DXGKRNL_EVENT_FLIP_INFO,
            DXGKRNL_EVENT_INDEPENDENT_FLIP_INFO,
            DXGKRNL_EVENT_FLIP_MPO_INFO,
        ]));
    }

    (dxgi_builder.build(), d3d9_builder.build(), dxgkrnl_builder.build())
}

fn start_user_trace(session_name: &str, with_event_id_filter: bool) -> Result<UserTrace, String> {
    let (dxgi, d3d9, dxgkrnl) = build_providers(with_event_id_filter);
    let props = TraceProperties {
        buffer_size: 64,
        min_buffer: 4,
        max_buffer: 64,
        flush_timer: Duration::from_secs(1),
        log_file_mode: LoggingMode::EVENT_TRACE_REAL_TIME_MODE
            | LoggingMode::EVENT_TRACE_NO_PER_PROCESSOR_BUFFERING,
    };
    UserTrace::new()
        .named(session_name.to_string())
        .stop_if_exist(true)
        .set_trace_properties(props)
        .set_clock_type(ClockType::QueryPerformanceCounter)
        .isolate_callback_panics()
        .enable(dxgi)
        .enable(d3d9)
        .enable(dxgkrnl)
        .start_and_process()
        .map_err(|e| e.to_string())
}

pub fn is_running() -> bool {
    RUNNING.load(Ordering::SeqCst)
}

pub fn set_target(pid: u32, name: Option<String>) {
    if let Ok(mut st) = state().lock() {
        st.target_pid = if pid > 0 { Some(pid) } else { None };
        st.target_name = name;
    }
}

pub fn start_if_idle(pid: u32, name: Option<String>) {
    if pid > 0 || name.is_some() {
        set_target(pid, name);
    }
    if is_running() {
        return;
    }
    start(pid, None);
}

pub fn start(pid: u32, name: Option<String>) {
    if pid > 0 || name.is_some() {
        set_target(pid, name);
    }
    if is_running() {
        return;
    }

    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    RUNNING.store(true, Ordering::SeqCst);
    reset_counters();

    if let Ok(mut st) = state().lock() {
        st.is_capturing = false;
        st.first_frame_logged = false;
        st.status = "En attente".into();
        st.status_message = "Initialisation ETW natif…".into();
        st.pids.clear();
    }

    let is_adm = win_util::is_admin();
    let session_name = format!("VanguardFpsEtw_{}_{}", std::process::id(), generation);
    reset_diag(&format!(
        "start engine=ferrisetw session={session_name} pid={} admin={is_adm} target_pid={pid}",
        std::process::id()
    ));

    std::thread::Builder::new()
        .name("vanguard-fps-etw".into())
        .spawn(move || {
            cleanup_stale_sessions();

            let trace_res = match start_user_trace(&session_name, true) {
                Ok(t) => {
                    append_diag(&format!(
                        "started filtered=true dxgi_kw=0x{DXGI_KW_PRESENT:x} d3d9_kw=0x{D3D9_KW_PRESENT:x} dxgkrnl_kw=0x{DXGKRNL_KW_PRESENT:x} lvl={TRACE_LEVEL_VERBOSE}"
                    ));
                    Ok(t)
                }
                Err(first_err) => {
                    append_diag(&format!("filtered_start_failed error={first_err}; retrying unfiltered"));
                    start_user_trace(&session_name, false)
                }
            };

            match trace_res {
                Ok(trace) => {
                    if GENERATION.load(Ordering::SeqCst) != generation {
                        let _ = trace.stop();
                        return;
                    }
                    if let Ok(mut slot) = active_trace_slot().lock() {
                        *slot = Some(trace);
                    }
                    if let Ok(mut st) = state().lock() {
                        st.is_capturing = true;
                        st.status = "Capture en cours".into();
                        st.status_message = "En attente de trames 3D…".into();
                    }

                    // Résumé de diagnostic unique 5s après le démarrage
                    std::thread::Builder::new()
                        .name("vanguard-fps-diag".into())
                        .spawn(move || {
                            std::thread::sleep(Duration::from_secs(5));
                            if GENERATION.load(Ordering::SeqCst) == generation && is_running() {
                                append_diag(&format!(
                                    "diag_5s total={} dxgi={} d3d9={} dxgkrnl={} ignored={} accepted={}",
                                    RAW_TOTAL.load(Ordering::Relaxed),
                                    RAW_DXGI.load(Ordering::Relaxed),
                                    RAW_D3D9.load(Ordering::Relaxed),
                                    RAW_DXGKRNL.load(Ordering::Relaxed),
                                    IGNORED_EVENTS.load(Ordering::Relaxed),
                                    ACCEPTED_FRAMES.load(Ordering::Relaxed),
                                ));
                            }
                        })
                        .ok();
                }
                Err(err) => {
                    append_diag(&format!("start_failed error={err}"));
                    if GENERATION.load(Ordering::SeqCst) == generation {
                        RUNNING.store(false, Ordering::SeqCst);
                        let is_denied = err.to_lowercase().contains("access is denied")
                            || err.to_lowercase().contains("accès refusé")
                            || err.contains("(os error 5)");
                        if let Ok(mut st) = state().lock() {
                            st.is_capturing = false;
                            st.status = "Capture refusée".into();
                            st.status_message = if is_denied {
                                "Exécutez en administrateur pour capturer les FPS".into()
                            } else {
                                format!("Erreur ETW Windows : {err}")
                            };
                        }
                    }
                }
            }
        })
        .ok();
}

pub fn stop() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut slot) = active_trace_slot().lock() {
        if let Some(trace) = slot.take() {
            let _ = trace.stop();
        }
    }
    cleanup_stale_sessions();
    RUNNING.store(false, Ordering::SeqCst);
    if let Ok(mut st) = state().lock() {
        st.is_capturing = false;
        st.pids.clear();
        st.status = "En attente".into();
        st.status_message = "En attente de trames 3D…".into();
    }
}

pub fn get_metrics_json() -> Value {
    let fg_pid = foreground_window_pid();
    let st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.snapshot_json(fg_pid, Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_exact_fps_frametime_and_one_percent_low_from_filetime_ticks() {
        let mut st = FpsEngineState::default();
        assert_eq!(st.tick_freq, 10_000_000.0);
        let t0 = Instant::now();
        for i in 0..40i64 {
            let now = t0 + Duration::from_micros((i as u64) * 16_667);
            st.record_event_with_name(4242, "GTA5.exe", FrameSource::Dxgi, 1_000_000 + i * 166_667, now);
        }
        let now_eval = t0 + Duration::from_micros(39 * 16_667);
        let snap = st.snapshot_json(Some(4242), now_eval);
        assert_eq!(snap["fps"], 60);
        assert_eq!(snap["onePercentLowFps"], 60);
        assert_eq!(snap["gameProcessName"], "GTA5.exe");
        assert_eq!(snap["source"], "DXGI");
    }

    #[test]
    fn parses_dxgi_flags_for_both_64bit_and_32bit_wow64_headers() {
        let mut payload64 = [0u8; 12];
        payload64[8] = 1;
        assert_eq!(classify_dxgi_flags(0, &payload64), Some(1));
        payload64[8] = 0;
        assert_eq!(classify_dxgi_flags(0, &payload64), Some(0));

        let mut payload32 = [0u8; 8];
        payload32[4] = 1;
        assert_eq!(classify_dxgi_flags(EVENT_HEADER_FLAG_32_BIT_HEADER, &payload32), Some(1));
        payload32[4] = 0;
        assert_eq!(classify_dxgi_flags(EVENT_HEADER_FLAG_32_BIT_HEADER, &payload32), Some(0));
    }

    #[test]
    fn avoids_double_counting_dxgkrnl_and_supports_present_history_fallback() {
        let mut st = FpsEngineState::default();
        let t0 = Instant::now();
        for i in 0..10i64 {
            let now = t0 + Duration::from_millis((i as u64) * 10);
            st.record_event_with_name(1001, "FortniteClient-Win64-Shipping.exe", FrameSource::Dxgi, 100 + i * 100_000, now);
            assert!(!st.record_event_with_name(1001, "FortniteClient-Win64-Shipping.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_PRESENT_INFO), 100 + i * 100_000 + 20_000, now));
        }
        let snap_dxgi = st.snapshot_json(Some(1001), t0 + Duration::from_millis(90));
        assert_eq!(snap_dxgi["fps"], 100);
        assert_eq!(snap_dxgi["source"], "DXGI");

        // Fallback PresentHistory_Start (171) + promotion vers Present_Info (184)
        for i in 0..10i64 {
            let now = t0 + Duration::from_millis((i as u64) * 7);
            st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_PRESENT_HISTORY_START), 500 + i * 70_000, now);
            assert!(!st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_FLIP_INFO), 500 + i * 70_000 + 10_000, now));
        }
        let snap_vk = st.snapshot_json(Some(2002), t0 + Duration::from_millis(63));
        assert_eq!(snap_vk["fps"], 143);
        assert_eq!(snap_vk["source"], "DxgKrnl:History");
    }

    #[test]
    fn prioritizes_target_then_foreground_and_ignores_system_and_webview2() {
        let mut st = FpsEngineState::default();
        st.target_pid = Some(9000);
        let t0 = Instant::now();
        assert!(!st.record_event_with_name(111, "msedgewebview2.exe", FrameSource::Dxgi, 100, t0));
        assert!(!st.record_event_with_name(222, "dwm.exe", FrameSource::Dxgi, 100, t0));
        assert!(!st.record_event_with_name(333, "wallpaper64.exe", FrameSource::Dxgi, 100, t0));

        for i in 0..8i64 {
            let now = t0 + Duration::from_millis((i as u64) * 16);
            st.record_event_with_name(9000, "TargetGame.exe", FrameSource::Dxgi, 100 + i * 166_667, now);
            st.record_event_with_name(9001, "ForegroundGame.exe", FrameSource::Dxgi, 100 + i * 83_333, now);
        }
        let snap = st.snapshot_json(Some(9001), t0 + Duration::from_millis(120));
        assert_eq!(snap["gamePid"], 9000);
        assert_eq!(snap["fps"], 60);

        st.target_pid = None;
        let snap_fg = st.snapshot_json(Some(9001), t0 + Duration::from_millis(120));
        assert_eq!(snap_fg["gamePid"], 9001);
        assert_eq!(snap_fg["fps"], 120);
    }
}
