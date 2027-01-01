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
        "notificationPrefs": {
            "enabled": true,
            "dndEnabled": false,
            "sound": false,
            "categories": {
                "security": true,
                "download": true,
                "gaming": true,
                "network": true,
                "vpn": true,
                "vault": true,
                "updater": true,
                "maintenance": true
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
