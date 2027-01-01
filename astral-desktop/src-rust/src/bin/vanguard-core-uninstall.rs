#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Désinstallateur compact Astral Desktop (500×340, HKCU, zéro flash CMD).

use serde_json::{Value, json};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute};
use winreg::RegKey;
use winreg::enums::HKEY_CURRENT_USER;
use wry::{WebContext, WebViewBuilder};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const APP_NAME: &str = "Vanguard Core";
const APP_ID: &str = "Vanguard-Core";
const UNINSTALLER_HTML: &str = include_str!("../../assets/uninstaller.html");

enum UninstEvent {
    Ipc(String),
    Progress(u8, String),
    Done(bool),
}

fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    base.join(APP_ID)
}

fn perform_uninstall<F: Fn(u8, &str)>(purge: bool, progress: F) {
    progress(15, "Fermeture de Vanguard Core…");
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "vanguard-core.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    std::thread::sleep(std::time::Duration::from_millis(250));

    progress(40, "Suppression des raccourcis et clés Windows…");
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let _ = hkcu.delete_subkey_all(format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{APP_ID}"));
    let _ = hkcu.delete_subkey_all(r"Software\Classes\vanguard");
    if let Ok(run) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        winreg::enums::KEY_ALL_ACCESS,
    ) {
        let _ = run.delete_value("VanguardCore");
    }

    if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        let _ = fs::remove_file(profile.join("Desktop").join(format!("{APP_NAME}.lnk")));
    }
    if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
        let _ = fs::remove_file(
            appdata
                .join(r"Microsoft\Windows\Start Menu\Programs")
                .join(format!("{APP_NAME}.lnk")),
        );
    }

    progress(75, "Suppression des fichiers de l'application…");
    let dir = install_dir();
    if purge {
        if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
            let _ = fs::remove_dir_all(appdata.join("vanguard-core"));
        }
    }

    let dir_str = dir.to_string_lossy().replace('\'', "''");
    let ps = format!("Start-Sleep -Seconds 2; Remove-Item -LiteralPath '{dir_str}' -Recurse -Force -ErrorAction SilentlyContinue");
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();

    progress(100, "Désinstallation terminée.");
}

fn main() {
    let silent = std::env::args().any(|a| a == "--silent" || a == "/S");
    let purge_arg = std::env::args().any(|a| a == "--purge");
    if silent {
        perform_uninstall(purge_arg, |_, _| {});
        return;
    }

    let event_loop = EventLoopBuilder::<UninstEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title(format!("Désinstaller {APP_NAME}"))
        .with_decorations(false)
        .with_resizable(false)
        .with_inner_size(LogicalSize::new(500.0, 340.0))
        .build(&event_loop)
        .expect("Failed to create uninstaller window");

    {
        use tao::platform::windows::WindowExtWindows;
        let hwnd = HWND(window.hwnd() as *mut std::ffi::c_void);
        let pref = DWMWCP_ROUND;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &pref as *const _ as *const _,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    let mut web_context =
        WebContext::new(Some(std::env::temp_dir().join(format!("{APP_ID}-Uninstall-WebView2"))));
    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_html(UNINSTALLER_HTML)
        .with_background_color((17, 18, 21, 255))
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(UninstEvent::Ipc(req.body().to_string()));
        })
        .build(&window)
        .expect("Failed to create uninstaller WebView");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ev) => match ev {
                UninstEvent::Progress(pct, msg) => {
                    let msg_js = serde_json::to_string(&msg).unwrap_or_else(|_| "\"\"".into());
                    let _ = webview.evaluate_script(&format!("window.__setProgress({pct}, {msg_js});"));
                }
                UninstEvent::Done(purged) => {
                    let _ = webview.evaluate_script(&format!("window.__setDone({purged});"));
                }
                UninstEvent::Ipc(raw) => {
                    let Ok(val) = serde_json::from_str::<Value>(&raw) else { return };
                    match val.get("type").and_then(|v| v.as_str()) {
                        Some("ready") => {
                            let meta = json!({ "appName": APP_NAME });
                            let _ = webview.evaluate_script(&format!("window.__setMeta && window.__setMeta({meta});"));
                        }
                        Some("drag") => { let _ = window.drag_window(); }
                        Some("close") => *control_flow = ControlFlow::Exit,
                        Some("uninstall") => {
                            let purge = val.get("purge").and_then(|v| v.as_bool()).unwrap_or(false);
                            let p = proxy.clone();
                            std::thread::spawn(move || {
                                perform_uninstall(purge, |pct, msg| {
                                    let _ = p.send_event(UninstEvent::Progress(pct, msg.to_string()));
                                });
                                std::thread::sleep(std::time::Duration::from_millis(250));
                                let _ = p.send_event(UninstEvent::Done(purge));
                            });
                        }
                        _ => {}
                    }
                }
            },
            _ => {}
        }
    });
}
