// Moteur FPS ETW 100% natif Rust (in-process, zéro exécutable externe, zéro injection DLL).
// Écoute directement les providers officiels Windows :
//   - Microsoft-Windows-DXGI     ({CA11C036-0102-4A2D-A6AD-F03CFED5D3C9}) : Present_Start (42), PresentMultiplaneOverlay_Start (55)
//   - Microsoft-Windows-D3D9     ({783ACA0A-790E-4D7F-8451-AA850511C6B9}) : Present_Start (1)
//   - Microsoft-Windows-DxgKrnl  ({802EC45A-1E99-4B83-9920-87C98277BA9D}) : Present_Info (184), Blit_Info (166), Flip_Info (168), FlipMultiPlaneOverlay_Info (252)
//     (fallback automatique pour Vulkan / OpenGL / Windows 11 25H2 Build 26200+, sans double comptage).

use crate::win_util;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, WIN32_ERROR};
use windows::Win32::System::Diagnostics::Etw::{
    CONTROLTRACE_HANDLE, CloseTrace, ControlTraceW, ENABLE_TRACE_PARAMETERS,
    EVENT_CONTROL_CODE_ENABLE_PROVIDER, EVENT_RECORD, EVENT_TRACE_CONTROL_STOP,
    EVENT_TRACE_LOGFILEW, EVENT_TRACE_PROPERTIES, EVENT_TRACE_REAL_TIME_MODE, EnableTraceEx2,
    OpenTraceW, PROCESS_TRACE_MODE_EVENT_RECORD,
    PROCESS_TRACE_MODE_REAL_TIME, ProcessTrace, StartTraceW, WNODE_FLAG_TRACED_GUID,
};
use windows::Win32::System::Performance::QueryPerformanceFrequency;
use windows_core::{GUID, PCWSTR, PWSTR};

const DXGI_GUID: GUID = GUID::from_u128(0xca11c036_0102_4a2d_a6ad_f03cfed5d3c9);
const D3D9_GUID: GUID = GUID::from_u128(0x783aca0a_790e_4d7f_8451_aa850511c6b9);
const DXGKRNL_GUID: GUID = GUID::from_u128(0x802ec45a_1e99_4b83_9920_87c98277ba9d);

const DXGI_KW_PRESENT: u64 = 0x2;
const D3D9_KW_PRESENT: u64 = 0x2;
const DXGKRNL_KW_BASE: u64 = 0x1;
const TRACE_LEVEL_INFORMATION: u8 = 4;

const DXGI_EVENT_PRESENT_START: u16 = 42;
const DXGI_EVENT_PRESENT_MPO_START: u16 = 55;
const D3D9_EVENT_PRESENT_START: u16 = 1;
const DXGKRNL_EVENT_PRESENT_INFO: u16 = 184;
const DXGKRNL_EVENT_BLIT_INFO: u16 = 166;
const DXGKRNL_EVENT_FLIP_INFO: u16 = 168;
const DXGKRNL_EVENT_FLIP_MPO_INFO: u16 = 252;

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
            Self::DxgKrnl(DXGKRNL_EVENT_BLIT_INFO) => "DxgKrnl:Blit",
            Self::DxgKrnl(DXGKRNL_EVENT_FLIP_INFO) => "DxgKrnl:Flip",
            Self::DxgKrnl(DXGKRNL_EVENT_FLIP_MPO_INFO) => "DxgKrnl:FlipMPO",
            Self::DxgKrnl(_) => "DxgKrnl",
        }
    }
}

fn dxgkrnl_priority(event_id: u16) -> u8 {
    match event_id {
        DXGKRNL_EVENT_PRESENT_INFO => 4,
        DXGKRNL_EVENT_BLIT_INFO => 3,
        DXGKRNL_EVENT_FLIP_INFO => 2,
        DXGKRNL_EVENT_FLIP_MPO_INFO => 1,
        _ => 0,
    }
}

#[derive(Debug, Clone)]
struct PidFrameBuffer {
    proc_name: String,
    last_um_at: Option<Instant>,
    locked_kernel_event: Option<u16>,
    last_qpc: i64,
    last_frame_at: Instant,
    last_source: FrameSource,
    samples: VecDeque<(Instant, f64)>,
}

impl PidFrameBuffer {
    fn new(proc_name: String, source: FrameSource, qpc: i64, now: Instant) -> Self {
        Self {
            proc_name,
            last_um_at: if source.is_user_mode() { Some(now) } else { None },
            locked_kernel_event: match source {
                FrameSource::DxgKrnl(id) => Some(id),
                _ => None,
            },
            last_qpc: qpc,
            last_frame_at: now,
            last_source: source,
            samples: VecDeque::with_capacity(MAX_SAMPLES),
        }
    }

    fn record(&mut self, source: FrameSource, qpc: i64, qpc_freq: f64, now: Instant) -> bool {
        match source {
            FrameSource::Dxgi | FrameSource::D3d9 => {
                // Si on bascule depuis DxgKrnl vers DXGI/D3D9, repartir proprement pour éviter tout mix
                if !self.last_source.is_user_mode() {
                    self.samples.clear();
                    self.last_qpc = qpc;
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
                        self.last_qpc = qpc;
                        self.last_source = source;
                        self.last_frame_at = now;
                        return false;
                    }
                    Some(cur_id) if cur_id != ev_id => {
                        // Promouvoir uniquement vers un événement noyau plus fiable (Present_Info > Blit > Flip > FlipMPO)
                        if dxgkrnl_priority(ev_id) > dxgkrnl_priority(cur_id) {
                            self.locked_kernel_event = Some(ev_id);
                            self.samples.clear();
                            self.last_qpc = qpc;
                            self.last_source = source;
                            self.last_frame_at = now;
                        }
                        return false;
                    }
                    Some(_) => {}
                }
            }
        }

        let prev_qpc = self.last_qpc;
        self.last_qpc = qpc;
        self.last_source = source;
        self.last_frame_at = now;

        if prev_qpc <= 0 || qpc <= prev_qpc || qpc_freq <= 0.0 {
            return false;
        }
        let dt_ms = ((qpc - prev_qpc) as f64 / qpc_freq) * 1000.0;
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
    qpc_freq: f64,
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
            qpc_freq: query_qpc_frequency(),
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

    fn record_event_with_name(&mut self, pid: u32, proc_name: &str, source: FrameSource, qpc: i64, now: Instant) -> bool {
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
        let freq = self.qpc_freq;
        let accepted = match self.pids.get_mut(&pid) {
            Some(buf) => {
                if buf.proc_name.is_empty() && !proc_name.is_empty() {
                    buf.proc_name = proc_name.to_string();
                }
                buf.record(source, qpc, freq, now)
            }
            None => {
                let buf = PidFrameBuffer::new(proc_name.to_string(), source, qpc, now);
                self.pids.insert(pid, buf);
                false
            }
        };
        if accepted && !self.first_frame_logged {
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
        accepted
    }

    fn pick_best_pid(&self, fg_pid: Option<u32>, now: Instant) -> Option<(u32, &PidFrameBuffer)> {
        let is_live = |buf: &&PidFrameBuffer| {
            !buf.samples.is_empty() && now.duration_since(buf.last_frame_at) <= ACTIVE_DISPLAY_TIMEOUT
        };

        // 1. PID cible (jeu détecté dans la bibliothèque)
        if let Some(tpid) = self.target_pid {
            if let Some(buf) = self.pids.get(&tpid) {
                if is_live(&buf) {
                    return Some((tpid, buf));
                }
            }
        }

        // 2. Fenêtre de premier plan (si non ignorée)
        if let Some(fpid) = fg_pid {
            if let Some(buf) = self.pids.get(&fpid) {
                if is_live(&buf) {
                    return Some((fpid, buf));
                }
            }
        }

        // 3. Processus actif le plus bavard sur les 2 dernières secondes (ex. jeu sur 2e écran / borderless)
        self.pids
            .iter()
            .filter(|(_, b)| is_live(b))
            .max_by_key(|(_, b)| {
                let recent = b
                    .samples
                    .iter()
                    .rev()
                    .take(60)
                    .filter(|(t, _)| now.duration_since(*t) <= ACTIVE_DISPLAY_TIMEOUT)
                    .count();
                recent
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
static RUNNING: AtomicBool = AtomicBool::new(false);
static GENERATION: AtomicU64 = AtomicU64::new(0);
static ACTIVE_SESSION_HANDLE: AtomicU64 = AtomicU64::new(0);
static ACTIVE_TRACE_HANDLE: AtomicU64 = AtomicU64::new(u64::MAX);

fn state() -> &'static Mutex<FpsEngineState> {
    STATE.get_or_init(|| Mutex::new(FpsEngineState::default()))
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

fn session_name_wide() -> Vec<u16> {
    let name = format!("VanguardFpsEtw_{}", std::process::id());
    name.encode_utf16().chain(std::iter::once(0)).collect()
}

fn query_qpc_frequency() -> f64 {
    let mut freq = 0i64;
    unsafe {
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

fn build_trace_properties_buf(name_wide: &[u16]) -> (Vec<u8>, usize) {
    let props_size = std::mem::size_of::<EVENT_TRACE_PROPERTIES>();
    let name_bytes = name_wide.len() * 2;
    let total = props_size + name_bytes + 4;
    let mut buf = vec![0u8; total];
    let props = unsafe { &mut *(buf.as_mut_ptr() as *mut EVENT_TRACE_PROPERTIES) };
    props.Wnode.BufferSize = total as u32;
    props.Wnode.Flags = WNODE_FLAG_TRACED_GUID;
    props.Wnode.ClientContext = 1; // QPC timestamps
    props.LogFileMode = EVENT_TRACE_REAL_TIME_MODE;
    props.BufferSize = 64; // 64 KB
    props.MinimumBuffers = 4;
    props.MaximumBuffers = 32;
    props.FlushTimer = 1; // Flush every 1s max
    props.LoggerNameOffset = props_size as u32;
    unsafe {
        let dst = buf.as_mut_ptr().add(props_size) as *mut u16;
        std::ptr::copy_nonoverlapping(name_wide.as_ptr(), dst, name_wide.len());
    }
    (buf, total)
}

fn stop_existing_session_by_name(name_wide: &[u16]) {
    let (mut buf, _) = build_trace_properties_buf(name_wide);
    let props = buf.as_mut_ptr() as *mut EVENT_TRACE_PROPERTIES;
    unsafe {
        let _ = ControlTraceW(
            CONTROLTRACE_HANDLE::default(),
            PCWSTR(name_wide.as_ptr()),
            props,
            EVENT_TRACE_CONTROL_STOP,
        );
    }
}

fn classify_event(provider: &GUID, event_id: u16, user_data: &[u8]) -> Option<FrameSource> {
    if *provider == DXGI_GUID {
        if event_id == DXGI_EVENT_PRESENT_START || event_id == DXGI_EVENT_PRESENT_MPO_START {
            // DXGI Present_Start payload: pIDXGISwapChain (u64, 0..8), Flags (u32, 8..12)
            // Ignorer DXGI_PRESENT_TEST (bit 0)
            if user_data.len() >= 12 {
                let flags = u32::from_le_bytes([user_data[8], user_data[9], user_data[10], user_data[11]]);
                if (flags & 1) != 0 {
                    return None;
                }
            }
            return Some(FrameSource::Dxgi);
        }
        return None;
    }
    if *provider == D3D9_GUID {
        if event_id == D3D9_EVENT_PRESENT_START {
            return Some(FrameSource::D3d9);
        }
        return None;
    }
    if *provider == DXGKRNL_GUID {
        if matches!(
            event_id,
            DXGKRNL_EVENT_PRESENT_INFO
                | DXGKRNL_EVENT_BLIT_INFO
                | DXGKRNL_EVENT_FLIP_INFO
                | DXGKRNL_EVENT_FLIP_MPO_INFO
        ) {
            return Some(FrameSource::DxgKrnl(event_id));
        }
        return None;
    }
    None
}

unsafe extern "system" fn event_record_callback(record: *mut EVENT_RECORD) {
    if record.is_null() {
        return;
    }
    let rec = unsafe { &*record };
    let hdr = &rec.EventHeader;
    let user_data = if !rec.UserData.is_null() && rec.UserDataLength > 0 {
        unsafe { std::slice::from_raw_parts(rec.UserData as *const u8, rec.UserDataLength as usize) }
    } else {
        &[]
    };
    let Some(source) = classify_event(&hdr.ProviderId, hdr.EventDescriptor.Id, user_data) else {
        return;
    };
    let pid = hdr.ProcessId;
    if pid == 0 || pid == std::process::id() {
        return;
    }
    let now = Instant::now();
    if let Ok(mut st) = state().lock() {
        let (name, ignored) = st.resolve_proc(pid, now);
        if !ignored {
            st.record_event_with_name(pid, &name, source, hdr.TimeStamp, now);
        }
    }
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

    if let Ok(mut st) = state().lock() {
        st.is_capturing = false;
        st.first_frame_logged = false;
        st.status = "En attente".into();
        st.status_message = "Initialisation ETW natif…".into();
        st.pids.clear();
    }

    let is_adm = win_util::is_admin();
    reset_diag(&format!(
        "start engine=native-rust-etw pid={} admin={is_adm} target_pid={pid}",
        std::process::id()
    ));

    std::thread::Builder::new()
        .name("vanguard-fps-etw".into())
        .spawn(move || {
            let name_wide = session_name_wide();
            stop_existing_session_by_name(&name_wide);

            let (mut buf, _) = build_trace_properties_buf(&name_wide);
            let props = buf.as_mut_ptr() as *mut EVENT_TRACE_PROPERTIES;
            let mut session_handle = CONTROLTRACE_HANDLE::default();
            let err = unsafe { StartTraceW(&mut session_handle, PCWSTR(name_wide.as_ptr()), props) };
            let err = if err == ERROR_ALREADY_EXISTS {
                stop_existing_session_by_name(&name_wide);
                let (mut buf2, _) = build_trace_properties_buf(&name_wide);
                unsafe { StartTraceW(&mut session_handle, PCWSTR(name_wide.as_ptr()), buf2.as_mut_ptr() as *mut EVENT_TRACE_PROPERTIES) }
            } else {
                err
            };

            if err != WIN32_ERROR(0) {
                let code = err.0;
                append_diag(&format!("StartTraceW failed error={code}"));
                if GENERATION.load(Ordering::SeqCst) == generation {
                    RUNNING.store(false, Ordering::SeqCst);
                    if let Ok(mut st) = state().lock() {
                        st.is_capturing = false;
                        if code == 5 {
                            st.status = "Capture refusée".into();
                            st.status_message = "Exécutez en administrateur pour capturer les FPS".into();
                        } else {
                            st.status = "Capture refusée".into();
                            st.status_message = format!("Erreur ETW Windows ({code})");
                        }
                    }
                }
                return;
            }

            ACTIVE_SESSION_HANDLE.store(session_handle.Value, Ordering::SeqCst);

            let mut enabled_any = false;
            for (label, guid, kw) in [
                ("DXGI", &DXGI_GUID, DXGI_KW_PRESENT),
                ("D3D9", &D3D9_GUID, D3D9_KW_PRESENT),
                ("DxgKrnl", &DXGKRNL_GUID, DXGKRNL_KW_BASE),
            ] {
                let params = ENABLE_TRACE_PARAMETERS {
                    Version: 2,
                    ..Default::default()
                };
                let e = unsafe {
                    EnableTraceEx2(
                        session_handle,
                        guid,
                        EVENT_CONTROL_CODE_ENABLE_PROVIDER.0,
                        TRACE_LEVEL_INFORMATION,
                        kw,
                        0,
                        0,
                        Some(&params),
                    )
                };
                if e == WIN32_ERROR(0) {
                    enabled_any = true;
                    append_diag(&format!("enabled provider={label} kw=0x{kw:x}"));
                } else {
                    append_diag(&format!("enable_failed provider={label} error={}", e.0));
                }
            }

            if !enabled_any {
                stop_existing_session_by_name(&name_wide);
                if GENERATION.load(Ordering::SeqCst) == generation {
                    RUNNING.store(false, Ordering::SeqCst);
                    if let Ok(mut st) = state().lock() {
                        st.status = "Capture refusée".into();
                        st.status_message = "Aucun provider ETW graphique activable".into();
                    }
                }
                return;
            }

            let mut logger_name = name_wide.clone();
            let mut logfile = EVENT_TRACE_LOGFILEW::default();
            logfile.LoggerName = PWSTR(logger_name.as_mut_ptr());
            logfile.Anonymous1.ProcessTraceMode = PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD;
            logfile.Anonymous2.EventRecordCallback = Some(event_record_callback);

            let trace_handle = unsafe { OpenTraceW(&mut logfile) };
            if trace_handle.Value == u64::MAX {
                append_diag("OpenTraceW failed INVALID_PROCESSTRACE_HANDLE");
                stop_existing_session_by_name(&name_wide);
                if GENERATION.load(Ordering::SeqCst) == generation {
                    RUNNING.store(false, Ordering::SeqCst);
                    if let Ok(mut st) = state().lock() {
                        st.status = "Capture refusée".into();
                        st.status_message = "Impossible d'ouvrir le flux ETW temps réel".into();
                    }
                }
                return;
            }

            ACTIVE_TRACE_HANDLE.store(trace_handle.Value, Ordering::SeqCst);
            if GENERATION.load(Ordering::SeqCst) == generation {
                if let Ok(mut st) = state().lock() {
                    st.is_capturing = true;
                    st.status = "Capture en cours".into();
                    st.status_message = "En attente de trames 3D…".into();
                }
            }

            let handles = [trace_handle];
            let pt_err = unsafe { ProcessTrace(&handles, None, None) };
            append_diag(&format!("ProcessTrace exited code={}", pt_err.0));

            unsafe {
                let _ = CloseTrace(trace_handle);
            }
            stop_existing_session_by_name(&name_wide);

            if GENERATION.load(Ordering::SeqCst) == generation {
                ACTIVE_SESSION_HANDLE.store(0, Ordering::SeqCst);
                ACTIVE_TRACE_HANDLE.store(u64::MAX, Ordering::SeqCst);
                RUNNING.store(false, Ordering::SeqCst);
                if let Ok(mut st) = state().lock() {
                    st.is_capturing = false;
                    st.pids.clear();
                    st.status = "En attente".into();
                    st.status_message = "En attente de trames 3D…".into();
                }
            }
        })
        .ok();
}

pub fn stop() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    let trace_val = ACTIVE_TRACE_HANDLE.swap(u64::MAX, Ordering::SeqCst);
    if trace_val != u64::MAX {
        unsafe {
            let _ = CloseTrace(windows::Win32::System::Diagnostics::Etw::PROCESSTRACE_HANDLE {
                Value: trace_val,
            });
        }
    }
    let name_wide = session_name_wide();
    let sess_val = ACTIVE_SESSION_HANDLE.swap(0, Ordering::SeqCst);
    if sess_val != 0 {
        let (mut buf, _) = build_trace_properties_buf(&name_wide);
        unsafe {
            let _ = ControlTraceW(
                CONTROLTRACE_HANDLE { Value: sess_val },
                PCWSTR::null(),
                buf.as_mut_ptr() as *mut EVENT_TRACE_PROPERTIES,
                EVENT_TRACE_CONTROL_STOP,
            );
        }
    }
    stop_existing_session_by_name(&name_wide);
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
    fn computes_exact_fps_frametime_and_one_percent_low_from_qpc() {
        let mut st = FpsEngineState::default();
        st.qpc_freq = 10_000_000.0; // 10 MHz
        let t0 = Instant::now();
        // 60 FPS -> 16.6667 ms -> 166_667 ticks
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

        // Reject DXGI_PRESENT_TEST (bit 0 in Flags at offset 8)
        let mut test_payload = [0u8; 12];
        test_payload[8] = 1;
        assert_eq!(classify_event(&DXGI_GUID, DXGI_EVENT_PRESENT_START, &test_payload), None);
        test_payload[8] = 0;
        assert_eq!(classify_event(&DXGI_GUID, DXGI_EVENT_PRESENT_START, &test_payload), Some(FrameSource::Dxgi));
    }

    #[test]
    fn avoids_double_counting_dxgkrnl_and_supports_vulkan_fallback() {
        let mut st = FpsEngineState::default();
        st.qpc_freq = 10_000_000.0;
        let t0 = Instant::now();
        // PID 1001 emits DXGI -> DxgKrnl must be ignored
        for i in 0..10i64 {
            let now = t0 + Duration::from_millis((i as u64) * 10);
            st.record_event_with_name(1001, "FortniteClient-Win64-Shipping.exe", FrameSource::Dxgi, 100 + i * 100_000, now);
            assert!(!st.record_event_with_name(1001, "FortniteClient-Win64-Shipping.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_PRESENT_INFO), 100 + i * 100_000 + 20_000, now));
        }
        let snap_dxgi = st.snapshot_json(Some(1001), t0 + Duration::from_millis(90));
        assert_eq!(snap_dxgi["fps"], 100);
        assert_eq!(snap_dxgi["source"], "DXGI");

        // PID 2002 (Vulkan) emits only DxgKrnl: locked on one event ID, ignores competing Flip_Info
        for i in 0..10i64 {
            let now = t0 + Duration::from_millis((i as u64) * 7);
            st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_PRESENT_INFO), 500 + i * 70_000, now);
            assert!(!st.record_event_with_name(2002, "doom.exe", FrameSource::DxgKrnl(DXGKRNL_EVENT_FLIP_INFO), 500 + i * 70_000 + 10_000, now));
        }
        let snap_vk = st.snapshot_json(Some(2002), t0 + Duration::from_millis(63));
        assert_eq!(snap_vk["fps"], 143);
        assert_eq!(snap_vk["source"], "DxgKrnl:Present");
    }

    #[test]
    fn prioritizes_target_then_foreground_and_ignores_system_and_webview2() {
        let mut st = FpsEngineState::default();
        st.qpc_freq = 10_000_000.0;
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
