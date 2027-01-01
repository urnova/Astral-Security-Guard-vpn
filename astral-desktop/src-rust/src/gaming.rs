// Bibliothèque multi-lanceurs (Steam, Epic, EA, Ubisoft, GOG, Battle.net, Riot, Rockstar, Xbox, Minecraft, Roblox),
// détection des jeux lancés (sysinfo) et Boost de session réversible.

use crate::{profile, telemetry, win_util};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use sysinfo::System;

static GAMING_ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn is_game_active() -> bool {
    GAMING_ACTIVE.load(Ordering::SeqCst)
}

pub fn get_settings() -> Value {
    let p = profile::load_profile();
    p.get("gamingSettings").cloned().unwrap_or_else(|| {
        json!({
            "autoDetect": true,
            "autoBoost": true,
            "autoRamClean": true,
            "autoRamIntervalSec": 300,
            "autoOverlay": false,
            "suspendBrowsers": false,
            "priorityBoost": true
        })
    })
}

pub fn set_setting(key: &str, val: Value) -> Value {
    let mut s = get_settings();
    if let Some(obj) = s.as_object_mut() {
        obj.insert(key.to_string(), val);
    }
    profile::save_profile_patch(&json!({ "gamingSettings": s }));
    json!({ "success": true, "settings": s })
}

pub fn set_all_automations(enabled: bool) -> Value {
    let mut s = get_settings();
    if let Some(obj) = s.as_object_mut() {
        obj.insert("autoDetect".into(), json!(enabled));
        obj.insert("autoBoost".into(), json!(enabled));
        obj.insert("autoRamClean".into(), json!(enabled));
        obj.insert("autoOverlay".into(), json!(enabled));
        obj.insert("suspendBrowsers".into(), json!(enabled));
    }
    profile::save_profile_patch(&json!({ "gamingSettings": s }));
    json!({ "success": true, "settings": s })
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
    json!({
        "active": active,
        "gamingActive": active,
        "currentGame": Value::Null,
        "settings": get_settings()
    })
}

pub fn toggle_gaming(force: Option<bool>) -> Value {
    let next = force.unwrap_or(!is_game_active());
    GAMING_ACTIVE.store(next, Ordering::SeqCst);
    if next {
        let _ = telemetry::empty_working_sets();
    }
    json!({ "success": true, "active": next, "gamingActive": next })
}

pub fn get_presentmon_status() -> Value {
    let p = win_util::bin_dir().join("PresentMon-x64.exe");
    json!({ "success": true, "available": p.exists(), "installed": p.exists(), "path": p.to_string_lossy() })
}

pub fn get_hud_metrics() -> Value {
    let m = telemetry::get_metrics();
    json!({
        "success": true,
        "cpu": m["data"]["cpuPercent"],
        "ram": m["data"]["ramPercent"],
        "fps": 0,
        "gamingActive": is_game_active()
    })
}

fn scan_steam_games(out: &mut Vec<Value>) {
    let roots = [
        PathBuf::from(r"C:\Program Files (x86)\Steam"),
        PathBuf::from(r"C:\Program Files\Steam"),
    ];
    let mut libraries = Vec::new();
    for r in roots {
        if r.exists() {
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
                let lc = title.to_lowercase();
                if lc.contains("steamworks") || lc.contains("proton") || lc.contains("redistributable") {
                    continue;
                }
                let dir = lib.join("common").join(&installdir);
                out.push(json!({
                    "id": format!("steam:{appid}"),
                    "name": title,
                    "launcher": "Steam",
                    "appId": appid,
                    "installDir": dir.to_string_lossy().to_string(),
                    "launchUrl": format!("steam://rungameid/{appid}"),
                    "iconUrl": Value::Null
                }));
            }
        }
    }
}

fn scan_epic_games(out: &mut Vec<Value>) {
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
                out.push(json!({
                    "id": format!("epic:{app_name}"),
                    "name": title,
                    "launcher": "Epic Games",
                    "appId": app_name,
                    "installDir": loc,
                    "exePath": if !loc.is_empty() && !exe.is_empty() { Path::new(loc).join(exe).to_string_lossy().to_string() } else { "".into() },
                    "launchUrl": format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true"),
                    "iconUrl": Value::Null
                }));
            }
        }
    }
    // Fallback EGLv2 LauncherInstalled.dat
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
                    if out.iter().any(|g| g["id"].as_str() == Some(&id)) {
                        continue;
                    }
                    let display = Path::new(loc)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| app_name.to_string());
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

fn scan_registry_launchers(out: &mut Vec<Value>) {
    use winreg::RegKey;
    use winreg::enums::HKEY_LOCAL_MACHINE;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    // Ubisoft Connect
    if let Ok(ub) = hklm.open_subkey(r"SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs") {
        for gid in ub.enum_keys().flatten() {
            if let Ok(sub) = ub.open_subkey(&gid) {
                let dir: String = sub.get_value("InstallDir").unwrap_or_default();
                if !dir.is_empty() && Path::new(&dir).exists() {
                    let title = Path::new(&dir)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| format!("Ubisoft Game {gid}"));
                    out.push(json!({
                        "id": format!("ubisoft:{gid}"),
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
                if !title.is_empty() {
                    out.push(json!({
                        "id": format!("gog:{gid}"),
                        "name": title,
                        "launcher": "GOG",
                        "appId": gid,
                        "installDir": dir,
                        "exePath": exe,
                        "iconUrl": Value::Null
                    }));
                }
            }
        }
    }
}

pub fn scan_installed_games() -> Value {
    let mut games = Vec::new();
    scan_steam_games(&mut games);
    scan_epic_games(&mut games);
    scan_registry_launchers(&mut games);

    // Minecraft Launcher / Roblox connus
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    let roblox = local.join("Roblox").join("Versions");
    if roblox.exists() {
        games.push(json!({
            "id": "standalone:roblox",
            "name": "Roblox",
            "launcher": "PC",
            "installDir": roblox.to_string_lossy().to_string(),
            "launchUrl": "roblox-player:",
            "iconUrl": Value::Null
        }));
    }

    games.sort_by(|a, b| {
        a["name"].as_str().unwrap_or("").to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });

    json!({ "success": true, "games": games, "count": games.len() })
}

pub fn get_running_games() -> Value {
    let games = scan_installed_games()["games"].as_array().cloned().unwrap_or_default();
    let mut sys = System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let running_exes: Vec<String> = sys
        .processes()
        .values()
        .filter_map(|p| p.exe().map(|e| e.to_string_lossy().to_lowercase()))
        .collect();

    let mut matched = Vec::new();
    for g in games {
        let dir = g["installDir"].as_str().unwrap_or("").to_lowercase();
        if dir.len() < 8 {
            continue;
        }
        if running_exes.iter().any(|e| e.starts_with(&dir)) {
            matched.push(g);
        }
    }
    GAMING_ACTIVE.store(!matched.is_empty(), Ordering::SeqCst);
    json!({ "success": true, "games": matched, "running": matched })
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
    let dir = game.get("installDir").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    if dir.len() < 8 {
        return json!({ "success": false, "error": "Chemin d'installation introuvable." });
    }
    let mut sys = System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut stopped = 0u32;
    for p in sys.processes().values() {
        if let Some(exe) = p.exe() {
            if exe.to_string_lossy().to_lowercase().starts_with(&dir) && p.kill() {
                stopped += 1;
            }
        }
    }
    json!({ "success": stopped > 0, "stopped": stopped })
}
