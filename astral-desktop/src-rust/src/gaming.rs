// Bibliothèque multi-lanceurs complète (Steam, Epic, EA, Ubisoft, GOG, Battle.net, Riot, Rockstar, Xbox, Minecraft, Roblox),
// extraction d'icônes natives en cache, détection jeux actifs avec anti-rebond, suspension/reprise navigateurs réelle
// (NtSuspendProcess / NtResumeProcess), profils par jeu, désinstallation, et lecture FPS PresentMon.

use crate::{desktop_notifier, profile, telemetry, win_util};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};
use sysinfo::System;

static GAMING_ACTIVE: AtomicBool = AtomicBool::new(false);
static AUTO_HUD_BY_BOOST: AtomicBool = AtomicBool::new(false);
static CURRENT_GAME: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static CURRENT_GAME_PID: AtomicU32 = AtomicU32::new(0);
static SUSPENDED_PIDS: OnceLock<Mutex<Vec<u32>>> = OnceLock::new();
static OVERLAY_TRIGGER: OnceLock<Mutex<Option<Box<dyn Fn(bool) + Send + Sync>>>> = OnceLock::new();
static PRESENTMON_PROC: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static LAST_FPS: AtomicU32 = AtomicU32::new(0);
static GAMES_CACHE: OnceLock<Mutex<Option<Vec<Value>>>> = OnceLock::new();
static MISS_STREAK: AtomicU32 = AtomicU32::new(0);
static PROC_SYS: OnceLock<Mutex<System>> = OnceLock::new();
static RAM_TRIM_COUNT: AtomicU32 = AtomicU32::new(0);
static LAST_RAM_TRIM: OnceLock<Mutex<Option<Value>>> = OnceLock::new();

pub fn init_overlay_trigger<F: Fn(bool) + Send + Sync + 'static>(cb: F) {
    let cell = OVERLAY_TRIGGER.get_or_init(|| Mutex::new(None));
    if let Ok(mut g) = cell.lock() {
        *g = Some(Box::new(cb));
    }
}

fn trigger_overlay(show: bool) {
    if let Some(cell) = OVERLAY_TRIGGER.get() {
        if let Ok(g) = cell.lock() {
            if let Some(ref cb) = *g {
                cb(show);
            }
        }
    }
}

fn last_ram_trim_cell() -> &'static Mutex<Option<Value>> {
    LAST_RAM_TRIM.get_or_init(|| Mutex::new(None))
}

pub fn run_auto_ram_trim() -> Value {
    let skip_pid = match CURRENT_GAME_PID.load(Ordering::Relaxed) {
        0 => None,
        p => Some(p),
    };
    let res = telemetry::empty_working_sets_excluding(skip_pid);
    let count = RAM_TRIM_COUNT.fetch_add(1, Ordering::SeqCst) + 1;
    let freed_fmt = res["freedFormatted"].as_str().unwrap_or("0 Mo").to_string();
    let at = chrono::Utc::now().timestamp_millis();
    let info = json!({ "freedFormatted": freed_fmt, "at": at });
    if let Ok(mut g) = last_ram_trim_cell().lock() {
        *g = Some(info.clone());
    }
    json!({
        "type": "ram-trimmed",
        "trimCount": count,
        "freedFormatted": freed_fmt,
        "at": at
    })
}

const IGNORED_FPS_PROCESSES: &[&str] = &[
    "dwm.exe",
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
];

#[derive(Debug, Clone)]
struct PresentMonState {
    status: String,
    status_message: String,
    fps: Option<u32>,
    frametime_ms: Option<f64>,
    one_percent_low: Option<u32>,
    game_process_name: Option<String>,
    game_pid: Option<u32>,
    is_capturing: bool,
    header_parsed: bool,
    app_col_idx: Option<usize>,
    pid_col_idx: Option<usize>,
    interval_col_idx: Option<usize>,
    locked_proc: Option<String>,
    locked_pid: Option<u32>,
    locked_at: Option<Instant>,
    last_frame_at: Option<Instant>,
    history: VecDeque<(Instant, f64)>,
}

impl Default for PresentMonState {
    fn default() -> Self {
        let avail = win_util::bin_dir().join("PresentMon-x64.exe").exists();
        Self {
            status: if avail { "En attente".into() } else { "Indisponible".into() },
            status_message: if avail { "En attente de trames 3D…".into() } else { "PresentMon non installé".into() },
            fps: None,
            frametime_ms: None,
            one_percent_low: None,
            game_process_name: None,
            game_pid: None,
            is_capturing: false,
            header_parsed: false,
            app_col_idx: None,
            pid_col_idx: None,
            interval_col_idx: None,
            locked_proc: None,
            locked_pid: None,
            locked_at: None,
            last_frame_at: None,
            history: VecDeque::with_capacity(300),
        }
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

impl PresentMonState {
    fn reset_samples(&mut self) {
        self.history.clear();
        self.fps = None;
        self.frametime_ms = None;
        self.one_percent_low = None;
        self.last_frame_at = None;
    }

    fn process_csv_line(&mut self, line: &str, now: Instant) -> bool {
        self.process_csv_line_with_fg(line, now, foreground_window_pid())
    }

    fn process_csv_line_with_fg(&mut self, line: &str, now: Instant, fg_pid: Option<u32>) -> bool {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            return false;
        }
        let cols: Vec<&str> = trimmed.split(',').collect();
        if cols.len() < 4 {
            return false;
        }

        if !self.header_parsed {
            let lower: Vec<String> = cols
                .iter()
                .map(|c| c.trim().trim_matches('"').to_lowercase())
                .collect();
            let app_idx = lower.iter().position(|c| c == "application");
            let pid_idx = lower.iter().position(|c| c == "processid" || c == "pid");
            let interval_idx = lower
                .iter()
                .position(|c| c == "msbetweenpresents")
                .or_else(|| lower.iter().position(|c| c == "frametime"))
                .or_else(|| lower.iter().position(|c| c == "msbetweenframes"));
            if interval_idx.is_some() {
                self.app_col_idx = app_idx;
                self.pid_col_idx = pid_idx;
                self.interval_col_idx = interval_idx;
                self.header_parsed = true;
                self.is_capturing = true;
                self.status = "Capture en cours".into();
                self.status_message = "En attente de trames 3D…".into();
                return false;
            }
            return false;
        }

        let Some(val_idx) = self.interval_col_idx else { return false };
        if cols.len() <= val_idx {
            return false;
        }
        let Ok(ms) = cols[val_idx].trim().trim_matches('"').parse::<f64>() else {
            return false;
        };
        if !(0.1..=5000.0).contains(&ms) {
            return false;
        }

        let raw_proc = self
            .app_col_idx
            .and_then(|i| cols.get(i))
            .map(|s| s.trim().trim_matches('"').to_string())
            .unwrap_or_default();
        let row_pid = self
            .pid_col_idx
            .and_then(|i| cols.get(i))
            .and_then(|s| s.trim().trim_matches('"').parse::<u32>().ok())
            .unwrap_or(0);
        let proc_lc = raw_proc.to_lowercase();
        if !raw_proc.is_empty() && IGNORED_FPS_PROCESSES.contains(&proc_lc.as_str()) {
            return false;
        }

        let is_unknown = raw_proc.is_empty() || raw_proc.starts_with('<');
        let matches_fg = fg_pid.is_some() && row_pid > 0 && fg_pid == Some(row_pid);
        let matches_target = self.game_pid.is_some() && row_pid > 0 && self.game_pid == Some(row_pid);
        let expired = self
            .locked_at
            .map(|t| now.duration_since(t) > Duration::from_millis(1500))
            .unwrap_or(true);
        let has_active_named_lock = !expired
            && self
                .locked_proc
                .as_deref()
                .map(|s| !s.is_empty() && !s.starts_with('<'))
                .unwrap_or(false);

        if is_unknown {
            if row_pid == 0 {
                return false;
            }
            // Accepter <unknown> (anti-triche EAC/BattlEye/Vanguard) s'il correspond au jeu au premier plan,
            // au PID cible, ou si aucun processus nommé n'est activement verrouillé.
            if !matches_fg && !matches_target && (has_active_named_lock || (self.locked_pid.is_some() && !expired && self.locked_pid != Some(row_pid))) {
                return false;
            }
        } else if matches_fg || matches_target || self.locked_pid.is_none() || expired {
            // Priorité au premier plan / cible
        } else if (row_pid > 0 && self.locked_pid != Some(row_pid))
            || (row_pid == 0 && self.locked_proc.as_deref().map(|s| s.to_lowercase()) != Some(proc_lc.clone()))
        {
            return false;
        }

        // Mettre à jour le verrou (bascule immédiate sur la fenêtre de premier plan)
        let pid_changed = row_pid > 0 && self.locked_pid != Some(row_pid);
        let name_changed = !is_unknown && self.locked_proc.as_deref().map(|s| s.to_lowercase()) != Some(proc_lc.clone());
        if pid_changed || (row_pid == 0 && name_changed) || expired {
            if pid_changed || name_changed {
                self.reset_samples();
            }
            if row_pid > 0 {
                self.locked_pid = Some(row_pid);
            }
            if !is_unknown {
                self.locked_proc = Some(raw_proc.clone());
                self.game_process_name = Some(raw_proc);
            } else if matches_fg || matches_target {
                self.locked_proc = Some("<unknown>".into());
                if self.game_process_name.is_none() {
                    self.game_process_name = Some("Jeu actif".into());
                }
            }
        }
        self.locked_at = Some(now);

        self.last_frame_at = Some(now);
        self.history.push_back((now, ms));
        while self.history.len() > 300 {
            self.history.pop_front();
        }

        // Fenetre glissante 850 ms (max 60 echantillons) pour des FPS stables
        let cutoff = now.checked_sub(Duration::from_millis(850)).unwrap_or(now);
        let window: Vec<f64> = self
            .history
            .iter()
            .rev()
            .take(60)
            .filter(|(t, _)| *t >= cutoff)
            .map(|(_, v)| *v)
            .collect();
        let avg_ms = if !window.is_empty() {
            window.iter().sum::<f64>() / window.len() as f64
        } else {
            ms
        };
        let fps = (1000.0 / avg_ms).round().clamp(1.0, 9999.0) as u32;
        self.frametime_ms = Some((avg_ms * 100.0).round() / 100.0);
        self.fps = Some(fps);
        self.status = "Capture en cours".into();
        self.status_message = "Mesure temps réel active".into();
        self.is_capturing = true;
        LAST_FPS.store(fps, Ordering::Relaxed);

        if self.history.len() >= 30 {
            let mut sorted: Vec<f64> = self.history.iter().map(|(_, v)| *v).collect();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let p99_idx = ((sorted.len() as f64) * 0.99).floor() as usize;
            let p99_ms = sorted[p99_idx.min(sorted.len() - 1)];
            if p99_ms > 0.1 {
                self.one_percent_low = Some((1000.0 / p99_ms).round().clamp(1.0, 9999.0) as u32);
            }
        }
        true
    }
}

fn presentmon_state() -> &'static Mutex<PresentMonState> {
    static ST: OnceLock<Mutex<PresentMonState>> = OnceLock::new();
    ST.get_or_init(|| Mutex::new(PresentMonState::default()))
}

fn proc_sys() -> &'static Mutex<System> {
    PROC_SYS.get_or_init(|| Mutex::new(System::new()))
}

fn current_game_cell() -> &'static Mutex<Option<String>> {
    CURRENT_GAME.get_or_init(|| Mutex::new(None))
}
fn suspended_pids() -> &'static Mutex<Vec<u32>> {
    SUSPENDED_PIDS.get_or_init(|| Mutex::new(Vec::new()))
}
fn presentmon_cell() -> &'static Mutex<Option<Child>> {
    PRESENTMON_PROC.get_or_init(|| Mutex::new(None))
}
fn games_cache() -> &'static Mutex<Option<Vec<Value>>> {
    GAMES_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn is_game_active() -> bool {
    GAMING_ACTIVE.load(Ordering::SeqCst)
}

pub fn get_settings() -> Value {
    let p = profile::load_profile();
    let mut s = p.get("gamingSettings").cloned().unwrap_or_else(|| {
        json!({
            "autoDetect": true,
            "autoBoost": true,
            "suspendBg": false,
            "autoRamClean": true,
            "autoFreeRam": true,
            "autoRamIntervalSec": 120,
            "ramIntervalSec": 120,
            "autoOverlay": false,
            "autoHudOnGame": false,
            "hudEnabled": false,
            "suspendBrowsers": true,
            "autoSuspendBrowsers": true,
            "priorityBoost": true
        })
    });
    // Synchroniser les alias bidirectionnels (sans confondre suspendBg et autoBoost)
    if let Some(obj) = s.as_object_mut() {
        let susp = obj.get("autoSuspendBrowsers").or_else(|| obj.get("suspendBrowsers")).and_then(|v| v.as_bool()).unwrap_or(true);
        let hud = obj.get("autoHudOnGame").or_else(|| obj.get("autoOverlay")).and_then(|v| v.as_bool()).unwrap_or(false);
        let ram = obj.get("autoFreeRam").or_else(|| obj.get("autoRamClean")).and_then(|v| v.as_bool()).unwrap_or(true);
        let interval = obj.get("ramIntervalSec").or_else(|| obj.get("autoRamIntervalSec")).and_then(|v| v.as_u64()).unwrap_or(120);
        let auto_boost = obj.get("autoBoost").and_then(|v| v.as_bool()).unwrap_or(true);
        let browsers_active = suspended_pids().lock().ok().map(|v| !v.is_empty()).unwrap_or(false);
        obj.insert("suspendBrowsers".into(), json!(susp));
        obj.insert("autoSuspendBrowsers".into(), json!(susp));
        obj.insert("autoOverlay".into(), json!(hud));
        obj.insert("autoHudOnGame".into(), json!(hud));
        obj.insert("hudEnabled".into(), json!(crate::overlay::is_visible()));
        obj.insert("autoRamClean".into(), json!(ram));
        obj.insert("autoFreeRam".into(), json!(ram));
        obj.insert("autoRamIntervalSec".into(), json!(interval));
        obj.insert("ramIntervalSec".into(), json!(interval));
        obj.insert("autoBoost".into(), json!(auto_boost));
        obj.insert("suspendBg".into(), json!(browsers_active));
        obj.insert("settings".into(), Value::Object(obj.clone()));
    }
    s
}

pub fn set_setting(key: &str, val: Value) -> Value {
    let mut s = get_settings();
    if let Some(obj) = s.as_object_mut() {
        obj.remove("settings");
        obj.insert(key.to_string(), val.clone());
        match key {
            "autoSuspendBrowsers" | "suspendBrowsers" => {
                obj.insert("autoSuspendBrowsers".into(), val.clone());
                obj.insert("suspendBrowsers".into(), val);
            }
            "autoHudOnGame" | "autoOverlay" | "hudEnabled" => {
                obj.insert("autoHudOnGame".into(), val.clone());
                obj.insert("autoOverlay".into(), val.clone());
                obj.insert("hudEnabled".into(), val);
            }
            "autoFreeRam" | "autoRamClean" => {
                obj.insert("autoFreeRam".into(), val.clone());
                obj.insert("autoRamClean".into(), val);
            }
            "ramIntervalSec" | "autoRamIntervalSec" => {
                obj.insert("ramIntervalSec".into(), val.clone());
                obj.insert("autoRamIntervalSec".into(), val);
            }
            "autoBoost" => {
                obj.insert("autoBoost".into(), val);
            }
            "suspendBg" => {
                obj.insert("suspendBg".into(), val);
            }
            _ => {}
        }
    }
    profile::save_profile_patch(&json!({ "gamingSettings": s }));
    let mut out = s.clone();
    if let Some(o) = out.as_object_mut() {
        o.insert("success".into(), json!(true));
        o.insert("settings".into(), s);
    }
    out
}

pub fn set_all_automations(enabled: bool) -> Value {
    let mut s = get_settings();
    if let Some(obj) = s.as_object_mut() {
        obj.remove("settings");
        for k in [
            "autoDetect", "autoBoost", "suspendBg",
            "autoRamClean", "autoFreeRam",
            "autoOverlay", "autoHudOnGame", "hudEnabled",
            "suspendBrowsers", "autoSuspendBrowsers",
        ] {
            obj.insert(k.into(), json!(enabled));
        }
    }
    profile::save_profile_patch(&json!({ "gamingSettings": s }));
    let mut out = s.clone();
    if let Some(o) = out.as_object_mut() {
        o.insert("success".into(), json!(true));
        o.insert("settings".into(), s);
    }
    out
}

pub fn get_auto_detect() -> Value {
    let en = get_settings()["autoDetect"].as_bool().unwrap_or(true);
    json!({ "enabled": en, "autoDetect": en })
}

pub fn set_auto_detect(enabled: bool) -> Value {
    set_setting("autoDetect", json!(enabled))
}

pub fn get_status() -> Value {
    let active = is_game_active();
    let cur = current_game_cell().lock().ok().and_then(|g| g.clone());
    let last_trim = last_ram_trim_cell().lock().ok().and_then(|g| g.clone());
    json!({
        "active": active,
        "gamingActive": active,
        "gamingModeActive": active,
        "currentGame": cur,
        "fps": LAST_FPS.load(Ordering::Relaxed),
        "ramTrimCount": RAM_TRIM_COUNT.load(Ordering::Relaxed),
        "lastRamTrim": last_trim,
        "settings": get_settings(),
        "suspendedBrowsersCount": suspended_pids().lock().ok().map(|v| v.len()).unwrap_or(0)
    })
}

pub fn get_profiles() -> Value {
    let raw = profile::load_profile().get("gameProfiles").cloned();
    let map = match raw {
        Some(Value::Object(m)) => Value::Object(m),
        Some(Value::Array(arr)) => {
            let mut m = serde_json::Map::new();
            for item in arr {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    let st = item.get("settings").cloned().unwrap_or_else(|| item.clone());
                    m.insert(name.to_string(), st);
                }
            }
            Value::Object(m)
        }
        _ => json!({}),
    };
    json!({ "success": true, "profiles": map })
}

pub fn save_profile(name: &str, settings: Value) -> Value {
    let mut map = get_profiles()["profiles"].as_object().cloned().unwrap_or_default();
    map.insert(name.to_string(), settings);
    profile::save_profile_patch(&json!({ "gameProfiles": map }));
    json!({ "success": true, "profiles": map })
}

pub fn apply_game_profile(game: &str, payload: Value) -> Value {
    let mut map = get_profiles()["profiles"].as_object().cloned().unwrap_or_default();
    map.insert(game.to_string(), payload.clone());
    profile::save_profile_patch(&json!({ "gameProfiles": map }));
    json!({ "success": true, "game": game, "profile": payload, "profiles": map })
}

// Réduction réversible de priorité CPU (BelowNormal / Normal) pour les navigateurs (zéro gel d'onglets ni coupure audio/vidéo)
fn set_process_priority_below_normal(pid: u32, below: bool) -> bool {
    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, OpenProcess,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, SetPriorityClass,
        };
        let Ok(handle) = OpenProcess(
            PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid,
        ) else {
            return false;
        };
        let cls = if below {
            BELOW_NORMAL_PRIORITY_CLASS
        } else {
            NORMAL_PRIORITY_CLASS
        };
        let ok = SetPriorityClass(handle, cls).is_ok();
        let _ = CloseHandle(handle);
        ok
    }
}

pub fn suspend_browsers(suspend: bool) -> Value {
    let browser_names = [
        "chrome.exe",
        "msedge.exe",
        "firefox.exe",
        "brave.exe",
        "opera.exe",
        "opera_gx.exe",
        "vivaldi.exe",
    ];
    if suspend {
        let mut sys = System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let mut newly = Vec::new();
        let mut guard = suspended_pids().lock().unwrap_or_else(|e| e.into_inner());
        for (pid, p) in sys.processes() {
            let n = p.name().to_string_lossy().to_lowercase();
            let pid_u = pid.as_u32();
            if browser_names.contains(&n.as_str()) && !guard.contains(&pid_u) {
                if set_process_priority_below_normal(pid_u, true) {
                    guard.push(pid_u);
                    newly.push(pid_u);
                }
            }
        }
        return json!({ "success": true, "suspended": true, "count": newly.len(), "totalSuspended": guard.len() });
    } else {
        let pids: Vec<u32> = {
            let mut guard = suspended_pids().lock().unwrap_or_else(|e| e.into_inner());
            guard.drain(..).collect()
        };
        let mut resumed = 0u32;
        for pid in pids {
            if set_process_priority_below_normal(pid, false) {
                resumed += 1;
            }
        }
        return json!({ "success": true, "suspended": false, "resumed": resumed });
    }
}

fn presentmon_session_name() -> String {
    format!("VanguardFPS_{}", std::process::id())
}

fn presentmon_diag_path() -> PathBuf {
    win_util::app_data_dir().join("presentmon-diag.log")
}

fn reset_presentmon_diag(header_line: &str) {
    let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    let _ = fs::write(presentmon_diag_path(), format!("[{ts}] {header_line}\n"));
}

fn append_presentmon_diag(line: &str) {
    use std::io::Write;
    let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(presentmon_diag_path())
    {
        let _ = writeln!(f, "[{ts}] {line}");
        let _ = f.flush();
    }
}

pub fn stop_presentmon() {
    if let Some(mut child) = presentmon_cell().lock().ok().and_then(|mut g| g.take()) {
        let _ = child.kill();
        let _ = child.wait();
    }
    let exe = win_util::bin_dir().join("PresentMon-x64.exe");
    if exe.exists() {
        let own_sess = presentmon_session_name();
        for sess in [own_sess.as_str(), "VanguardFPS"] {
            let _ = win_util::cmd_hidden(&exe.to_string_lossy())
                .args(["--session_name", sess, "--terminate_existing_session"])
                .output();
        }
    }
    LAST_FPS.store(0, Ordering::Relaxed);
    if let Ok(mut st) = presentmon_state().lock() {
        st.is_capturing = false;
        st.header_parsed = false;
        st.reset_samples();
        st.game_pid = None;
        st.game_process_name = None;
        st.locked_proc = None;
        st.locked_pid = None;
        st.pid_col_idx = None;
        let avail = win_util::bin_dir().join("PresentMon-x64.exe").exists();
        st.status = if avail { "En attente".into() } else { "Indisponible".into() };
        st.status_message = if avail { "En attente de trames 3D…".into() } else { "PresentMon non installé".into() };
    }
}

pub fn is_presentmon_running() -> bool {
    let Ok(mut g) = presentmon_cell().lock() else {
        return false;
    };
    if let Some(ref mut child) = *g {
        match child.try_wait() {
            Ok(None) => return true,
            _ => {
                *g = None;
                return false;
            }
        }
    }
    false
}

pub fn start_presentmon_global_if_idle() {
    if !is_presentmon_running() {
        start_presentmon_for_pid(0);
    }
}

pub fn start_presentmon_for_pid(pid: u32) {
    stop_presentmon();
    let exe = win_util::bin_dir().join("PresentMon-x64.exe");
    if !exe.exists() {
        append_presentmon_diag(&format!("missing bin={}", exe.to_string_lossy()));
        if let Ok(mut st) = presentmon_state().lock() {
            st.status = "Indisponible".into();
            st.status_message = "PresentMon non installé".into();
            st.is_capturing = false;
        }
        return;
    }

    // Capture globale sur session ETW unique par PID avec contournement Intel PresentMon #748 (Windows 11 25H2/26H2) :
    // --no_track_display --no_track_gpu --no_track_input (les 3 ensemble, sinon CommandLine.cpp réactive mTrackDisplay).
    let sess_name = presentmon_session_name();
    let mut cmd = win_util::cmd_hidden(&exe.to_string_lossy());
    for excl in [
        "vanguard-core.exe", "dwm.exe", "PresentMon-x64.exe",
        "explorer.exe", "SearchHost.exe", "ShellExperienceHost.exe", "StartMenuExperienceHost.exe",
        "ApplicationFrameHost.exe", "TextInputHost.exe", "EpicGamesLauncher.exe",
        "EpicWebHelper.exe", "steamwebhelper.exe", "chrome.exe", "msedge.exe",
        "msedgewebview2.exe", "webview2.exe", "firefox.exe", "brave.exe",
        "opera.exe", "opera_gx.exe", "vivaldi.exe", "Discord.exe", "discord_clips.exe",
        "NVIDIA Overlay.exe", "nvcontainer.exe", "RTSS.exe",
        "wallpaper32.exe", "wallpaper64.exe", "obs64.exe", "Code.exe",
    ] {
        cmd.args(["--exclude", excl]);
    }
    let flags_summary = "--v1_metrics --no_track_display --no_track_gpu --no_track_input";
    cmd.args([
        "--session_name",
        &sess_name,
        "--output_stdout",
        "--stop_existing_session",
        "--no_console_stats",
        "--v1_metrics",
        "--no_track_display",
        "--no_track_gpu",
        "--no_track_input",
    ])
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());

    reset_presentmon_diag(&format!(
        "start bin={} admin={} session={} target_pid={} flags={flags_summary}",
        exe.to_string_lossy(),
        win_util::is_admin(),
        sess_name,
        pid
    ));

    if let Ok(mut st) = presentmon_state().lock() {
        st.game_pid = if pid > 0 { Some(pid) } else { None };
        st.game_process_name = current_game_cell().lock().ok().and_then(|g| g.clone());
        st.is_capturing = false;
        st.header_parsed = false;
        st.locked_pid = None;
        st.locked_proc = None;
        st.reset_samples();
        st.status = "En attente".into();
        st.status_message = "En attente de trames 3D…".into();
    }

    match cmd.spawn() {
        Ok(mut ch) => {
            if let Some(stderr) = ch.stderr.take() {
                std::thread::spawn(move || {
                    use std::io::{BufRead, BufReader};
                    let mut logged = 0usize;
                    for line in BufReader::new(stderr).lines().flatten() {
                        if logged < 20 {
                            append_presentmon_diag(&format!("stderr: {}", line.trim()));
                            logged += 1;
                        }
                        let lc = line.to_lowercase();
                        if lc.contains("access denied")
                            || lc.contains("failed to start trace session")
                            || lc.contains("invalid argument")
                            || lc.contains("unrecognized option")
                            || (lc.contains("error") && (lc.contains("privilege") || lc.contains("admin") || lc.contains("0x5")))
                        {
                            let detail = if !win_util::is_admin() {
                                "Exécutez en administrateur pour capturer les FPS".to_string()
                            } else {
                                line.trim().to_string()
                            };
                            if let Ok(mut st) = presentmon_state().lock() {
                                st.status = "Capture refusée".into();
                                st.status_message = detail;
                                st.is_capturing = false;
                                st.reset_samples();
                            }
                            LAST_FPS.store(0, Ordering::Relaxed);
                        }
                    }
                });
            }
            if let Some(stdout) = ch.stdout.take() {
                std::thread::spawn(move || {
                    use std::io::{BufRead, BufReader};
                    let reader = BufReader::new(stdout);
                    let mut header_logged = false;
                    let mut first_sample_logged = false;
                    for line in reader.lines().flatten() {
                        let (parsed_header, accepted_info) = if let Ok(mut st) = presentmon_state().lock() {
                            let was_parsed = st.header_parsed;
                            let accepted = st.process_csv_line(&line, Instant::now());
                            let newly_parsed = !was_parsed && st.header_parsed;
                            let info = if accepted && !first_sample_logged {
                                Some((
                                    st.game_process_name.clone().unwrap_or_else(|| "?".into()),
                                    st.locked_pid.unwrap_or(0),
                                    st.fps.unwrap_or(0),
                                    st.frametime_ms.unwrap_or(0.0),
                                ))
                            } else {
                                None
                            };
                            (newly_parsed, info)
                        } else {
                            (false, None)
                        };
                        if parsed_header && !header_logged {
                            header_logged = true;
                            append_presentmon_diag(&format!("header: {}", line.trim()));
                        }
                        if let Some((proc_name, row_pid, fps, ms)) = accepted_info {
                            first_sample_logged = true;
                            append_presentmon_diag(&format!(
                                "first_sample proc={proc_name} pid={row_pid} fps={fps} ms={ms:.2}"
                            ));
                        }
                    }
                    append_presentmon_diag("stdout_eof");
                });
            }
            if let Ok(mut g) = presentmon_cell().lock() {
                *g = Some(ch);
            }
        }
        Err(e) => {
            append_presentmon_diag(&format!("spawn_error: {e}"));
            if let Ok(mut st) = presentmon_state().lock() {
                st.status = "Capture refusée".into();
                st.status_message = format!("Impossible de lancer PresentMon : {e}");
                st.is_capturing = false;
            }
        }
    }
}

pub fn get_presentmon_metrics_json() -> Value {
    let mut st = presentmon_state().lock().unwrap_or_else(|e| e.into_inner());
    // Effacer des FPS figés si aucune nouvelle trame depuis > 2.5 s
    if let Some(last) = st.last_frame_at {
        if last.elapsed() > Duration::from_millis(2500) {
            st.reset_samples();
            LAST_FPS.store(0, Ordering::Relaxed);
            if st.is_capturing {
                st.status_message = "En attente de trames 3D…".into();
            }
        }
    }
    json!({
        "status": st.status,
        "statusMessage": st.status_message,
        "fps": st.fps,
        "frametimeMs": st.frametime_ms,
        "onePercentLowFps": st.one_percent_low,
        "gameProcessName": st.game_process_name,
        "gamePid": st.game_pid,
        "isCapturing": st.is_capturing,
        "sampleCount": st.history.len()
    })
}

pub fn restore_system_state() -> Value {
    let _ = suspend_browsers(false);
    if !crate::overlay::is_visible() {
        stop_presentmon();
    }
    GAMING_ACTIVE.store(false, Ordering::SeqCst);
    CURRENT_GAME_PID.store(0, Ordering::Relaxed);
    if let Ok(mut g) = current_game_cell().lock() {
        *g = None;
    }
    json!({ "success": true, "restored": true, "gamingActive": false })
}

pub fn toggle_gaming(force: Option<bool>) -> Value {
    let next = force.unwrap_or(!is_game_active());
    let settings = get_settings();
    let mut detected_name: Option<String> = None;
    if next {
        // Détecter immédiatement si un jeu connu tourne déjà pour cibler PresentMon et exclure son PID du trim RAM
        let running = get_running_games()["games"].as_array().cloned().unwrap_or_default();
        if let Some(first) = running.first() {
            let gname = first["name"].as_str().unwrap_or("Jeu").to_string();
            let pid = first["pid"].as_u64().unwrap_or(0) as u32;
            CURRENT_GAME_PID.store(pid, Ordering::Relaxed);
            if let Ok(mut c) = current_game_cell().lock() {
                *c = Some(gname.clone());
            }
            detected_name = Some(gname);
        }
        GAMING_ACTIVE.store(true, Ordering::SeqCst);
        if settings["autoFreeRam"].as_bool().unwrap_or(true) {
            let _ = run_auto_ram_trim();
        }
        if settings["autoSuspendBrowsers"].as_bool().unwrap_or(true) {
            let _ = suspend_browsers(true);
        }
        let game_pid = CURRENT_GAME_PID.load(Ordering::Relaxed);
        if settings["autoHudOnGame"].as_bool().unwrap_or(false) {
            AUTO_HUD_BY_BOOST.store(true, Ordering::SeqCst);
            trigger_overlay(true);
        }
        if game_pid > 0 {
            start_presentmon_for_pid(game_pid);
        } else if settings["autoHudOnGame"].as_bool().unwrap_or(false) || crate::overlay::is_visible() {
            start_presentmon_global_if_idle();
        }
        let msg = match &detected_name {
            Some(g) => format!("Priorité session active pour {g} (navigateurs allégés et mémoire optimisée)."),
            None => "Boost temporaire activé : mémoire optimisée et navigateurs placés en priorité réduite.".to_string(),
        };
        desktop_notifier::notify_dedup(
            "system",
            "success",
            "Boost de session activé",
            &msg,
            "gaming-boost-on",
            Some("gaming"),
        );
    } else {
        if AUTO_HUD_BY_BOOST.swap(false, Ordering::SeqCst) {
            trigger_overlay(false);
        }
        let _ = restore_system_state();
        desktop_notifier::notify_dedup(
            "system",
            "info",
            "Boost de session désactivé",
            "Les réglages système et la priorité de vos navigateurs ont été rétablis.",
            "gaming-boost-off",
            Some("gaming"),
        );
    }
    json!({
        "success": true,
        "active": next,
        "gamingActive": next,
        "currentGame": detected_name
    })
}

pub fn get_presentmon_status() -> Value {
    let p = win_util::bin_dir().join("PresentMon-x64.exe");
    let ok = p.exists();
    let pm = get_presentmon_metrics_json();
    let status = pm["status"].as_str().unwrap_or("Indisponible").to_string();
    json!({
        "success": true,
        "available": ok,
        "isAvailable": ok,
        "installed": ok,
        "status": status,
        "currentStatus": status,
        "statusMessage": pm["statusMessage"],
        "gameProcessName": pm["gameProcessName"],
        "isCapturing": pm["isCapturing"],
        "path": p.to_string_lossy(),
        "fps": pm["fps"]
    })
}

pub fn get_hud_metrics() -> Value {
    let m = telemetry::get_metrics();
    let cpu = m["data"]["cpuPercent"].clone();
    let ram = m["data"]["ramPercent"].clone();
    let gpu = m["data"]["gpuUtilization"].clone();
    let pm = get_presentmon_metrics_json();
    let fps = pm["fps"].clone();
    let active = is_game_active();
    json!({
        "success": true,
        "metrics": pm,
        "cpu": cpu,
        "gpu": gpu,
        "ram": ram,
        "ramPercent": ram,
        "fps": fps,
        "gamingActive": active
    })
}

fn icon_cache_dir() -> PathBuf {
    let d = win_util::app_data_dir().join("icon-cache");
    let _ = fs::create_dir_all(&d);
    d
}

fn extract_icon_data_url(id: &str, exe_path: &str) -> Option<String> {
    if exe_path.is_empty() || !Path::new(exe_path).exists() {
        return None;
    }
    let safe_id: String = id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    let png_path = icon_cache_dir().join(format!("{safe_id}.png"));
    if !png_path.exists() {
        let esc_exe = exe_path.replace('\'', "''");
        let esc_png = png_path.to_string_lossy().replace('\'', "''");
        let ps = format!(
            "Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Icon]::ExtractAssociatedIcon('{esc_exe}'); if($i){{$b=$i.ToBitmap(); $b.Save('{esc_png}', [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose(); $i.Dispose()}}"
        );
        let _ = win_util::run_ps(&ps);
    }
    if let Ok(bytes) = fs::read(&png_path) {
        if !bytes.is_empty() {
            use base64::Engine;
            return Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)));
        }
    }
    None
}

const NON_GAME_STEAM_APPIDS: &[&str] = &[
    "431960",  // Wallpaper Engine
    "993090",  // Lossless Scaling
    "629520",  // Soundpad
    "1905180", // OBS Studio
    "365670",  // Blender
    "431730",  // Aseprite
    "223850",  // 3DMark
    "231350",  // PCMark 8
    "966610",  // FPS Monitor
    "1068820", // OVR Toolkit
    "1009850", // OVR Advanced Settings
    "1829350", // OVR Advanced Settings (alt)
    "1366800", // Crosshair X
    "388080",  // Borderless Gaming
    "367670",  // Controller Companion
    "250820",  // SteamVR
    "400040",  // ShareX
    "227260",  // DisplayFusion
    "382110",  // Virtual Desktop
    "243870",  // Source SDK
    "228980",  // Steamworks Common Redistributables
    "1070560", // Steam Linux Runtime
    "1391110", // Steam Linux Runtime 2
    "1628350", // Steam Linux Runtime 3
    "1325860", // VTube Studio
    "1174370", // LIV
    "449960",  // VoiceMod
    "1162520", // TranslucentTB
];

const NON_GAME_KEYWORDS: &[&str] = &[
    "wallpaper engine",
    "wallpaper_engine",
    "lossless scaling",
    "soundpad",
    "obs studio",
    "blender",
    "aseprite",
    "3dmark",
    "pcmark",
    "fps monitor",
    "ovr toolkit",
    "ovr advanced",
    "crosshair x",
    "borderless gaming",
    "controller companion",
    "steamvr",
    "steamworks",
    "proton",
    "redistributable",
    "directx",
    "vcredist",
    "sharex",
    "displayfusion",
    "virtual desktop",
    "vtube studio",
    "voicemod",
    "translucenttb",
    "lively wallpaper",
    "rainmeter",
    "fancontrol",
    "msi afterburner",
    "rivatuner",
    "dedicated server",
    "mod tools",
    "creation kit",
    "authoring tools",
    "soundtrack",
    "artbook",
    "sdk",
    "devkit",
    "benchmark",
];

const NON_GAME_PROCESS_MARKERS: &[&str] = &[
    "wallpaper32.exe",
    "wallpaper64.exe",
    "ui32.exe",
    "webwallpaper32.exe",
    "losslessscaling.exe",
    "soundpad.exe",
    "obs64.exe",
    "blender.exe",
    "aseprite.exe",
    "crosshairx.exe",
    "vrmonitor.exe",
    "vrserver.exe",
    "vrcompositor.exe",
    "steamwebhelper.exe",
    "epicwebhelper.exe",
    "upc.exe",
    "ubisoftconnect.exe",
    "eadesktop.exe",
    "riotclientservices.exe",
    "battle.net.exe",
    "rockstarservice.exe",
    "socialclubhelper.exe",
    "launcher",
    "helper",
    "crash",
    "unins",
    "setup",
    "updater",
    "easyanticheat",
    "beservice",
    "vgc.exe",
    "vgtray.exe",
    "redist",
];

fn is_non_game_app(app_id: Option<&str>, name: &str, install_dir: &str) -> bool {
    if let Some(id) = app_id {
        if NON_GAME_STEAM_APPIDS.contains(&id.trim()) {
            return true;
        }
    }
    let nl = name.to_lowercase();
    let dl = install_dir.to_lowercase();
    NON_GAME_KEYWORDS.iter().any(|kw| nl.contains(kw) || dl.contains(kw))
}

fn is_non_game_process(proc_name: &str, exe_path: &str) -> bool {
    let pn = proc_name.to_lowercase();
    let ep = exe_path.to_lowercase();
    if NON_GAME_PROCESS_MARKERS.iter().any(|m| pn.contains(m)) {
        return true;
    }
    NON_GAME_KEYWORDS.iter().any(|kw| ep.contains(kw))
}

fn find_steam_local_artwork(steam_root: &Path, appid: &str) -> (Option<String>, Option<String>) {
    use base64::Engine;
    let lc = steam_root.join("appcache").join("librarycache");
    let read_data_url = |cand: &Path| -> Option<String> {
        if !cand.is_file() {
            return None;
        }
        let bytes = fs::read(cand).ok()?;
        if bytes.is_empty() || bytes.len() > 768 * 1024 {
            return None;
        }
        let mime = if cand.extension().and_then(|x| x.to_str()).map(|s| s.eq_ignore_ascii_case("png")).unwrap_or(false) {
            "image/png"
        } else {
            "image/jpeg"
        };
        Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    };

    let mut icon_cands = vec![
        lc.join(format!("{appid}_icon.jpg")),
        lc.join(appid).join("icon.jpg"),
        lc.join(format!("{appid}_header.jpg")),
        lc.join(appid).join("header.jpg"),
    ];
    let sub = lc.join(appid);
    if sub.is_dir() {
        if let Ok(entries) = fs::read_dir(&sub) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_lowercase();
                if name.contains("icon") && (name.ends_with(".jpg") || name.ends_with(".png")) {
                    icon_cands.insert(0, e.path());
                }
            }
        }
    }
    let icon = icon_cands.iter().find_map(|p| read_data_url(p));

    let portrait_cands = [
        lc.join(format!("{appid}_library_600x900.jpg")),
        lc.join(appid).join("library_600x900.jpg"),
        lc.join(format!("{appid}_library_capsule.jpg")),
        lc.join(appid).join("library_capsule.jpg"),
    ];
    let portrait = portrait_cands.iter().find_map(|p| read_data_url(p));
    (icon, portrait)
}

fn find_largest_exe_recursive(dir: &Path, depth: u8, best: &mut Option<(u64, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let name_lc = e.file_name().to_string_lossy().to_lowercase();
        if p.is_file()
            && p.extension().and_then(|x| x.to_str()).map(|s| s.eq_ignore_ascii_case("exe")).unwrap_or(false)
        {
            if is_non_game_process(&name_lc, &p.to_string_lossy()) {
                continue;
            }
            if let Ok(m) = fs::metadata(&p) {
                if best.as_ref().map(|(sz, _)| m.len() > *sz).unwrap_or(true) {
                    *best = Some((m.len(), p));
                }
            }
        } else if p.is_dir() && depth > 0 {
            if matches!(
                name_lc.as_str(),
                "redist" | "_commonredist" | "directx" | "vcredist" | "engine" | "crash" | "support" | "docs" | "data" | "mods" | "saved"
            ) {
                continue;
            }
            find_largest_exe_recursive(&p, depth - 1, best);
        }
    }
}

fn find_largest_exe_in_dir(dir: &Path) -> Option<PathBuf> {
    let mut best: Option<(u64, PathBuf)> = None;
    find_largest_exe_recursive(dir, 2, &mut best);
    best.map(|(_, p)| p)
}

fn scan_steam_games(out: &mut Vec<Value>, seen: &mut HashSet<String>) {
    let mut roots = vec![
        PathBuf::from(r"C:\Program Files (x86)\Steam"),
        PathBuf::from(r"C:\Program Files\Steam"),
    ];
    // Lire aussi le chemin Steam personnalisé depuis le registre HKCU
    {
        use winreg::RegKey;
        use winreg::enums::HKEY_CURRENT_USER;
        if let Ok(k) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Valve\Steam") {
            if let Ok(sp) = k.get_value::<String, _>("SteamPath") {
                let p = PathBuf::from(sp.replace('/', "\\"));
                if !roots.contains(&p) {
                    roots.insert(0, p);
                }
            }
        }
    }
    let mut steam_root: Option<PathBuf> = None;
    let mut libraries = Vec::new();
    for r in roots {
        if r.exists() {
            if steam_root.is_none() {
                steam_root = Some(r.clone());
            }
            libraries.push(r.join("steamapps"));
            let vdf = r.join("steamapps").join("libraryfolders.vdf");
            if let Ok(txt) = fs::read_to_string(&vdf) {
                for line in txt.lines() {
                    if line.contains("\"path\"") {
                        let parts: Vec<&str> = line.split('"').collect();
                        if parts.len() >= 4 {
                            let lp = PathBuf::from(parts[3].replace("\\\\", "\\")).join("steamapps");
                            if lp.exists() && !libraries.contains(&lp) {
                                libraries.push(lp);
                            }
                        }
                    }
                }
            }
        }
    }

    for lib in libraries {
        let Ok(entries) = fs::read_dir(&lib) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with("appmanifest_") || !name.ends_with(".acf") {
                continue;
            }
            let Ok(txt) = fs::read_to_string(e.path()) else { continue };
            let mut appid = String::new();
            let mut title = String::new();
            let mut installdir = String::new();
            for line in txt.lines() {
                let parts: Vec<&str> = line.split('"').collect();
                if parts.len() >= 4 {
                    match parts[1] {
                        "appid" => appid = parts[3].to_string(),
                        "name" => title = parts[3].to_string(),
                        "installdir" => installdir = parts[3].to_string(),
                        _ => {}
                    }
                }
            }
            if !appid.is_empty() && !title.is_empty() {
                let dir = lib.join("common").join(&installdir);
                let dir_str = dir.to_string_lossy().to_string();
                if is_non_game_app(Some(&appid), &title, &dir_str) {
                    continue;
                }
                let id = format!("steam:{appid}");
                if !seen.insert(id.clone()) {
                    continue;
                }
                let exe = find_largest_exe_in_dir(&dir);
                let (local_icon, local_portrait) = steam_root
                    .as_deref()
                    .map(|sr| find_steam_local_artwork(sr, &appid))
                    .unwrap_or((None, None));
                let icon = local_icon.or_else(|| {
                    exe.as_ref()
                        .and_then(|p| extract_icon_data_url(&id, &p.to_string_lossy()))
                });
                let banner = format!("https://cdn.cloudflare.steamstatic.com/steam/apps/{appid}/header.jpg");
                let portrait = local_portrait.unwrap_or_else(|| {
                    format!("https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/{appid}/library_600x900_2x.jpg")
                });
                out.push(json!({
                    "id": id,
                    "name": title,
                    "launcher": "Steam",
                    "appId": appid,
                    "installDir": dir_str,
                    "exePath": exe.map(|p| p.to_string_lossy().to_string()),
                    "launchUrl": format!("steam://rungameid/{appid}"),
                    "uninstallUrl": format!("steam://uninstall/{appid}"),
                    "bannerUrl": banner,
                    "portraitBannerUrl": portrait,
                    "iconUrl": icon
                }));
            }
        }
    }
}

fn scan_epic_games(out: &mut Vec<Value>, seen: &mut HashSet<String>) {
    let manifest_dir = PathBuf::from(r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests");
    if let Ok(entries) = fs::read_dir(&manifest_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("item") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&p) else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
            let title = v.get("DisplayName").and_then(|x| x.as_str()).unwrap_or("");
            let app_name = v.get("AppName").and_then(|x| x.as_str()).unwrap_or("");
            let loc = v.get("InstallLocation").and_then(|x| x.as_str()).unwrap_or("");
            let exe = v.get("LaunchExecutable").and_then(|x| x.as_str()).unwrap_or("");
            if !title.is_empty() && !app_name.is_empty() {
                if is_non_game_app(Some(app_name), title, loc) {
                    continue;
                }
                let id = format!("epic:{app_name}");
                if !seen.insert(id.clone()) {
                    continue;
                }
                let exe_path = if !loc.is_empty() && !exe.is_empty() {
                    Path::new(loc).join(exe).to_string_lossy().to_string()
                } else {
                    String::new()
                };
                let icon = extract_icon_data_url(&id, &exe_path);
                out.push(json!({
                    "id": id,
                    "name": title,
                    "launcher": "Epic Games",
                    "appId": app_name,
                    "installDir": loc,
                    "exePath": exe_path,
                    "launchUrl": format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true"),
                    "iconUrl": icon
                }));
            }
        }
    }
    let dat = PathBuf::from(r"C:\ProgramData\Epic\UnrealEngineLauncher\LauncherInstalled.dat");
    if let Ok(raw) = fs::read_to_string(&dat) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(arr) = v.get("InstallationList").and_then(|x| x.as_array()) {
                for item in arr {
                    let app_name = item.get("AppName").and_then(|x| x.as_str()).unwrap_or("");
                    let loc = item.get("InstallLocation").and_then(|x| x.as_str()).unwrap_or("");
                    if app_name.is_empty() || loc.is_empty() {
                        continue;
                    }
                    let id = format!("epic:{app_name}");
                    if !seen.insert(id.clone()) {
                        continue;
                    }
                    let display = if app_name.eq_ignore_ascii_case("Fortnite") {
                        "Fortnite".to_string()
                    } else {
                        Path::new(loc)
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_else(|| app_name.to_string())
                    };
                    if is_non_game_app(Some(app_name), &display, loc) {
                        continue;
                    }
                    out.push(json!({
                        "id": id,
                        "name": display,
                        "launcher": "Epic Games",
                        "appId": app_name,
                        "installDir": loc,
                        "launchUrl": format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true"),
                        "iconUrl": Value::Null
                    }));
                }
            }
        }
    }
}

fn scan_registry_launchers(out: &mut Vec<Value>, seen: &mut HashSet<String>) {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    // Ubisoft Connect
    if let Ok(ub) = hklm.open_subkey(r"SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs") {
        for gid in ub.enum_keys().flatten() {
            if let Ok(sub) = ub.open_subkey(&gid) {
                let dir: String = sub.get_value("InstallDir").unwrap_or_default();
                let id = format!("ubisoft:{gid}");
                if !dir.is_empty() && Path::new(&dir).exists() && seen.insert(id.clone()) {
                    let title = Path::new(&dir)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| format!("Ubisoft Game {gid}"));
                    out.push(json!({
                        "id": id,
                        "name": title,
                        "launcher": "Ubisoft",
                        "appId": gid,
                        "installDir": dir,
                        "launchUrl": format!("uplay://launch/{gid}/0"),
                        "iconUrl": Value::Null
                    }));
                }
            }
        }
    }
    // GOG
    if let Ok(gog) = hklm.open_subkey(r"SOFTWARE\WOW6432Node\GOG.com\Games") {
        for gid in gog.enum_keys().flatten() {
            if let Ok(sub) = gog.open_subkey(&gid) {
                let title: String = sub.get_value("gameName").unwrap_or_default();
                let dir: String = sub.get_value("path").unwrap_or_default();
                let exe: String = sub.get_value("exe").unwrap_or_default();
                let id = format!("gog:{gid}");
                if !title.is_empty() && seen.insert(id.clone()) {
                    let icon = extract_icon_data_url(&id, &exe);
                    out.push(json!({
                        "id": id,
                        "name": title,
                        "launcher": "GOG",
                        "appId": gid,
                        "installDir": dir,
                        "exePath": exe,
                        "iconUrl": icon
                    }));
                }
            }
        }
    }
    // EA App / Riot / Battle.net / Rockstar / Minecraft / Roblox via Uninstall registry
    for root_path in [
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    ] {
        let Ok(un) = hklm.open_subkey(root_path) else { continue };
        for sub_name in un.enum_keys().flatten() {
            let Ok(sub) = un.open_subkey(&sub_name) else { continue };
            let name: String = sub.get_value("DisplayName").unwrap_or_default();
            let pub_: String = sub.get_value("Publisher").unwrap_or_default();
            let loc: String = sub.get_value("InstallLocation").unwrap_or_default();
            let uninst: String = sub.get_value("UninstallString").unwrap_or_default();
            let nl = name.to_lowercase();
            let pl = pub_.to_lowercase();
            let launcher = if pl.contains("electronic arts") || nl.contains("ea sports") {
                Some("EA App")
            } else if pl.contains("riot games") || nl == "valorant" || nl.contains("league of legends") {
                Some("Riot Games")
            } else if pl.contains("blizzard") {
                Some("Battle.net")
            } else if pl.contains("rockstar") {
                Some("Rockstar")
            } else if nl.contains("minecraft launcher") {
                Some("Minecraft")
            } else if nl.contains("roblox player") {
                Some("Roblox")
            } else {
                None
            };
            if let Some(l) = launcher {
                if is_non_game_app(None, &name, &loc) {
                    continue;
                }
                let id = format!("{}:{nl}", l.to_lowercase());
                if seen.insert(id.clone()) {
                    let icon = if !loc.is_empty() {
                        find_largest_exe_in_dir(Path::new(&loc))
                            .and_then(|exe| extract_icon_data_url(&id, &exe.to_string_lossy()))
                    } else {
                        None
                    };
                    out.push(json!({
                        "id": id,
                        "name": name,
                        "launcher": l,
                        "installDir": loc,
                        "uninstallString": uninst,
                        "iconUrl": icon
                    }));
                }
            }
        }
    }
}

fn scan_xbox_games(out: &mut Vec<Value>, seen: &mut HashSet<String>) {
    for drive in ["C", "D", "E", "F"] {
        let root = PathBuf::from(format!(r"{drive}:\XboxGames"));
        if !root.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root) else { continue };
        for e in entries.flatten() {
            let dir = e.path();
            if !dir.is_dir() {
                continue;
            }
            let title = e.file_name().to_string_lossy().to_string();
            let dir_str = dir.to_string_lossy().to_string();
            if is_non_game_app(None, &title, &dir_str) {
                continue;
            }
            let id = format!("xbox:{}", title.to_lowercase());
            if !seen.insert(id.clone()) {
                continue;
            }
            let content_dir = dir.join("Content");
            let search_dir = if content_dir.is_dir() { content_dir } else { dir.clone() };
            let exe = find_largest_exe_in_dir(&search_dir);
            let icon = exe.as_ref().and_then(|p| extract_icon_data_url(&id, &p.to_string_lossy()));
            out.push(json!({
                "id": id,
                "name": title,
                "launcher": "Xbox",
                "installDir": dir_str,
                "exePath": exe.map(|p| p.to_string_lossy().to_string()),
                "iconUrl": icon
            }));
        }
    }
}

pub fn scan_installed_games() -> Value {
    let mut games = Vec::new();
    let mut seen = HashSet::new();
    scan_steam_games(&mut games, &mut seen);
    scan_epic_games(&mut games, &mut seen);
    scan_registry_launchers(&mut games, &mut seen);
    scan_xbox_games(&mut games, &mut seen);

    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    let roblox = local.join("Roblox").join("Versions");
    if roblox.exists() && seen.insert("standalone:roblox".into()) {
        games.push(json!({
            "id": "standalone:roblox",
            "name": "Roblox",
            "launcher": "PC",
            "installDir": roblox.to_string_lossy().to_string(),
            "launchUrl": "roblox-player:",
            "iconUrl": Value::Null
        }));
    }

    for g in &mut games {
        if let Some(o) = g.as_object_mut() {
            let name = o.get("name").and_then(|v| v.as_str()).unwrap_or("G");
            let initial = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "G".into());
            o.entry("initial").or_insert_with(|| json!(initial));
            if let Some(dir) = o.get("installDir").cloned() {
                o.entry("path").or_insert(dir);
            }
            if let Some(exe) = o.get("exePath").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if let Some(fname) = Path::new(exe).file_name().map(|n| n.to_string_lossy().to_string()) {
                    o.entry("exeName").or_insert_with(|| json!(fname));
                }
            }
            if o.get("bannerUrl").map(|v| v.is_null()).unwrap_or(true) {
                if let Some(icon) = o.get("iconUrl").cloned().filter(|v| !v.is_null()) {
                    o.insert("bannerUrl".into(), icon);
                }
            }
        }
    }

    games.sort_by(|a, b| {
        a["name"].as_str().unwrap_or("").to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });

    if let Ok(mut c) = games_cache().lock() {
        *c = Some(games.clone());
    }
    json!({ "success": true, "games": games, "count": games.len() })
}

pub fn get_running_games() -> Value {
    let games = games_cache()
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(|| scan_installed_games()["games"].as_array().cloned().unwrap_or_default());

    let mut sys = proc_sys().lock().unwrap_or_else(|e| e.into_inner());
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);

    let mut matched = Vec::new();
    for (pid, p) in sys.processes() {
        let p_name = p.name().to_string_lossy().to_lowercase();
        let Some(p_exe) = p.exe().map(|e| e.to_string_lossy().to_lowercase()) else {
            continue;
        };
        if is_non_game_process(&p_name, &p_exe) {
            continue;
        }
        for g in &games {
            let dir = g["installDir"].as_str().unwrap_or("").to_lowercase();
            let gname = g["name"].as_str().unwrap_or("");
            if is_non_game_app(g["appId"].as_str(), gname, &dir) {
                continue;
            }
            let exe = g["exePath"].as_str().unwrap_or("").to_lowercase();
            let hit = (!exe.is_empty() && p_exe == exe)
                || (dir.len() >= 8 && p_exe.starts_with(&dir));
            if hit {
                let mut item = g.clone();
                if let Some(o) = item.as_object_mut() {
                    o.insert("pid".into(), json!(pid.as_u32()));
                    o.insert("gameName".into(), json!(gname));
                }
                matched.push(item);
                break;
            }
        }
    }
    json!({ "success": true, "games": matched, "running": matched, "runningGames": matched })
}

/// Surveillance périodique anti-rebond (appelée par le thread de fond dans `main.rs`).
pub fn poll_game_watcher<F: Fn(&str, Value)>(emit: &F) -> Option<bool> {
    if !get_settings()["autoDetect"].as_bool().unwrap_or(true) {
        return None;
    }
    let running = get_running_games()["games"].as_array().cloned().unwrap_or_default();
    emit("gaming:running-games-changed", json!({ "runningGames": running, "games": running }));
    let was_active = is_game_active();

    if let Some(first) = running.first() {
        MISS_STREAK.store(0, Ordering::SeqCst);
        if !was_active {
            let gname = first["name"].as_str().unwrap_or("Jeu").to_string();
            let pid = first["pid"].as_u64().unwrap_or(0) as u32;
            GAMING_ACTIVE.store(true, Ordering::SeqCst);
            CURRENT_GAME_PID.store(pid, Ordering::Relaxed);
            if let Ok(mut c) = current_game_cell().lock() {
                *c = Some(gname.clone());
            }
            if get_settings()["autoFreeRam"].as_bool().unwrap_or(true) {
                let _ = run_auto_ram_trim();
            }
            if get_settings()["autoSuspendBrowsers"].as_bool().unwrap_or(true) {
                let _ = suspend_browsers(true);
            }
            if pid > 0 {
                start_presentmon_for_pid(pid);
            }
            desktop_notifier::notify_dedup(
                "system",
                "success",
                &format!("Boost auto activé — {gname}"),
                "Mémoire optimisée et surveillance FPS démarrée pour votre session.",
                &format!("game-start:{gname}"),
                Some("gaming"),
            );
            emit("gaming:game-started", json!({ "gameName": gname, "pid": pid }));
            emit("gaming-event", json!({ "type": "mode-changed", "state": "active", "active": true, "game": gname }));
            emit("gaming-event", json!({ "type": "presentmon-status", "isAvailable": win_util::bin_dir().join("PresentMon-x64.exe").exists(), "status": "Capture en cours", "gameProcessName": gname }));
            return Some(true);
        }
    } else if was_active {
        let misses = MISS_STREAK.fetch_add(1, Ordering::SeqCst) + 1;
        if misses >= 2 {
            MISS_STREAK.store(0, Ordering::SeqCst);
            let prev_name = current_game_cell()
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| "Jeu".into());
            let _ = restore_system_state();
            desktop_notifier::notify_dedup(
                "system",
                "info",
                &format!("Session terminée — {prev_name}"),
                "Boost automatique désactivé et état système restauré.",
                &format!("game-stop:{prev_name}"),
                Some("gaming"),
            );
            emit("gaming:game-stopped", json!({}));
            emit("gaming-event", json!({ "type": "mode-changed", "state": "finished", "active": false, "game": Value::Null }));
            return Some(false);
        }
    }
    None
}

pub fn launch_game(game: &Value) -> Value {
    if let Some(url) = game.get("launchUrl").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        let _ = win_util::cmd_hidden("rundll32.exe").args(["url.dll,FileProtocolHandler", url]).spawn();
        return json!({ "success": true });
    }
    if let Some(exe) = game.get("exePath").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        if Path::new(exe).exists() {
            let _ = win_util::cmd_hidden(exe).spawn();
            return json!({ "success": true });
        }
    }
    json!({ "success": false, "error": "Impossible de lancer ce jeu." })
}

pub fn stop_game(game: &Value) -> Value {
    let target_pid = game.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let target_exe = game.get("exeName").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let dir = game.get("installDir").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    let gname = game.get("gameName").or_else(|| game.get("name")).and_then(|v| v.as_str()).unwrap_or("").to_lowercase();

    let mut sys = proc_sys().lock().unwrap_or_else(|e| e.into_inner());
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut stopped = 0u32;

    if let Some(pid) = target_pid {
        if let Some(p) = sys.process(sysinfo::Pid::from_u32(pid)) {
            if p.kill() {
                stopped += 1;
            }
        }
    }
    if stopped == 0 {
        for p in sys.processes().values() {
            let p_name = p.name().to_string_lossy().to_lowercase();
            let p_exe = p.exe().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            let hit = (dir.len() >= 8 && p_exe.starts_with(&dir))
                || (!target_exe.is_empty() && p_name == target_exe)
                || (gname.len() >= 4 && p_name.contains(&gname.replace(' ', "")));
            if hit && !is_non_game_process(&p_name, &p_exe) && p.kill() {
                stopped += 1;
            }
        }
    }
    if stopped > 0 {
        json!({ "success": true, "stopped": stopped })
    } else {
        json!({ "success": false, "stopped": 0, "error": "Aucun processus de jeu correspondant trouvé." })
    }
}

pub fn uninstall_game(game: &Value) -> Value {
    if let Some(url) = game.get("uninstallUrl").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        let _ = win_util::cmd_hidden("rundll32.exe").args(["url.dll,FileProtocolHandler", url]).spawn();
        return json!({ "success": true, "method": "launcher_uri" });
    }
    if let Some(cmd) = game.get("uninstallString").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        let _ = win_util::cmd_hidden("cmd.exe").args(["/C", cmd]).spawn();
        return json!({ "success": true, "method": "uninstall_string" });
    }
    let _ = win_util::cmd_hidden("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", "ms-settings:appsfeatures"])
        .spawn();
    json!({ "success": true, "method": "windows_settings" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_non_games_like_wallpaper_engine() {
        assert!(is_non_game_app(Some("431960"), "Wallpaper Engine", r"D:\SteamLibrary\steamapps\common\wallpaper_engine"));
        assert!(is_non_game_app(None, "Wallpaper Engine", ""));
        assert!(is_non_game_app(Some("993090"), "Lossless Scaling", ""));
        assert!(is_non_game_app(Some("629520"), "Soundpad", ""));
        assert!(is_non_game_app(Some("1905180"), "OBS Studio", ""));
        assert!(is_non_game_app(Some("250820"), "SteamVR", ""));
        assert!(is_non_game_process("wallpaper64.exe", r"D:\SteamLibrary\steamapps\common\wallpaper_engine\wallpaper64.exe"));
        assert!(is_non_game_process("wallpaper32.exe", r"C:\Steam\wallpaper32.exe"));
        assert!(is_non_game_process("obs64.exe", r"C:\Program Files\obs-studio\bin\64bit\obs64.exe"));

        assert!(!is_non_game_app(Some("1091500"), "Cyberpunk 2077", r"D:\SteamLibrary\steamapps\common\Cyberpunk 2077"));
        assert!(!is_non_game_app(Some("Fortnite"), "Fortnite", r"C:\Program Files\Epic Games\Fortnite"));
        assert!(!is_non_game_app(Some("1245620"), "ELDEN RING", r"D:\SteamLibrary\steamapps\common\ELDEN RING"));
        assert!(!is_non_game_process("Cyberpunk2077.exe", r"D:\SteamLibrary\steamapps\common\Cyberpunk 2077\bin\x64\Cyberpunk2077.exe"));
    }

    #[test]
    fn presentmon_parses_v1_and_v2_headers_and_filters_system() {
        let now = Instant::now();
        let mut st = PresentMonState::default();
        assert!(!st.process_csv_line("Application,ProcessID,SwapChainAddress,Runtime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,MsBetweenPresents", now));
        assert!(st.header_parsed);
        assert!(!st.process_csv_line("dwm.exe,100,0,DXGI,0,0,0,Hardware,16.6", now));
        assert!(!st.process_csv_line("chrome.exe,200,0,DXGI,0,0,0,Hardware,16.6", now));
        assert_eq!(st.fps, None);
        for i in 0..35u64 {
            let t = now + Duration::from_millis(i * 16);
            assert!(st.process_csv_line("Cyberpunk2077.exe,4242,0,DXGI,0,0,0,Hardware,16.67", t));
        }
        assert_eq!(st.fps, Some(60));
        assert_eq!(st.one_percent_low, Some(60));
        assert_eq!(st.game_process_name.as_deref(), Some("Cyberpunk2077.exe"));

        let mut st2 = PresentMonState::default();
        assert!(!st2.process_csv_line_with_fg("Application,ProcessID,FrameTime,GPUBusy", now, Some(5555)));
        assert!(st2.process_csv_line_with_fg("FortniteClient-Win64-Shipping.exe,5555,33.33,12.0", now, Some(5555)));
        assert_eq!(st2.fps, Some(30));
    }

    #[test]
    fn presentmon_accepts_unknown_process_matching_foreground_pid() {
        let now = Instant::now();
        let mut st = PresentMonState::default();
        assert!(!st.process_csv_line_with_fg("Application,ProcessID,SwapChainAddress,MsBetweenPresents", now, Some(4242)));
        assert!(!st.process_csv_line_with_fg("dwm.exe,100,0,16.6", now, Some(4242)));
        assert!(!st.process_csv_line_with_fg("chrome.exe,200,0,16.6", now, Some(4242)));
        for i in 0..10u64 {
            let t = now + Duration::from_millis(i * 8);
            assert!(st.process_csv_line_with_fg("<unknown>,4242,0,8.33", t, Some(4242)));
        }
        assert_eq!(st.fps, Some(120));
        assert_eq!(st.locked_pid, Some(4242));
    }

    #[test]
    fn presentmon_v261_no_track_header_bom_quotes_high_fps_and_exclusions() {
        let now = Instant::now();
        let mut st = PresentMonState::default();
        // En-tête PresentMon 2.6.1 avec --v1_metrics --no_track_display --no_track_gpu --no_track_input (sans AllowsTearing/PresentMode/msUntilDisplayed)
        let hdr = "\u{feff}\"Application\",\"ProcessID\",\"SwapChainAddress\",\"Runtime\",\"SyncInterval\",\"PresentFlags\",\"Dropped\",\"TimeInSeconds\",\"msInPresentAPI\",\"MsBetweenPresents\"";
        assert!(!st.process_csv_line_with_fg(hdr, now, Some(7777)));
        assert!(st.header_parsed);
        assert!(!st.process_csv_line_with_fg("msedgewebview2.exe,111,0,DXGI,0,0,0,1.0,0.1,16.6", now, Some(7777)));
        assert!(!st.process_csv_line_with_fg("wallpaper64.exe,222,0,DXGI,0,0,0,1.0,0.1,16.6", now, Some(7777)));
        assert!(!st.process_csv_line_with_fg("discord_clips.exe,333,0,DXGI,0,0,0,1.0,0.1,16.6", now, Some(7777)));
        assert_eq!(st.fps, None);
        // Menu haut FPS (>2000 FPS, 0.25 ms)
        assert!(st.process_csv_line_with_fg("\"HTGame.exe\",\"7777\",0,DXGI,0,0,0,1.0,0.05,0.25", now, Some(7777)));
        assert_eq!(st.fps, Some(4000));
        assert_eq!(st.game_process_name.as_deref(), Some("HTGame.exe"));
    }
}
