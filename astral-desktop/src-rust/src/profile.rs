// Gestion du profil utilisateur, préférences et historique des notifications
// 100% rétrocompatible avec `%APPDATA%\vanguard-core\profile.json` de l'ancienne version Electron.

use crate::win_util;
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

static STORE_LOCK: Mutex<()> = Mutex::new(());

fn profile_path() -> PathBuf {
    win_util::app_data_dir().join("profile.json")
}

fn notifications_path() -> PathBuf {
    win_util::app_data_dir().join("notifications.json")
}

fn default_profile() -> Value {
    json!({
        "firstName": "",
        "lastName": "",
        "theme": "vanguard-dark",
        "onboardingCompleted": false,
        "openAtLogin": false,
        "minimizeToTray": true,
        "dndEnabled": false,
        "reduceAnimations": false,
        "autoUpdateEnabled": true,
        "previewChannel": false,
        "updateChannel": "stable",
        "aiConsent": "declined",
        "crashReportingEnabled": true,
        "telemetryConsent": false,
        "notificationPrefs": {
            "enabled": true,
            "notificationsEnabled": true,
            "dndEnabled": false,
            "sound": true,
            "soundEnabled": true,
            "soundVolume": 70,
            "categories": {
                "security": true,
                "scanner": true,
                "maintenance": true,
                "network": true,
                "vpn": true,
                "vault": true,
                "updater": true,
                "system": true
            }
        }
    })
}

pub fn load_profile() -> Value {
    let _g = STORE_LOCK.lock().ok();
    let p = profile_path();
    let mut base = default_profile();
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            if let Some(obj) = base.as_object_mut() {
                for (k, v) in map {
                    obj.insert(k, v);
                }
            }
        }
    }
    base
}

pub fn save_profile_patch(patch: &Value) -> Value {
    let _g = STORE_LOCK.lock().ok();
    let p = profile_path();
    let mut cur = default_profile();
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            if let Some(obj) = cur.as_object_mut() {
                for (k, v) in map {
                    obj.insert(k, v);
                }
            }
        }
    }
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    if let Ok(s) = serde_json::to_string_pretty(&cur) {
        let tmp = p.with_extension("json.tmp");
        if fs::write(&tmp, s).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
    cur
}

pub fn get_bool(key: &str, default: bool) -> bool {
    load_profile()
        .get(key)
        .and_then(|v| v.as_bool())
        .unwrap_or(default)
}

pub fn get_str(key: &str, default: &str) -> String {
    load_profile()
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| default.to_string())
}

/// Retourne un identifiant opaque d'installation (UUID v4 sans donnée personnelle)
/// utilisé comme `userKey` pour isoler le rate-limit Eva par utilisateur.
pub fn get_or_create_install_id() -> String {
    let existing = get_str("installId", "");
    if existing.len() >= 16 {
        return existing;
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    save_profile_patch(&json!({ "installId": id }));
    id
}

pub fn get_notification_history() -> Vec<Value> {
    let _g = STORE_LOCK.lock().ok();
    fs::read_to_string(notifications_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .unwrap_or_default()
}

pub fn save_notification_history(items: &[Value]) {
    let _g = STORE_LOCK.lock().ok();
    let trimmed = if items.len() > 100 { &items[..100] } else { items };
    if let Ok(s) = serde_json::to_string_pretty(trimmed) {
        let _ = fs::write(notifications_path(), s);
    }
}

pub fn push_notification(
    category: &str,
    severity: &str,
    title: &str,
    message: &str,
    action_tab: Option<&str>,
) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let item = json!({
        "id": id,
        "category": category,
        "severity": severity,
        "title": title,
        "message": message,
        "timestamp": now,
        "read": false,
        "actionTarget": action_tab.map(|t| json!({ "tab": t }))
    });
    let mut hist = get_notification_history();
    hist.insert(0, item.clone());
    save_notification_history(&hist);
    item
}

pub fn mark_notifications_read(ids: Option<&[String]>) -> Vec<Value> {
    let mut hist = get_notification_history();
    for item in &mut hist {
        if let Some(obj) = item.as_object_mut() {
            match ids {
                None => {
                    obj.insert("read".into(), json!(true));
                }
                Some(list) => {
                    if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                        if list.iter().any(|x| x == id) {
                            obj.insert("read".into(), json!(true));
                        }
                    }
                }
            }
        }
    }
    save_notification_history(&hist);
    hist
}

pub fn clear_notifications() {
    save_notification_history(&[]);
}

/// Migration idempotente des données héritées Electron (`%APPDATA%\AstralVanguard` et sous-dossiers)
/// vers `%APPDATA%\vanguard-core\` sans jamais écraser les données existantes.
pub fn migrate_legacy_data_once() {
    let app_dir = win_util::app_data_dir();
    let roaming = app_dir.parent().map(std::path::PathBuf::from).unwrap_or_else(|| app_dir.clone());
    let legacy_root = roaming.join("AstralVanguard");

    // 1. Importer user-profile.json si profile.json n'existe pas encore
    let p_path = profile_path();
    if !p_path.exists() {
        let legacy_profile = legacy_root.join("user-profile.json");
        if let Ok(raw) = fs::read_to_string(&legacy_profile) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                let patch = Value::Object(map);
                let _ = save_profile_patch(&patch);
            }
        }
    }

    // 2. Importer l'historique des notifications Electron si notifications.json absent/vide
    let n_path = notifications_path();
    let notif_empty = fs::read_to_string(&n_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .map(|v| v.is_empty())
        .unwrap_or(true);
    if notif_empty {
        for cand in [
            app_dir.join("AstralVanguard").join("notifications_history.json"),
            legacy_root.join("AstralVanguard").join("notifications_history.json"),
            legacy_root.join("notifications_history.json"),
        ] {
            if let Ok(raw) = fs::read_to_string(&cand) {
                if let Ok(items) = serde_json::from_str::<Vec<Value>>(&raw) {
                    if !items.is_empty() {
                        save_notification_history(&items);
                        break;
                    }
                }
            }
        }
    }

    // 3. Copier les éléments de quarantaine hérités sans écraser
    let legacy_q = legacy_root.join("quarantine");
    if legacy_q.is_dir() {
        let dst_q = app_dir.join("quarantine");
        let _ = fs::create_dir_all(&dst_q);
        if let Ok(entries) = fs::read_dir(&legacy_q) {
            for e in entries.flatten() {
                let src = e.path();
                if src.is_file() {
                    let dst = dst_q.join(e.file_name());
                    if !dst.exists() {
                        let _ = fs::copy(&src, &dst);
                    }
                }
            }
        }
    }

    // 4. Importer scanner_config.json hérité si scannerConfig est absent de profile.json
    let cur = load_profile();
    if cur.get("scannerConfig").is_none() {
        let leg_sc = legacy_root.join("scanner_config.json");
        if let Ok(raw) = fs::read_to_string(&leg_sc) {
            if let Ok(cfg) = serde_json::from_str::<Value>(&raw) {
                if cfg.is_object() {
                    let _ = save_profile_patch(&json!({ "scannerConfig": cfg }));
                }
            }
        }
    }

    // 5. Synchroniser l'autostart Windows et nettoyer les clés mortes Electron
    let had_legacy_run = win_util::cleanup_legacy_autostart_keys();
    let want_autostart = load_profile()
        .get("openAtLogin")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if want_autostart || had_legacy_run {
        let _ = win_util::set_autostart(true);
        if had_legacy_run && !want_autostart {
            let _ = save_profile_patch(&json!({ "openAtLogin": true }));
        }
    }

    // 6. Réappliquer RUNASADMIN si l'utilisateur avait activé le mode admin persistant
    if load_profile()
        .get("preferAdmin")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        && !win_util::is_admin_persistent()
    {
        win_util::set_admin_persistent(true);
    }
}
