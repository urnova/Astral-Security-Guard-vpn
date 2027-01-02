// Moteur FPS hybride 100% natif Rust (zéro exécutable externe, zéro injection DLL, zéro bordure jaune) :
//   1. ETW `ferrisetw` (prioritaire quand le système livre des événements par PID, y compris > taux de rafraîchissement).
//   2. `IDXGIOutputDuplication` (moteur primaire universel sur Windows 11 24H2/25H2 — fonctionne sans droits admin,
//      sans dépendre d'ETW, sans copie texture GPU/CPU : lit uniquement `LastPresentTime` QPC + `AccumulatedFrames`).

use crate::win_util;
use ferrisetw::parser::Parser;
use ferrisetw::provider::{EventFilter, Provider};
use ferrisetw::trace::{ClockType, LoggingMode, TraceProperties, TraceTrait};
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
const FILETIME_TICKS_PER_SEC: f64 = 10_000_000.0;

const DXGI_ERR_WAIT_TIMEOUT: i32 = 0x887A_0027_u32 as i32;
const DXGI_ERR_ACCESS_LOST: i32 = 0x887A_0026_u32 as i32;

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

fn compute_window_metrics(
    samples: &VecDeque<(Instant, f64)>,
    last_frame_at: Instant,
    now: Instant,
    min_window_frames: usize,
    max_avg_ms: f64,
    one_pct_min_samples: usize,
) -> Option<(u32, f64, Option<u32>, usize)> {
    if samples.is_empty() || now.duration_since(last_frame_at) > ACTIVE_DISPLAY_TIMEOUT {
        return None;
    }
    let cutoff = now.checked_sub(FPS_WINDOW).unwrap_or(now);
    let mut sum = 0.0f64;
    let mut count = 0usize;
    for (t, dt) in samples.iter().rev().take(MAX_WINDOW_SAMPLES) {
        if *t >= cutoff {
            sum += *dt;
            count += 1;
        }
    }
    if count < min_window_frames {
        return None;
    }
    let avg_ms = if count > 0 {
        sum / count as f64
    } else {
        samples.back()?.1
    };
    if avg_ms <= 0.0 || avg_ms > max_avg_ms {
        return None;
    }
    let fps = (1000.0 / avg_ms).round().clamp(1.0, 9999.0) as u32;
    let ft = (avg_ms * 100.0).round() / 100.0;
    let one_pct = if samples.len() >= one_pct_min_samples {
        let mut sorted: Vec<f64> = samples.iter().map(|(_, v)| *v).collect();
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
    Some((fps, ft, one_pct, samples.len()))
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
        compute_window_metrics(&self.samples, self.last_frame_at, now, 0, 5000.0, 30)
    }
}

#[derive(Debug, Clone)]
struct DxgiFrameTracker {
    qpc_freq: f64,
    last_present_qpc: i64,
    last_frame_at: Option<Instant>,
    samples: VecDeque<(Instant, f64)>,
}

impl DxgiFrameTracker {
    fn new(qpc_freq: f64) -> Self {
        Self {
            qpc_freq: if qpc_freq > 0.0 { qpc_freq } else { 10_000_000.0 },
            last_present_qpc: 0,
            last_frame_at: None,
            samples: VecDeque::with_capacity(MAX_SAMPLES),
        }
    }

    fn reset(&mut self) {
        self.last_present_qpc = 0;
        self.last_frame_at = None;
        self.samples.clear();
    }

    /// Enregistre une frame `IDXGIOutputDuplication`. Ignore les événements souris purs (`LastPresentTime == 0`).
    fn record_present(&mut self, last_present_qpc: i64, accumulated_frames: u32, now: Instant) -> bool {
        if last_present_qpc <= 0 || accumulated_frames == 0 {
            return false;
        }
        let prev = self.last_present_qpc;
        self.last_present_qpc = last_present_qpc;
        self.last_frame_at = Some(now);
        if prev <= 0 || last_present_qpc <= prev {
            return false;
        }
        let total_dt_ms = ((last_present_qpc - prev) as f64 / self.qpc_freq) * 1000.0;
        let per_frame_ms = total_dt_ms / accumulated_frames as f64;
        if !(0.1..=5000.0).contains(&per_frame_ms) {
            return false;
        }
        let push_n = (accumulated_frames as usize).clamp(1, 8);
        for _ in 0..push_n {
            self.samples.push_back((now, per_frame_ms));
        }
        while self.samples.len() > MAX_SAMPLES {
            self.samples.pop_front();
        }
        true
    }

    fn compute_metrics(&self, has_target_game: bool, now: Instant) -> Option<(u32, f64, Option<u32>, usize)> {
        let last_at = self.last_frame_at?;
        // Sur bureau statique (aucun jeu ciblé), filtrer les ticks isolés de rafraîchissement du HUD (ex. 1 frame/s)
        let (min_frames, max_avg_ms) = if has_target_game {
            (1, 2000.0)
        } else {
            (2, 350.0)
        };
        compute_window_metrics(&self.samples, last_at, now, min_frames, max_avg_ms, 20)
    }
}

struct FpsEngineState {
    status: String,
    status_message: String,
    is_capturing: bool,
    etw_active: bool,
    dxgi_active: bool,
    target_pid: Option<u32>,
    target_name: Option<String>,
    first_frame_logged: bool,
    last_purge: Instant,
    tick_freq: f64,
    proc_name_cache: HashMap<u32, (Instant, String, bool)>,
    pids: HashMap<u32, PidFrameBuffer>,
    dxgi_tracker: DxgiFrameTracker,
}

impl Default for FpsEngineState {
    fn default() -> Self {
        Self {
            status: "En attente".into(),
            status_message: "En attente de trames 3D…".into(),
            is_capturing: false,
            etw_active: false,
            dxgi_active: false,
            target_pid: None,
            target_name: None,
            first_frame_logged: false,
            last_purge: Instant::now(),
            tick_freq: FILETIME_TICKS_PER_SEC,
            proc_name_cache: HashMap::new(),
            pids: HashMap::new(),
            dxgi_tracker: DxgiFrameTracker::new(query_qpc_frequency()),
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

    fn snapshot_json(&self, fg_pid: Option<u32>, fg_name: Option<&str>, now: Instant) -> Value {
        // 1. Priorité ETW par PID (précision jeu > taux de rafraîchissement lorsque disponible)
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

        // 2. Moteur universel DXGI Output Duplication (zéro admin, zéro ETW, zéro copie GPU)
        let has_target = self.target_pid.is_some();
        if let Some((fps, ft, one_pct, sample_count)) = self.dxgi_tracker.compute_metrics(has_target, now) {
            let proc_display = self
                .target_name
                .clone()
                .or_else(|| fg_name.map(|s| s.to_string()))
                .unwrap_or_else(|| "Affichage actif".into());
            let pid_display = self.target_pid.or(fg_pid);
            return json!({
                "status": "Capture en cours",
                "statusMessage": "DXGI natif (Capture affichage)",
                "fps": fps,
                "frametimeMs": ft,
                "onePercentLowFps": one_pct,
                "gameProcessName": proc_display,
                "gamePid": pid_display,
                "isCapturing": true,
                "sampleCount": sample_count,
                "source": "DXGI-Dupl"
            });
        }

        let capturing = self.dxgi_active || self.etw_active || self.is_capturing;
        json!({
            "status": if capturing { "Capture en cours" } else { &self.status },
            "statusMessage": if capturing { "En attente de trames 3D…" } else { &self.status_message },
            "fps": Value::Null,
            "frametimeMs": Value::Null,
            "onePercentLowFps": Value::Null,
            "gameProcessName": self.target_name,
            "gamePid": self.target_pid,
            "isCapturing": capturing,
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
static DXGI_DUPL_FRAMES: AtomicU64 = AtomicU64::new(0);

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
    DXGI_DUPL_FRAMES.store(0, Ordering::Relaxed);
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

fn query_qpc_frequency() -> f64 {
    let mut freq = 0i64;
    unsafe {
        use windows::Win32::System::Performance::QueryPerformanceFrequency;
        if QueryPerformanceFrequency(&mut freq).is_ok() && freq > 0 {
            return freq as f64;
        }
    }
    10_000_000.0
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

fn foreground_monitor_raw() -> isize {
    unsafe {
        use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            0
        } else {
            MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST).0 as isize
        }
    }
}

fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

fn is_virtual_adapter_name(name: &str) -> bool {
    let nl = name.to_lowercase();
    nl.contains("microsoft basic") || nl.contains("virtual") || nl.contains("meta virtual")
}

struct DxgiDuplHandle {
    dup: windows::Win32::Graphics::Dxgi::IDXGIOutputDuplication,
    monitor_raw: isize,
    adapter_name: String,
    output_name: String,
}

fn open_dxgi_duplication(target_monitor: isize) -> Result<DxgiDuplHandle, String> {
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_CREATE_DEVICE_FLAG, D3D11_SDK_VERSION, D3D11CreateDevice, ID3D11Device,
        ID3D11DeviceContext,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
    };
    use windows_core::Interface;

    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(|e| format!("CreateDXGIFactory1: {e}"))?;

        let mut exact_match: Option<(IDXGIAdapter1, IDXGIOutput, isize, String, String)> = None;
        let mut physical_fallback: Option<(IDXGIAdapter1, IDXGIOutput, isize, String, String)> = None;
        let mut any_fallback: Option<(IDXGIAdapter1, IDXGIOutput, isize, String, String)> = None;

        let mut a_idx = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(a_idx) {
            a_idx += 1;
            let adapter_desc = adapter.GetDesc1().ok();
            let adapter_name = adapter_desc
                .as_ref()
                .map(|d| wide_to_string(&d.Description))
                .unwrap_or_default();
            let is_virt = is_virtual_adapter_name(&adapter_name);

            let mut o_idx = 0u32;
            while let Ok(output) = adapter.EnumOutputs(o_idx) {
                o_idx += 1;
                let Ok(odesc) = output.GetDesc() else { continue };
                if !odesc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let mon_raw = odesc.Monitor.0 as isize;
                let out_name = wide_to_string(&odesc.DeviceName);

                if target_monitor != 0 && mon_raw == target_monitor {
                    exact_match = Some((adapter.clone(), output.clone(), mon_raw, adapter_name.clone(), out_name.clone()));
                    break;
                }
                if !is_virt && physical_fallback.is_none() {
                    physical_fallback = Some((adapter.clone(), output.clone(), mon_raw, adapter_name.clone(), out_name.clone()));
                }
                if any_fallback.is_none() {
                    any_fallback = Some((adapter.clone(), output.clone(), mon_raw, adapter_name.clone(), out_name.clone()));
                }
            }
            if exact_match.is_some() {
                break;
            }
        }

        let (adapter, output, monitor_raw, adapter_name, output_name) = exact_match
            .or(physical_fallback)
            .or(any_fallback)
            .ok_or_else(|| "Aucune sortie écran DXGI active trouvée".to_string())?;

        let dxgi_adapter: IDXGIAdapter = adapter.cast().map_err(|e| format!("cast IDXGIAdapter: {e}"))?;
        let levels = [D3D_FEATURE_LEVEL_11_0];
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        D3D11CreateDevice(
            &dxgi_adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            windows::Win32::Foundation::HMODULE::default(),
            D3D11_CREATE_DEVICE_FLAG(0),
            Some(&levels),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )
        .map_err(|e| format!("D3D11CreateDevice: {e}"))?;

        let dev = device.ok_or_else(|| "D3D11CreateDevice returned null device".to_string())?;
        let out1: IDXGIOutput1 = output.cast().map_err(|e| format!("cast IDXGIOutput1: {e}"))?;
        let dup = out1
            .DuplicateOutput(&dev)
            .map_err(|e| format!("DuplicateOutput({output_name}): {e}"))?;

        // `context` est relâché proprement; `dup` garde sa référence COM sur le device.
        drop(context);
        Ok(DxgiDuplHandle {
            dup,
            monitor_raw,
            adapter_name,
            output_name,
        })
    }
}

fn start_dxgi_duplication_thread(generation: u64) {
    use windows::Win32::Graphics::Dxgi::{DXGI_OUTDUPL_FRAME_INFO, IDXGIResource};

    std::thread::Builder::new()
        .name("vanguard-fps-dxgi".into())
        .spawn(move || {
            let mut active: Option<DxgiDuplHandle> = None;
            let mut last_mon_check = Instant::now();
            let mut logged_start = false;
            let mut logged_err = false;
            let mut dupl_first_logged = false;

            while GENERATION.load(Ordering::SeqCst) == generation && RUNNING.load(Ordering::SeqCst) {
                // Vérifier périodiquement si la fenêtre active a changé d'écran
                if active.is_some() && last_mon_check.elapsed() >= Duration::from_secs(1) {
                    last_mon_check = Instant::now();
                    let fg_mon = foreground_monitor_raw();
                    if let Some(ref cur) = active {
                        if fg_mon != 0 && cur.monitor_raw != fg_mon {
                            active = None;
                        }
                    }
                }

                if active.is_none() {
                    let target_mon = foreground_monitor_raw();
                    match open_dxgi_duplication(target_mon) {
                        Ok(h) => {
                            if !logged_start {
                                logged_start = true;
                                append_diag(&format!(
                                    "dxgi_dupl_started adapter=\"{}\" output=\"{}\"",
                                    h.adapter_name, h.output_name
                                ));
                            }
                            logged_err = false;
                            active = Some(h);
                            if let Ok(mut st) = state().lock() {
                                st.dxgi_active = true;
                                st.is_capturing = true;
                                st.status = "Capture en cours".into();
                                st.status_message = "DXGI natif prêt".into();
                                st.dxgi_tracker.reset();
                            }
                        }
                        Err(err) => {
                            if !logged_err {
                                logged_err = true;
                                append_diag(&format!("dxgi_dupl_unavailable error={err}"));
                            }
                            if let Ok(mut st) = state().lock() {
                                st.dxgi_active = false;
                            }
                            std::thread::sleep(Duration::from_millis(500));
                            continue;
                        }
                    }
                }

                let Some(ref h) = active else { continue };
                let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut resource: Option<IDXGIResource> = None;
                let res = unsafe { h.dup.AcquireNextFrame(80, &mut frame_info, &mut resource) };
                match res {
                    Ok(()) => {
                        // Zéro copie GPU/CPU : on libère immédiatement la ressource desktop et la frame
                        drop(resource);
                        unsafe {
                            let _ = h.dup.ReleaseFrame();
                        }
                        let last_present = frame_info.LastPresentTime;
                        let accum = frame_info.AccumulatedFrames;
                        if last_present > 0 && accum > 0 {
                            DXGI_DUPL_FRAMES.fetch_add(accum as u64, Ordering::Relaxed);
                            let now = Instant::now();
                            if let Ok(mut st) = state().lock() {
                                let accepted = st.dxgi_tracker.record_present(last_present, accum, now);
                                if accepted && !dupl_first_logged {
                                    if let Some((fps, ft, _, _)) = st.dxgi_tracker.compute_metrics(false, now) {
                                        dupl_first_logged = true;
                                        st.first_frame_logged = true;
                                        append_diag(&format!(
                                            "first_frame source=DXGI-Dupl output=\"{}\" fps={fps} ms={ft:.2}",
                                            h.output_name
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    Err(e) => {
                        let code = e.code().0;
                        if code == DXGI_ERR_WAIT_TIMEOUT {
                            continue;
                        }
                        if code != DXGI_ERR_ACCESS_LOST && !logged_err {
                            logged_err = true;
                            append_diag(&format!("dxgi_dupl_acquire_err hr=0x{:08X}", code as u32));
                        }
                        active = None;
                        if let Ok(mut st) = state().lock() {
                            st.dxgi_active = false;
                            st.dxgi_tracker.reset();
                        }
                        std::thread::sleep(Duration::from_millis(250));
                    }
                }
            }

            if let Ok(mut st) = state().lock() {
                st.dxgi_active = false;
                st.dxgi_tracker.reset();
            }
        })
        .ok();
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
    let (trace, trace_handle) = UserTrace::new()
        .named(session_name.to_string())
        .stop_if_exist(true)
        .set_trace_properties(props)
        .set_clock_type(ClockType::QueryPerformanceCounter)
        .isolate_callback_panics()
        .enable(dxgi)
        .enable(d3d9)
        .enable(dxgkrnl)
        .start()
        .map_err(|e| e.to_string())?;

    std::thread::Builder::new()
        .name("vanguard-fps-etw-proc".into())
        .spawn(move || {
            if let Err(err) = UserTrace::process_from_handle(trace_handle) {
                append_diag(&format!("etw_process_exit error={err}"));
            }
        })
        .ok();

    Ok(trace)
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
        st.etw_active = false;
        st.dxgi_active = false;
        st.first_frame_logged = false;
        st.status = "En attente".into();
        st.status_message = "Initialisation capture FPS…".into();
        st.pids.clear();
        st.dxgi_tracker.reset();
    }

    let is_adm = win_util::is_admin();
    let session_name = format!("VanguardFpsEtw_{}_{}", std::process::id(), generation);
    reset_diag(&format!(
        "start engine=hybrid(dxgi-dupl+ferrisetw) session={session_name} pid={} admin={is_adm} target_pid={pid}",
        std::process::id()
    ));

    // 1. Démarrer immédiatement le moteur universel DXGI Output Duplication (sans admin requis)
    start_dxgi_duplication_thread(generation);

    // 2. Démarrer ETW `ferrisetw` en parallèle (pour métriques par PID > taux de rafraîchissement si l'OS livre les events)
    std::thread::Builder::new()
        .name("vanguard-fps-etw".into())
        .spawn(move || {
            cleanup_stale_sessions();

            let trace_res = match start_user_trace(&session_name, true) {
                Ok(t) => {
                    append_diag(&format!(
                        "etw_started filtered=true dxgi_kw=0x{DXGI_KW_PRESENT:x} d3d9_kw=0x{D3D9_KW_PRESENT:x} dxgkrnl_kw=0x{DXGKRNL_KW_PRESENT:x} lvl={TRACE_LEVEL_VERBOSE}"
                    ));
                    Ok(t)
                }
                Err(first_err) => {
                    append_diag(&format!("etw_filtered_failed error={first_err}; retrying unfiltered"));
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
                        st.etw_active = true;
                        st.is_capturing = true;
                    }
                }
                Err(err) => {
                    append_diag(&format!("etw_unavailable error={err}"));
                    if GENERATION.load(Ordering::SeqCst) == generation {
                        if let Ok(mut st) = state().lock() {
                            st.etw_active = false;
                        }
                    }
                }
            }

            // Résumé de diagnostic unique 5s après le démarrage (ETW + DXGI Duplication)
            std::thread::Builder::new()
                .name("vanguard-fps-diag".into())
                .spawn(move || {
                    std::thread::sleep(Duration::from_secs(5));
                    if GENERATION.load(Ordering::SeqCst) == generation && is_running() {
                        append_diag(&format!(
                            "diag_5s dxgi_dupl_frames={} etw_total={} dxgi={} d3d9={} dxgkrnl={} ignored={} accepted={}",
                            DXGI_DUPL_FRAMES.load(Ordering::Relaxed),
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
        })
        .ok();
}

pub fn stop() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    RUNNING.store(false, Ordering::SeqCst);
    if let Ok(mut slot) = active_trace_slot().lock() {
        if let Some(trace) = slot.take() {
            let _ = trace.stop();
        }
    }
    cleanup_stale_sessions();
    if let Ok(mut st) = state().lock() {
        st.is_capturing = false;
        st.etw_active = false;
        st.dxgi_active = false;
        st.pids.clear();
        st.dxgi_tracker.reset();
        st.status = "En attente".into();
        st.status_message = "En attente de trames 3D…".into();
    }
}

pub fn get_metrics_json() -> Value {
    let fg_pid = foreground_window_pid();
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    let fg_name = fg_pid.and_then(|pid| {
        let (n, ignored) = st.resolve_proc(pid, Instant::now());
        if ignored || n.is_empty() { None } else { Some(n) }
    });
    st.snapshot_json(fg_pid, fg_name.as_deref(), Instant::now())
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
        let snap = st.snapshot_json(Some(4242), Some("GTA5.exe"), now_eval);
        assert_eq!(snap["fps"], 60);
        assert_eq!(snap["onePercentLowFps"], 60);
        assert_eq!(snap["gameProcessName"], "GTA5.exe");
        assert_eq!(snap["source"], "DXGI");
    }

    #[test]
    fn dxgi_tracker_computes_fps_accumulated_and_ignores_mouse_and_idle() {
        let mut tr = DxgiFrameTracker::new(10_000_000.0);
        let t0 = Instant::now();

        // Mouvements souris purs ignorés
        assert!(!tr.record_present(0, 0, t0));
        assert!(!tr.record_present(0, 1, t0));

        // Bureau statique (1 frame / s) -> filtré quand aucun jeu n'est ciblé
        tr.record_present(1_000_000, 1, t0);
        tr.record_present(11_000_000, 1, t0 + Duration::from_secs(1));
        assert!(tr.compute_metrics(false, t0 + Duration::from_secs(1)).is_none());

        // Jeu 60 FPS exact
        tr.reset();
        for i in 0..25i64 {
            let now = t0 + Duration::from_micros((i as u64) * 16_667);
            tr.record_present(1_000_000 + i * 166_667, 1, now);
        }
        let (fps, ft, one_pct, _) = tr.compute_metrics(false, t0 + Duration::from_micros(24 * 16_667)).unwrap();
        assert_eq!(fps, 60);
        assert!((ft - 16.67).abs() < 0.1);
        assert_eq!(one_pct, Some(60));

        // AccumulatedFrames = 3 sur 16.667 ms -> ~180 FPS
        tr.reset();
        for i in 0..10i64 {
            let now = t0 + Duration::from_micros((i as u64) * 16_667);
            tr.record_present(1_000_000 + i * 166_667, 3, now);
        }
        let (fps_acc, _, _, _) = tr.compute_metrics(true, t0 + Duration::from_micros(9 * 16_667)).unwrap();
        assert_eq!(fps_acc, 180);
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
        let snap_dxgi = st.snapshot_json(Some(1001), Some("FortniteClient-Win64-Shipping.exe"), t0 + Duration::from_millis(90));
        assert_eq!(snap_dxgi["fps"], 100);
        assert_eq!(snap_dxgi["source"], "DXGI");

        for i in 0..10i64 {
            let now = t0 + Duration::from_millis((i as u64) * 7);
            st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_PRESENT_HISTORY_START), 500 + i * 70_000, now);
            assert!(!st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_FLIP_INFO), 500 + i * 70_000 + 10_000, now));
        }
        let snap_vk = st.snapshot_json(Some(2002), Some("doom.exe"), t0 + Duration::from_millis(63));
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
        let snap = st.snapshot_json(Some(9001), Some("ForegroundGame.exe"), t0 + Duration::from_millis(120));
        assert_eq!(snap["gamePid"], 9000);
        assert_eq!(snap["fps"], 60);

        st.target_pid = None;
        let snap_fg = st.snapshot_json(Some(9001), Some("ForegroundGame.exe"), t0 + Duration::from_millis(120));
        assert_eq!(snap_fg["gamePid"], 9001);
        assert_eq!(snap_fg["fps"], 120);
    }

    #[test]
    #[ignore = "Nécessite une sortie écran Windows active — vérifier IDXGIOutputDuplication live"]
    fn live_dxgi_duplication_capture_check() {
        let h = open_dxgi_duplication(foreground_monitor_raw())
            .expect("open_dxgi_duplication doit réussir sur un bureau Windows actif");
        let mut tracker = DxgiFrameTracker::new(query_qpc_frequency());
        let deadline = Instant::now() + Duration::from_millis(1200);
        let mut acquired = 0u32;
        while Instant::now() < deadline {
            let mut fi = windows::Win32::Graphics::Dxgi::DXGI_OUTDUPL_FRAME_INFO::default();
            let mut res = None;
            if unsafe { h.dup.AcquireNextFrame(50, &mut fi, &mut res) }.is_ok() {
                drop(res);
                unsafe { let _ = h.dup.ReleaseFrame(); }
                if fi.LastPresentTime > 0 && fi.AccumulatedFrames > 0 {
                    acquired += fi.AccumulatedFrames;
                    tracker.record_present(fi.LastPresentTime, fi.AccumulatedFrames, Instant::now());
                }
            }
        }
        println!(
            "DXGI live OK: adapter={} output={} acquired_frames={acquired}",
            h.adapter_name, h.output_name
        );
    }
}
