#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Installateur auto-extractible officiel Astral Desktop (620×430, HKCU, zéro UAC, zéro flash CMD).
// Inclut la migration transparente depuis l'ancienne version Electron (Vanguard Core.exe / NSIS)
// en préservant intégralement %APPDATA%\vanguard-core\ et les coffres-forts utilisateur.

use serde_json::{Value, json};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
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
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const AUMID: &str = "Astral.VanguardCore.App";
const APP_BIN: &str = "vanguard-core.exe";
const UNINSTALL_BIN: &str = "vanguard-core-uninstall.exe";
const INSTALLER_HTML: &str = include_str!("../../assets/installer.html");

const APP_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/target/release/vanguard-core.exe"));
const UNINSTALL_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/target/release/vanguard-core-uninstall.exe"));
const HELPER_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../bin/astral-helper.exe"));
const PRESENTMON_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../bin/PresentMon-x64.exe"));

enum SetupEvent {
    Ipc(String),
    Progress(u8, String),
    Done(bool, String),
    Error(String),
}

fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    base.join(APP_ID)
}

fn cleanup_legacy_electron_install() {
    // 1. Arrêter l'ancien exécutable Electron si présent
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "Vanguard Core.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    std::thread::sleep(std::time::Duration::from_millis(350));

    // 2. Nettoyer l'ancien dossier d'installation Electron NSIS (%LOCALAPPDATA%\Programs\Vanguard Core)
    //    afin d'éviter que le splash v1.0.13 ne relance l'ancien Electron après retour de /S.
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        let old_dir = local.join("Programs").join("Vanguard Core");
        if old_dir.exists() {
            for _ in 0..5 {
                if fs::remove_dir_all(&old_dir).is_ok() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
        }
        // Nettoyer aussi les anciens installateurs Electron en attente
        let old_pending = local.join("vanguard-core-updater").join("pending");
        if old_pending.exists() {
            let _ = fs::remove_dir_all(&old_pending);
        }
    }

    // 3. Nettoyer l'ancienne entrée NSIS Uninstall HKCU pointant vers Programs\Vanguard Core
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(uninst) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        winreg::enums::KEY_ALL_ACCESS,
    ) {
        let to_remove: Vec<String> = uninst
            .enum_keys()
            .flatten()
            .filter(|k| {
                if k == APP_ID {
                    return false;
                }
                if let Ok(sub) = uninst.open_subkey(k) {
                    let name: String = sub.get_value("DisplayName").unwrap_or_default();
                    let loc: String = sub.get_value("InstallLocation").unwrap_or_default();
                    let cmd: String = sub.get_value("UninstallString").unwrap_or_default();
                    return name.to_lowercase().starts_with("vanguard core")
                        && (loc.to_lowercase().contains("programs\\vanguard core")
                            || cmd.to_lowercase().contains("programs\\vanguard core"));
                }
                false
            })
            .collect();
        for key_name in to_remove {
            let _ = uninst.delete_subkey_all(&key_name);
        }
    }
}

fn create_shortcut_ps(lnk_path: &Path, target: &Path, work_dir: &Path) {
    let lnk = lnk_path.to_string_lossy().replace('\'', "''");
    let tgt = target.to_string_lossy().replace('\'', "''");
    let wd = work_dir.to_string_lossy().replace('\'', "''");
    let ps = format!(
        "$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut('{lnk}'); $s.TargetPath='{tgt}'; $s.WorkingDirectory='{wd}'; $s.IconLocation='{tgt},0'; $s.Description='{APP_NAME} — Astral Technologie'; $s.Save()"
    );
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

fn heal_existing_shortcuts(target_exe: &Path, dir: &Path) {
    let tgt = target_exe.to_string_lossy().replace('\'', "''");
    let wd = dir.to_string_lossy().replace('\'', "''");
    let ps = format!(
        r#"
$dirs = @(
  "$env:USERPROFILE\Desktop",
  "$env:APPDATA\Microsoft\Windows\Start Menu\Programs",
  "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
)
$ws = New-Object -ComObject WScript.Shell
foreach ($d in $dirs) {{
  if (-not (Test-Path $d)) {{ continue }}
  Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {{
    try {{
      $s = $ws.CreateShortcut($_.FullName)
      if ($s.TargetPath -match 'Vanguard Core\.exe$|vanguard-core\.exe$') {{
        $s.TargetPath = '{tgt}'
        $s.WorkingDirectory = '{wd}'
        $s.IconLocation = '{tgt},0'
        $s.Save()
      }}
    }} catch {{}}
  }}
}}
"#
    );
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

fn perform_install<F: Fn(u8, &str)>(desktop: bool, startup: bool, progress: F) -> Result<PathBuf, String> {
    progress(10, "Arrêt des instances en cours…");
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", APP_BIN])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    cleanup_legacy_electron_install();

    let dir = install_dir();
    let bin_sub = dir.join("bin");
    fs::create_dir_all(&bin_sub).map_err(|e| format!("Création dossier impossible : {e}"))?;

    progress(35, "Extraction de Vanguard Core (Rust natif)…");
    let app_exe = dir.join(APP_BIN);
    let uninst_exe = dir.join(UNINSTALL_BIN);
    fs::write(&app_exe, APP_BYTES).map_err(|e| format!("Écriture {APP_BIN} impossible : {e}"))?;
    fs::write(&uninst_exe, UNINSTALL_BYTES).map_err(|e| format!("Écriture {UNINSTALL_BIN} impossible : {e}"))?;

    progress(60, "Installation des composants auxiliaires…");
    let _ = fs::write(bin_sub.join("astral-helper.exe"), HELPER_BYTES);
    let _ = fs::write(bin_sub.join("PresentMon-x64.exe"), PRESENTMON_BYTES);

    progress(80, "Enregistrement Windows (HKCU, zéro UAC)…");
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{APP_ID}")) {
        let _ = key.set_value("DisplayName", &APP_NAME);
        let _ = key.set_value("DisplayVersion", &APP_VERSION);
        let _ = key.set_value("Publisher", &"Astral");
        let _ = key.set_value("InstallLocation", &dir.to_string_lossy().to_string());
        let _ = key.set_value("DisplayIcon", &format!("{},0", app_exe.to_string_lossy()));
        let _ = key.set_value("UninstallString", &format!("\"{}\"", uninst_exe.to_string_lossy()));
        let _ = key.set_value("QuietUninstallString", &format!("\"{}\" --silent", uninst_exe.to_string_lossy()));
        let _ = key.set_value("NoModify", &1u32);
        let _ = key.set_value("NoRepair", &1u32);
        let _ = key.set_value("AppUserModelID", &AUMID);
    }

    if let Ok((proto, _)) = hkcu.create_subkey(r"Software\Classes\vanguard") {
        let _ = proto.set_value("", &"URL:Vanguard Core Protocol");
        let _ = proto.set_value("URL Protocol", &"");
        if let Ok((cmd, _)) = proto.create_subkey(r"shell\open\command") {
            let _ = cmd.set_value("", &format!("\"{}\" \"%1\"", app_exe.to_string_lossy()));
        }
    }

    if startup {
        if let Ok((run, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run") {
            let _ = run.set_value("VanguardCore", &format!("\"{}\" --hidden", app_exe.to_string_lossy()));
        }
    }

    progress(92, "Création et réparation des raccourcis…");
    if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
        let start_lnk = appdata
            .join(r"Microsoft\Windows\Start Menu\Programs")
            .join(format!("{APP_NAME}.lnk"));
        create_shortcut_ps(&start_lnk, &app_exe, &dir);
    }
    if desktop {
        if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
            let desk_lnk = profile.join("Desktop").join(format!("{APP_NAME}.lnk"));
            create_shortcut_ps(&desk_lnk, &app_exe, &dir);
        }
    }
    heal_existing_shortcuts(&app_exe, &dir);

    progress(100, "Installation terminée.");
    Ok(app_exe)
}

fn launch_app(exe: &Path) {
    let _ = Command::new(exe)
        .current_dir(exe.parent().unwrap_or_else(|| Path::new(".")))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let silent = args.iter().any(|a| a == "--silent" || a == "/S");
    if silent {
        if let Ok(exe) = perform_install(true, false, |_, _| {}) {
            launch_app(&exe);
        }
        return;
    }

    let event_loop = EventLoopBuilder::<SetupEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title(format!("Installer {APP_NAME}"))
        .with_decorations(false)
        .with_resizable(false)
        .with_inner_size(LogicalSize::new(620.0, 430.0))
        .build(&event_loop)
        .expect("Failed to create setup window");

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
        WebContext::new(Some(std::env::temp_dir().join(format!("{APP_ID}-Setup-WebView2"))));
    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_html(INSTALLER_HTML)
        .with_background_color((17, 18, 21, 255))
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(SetupEvent::Ipc(req.body().to_string()));
        })
        .build(&window)
        .expect("Failed to create setup WebView");

    let installed_exe: std::rc::Rc<std::cell::RefCell<Option<PathBuf>>> =
        std::rc::Rc::new(std::cell::RefCell::new(None));

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ev) => match ev {
                SetupEvent::Progress(pct, msg) => {
                    let msg_js = serde_json::to_string(&msg).unwrap_or_else(|_| "\"\"".into());
                    let _ = webview.evaluate_script(&format!("window.__setProgress({pct}, {msg_js});"));
                }
                SetupEvent::Done(auto_launched, note) => {
                    let note_js = serde_json::to_string(&note).unwrap_or_else(|_| "\"\"".into());
                    let _ = webview.evaluate_script(&format!("window.__setDone({auto_launched}, {note_js});"));
                }
                SetupEvent::Error(msg) => {
                    let msg_js = serde_json::to_string(&msg).unwrap_or_else(|_| "\"\"".into());
                    let _ = webview.evaluate_script(&format!("window.__setError({msg_js});"));
                }
                SetupEvent::Ipc(raw) => {
                    let Ok(val) = serde_json::from_str::<Value>(&raw) else { return };
                    match val.get("type").and_then(|v| v.as_str()) {
                        Some("ready") => {
                            let meta = json!({
                                "appName": APP_NAME,
                                "version": APP_VERSION,
                                "path": install_dir().to_string_lossy().to_string(),
                                "protocol": "vanguard"
                            });
                            let _ = webview.evaluate_script(&format!("window.__setMeta({meta});"));
                        }
                        Some("drag") => { let _ = window.drag_window(); }
                        Some("close") => *control_flow = ControlFlow::Exit,
                        Some("launch") => {
                            let exe = installed_exe
                                .borrow()
                                .clone()
                                .unwrap_or_else(|| install_dir().join(APP_BIN));
                            launch_app(&exe);
                            *control_flow = ControlFlow::Exit;
                        }
                        Some("install") => {
                            let desktop = val.get("desktop").and_then(|v| v.as_bool()).unwrap_or(true);
                            let startup = val.get("startup").and_then(|v| v.as_bool()).unwrap_or(false);
                            let p = proxy.clone();
                            std::thread::spawn(move || {
                                match perform_install(desktop, startup, |pct, msg| {
                                    let _ = p.send_event(SetupEvent::Progress(pct, msg.to_string()));
                                }) {
                                    Ok(_exe) => {
                                        let _ = p.send_event(SetupEvent::Done(
                                            false,
                                            "Raccourcis mis à jour pour éviter tout doublon dans la barre des tâches.".into(),
                                        ));
                                    }
                                    Err(e) => {
                                        let _ = p.send_event(SetupEvent::Error(e));
                                    }
                                }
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
