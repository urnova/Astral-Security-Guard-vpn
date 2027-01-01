#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Installateur auto-extractible officiel Astral Desktop (HKCU, zéro UAC, zéro flash CMD).
// Inclut la migration transparente complète depuis Electron (privilèges RUNASADMIN, autostart,
// raccourcis, coffres-forts, profils et données %APPDATA%\vanguard-core\) et une micro-fenêtre
// futuriste de progression lors des mises à jour automatiques (/S).

use serde_json::{Value, json};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute};
use winreg::RegKey;
use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
use wry::{WebContext, WebViewBuilder};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const APP_NAME: &str = "Vanguard Core";
const APP_ID: &str = "Vanguard-Core";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const AUMID: &str = "Astral.VanguardCore.App";
const APP_BIN: &str = "vanguard-core.exe";
const UNINSTALL_BIN: &str = "vanguard-core-uninstall.exe";
const INSTALLER_HTML: &str = include_str!("../../assets/installer.html");
const LOGO_PNG: &[u8] = include_bytes!("../../../src/assets/vanguard-logo.png");

const APP_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/target/release/vanguard-core.exe"));
const UNINSTALL_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/target/release/vanguard-core-uninstall.exe"));
const HELPER_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../bin/astral-helper.exe"));
const PRESENTMON_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../bin/PresentMon-x64.exe"));

enum SetupEvent {
    Ipc(String),
    Progress(u8, String),
    Done(bool, String),
    Error(String),
    AutoFinish(Option<PathBuf>),
}

fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    base.join(APP_ID)
}

fn build_installer_html() -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(LOGO_PNG);
    let data_url = format!("data:image/png;base64,{b64}");
    INSTALLER_HTML.replace("__VANGUARD_LOGO__", &data_url)
}

fn read_profile_theme() -> String {
    let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        return "vanguard-dark".into();
    };
    let p = appdata.join("vanguard-core").join("profile.json");
    let Ok(raw) = fs::read_to_string(p) else { return "vanguard-dark".into() };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else { return "vanguard-dark".into() };
    match v.get("theme").and_then(|x| x.as_str()).unwrap_or("vanguard-dark") {
        "cyber-cyan" => "cyber-cyan".into(),
        "midnight-purple" => "midnight-purple".into(),
        "stealth-oled" => "stealth-oled".into(),
        _ => "vanguard-dark".into(),
    }
}

fn center_window_on_primary_monitor(window: &tao::window::Window) {
    if let Some(mon) = window.primary_monitor().or_else(|| window.current_monitor()) {
        let mon_size = mon.size();
        let mon_pos = mon.position();
        let win_size = window.outer_size();
        let x = mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0);
        let y = mon_pos.y + ((mon_size.height as i32 - win_size.height as i32) / 2).max(0);
        window.set_outer_position(tao::dpi::PhysicalPosition::new(x, y));
    }
}

fn read_profile_bool(key: &str) -> bool {
    let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        return false;
    };
    let p = appdata.join("vanguard-core").join("profile.json");
    let Ok(raw) = fs::read_to_string(p) else { return false };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else { return false };
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(false)
}

fn detect_and_clean_legacy_run_and_admin() -> (bool, bool) {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let mut had_legacy_run = false;
    let mut had_runasadmin = false;

    if let Ok(run) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        KEY_ALL_ACCESS,
    ) {
        for legacy in [
            "com.astral.vanguard",
            "com.astral.vanguardcore",
            "electron.app.Astral Vanguard",
        ] {
            if run.get_value::<String, _>(legacy).is_ok() {
                had_legacy_run = true;
                let _ = run.delete_value(legacy);
            }
        }
        if run.get_value::<String, _>("VanguardCore").is_ok() {
            had_legacy_run = true;
        }
    }

    if let Ok(layers) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers",
        KEY_ALL_ACCESS,
    ) {
        let matched: Vec<String> = layers
            .enum_values()
            .flatten()
            .filter_map(|(name, val)| {
                let nl = name.to_lowercase();
                let vs = val.to_string().to_uppercase();
                if (nl.contains("vanguard core.exe") || nl.contains("vanguard-core.exe"))
                    && vs.contains("RUNASADMIN")
                {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        if !matched.is_empty() {
            had_runasadmin = true;
        }
    }

    (had_legacy_run, had_runasadmin)
}

fn cleanup_legacy_electron_install() {
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "Vanguard Core.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    std::thread::sleep(std::time::Duration::from_millis(300));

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
        let old_pending = local.join("vanguard-core-updater").join("pending");
        if old_pending.exists() {
            let _ = fs::remove_dir_all(&old_pending);
        }
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(uninst) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        KEY_ALL_ACCESS,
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

fn write_binary_replacing(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let old_path = dest.with_extension("exe.old");
    if old_path.exists() {
        let _ = fs::remove_file(&old_path);
    }
    for attempt in 0..2 {
        if fs::write(dest, bytes).is_ok() {
            return Ok(());
        }
        if attempt == 0 {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    }
    // Sous Windows, renommer un binaire verrouillé est autorisé même s'il est en cours d'exécution.
    if dest.exists() {
        let _ = fs::rename(dest, &old_path);
    }
    fs::write(dest, bytes).map_err(|e| format!("Écriture {} impossible : {e}", dest.display()))
}

fn perform_install<F: Fn(u8, &str)>(desktop: bool, startup: bool, progress: F) -> Result<PathBuf, String> {
    progress(12, "Arrêt des instances en cours…");
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", APP_BIN])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "PresentMon-x64.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let (legacy_run, legacy_admin) = detect_and_clean_legacy_run_and_admin();
    let profile_autostart = read_profile_bool("openAtLogin");
    let profile_admin = read_profile_bool("preferAdmin");
    cleanup_legacy_electron_install();

    let dir = install_dir();
    let bin_sub = dir.join("bin");
    fs::create_dir_all(&bin_sub).map_err(|e| format!("Création dossier impossible : {e}"))?;

    progress(38, "Extraction de Vanguard Core (Rust natif)…");
    let app_exe = dir.join(APP_BIN);
    let uninst_exe = dir.join(UNINSTALL_BIN);
    write_binary_replacing(&app_exe, APP_BYTES)?;
    write_binary_replacing(&uninst_exe, UNINSTALL_BYTES)?;

    progress(64, "Installation des composants auxiliaires…");
    let _ = write_binary_replacing(&bin_sub.join("astral-helper.exe"), HELPER_BYTES);
    write_binary_replacing(&bin_sub.join("PresentMon-x64.exe"), PRESENTMON_BYTES)?;

    progress(82, "Migration des privilèges & registre Windows…");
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

    if startup || profile_autostart || legacy_run {
        if let Ok((run, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run") {
            let _ = run.set_value("VanguardCore", &format!("\"{}\" --hidden", app_exe.to_string_lossy()));
        }
    }

    if profile_admin || legacy_admin {
        if let Ok((layers, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers") {
            let _ = layers.set_value(app_exe.to_string_lossy().to_string(), &"~ RUNASADMIN");
        }
    }

    progress(93, "Réparation des raccourcis…");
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

    progress(100, "Mise à jour terminée.");
    Ok(app_exe)
}

/// Délègue le lancement au Shell Windows (`explorer.exe`) afin de ne jamais bloquer l'installeur
/// et de laisser Windows respecter proprement `~ RUNASADMIN` dans AppCompatFlags\Layers.
/// Fallback sur `ShellExecuteW` (appelé depuis le thread principal STA).
fn launch_app(exe: &Path) {
    if Command::new("explorer.exe")
        .arg(exe)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
    {
        return;
    }
    let dir = exe.parent().unwrap_or_else(|| Path::new("."));
    unsafe {
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        use windows_core::{HSTRING, w};
        let _ = ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(exe.as_os_str()),
            None,
            &HSTRING::from(dir.as_os_str()),
            SW_SHOWNORMAL,
        );
    }
}

#[allow(unreachable_code)]
fn run_update_mini_window() -> bool {
    let event_loop = EventLoopBuilder::<SetupEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let Ok(window) = WindowBuilder::new()
        .with_title("Mise à jour de Vanguard Core")
        .with_decorations(false)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_inner_size(LogicalSize::new(420.0, 152.0))
        .build(&event_loop)
    else {
        return false;
    };

    #[cfg(target_os = "windows")]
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
    center_window_on_primary_monitor(&window);

    let active_theme = read_profile_theme();
    let html = build_installer_html();
    let mut web_context =
        WebContext::new(Some(std::env::temp_dir().join(format!("{APP_ID}-Updater-WebView2"))));
    let ipc_proxy = proxy.clone();
    let Ok(webview) = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_html(html)
        .with_background_color((19, 21, 24, 255))
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(SetupEvent::Ipc(req.body().to_string()));
        })
        .build(&window)
    else {
        return false;
    };

    let started = std::rc::Rc::new(std::cell::Cell::new(false));
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(ev) => match ev {
                SetupEvent::Ipc(raw) => {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        if val.get("type").and_then(|v| v.as_str()) == Some("ready") && !started.get() {
                            started.set(true);
                            let _ = webview.evaluate_script(&format!(
                                "window.__setUpdateMode && window.__setUpdateMode({:?}, {:?});",
                                APP_VERSION, active_theme
                            ));
                            let p = proxy.clone();
                            std::thread::spawn(move || {
                                let installed = perform_install(true, false, |pct, msg| {
                                    let _ = p.send_event(SetupEvent::Progress(pct, msg.to_string()));
                                })
                                .ok();
                                std::thread::sleep(std::time::Duration::from_millis(260));
                                let _ = p.send_event(SetupEvent::AutoFinish(installed));
                            });
                        }
                    }
                }
                SetupEvent::Progress(pct, msg) => {
                    let msg_js = serde_json::to_string(&msg).unwrap_or_else(|_| "\"\"".into());
                    let _ = webview.evaluate_script(&format!("window.__setProgress({pct}, {msg_js});"));
                }
                SetupEvent::AutoFinish(maybe_exe) => {
                    window.set_visible(false);
                    if let Some(exe) = maybe_exe {
                        launch_app(&exe);
                    }
                    std::process::exit(0);
                }
                _ => {}
            },
            _ => {}
        }
    });
    true
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let silent = args.iter().any(|a| a == "--silent" || a == "/S");
    let no_ui = args.iter().any(|a| a == "--no-ui");
    if silent {
        if no_ui {
            if let Ok(exe) = perform_install(true, false, |_, _| {}) {
                launch_app(&exe);
            }
            return;
        }
        if !run_update_mini_window() {
            if let Ok(exe) = perform_install(true, false, |_, _| {}) {
                launch_app(&exe);
            }
        }
        return;
    }

    let event_loop = EventLoopBuilder::<SetupEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title(format!("Installer {APP_NAME}"))
        .with_decorations(false)
        .with_resizable(false)
        .with_inner_size(LogicalSize::new(620.0, 440.0))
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
    center_window_on_primary_monitor(&window);

    let html = build_installer_html();
    let mut web_context =
        WebContext::new(Some(std::env::temp_dir().join(format!("{APP_ID}-Setup-WebView2"))));
    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_html(html)
        .with_background_color((19, 21, 24, 255))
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
                                "protocol": "vanguard",
                                "startup": read_profile_bool("openAtLogin")
                            });
                            let _ = webview.evaluate_script(&format!("window.__setMeta({meta});"));
                        }
                        Some("drag") => { let _ = window.drag_window(); }
                        Some("minimize") => { window.set_minimized(true); }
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
                                            "Raccourcis, privilèges et préférences migrés sans doublon.".into(),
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
                SetupEvent::AutoFinish(_) => {
                    *control_flow = ControlFlow::Exit;
                }
            },
            _ => {}
        }
    });
}
