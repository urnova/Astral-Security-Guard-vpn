#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod astral_auth;
mod daily_brief;
mod desktop_notifier;
mod download_scanner;
mod fps_engine;
mod gaming;
mod ipc;
mod maintenance;
mod network;
mod overlay;
mod profile;
mod rollback;
mod security;
mod telemetry;
mod tray;
mod updater;
mod vault;
mod vpn;
mod win_util;
mod yara;

use include_dir::{Dir, include_dir};
use serde_json::{Value, json};
use std::sync::Arc;
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Window, WindowBuilder};
use wry::{WebContext, WebView, WebViewBuilder};

static DIST_DIR: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../dist");

const AUMID: &str = "Astral.VanguardCore.App";

#[derive(Debug)]
enum AppEvent {
    Ipc(String),
    OverlayIpc(String),
    Eval(String),
    EvalOverlay(String),
    OverlaySetVisible(bool),
    OverlaySetClickThrough(bool),
    DesktopNotifPump,
    DesktopNotifClose {
        opened: bool,
        tab: Option<String>,
        seq: u64,
    },
    DesktopNotifAfterHide,
    ShowMain,
    Quit,
}

fn ensure_single_instance(wait_for_takeover: bool) -> bool {
    unsafe {
        use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError};
        use windows::Win32::System::Threading::CreateMutexW;
        use windows_core::HSTRING;
        let name = HSTRING::from("Local\\AstralVanguardCoreSingleInstance");
        let max_attempts = if wait_for_takeover { 28 } else { 1 };
        for i in 0..max_attempts {
            let h = CreateMutexW(None, false, &name);
            let exists = GetLastError() == ERROR_ALREADY_EXISTS;
            if !exists {
                // Conserver volontairement le handle ouvert pour la durée du processus
                std::mem::forget(h);
                return true;
            }
            if let Ok(handle) = h {
                let _ = CloseHandle(handle);
            }
            if i + 1 < max_attempts {
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
        }
        false
    }
}

fn serve_embedded(path_raw: &str) -> wry::http::Response<std::borrow::Cow<'static, [u8]>> {
    let trimmed = path_raw.trim_start_matches('/').split('?').next().unwrap_or("");
    let lookup = if trimmed.is_empty() { "index.html" } else { trimmed };
    let file = DIST_DIR
        .get_file(lookup)
        .or_else(|| DIST_DIR.get_file("index.html"));
    match file {
        Some(f) => {
            let mime = mime_guess::from_path(f.path())
                .first_or_octet_stream()
                .to_string();
            wry::http::Response::builder()
                .header("Content-Type", mime)
                .status(200)
                .body(std::borrow::Cow::Borrowed(f.contents()))
                .unwrap()
        }
        None => wry::http::Response::builder()
            .header("Content-Type", "text/plain")
            .status(404)
            .body(std::borrow::Cow::Borrowed(&b"Not found"[..]))
            .unwrap(),
    }
}

fn main() {
    win_util::set_process_aumid(AUMID);

    // Hook de panic / crash report automatique (auto-censuré, désactivable dans Paramètres)
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if profile::get_bool("crashReportingEnabled", true) {
            let raw_msg = info.to_string();
            let clean = desktop_notifier::sanitize_text(&raw_msg);
            let body = json!({
                "kind": "error",
                "level": "fatal",
                "errorType": "RustPanic",
                "message": clean,
                "appVersion": env!("CARGO_PKG_VERSION"),
                "platform": "windows-rust"
            });
            let _ = win_util::http_agent(5)
                .post("https://vanguardcore.astraltechnologie.fr/api/telemetry")
                .header("Content-Type", "application/json")
                .send_json(&body);
        }
        prev_hook(info);
    }));

    let args: Vec<String> = std::env::args().collect();
    let elevated_takeover = args.iter().any(|a| a == "--elevated-takeover");

    // 0. Migration transparente des données héritées Electron (idempotente, zéro écrasement)
    profile::migrate_legacy_data_once();

    // Nettoyage sécurité au démarrage (règles KillSwitch orphelines, identifiants VPN temp, aperçus Vault déchiffrés)
    vpn::clear_killswitch_rules();
    vpn::cleanup_stale_auth_tmp();
    vault::cleanup_preview_temp();

    // 1. Auto-updater Astral : nettoyage cache + lancement silencieux uniquement si MAJ auto activée
    let udir = updater::updates_dir(&win_util::app_data_dir());
    let cur_ver = env!("CARGO_PKG_VERSION");
    updater::cleanup_old_installers(&udir, cur_ver);
    let ch = if profile::get_bool("previewChannel", false) && astral_auth::has_valid_session() {
        "beta"
    } else {
        "stable"
    };
    if profile::get_bool("autoUpdateEnabled", true) {
        if let Some((_new_ver, installer)) = updater::find_cached_newer_installer(&udir, cur_ver, ch) {
            if updater::launch_update_installer(&installer).is_ok() {
                return;
            }
        }
    }

    if !ensure_single_instance(elevated_takeover) {
        return;
    }

    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let start_hidden = args.iter().any(|a| a == "--hidden" || a == "--minimized" || a == "--background");
    let window = WindowBuilder::new()
        .with_title("Vanguard Core")
        .with_decorations(false)
        .with_visible(!start_hidden)
        .with_inner_size(LogicalSize::new(1280.0, 800.0))
        .with_min_inner_size(LogicalSize::new(1060.0, 680.0))
        .build(&event_loop)
        .expect("Failed to create Vanguard Core window");

    #[cfg(target_os = "windows")]
    {
        use tao::platform::windows::WindowExtWindows;
        let hwnd_raw = window.hwnd() as *mut std::ffi::c_void;
        win_util::apply_dwm_style(hwnd_raw);
        let hicon_sm = tray::load_app_icon_small();
        let hicon_lg = tray::load_app_icon_large();
        unsafe {
            use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{ICON_BIG, ICON_SMALL, SendMessageW, WM_SETICON};
            let hwnd = HWND(hwnd_raw);
            if !hicon_sm.is_invalid() {
                let _ = SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_SMALL as usize)), Some(LPARAM(hicon_sm.0 as isize)));
            }
            if !hicon_lg.is_invalid() {
                let _ = SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG as usize)), Some(LPARAM(hicon_lg.0 as isize)));
            }
        }
    }

    let webview_dir = win_util::install_dir().join("WebView2");
    let _ = std::fs::create_dir_all(&webview_dir);
    let mut web_context = WebContext::new(Some(webview_dir));

    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_custom_protocol("vanguard".into(), move |_id, req| {
            let p = req.uri().path().to_string();
            serve_embedded(&p)
        })
        .with_url("http://vanguard.localhost/index.html")
        .with_background_color((19, 21, 24, 255))
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(AppEvent::Ipc(req.body().to_string()));
        })
        .build(&window)
        .expect("Failed to create WebView2");

    // Emetteur d'événements thread-safe vers le WebView principal
    let emit_proxy = proxy.clone();
    let emitter: Arc<dyn Fn(&str, Value) + Send + Sync> = Arc::new(move |channel: &str, payload: Value| {
        let ch_js = serde_json::to_string(channel).unwrap_or_else(|_| "\"\"".into());
        let data_js = serde_json::to_string(&payload).unwrap_or_else(|_| "null".into());
        let _ = emit_proxy.send_event(AppEvent::Eval(format!(
            "window.__vgEmit && window.__vgEmit({ch_js}, {data_js});"
        )));
    });

    // Brancher les notifications de bureau flottantes Vanguard (bas-droite, thème actif, zéro vol de focus)
    {
        let p_notif = proxy.clone();
        desktop_notifier::init_trigger(move || {
            let _ = p_notif.send_event(AppEvent::DesktopNotifPump);
        });
        let em_hist = emitter.clone();
        desktop_notifier::init_history_emitter(move |arr| {
            em_hist("notifications:updated", arr);
        });
        let p_ov_g = proxy.clone();
        gaming::init_overlay_trigger(move |show| {
            let _ = p_ov_g.send_event(AppEvent::OverlaySetVisible(show));
        });
    }

    // Préchauffe matériel & surveillance GPU temps réel
    telemetry::start_gpu_monitor();

    // Si lancé en admin, ajouter l'utilisateur au groupe Performance Log Users (SID S-1-5-32-559) pour PresentMon
    if win_util::is_admin() {
        std::thread::spawn(|| {
            win_util::ensure_perf_log_users_group();
        });
    }

    // Émettre le statut administrateur réel dès le démarrage
    {
        let adm = win_util::is_admin();
        let pers = win_util::is_admin_persistent();
        emitter("admin:status", json!({ "isAdmin": adm, "elevated": adm, "persistent": pers, "isPersistent": pers }));
    }

    // Raccourci global Windows Ctrl+Maj+O pour afficher / masquer l'Overlay HUD
    #[cfg(target_os = "windows")]
    {
        let p_hk = proxy.clone();
        std::thread::spawn(move || unsafe {
            use windows::Win32::UI::Input::KeyboardAndMouse::{
                MOD_CONTROL, MOD_SHIFT, RegisterHotKey, UnregisterHotKey,
            };
            use windows::Win32::UI::WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY};
            if RegisterHotKey(None, 1, MOD_CONTROL | MOD_SHIFT, 0x4F).is_ok() {
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    if msg.message == WM_HOTKEY && msg.wParam.0 == 1 {
                        let next = !overlay::is_visible();
                        let _ = p_hk.send_event(AppEvent::OverlaySetVisible(next));
                    }
                }
                let _ = UnregisterHotKey(None, 1);
            }
        });
    }

    // Sentinelle téléchargements temps réel reliée directement au WebView
    let _ = download_scanner::start_watcher_with_emit(emitter.clone());

    // Icône System Tray Windows native (Shell_NotifyIconW)
    {
        let p_tray = proxy.clone();
        let em_tray = emitter.clone();
        tray::spawn_tray(move |action| match action {
            tray::TrayAction::Show => { let _ = p_tray.send_event(AppEvent::ShowMain); }
            tray::TrayAction::Navigate(tab) => {
                let _ = p_tray.send_event(AppEvent::ShowMain);
                em_tray("navigation:go-to", json!(tab));
            }
            tray::TrayAction::QuickScan => {
                let _ = p_tray.send_event(AppEvent::ShowMain);
                em_tray("action:trigger-scan", json!("quick"));
            }
            tray::TrayAction::ToggleGaming => {
                em_tray("gaming:toggle-manual", json!({}));
            }
            tray::TrayAction::CheckUpdate => {
                let _ = p_tray.send_event(AppEvent::ShowMain);
                let em2 = em_tray.clone();
                std::thread::spawn(move || {
                    let _ = ipc::dispatch("updater:check", &[], em2.as_ref());
                });
            }
            tray::TrayAction::Quit => {
                let _ = p_tray.send_event(AppEvent::Quit);
            }
        });
    }

    // Thread de télémétrie périodique (1s si Overlay visible, 2s sinon) + FPS PresentMon temps réel
    {
        let em = emitter.clone();
        let p_ov = proxy.clone();
        std::thread::spawn(move || {
            let mut tick = 0u64;
            loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                tick = tick.wrapping_add(1);
                let ov_vis = overlay::is_visible();
                if tick % 2 == 0 || ov_vis {
                    let m = telemetry::get_metrics();
                    if tick % 2 == 0 {
                        em("perf:metrics-update", m["data"].clone());
                    }
                    if ov_vis {
                        let d = &m["data"];
                        let ov_metrics = json!({
                            "cpu": d["cpuPercent"],
                            "gpu": d["gpuUtilization"],
                            "ramPercent": d["ramPercent"]
                        });
                        let ov_js = serde_json::to_string(&ov_metrics).unwrap_or_else(|_| "null".into());
                        let _ = p_ov.send_event(AppEvent::EvalOverlay(format!(
                            "window.__vgEmit && window.__vgEmit('overlay:metrics', {ov_js});"
                        )));
                        let pm = gaming::get_presentmon_metrics_json();
                        let pm_js = serde_json::to_string(&pm).unwrap_or_else(|_| "null".into());
                        let _ = p_ov.send_event(AppEvent::EvalOverlay(format!(
                            "window.__vgEmit && window.__vgEmit('overlay-presentmon', {pm_js});"
                        )));
                    }
                }
                // Auto-verrouillage du coffre-fort sur inactivité
                if tick % 2 == 0 && vault::check_autolock() {
                    em("vault:status-changed", vault::get_status());
                    desktop_notifier::notify(
                        "vault",
                        "info",
                        "Coffre Vanguard verrouillé",
                        "Verrouillage automatique après inactivité.",
                        Some("vault"),
                    );
                }
            }
        });
    }

    // Thread de surveillance jeux (4s) + Overlay auto + RAM auto + pause/reprise auto-updater 45s après fermeture
    {
        let em = emitter.clone();
        let p_game = proxy.clone();
        std::thread::spawn(move || {
            let mut post_game_resume_at: Option<i64> = None;
            let mut auto_hud_opened = false;
            let mut last_ram_clean_at = chrono::Utc::now().timestamp();
            loop {
                std::thread::sleep(std::time::Duration::from_secs(4));
                if let Some(started) = gaming::poll_game_watcher(&|ch, v| em(ch, v)) {
                    let gset = gaming::get_settings();
                    if started {
                        post_game_resume_at = None;
                        last_ram_clean_at = chrono::Utc::now().timestamp();
                        if gset["autoHudOnGame"].as_bool().unwrap_or(false) && !overlay::is_visible() {
                            auto_hud_opened = true;
                            let _ = p_game.send_event(AppEvent::OverlaySetVisible(true));
                        }
                        let mut g = ipc::updater_store().lock().unwrap_or_else(|e| e.into_inner());
                        if g.countdown.is_some() {
                            g.countdown = None;
                            g.paused_for_game = true;
                            drop(g);
                            em("updater:state-changed", ipc::current_updater_json());
                        }
                    } else {
                        if auto_hud_opened {
                            auto_hud_opened = false;
                            let _ = p_game.send_event(AppEvent::OverlaySetVisible(false));
                        }
                        post_game_resume_at = Some(chrono::Utc::now().timestamp() + 45);
                    }
                }
                if gaming::is_game_active() {
                    let gset = gaming::get_settings();
                    if gset["autoFreeRam"].as_bool().unwrap_or(false) {
                        let interval = gset["autoRamIntervalSec"].as_u64().unwrap_or(120).max(30) as i64;
                        let now_ts = chrono::Utc::now().timestamp();
                        if now_ts - last_ram_clean_at >= interval {
                            let ram_pct = telemetry::get_metrics()["data"]["ramPercent"].as_f64().unwrap_or(0.0);
                            if ram_pct >= 65.0 {
                                last_ram_clean_at = now_ts;
                                let trim_ev = gaming::run_auto_ram_trim();
                                em("gaming-event", trim_ev);
                            }
                        }
                    }
                }
                if let Some(at) = post_game_resume_at {
                    if chrono::Utc::now().timestamp() >= at && !gaming::is_game_active() {
                        post_game_resume_at = None;
                        let resume_needed = {
                            let mut g = ipc::updater_store().lock().unwrap_or_else(|e| e.into_inner());
                            let ready = matches!(g.state, updater::UpdaterState::Ready { .. });
                            if g.paused_for_game && ready && !g.deferred {
                                g.paused_for_game = false;
                                g.countdown = Some(30);
                                true
                            } else {
                                g.paused_for_game = false;
                                false
                            }
                        };
                        if resume_needed {
                            em("updater:state-changed", ipc::current_updater_json());
                        }
                    }
                }
            }
        });
    }

    // Thread de compte à rebours auto-installation (1s)
    {
        let em = emitter.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
            let action = {
                let mut g = ipc::updater_store().lock().unwrap_or_else(|e| e.into_inner());
                if let Some(n) = g.countdown {
                    if g.deferred || gaming::is_game_active() {
                        g.countdown = None;
                        None
                    } else if n <= 1 {
                        g.countdown = None;
                        Some("install")
                    } else {
                        g.countdown = Some(n - 1);
                        Some("tick")
                    }
                } else {
                    None
                }
            };
            match action {
                Some("tick") => em("updater:state-changed", ipc::current_updater_json()),
                Some("install") => {
                    let _ = ipc::dispatch("updater:install", &[json!({ "forceDuringGame": false })], em.as_ref());
                }
                _ => {}
            }
        });
    }

    // Vérification automatique périodique de mise à jour (6 s au boot, puis toutes les 30 min — zéro harcèlement)
    {
        let em = emitter.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(6));
            loop {
                let res = ipc::dispatch("updater:check", &[json!({ "manual": false })], em.as_ref());
                if res["status"].as_str() == Some("available")
                    && !res["state"]["isDeferred"].as_bool().unwrap_or(false)
                    && profile::get_bool("autoUpdateEnabled", true)
                {
                    let _ = ipc::dispatch("updater:download", &[], em.as_ref());
                }
                std::thread::sleep(std::time::Duration::from_secs(1800));
            }
        });
    }

    // Planificateur léger (maintenance automatique & analyses programmées, toutes les 60 s, pause pendant les jeux)
    {
        let em = emitter.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(45));
            loop {
                if !gaming::is_game_active() {
                    let now = chrono::Local::now();
                    let today = now.format("%Y-%m-%d").to_string();
                    let hm = now.format("%H:%M").to_string();
                    let weekday = now.format("%w").to_string().parse::<u32>().unwrap_or(0);
                    let day_of_month = now.format("%d").to_string().parse::<u32>().unwrap_or(1);

                    // 1. Maintenance planifiée
                    let m_res = maintenance::get_maintenance_schedule();
                    if let Some(sched) = m_res.get("schedule") {
                        let enabled = sched.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                        let last_run = sched.get("lastRunDate").and_then(|v| v.as_str()).unwrap_or("");
                        let freq = sched.get("frequency").and_then(|v| v.as_str()).unwrap_or("weekly");
                        let target_time = sched.get("time").and_then(|v| v.as_str()).unwrap_or("03:00");
                        let target_dow = sched.get("dayOfWeek").and_then(|v| v.as_u64()).unwrap_or(3) as u32;
                        let target_dom = sched.get("dayOfMonth").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                        let day_ok = match freq {
                            "daily" => true,
                            "monthly" => day_of_month == target_dom,
                            _ => weekday == target_dow,
                        };
                        if enabled && day_ok && last_run != today && hm == target_time {
                            let clean_rb = sched.get("cleanRecycleBin").and_then(|v| v.as_bool()).unwrap_or(false);
                            let mut next_sched = sched.clone();
                            if let Some(o) = next_sched.as_object_mut() {
                                o.insert("lastRunDate".into(), json!(today));
                            }
                            let _ = maintenance::save_maintenance_schedule(next_sched);
                            let _ = maintenance::run_disk_cleanup_with_emit(
                                Some(&json!({ "items": ["userTemp", "winTemp"], "emptyRecycleBin": clean_rb })),
                                em.as_ref(),
                            );
                        }
                    }

                    // 2. Analyses antivirus programmées
                    let s_res = security::get_scheduled_scans();
                    if let Some(arr) = s_res.get("schedules").and_then(|v| v.as_array()) {
                        for item in arr {
                            let enabled = item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                            let last_run = item.get("lastRunDate").and_then(|v| v.as_str()).unwrap_or("");
                            let target_time = item.get("time").and_then(|v| v.as_str()).unwrap_or("");
                            let freq = item.get("frequency").and_then(|v| v.as_str()).unwrap_or("daily");
                            let target_dow = item.get("dayOfWeek").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                            let day_ok = match freq {
                                "weekly" => weekday == target_dow,
                                _ => true,
                            };
                            if enabled && day_ok && last_run != today && !target_time.is_empty() && hm == target_time {
                                let mode = item.get("mode").or_else(|| item.get("scanType")).and_then(|v| v.as_str()).unwrap_or("quick");
                                let mut next_item = item.clone();
                                if let Some(o) = next_item.as_object_mut() {
                                    o.insert("lastRunDate".into(), json!(today));
                                }
                                let _ = security::save_scheduled_scan(next_item);
                                let _ = security::start_scan_with_emit(mode, None, em.as_ref());
                                break;
                            }
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
        });
    }

    let mut overlay_win: Option<(Window, WebView)> = None;
    let overlay_dir = win_util::install_dir().join("WebView2-Overlay");
    let _ = std::fs::create_dir_all(&overlay_dir);
    let mut overlay_ctx = WebContext::new(Some(overlay_dir));

    // Préchauffage unique de la fenêtre de notification (coquille sombre prête -> zéro flash blanc,
    // zéro entrée barre des tâches, Web Audio autorisé sans clic préalable)
    let notif_dir = win_util::install_dir().join("WebView2-Notify");
    let _ = std::fs::create_dir_all(&notif_dir);
    let mut notif_ctx = WebContext::new(Some(notif_dir));
    let notif_seq = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let notif_tab: Arc<std::sync::Mutex<Option<String>>> = Arc::new(std::sync::Mutex::new(None));
    let mut notif_active = false;
    let notif_win: Option<(Window, WebView)> = {
        let (nw_w, nw_h) = desktop_notifier::logical_size();
        #[cfg(target_os = "windows")]
        use tao::platform::windows::WindowBuilderExtWindows;
        let wb = WindowBuilder::new()
            .with_title("Vanguard Notification")
            .with_decorations(false)
            .with_always_on_top(true)
            .with_resizable(false)
            .with_visible(false)
            .with_position(LogicalPosition::new(-32000.0, -32000.0))
            .with_inner_size(LogicalSize::new(nw_w as f64, nw_h as f64));
        #[cfg(target_os = "windows")]
        let wb = wb.with_skip_taskbar(true);
        wb.build(&event_loop).ok().and_then(|win_n| {
            #[cfg(target_os = "windows")]
            {
                use tao::platform::windows::WindowExtWindows;
                desktop_notifier::configure_tool_window_no_taskbar(
                    win_n.hwnd() as *mut std::ffi::c_void,
                );
            }
            let p_close = proxy.clone();
            let seq_ref = notif_seq.clone();
            let tab_ref = notif_tab.clone();
            #[cfg(target_os = "windows")]
            use wry::WebViewBuilderExtWindows;
            let wvb = WebViewBuilder::new_with_web_context(&mut notif_ctx)
                .with_background_color((27, 30, 35, 255))
                .with_html(desktop_notifier::host_shell_html())
                .with_ipc_handler(move |req| {
                    let opened = req.body() == "open";
                    let cur_seq = seq_ref.load(std::sync::atomic::Ordering::SeqCst);
                    let tab = tab_ref.lock().ok().and_then(|g| g.clone());
                    let _ = p_close.send_event(AppEvent::DesktopNotifClose {
                        opened,
                        tab,
                        seq: cur_seq,
                    });
                });
            #[cfg(target_os = "windows")]
            let wvb = wvb.with_additional_browser_args("--autoplay-policy=no-user-gesture-required");
            wvb.build(&win_n).ok().map(|wv_n| {
                let _ = wv_n.set_visible(true);
                (win_n, wv_n)
            })
        })
    };

    event_loop.run(move |event, elwt, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                if profile::get_bool("minimizeToTray", true) {
                    telemetry::set_main_visible(false);
                    window.set_visible(false);
                } else {
                    let _ = vault::lock_vault();
                    let _ = vpn::disconnect();
                    gaming::stop_presentmon();
                    let _ = gaming::restore_system_state();
                    tray::remove_tray_icon();
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(ev) => match ev {
                AppEvent::ShowMain => {
                    telemetry::set_main_visible(true);
                    window.set_visible(true);
                    window.set_minimized(false);
                    window.set_focus();
                }
                AppEvent::Eval(js) => {
                    let _ = webview.evaluate_script(&js);
                }
                AppEvent::EvalOverlay(js) => {
                    if let Some((_, ref ov)) = overlay_win {
                        let _ = ov.evaluate_script(&js);
                    }
                }
                AppEvent::DesktopNotifPump => {
                    if notif_active {
                        return;
                    }
                    let Some(next) = desktop_notifier::pop_next() else {
                        return;
                    };
                    let Some((ref win_n, ref wv_n)) = notif_win else {
                        return;
                    };
                    let seq = notif_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    if let Ok(mut t) = notif_tab.lock() {
                        *t = next.action_tab.clone();
                    }
                    let payload_js = serde_json::to_string(&desktop_notifier::to_js_payload(&next))
                        .unwrap_or_else(|_| "{}".into());
                    let _ = wv_n.set_visible(true);
                    let _ = wv_n.evaluate_script(&format!(
                        "window.__showToast && window.__showToast({payload_js});"
                    ));
                    #[cfg(target_os = "windows")]
                    {
                        use tao::platform::windows::WindowExtWindows;
                        desktop_notifier::slide_in_no_activate(
                            win_n.hwnd() as *mut std::ffi::c_void,
                            win_n.scale_factor(),
                        );
                    }
                    desktop_notifier::play_sound_for(&next);
                    notif_active = true;
                    let p_timer = proxy.clone();
                    let dur = next.duration_ms;
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(dur));
                        let _ = p_timer.send_event(AppEvent::DesktopNotifClose {
                            opened: false,
                            tab: None,
                            seq,
                        });
                    });
                }
                AppEvent::DesktopNotifClose { opened, tab, seq } => {
                    let cur_seq = notif_seq.load(std::sync::atomic::Ordering::SeqCst);
                    if seq != cur_seq || !notif_active {
                        return;
                    }
                    if let Some((ref win_n, ref wv_n)) = notif_win {
                        desktop_notifier::stop_sound();
                        let _ = wv_n.evaluate_script("window.__stopAudio && window.__stopAudio();");
                        if opened {
                            let _ = proxy.send_event(AppEvent::ShowMain);
                            if let Some(ref t) = tab {
                                emitter("navigation:go-to", json!(t));
                            }
                        }
                        #[cfg(target_os = "windows")]
                        {
                            use tao::platform::windows::WindowExtWindows;
                            let p_done = proxy.clone();
                            desktop_notifier::slide_out_and_hide(
                                win_n.hwnd() as *mut std::ffi::c_void,
                                win_n.scale_factor(),
                                move || {
                                    let _ = p_done.send_event(AppEvent::DesktopNotifAfterHide);
                                },
                            );
                        }
                    } else {
                        notif_active = false;
                    }
                }
                AppEvent::DesktopNotifAfterHide => {
                    notif_active = false;
                    if desktop_notifier::has_pending() {
                        let p_next = proxy.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(220));
                            let _ = p_next.send_event(AppEvent::DesktopNotifPump);
                        });
                    }
                }
                AppEvent::OverlaySetVisible(show) => {
                    overlay::set_visible(show);
                    if show {
                        gaming::start_presentmon_global_if_idle();
                    } else if !gaming::is_game_active() {
                        gaming::stop_presentmon();
                    }
                    if show && overlay_win.is_none() {
                        #[cfg(target_os = "windows")]
                        use tao::platform::windows::WindowBuilderExtWindows;
                        let owb = WindowBuilder::new()
                            .with_title("Vanguard Overlay")
                            .with_decorations(false)
                            .with_always_on_top(true)
                            .with_resizable(false)
                            .with_position(LogicalPosition::new(24.0, 24.0))
                            .with_inner_size(LogicalSize::new(316.0, 28.0));
                        #[cfg(target_os = "windows")]
                        let owb = owb.with_skip_taskbar(true);
                        if let Ok(ow) = owb.build(elwt) {
                            let ov_ipc_proxy = proxy.clone();
                            if let Ok(owv) = WebViewBuilder::new_with_web_context(&mut overlay_ctx)
                                .with_custom_protocol("vanguard".into(), move |_id, req| {
                                    let p = req.uri().path().to_string();
                                    serve_embedded(&p)
                                })
                                .with_background_color((11, 14, 19, 255))
                                .with_url("http://vanguard.localhost/index.html#overlay")
                                .with_ipc_handler(move |req| {
                                    let _ = ov_ipc_proxy.send_event(AppEvent::OverlayIpc(req.body().to_string()));
                                })
                                .build(&ow)
                            {
                                let _ = owv.set_visible(true);
                                #[cfg(target_os = "windows")]
                                {
                                    use tao::platform::windows::WindowExtWindows;
                                    overlay::apply_overlay_exstyle(
                                        ow.hwnd() as *mut std::ffi::c_void,
                                        false,
                                    );
                                }
                                overlay_win = Some((ow, owv));
                            }
                        }
                    } else if let Some((ref ow, ref owv)) = overlay_win {
                        let _ = owv.set_visible(show);
                        ow.set_visible(show);
                        if show {
                            #[cfg(target_os = "windows")]
                            {
                                use tao::platform::windows::WindowExtWindows;
                                overlay::apply_overlay_exstyle(ow.hwnd() as *mut std::ffi::c_void, false);
                            }
                        }
                    }
                    let st = overlay::status_json();
                    if let Some((_, ref owv)) = overlay_win {
                        let st_js = serde_json::to_string(&st).unwrap_or_else(|_| "{}".into());
                        let _ = owv.evaluate_script(&format!(
                            "window.__vgEmit && window.__vgEmit('overlay:state-changed', {st_js});"
                        ));
                    }
                    emitter("overlay:state-changed", st.clone());
                    emitter("hud:state-changed", st);
                }
                AppEvent::OverlayIpc(raw) => {
                    let Ok(val) = serde_json::from_str::<Value>(&raw) else { return };
                    let id = val.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                    let cmd = val.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
                    let args = val.get("args").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    match cmd {
                        "app:drag" | "overlay:drag" => {
                            if let Some((ref ow, _)) = overlay_win {
                                let _ = ow.drag_window();
                            }
                            return;
                        }
                        "overlay:hide" => {
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(false));
                            if id > 0 {
                                let _ = proxy.send_event(AppEvent::EvalOverlay(format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"visible\":false,\"active\":false}});"
                                )));
                            }
                            return;
                        }
                        "overlay:toggle" | "hud:toggle" => {
                            let next = args.first().and_then(|v| v.as_bool()).unwrap_or(!overlay::is_visible());
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(next));
                            if id > 0 {
                                let _ = proxy.send_event(AppEvent::EvalOverlay(format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"visible\":{next},\"active\":{next},\"enabled\":{next}}});"
                                )));
                            }
                            return;
                        }
                        "overlay:set-ignore-mouse-events" => {
                            let ignore = args.first().and_then(|v| v.as_bool()).unwrap_or(false);
                            let _ = proxy.send_event(AppEvent::OverlaySetClickThrough(ignore));
                            return;
                        }
                        _ => {}
                    }
                    let cmd_own = cmd.to_string();
                    let em = emitter.clone();
                    let p_ov = proxy.clone();
                    std::thread::spawn(move || {
                        let res = ipc::dispatch(&cmd_own, &args, em.as_ref());
                        let should_quit_for_elev = cmd_own == "admin:relaunch-elevated"
                            && res.get("relaunching").and_then(|v| v.as_bool()).unwrap_or(false);
                        if id > 0 {
                            let res_js = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                            let _ = p_ov.send_event(AppEvent::EvalOverlay(format!(
                                "window.__vgResolve && window.__vgResolve({id}, true, {res_js});"
                            )));
                        }
                        if should_quit_for_elev {
                            std::thread::sleep(std::time::Duration::from_millis(250));
                            let _ = p_ov.send_event(AppEvent::Quit);
                        }
                    });
                }
                AppEvent::OverlaySetClickThrough(ignore) => {
                    overlay::set_ignore_mouse(ignore);
                    #[cfg(target_os = "windows")]
                    if let Some((ref ow, _)) = overlay_win {
                        use tao::platform::windows::WindowExtWindows;
                        overlay::apply_overlay_exstyle(ow.hwnd() as *mut std::ffi::c_void, ignore);
                    }
                }
                AppEvent::Quit => {
                    let _ = vault::lock_vault();
                    let _ = vpn::disconnect();
                    gaming::stop_presentmon();
                    let _ = gaming::restore_system_state();
                    tray::remove_tray_icon();
                    *control_flow = ControlFlow::Exit;
                }
                AppEvent::Ipc(raw) => {
                    let Ok(val) = serde_json::from_str::<Value>(&raw) else { return };
                    let id = val.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                    let cmd = val.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
                    let args = val
                        .get("args")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();

                    match cmd {
                        "app:drag" => {
                            let _ = window.drag_window();
                            return;
                        }
                        "app:minimize" => {
                            window.set_minimized(true);
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, true);"
                                ));
                            }
                            return;
                        }
                        "app:toggle-maximize" => {
                            window.set_maximized(!window.is_maximized());
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, true);"
                                ));
                            }
                            return;
                        }
                        "app:close" => {
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, true);"
                                ));
                            }
                            if profile::get_bool("minimizeToTray", true) {
                                telemetry::set_main_visible(false);
                                window.set_visible(false);
                            } else {
                                let _ = proxy.send_event(AppEvent::Quit);
                            }
                            return;
                        }
                        "app:quit" => {
                            let _ = proxy.send_event(AppEvent::Quit);
                            return;
                        }
                        "overlay:show" => {
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(true));
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"visible\":true,\"active\":true,\"enabled\":true}});"
                                ));
                            }
                            return;
                        }
                        "overlay:hide" => {
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(false));
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"visible\":false,\"active\":false,\"enabled\":false}});"
                                ));
                            }
                            return;
                        }
                        "overlay:toggle" | "hud:toggle" => {
                            let next = args.first().and_then(|v| v.as_bool()).unwrap_or(!overlay::is_visible());
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(next));
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"visible\":{next},\"active\":{next},\"enabled\":{next}}});"
                                ));
                            }
                            return;
                        }
                        "hud:set-state" => {
                            let next = args.first().and_then(|v| v.as_bool()).unwrap_or(false);
                            let _ = proxy.send_event(AppEvent::OverlaySetVisible(next));
                            if id > 0 {
                                let _ = webview.evaluate_script(&format!(
                                    "window.__vgResolve && window.__vgResolve({id}, true, {{\"success\":true,\"enabled\":{next}}});"
                                ));
                            }
                            return;
                        }
                        "overlay:set-ignore-mouse-events" => {
                            let ignore = args.first().and_then(|v| v.as_bool()).unwrap_or(true);
                            let _ = proxy.send_event(AppEvent::OverlaySetClickThrough(ignore));
                            return;
                        }
                        _ => {}
                    }

                    let cmd_own = cmd.to_string();
                    let args_clone = args.clone();
                    let em = emitter.clone();
                    let p_eval = proxy.clone();
                    std::thread::spawn(move || {
                        let res = ipc::dispatch(&cmd_own, &args_clone, em.as_ref());
                        if cmd_own == "profile:save" {
                            if let Some(patch) = args_clone.first() {
                                if let Some(t) = patch.get("theme").and_then(|v| v.as_str()) {
                                    let t_js = serde_json::to_string(t).unwrap_or_else(|_| "\"vanguard-dark\"".into());
                                    let _ = p_eval.send_event(AppEvent::EvalOverlay(format!(
                                        "window.__vgEmit && window.__vgEmit('theme:changed', {t_js});"
                                    )));
                                }
                                if patch.get("overlayFPS").is_some() || patch.get("overlayCPU").is_some() {
                                    let p_js = serde_json::to_string(patch).unwrap_or_else(|_| "{}".into());
                                    let _ = p_eval.send_event(AppEvent::EvalOverlay(format!(
                                        "window.__vgEmit && window.__vgEmit('overlay:options-changed', {p_js});"
                                    )));
                                }
                            }
                        }
                        let should_reject = res.get("__reject").and_then(|v| v.as_bool()) == Some(true);
                        let should_quit_for_elev = cmd_own == "admin:relaunch-elevated"
                            && res.get("relaunching").and_then(|v| v.as_bool()).unwrap_or(false);
                        if id > 0 {
                            let res_js = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                            let ok_flag = if should_reject { "false" } else { "true" };
                            let _ = p_eval.send_event(AppEvent::Eval(format!(
                                "window.__vgResolve && window.__vgResolve({id}, {ok_flag}, {res_js});"
                            )));
                        }
                        if should_quit_for_elev {
                            std::thread::sleep(std::time::Duration::from_millis(250));
                            let _ = p_eval.send_event(AppEvent::Quit);
                        }
                    });
                }
            },
            _ => {}
        }
    });
}
