#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod astral_auth;
mod daily_brief;
mod download_scanner;
mod gaming;
mod ipc;
mod maintenance;
mod network;
mod profile;
mod security;
mod telemetry;
mod updater;
mod vault;
mod vpn;
mod win_util;
mod yara;

use include_dir::{Dir, include_dir};
use serde_json::Value;
use std::sync::Arc;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::{WebContext, WebViewBuilder};

static DIST_DIR: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../dist");

const AUMID: &str = "Astral.VanguardCore.App";

#[derive(Debug)]
enum AppEvent {
    Ipc(String),
    Eval(String),
    Quit,
}

fn ensure_single_instance() -> bool {
    unsafe {
        use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
        use windows::Win32::System::Threading::CreateMutexW;
        use windows_core::HSTRING;
        let name = HSTRING::from("Local\\AstralVanguardCoreSingleInstance");
        let _h = CreateMutexW(None, false, &name);
        GetLastError() != ERROR_ALREADY_EXISTS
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

    // 1. Auto-updater Astral : nettoyage cache + lancement silencieux si plus récent déjà téléchargé
    let udir = updater::updates_dir(&win_util::app_data_dir());
    let cur_ver = env!("CARGO_PKG_VERSION");
    updater::cleanup_old_installers(&udir, cur_ver);
    let ch = if profile::get_bool("previewChannel", false) && astral_auth::has_valid_session() {
        "beta"
    } else {
        "stable"
    };
    if let Some((_new_ver, installer)) = updater::find_cached_newer_installer(&udir, cur_ver, ch) {
        if updater::launch_update_installer(&installer).is_ok() {
            return;
        }
    }

    if !ensure_single_instance() {
        return;
    }

    let _ = download_scanner::start_watcher();

    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let start_hidden = std::env::args().any(|a| a == "--hidden" || a == "--minimized");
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
        win_util::apply_dwm_style(window.hwnd() as *mut std::ffi::c_void);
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

    // Emetteur d'événements thread-safe vers le WebView
    let emit_proxy = proxy.clone();
    let emitter: Arc<dyn Fn(&str, Value) + Send + Sync> = Arc::new(move |channel: &str, payload: Value| {
        let ch_js = serde_json::to_string(channel).unwrap_or_else(|_| "\"\"".into());
        let data_js = serde_json::to_string(&payload).unwrap_or_else(|_| "null".into());
        let _ = emit_proxy.send_event(AppEvent::Eval(format!(
            "window.__vgEmit && window.__vgEmit({ch_js}, {data_js});"
        )));
    });

    // Thread de télémétrie périodique légère (2.5s)
    {
        let em = emitter.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(2500));
            let m = telemetry::get_metrics();
            em("perf:metrics-update", m["data"].clone());
        });
    }

    // Vérification silencieuse de mise à jour au démarrage (après 5s)
    {
        let em = emitter.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(5));
            let _ = ipc::dispatch("updater:check", &[], em.as_ref());
        });
    }

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                let _ = vault::lock_vault();
                let _ = vpn::disconnect();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ev) => match ev {
                AppEvent::Eval(js) => {
                    let _ = webview.evaluate_script(&js);
                }
                AppEvent::Quit => {
                    let _ = vault::lock_vault();
                    let _ = vpn::disconnect();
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

                    // Commandes fenêtre natives traitées sur le thread UI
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
                        "app:close" | "app:quit" => {
                            let _ = proxy.send_event(AppEvent::Quit);
                            return;
                        }
                        _ => {}
                    }

                    // Autres commandes exécutées dans un thread worker pour ne jamais figer l'UI
                    let cmd_own = cmd.to_string();
                    let em = emitter.clone();
                    let p_eval = proxy.clone();
                    std::thread::spawn(move || {
                        let res = ipc::dispatch(&cmd_own, &args, em.as_ref());
                        if id > 0 {
                            let res_js = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                            let _ = p_eval.send_event(AppEvent::Eval(format!(
                                "window.__vgResolve && window.__vgResolve({id}, true, {res_js});"
                            )));
                        }
                    });
                }
            },
            _ => {}
        }
    });
}
