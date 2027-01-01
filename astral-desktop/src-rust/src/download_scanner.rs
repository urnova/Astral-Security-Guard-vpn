// Sentinelle de téléchargements temps réel (notify + heuristique/YARA + quarantaine 2 niveaux)

use crate::{profile, win_util, yara};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

const EICAR_STR: &str =
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static HISTORY_LOCK: Mutex<()> = Mutex::new(());

fn quarantine_dir() -> PathBuf {
    let d = win_util::app_data_dir().join("quarantine");
    let _ = fs::create_dir_all(&d);
    d
}

fn history_path() -> PathBuf {
    win_util::app_data_dir().join("scanner-history.json")
}

fn downloads_dir() -> PathBuf {
    let user = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    user.join("Downloads")
}

pub fn get_config() -> Value {
    let p = profile::load_profile();
    p.get("scannerConfig").cloned().unwrap_or_else(|| {
        json!({
            "enabled": true,
            "watchFolder": downloads_dir().to_string_lossy().to_string(),
            "autoQuarantineThreats": true,
            "notifyOnClean": false,
            "watchUsb": true
        })
    })
}

pub fn save_config(cfg: &Value) -> Value {
    profile::save_profile_patch(&json!({ "scannerConfig": cfg }));
    json!({ "success": true, "config": cfg })
}

pub fn get_history() -> Value {
    let _g = HISTORY_LOCK.lock().ok();
    let items: Vec<Value> = fs::read_to_string(history_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    json!({ "success": true, "history": items })
}

fn append_history(entry: Value) {
    let _g = HISTORY_LOCK.lock().ok();
    let mut items: Vec<Value> = fs::read_to_string(history_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    items.insert(0, entry);
    items.truncate(100);
    if let Ok(s) = serde_json::to_string_pretty(&items) {
        let _ = fs::write(history_path(), s);
    }
}

pub fn quarantine_file(path: &Path, reason: &str) -> Result<String, String> {
    if !path.exists() {
        return Err("Fichier introuvable.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let q_file = quarantine_dir().join(format!("{id}.vanguard_quarantine"));
    let meta_file = quarantine_dir().join(format!("{id}.meta.json"));
    let orig_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    fs::rename(path, &q_file).or_else(|_| {
        fs::copy(path, &q_file).and_then(|_| fs::remove_file(path))
    }).map_err(|e| e.to_string())?;

    let meta = json!({
        "id": id,
        "originalPath": path.to_string_lossy().to_string(),
        "fileName": orig_name,
        "reason": reason,
        "quarantinedAt": chrono::Utc::now().timestamp_millis()
    });
    let _ = fs::write(&meta_file, serde_json::to_string_pretty(&meta).unwrap_or_default());
    Ok(id)
}

pub fn get_quarantine() -> Value {
    let mut items = Vec::new();
    if let Ok(entries) = fs::read_dir(quarantine_dir()) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) == Some("json") {
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                        items.push(v);
                    }
                }
            }
        }
    }
    json!({ "success": true, "items": items, "quarantine": items })
}

pub fn restore_threat(quarantine_id: &str) -> Value {
    let q_file = quarantine_dir().join(format!("{quarantine_id}.vanguard_quarantine"));
    let meta_file = quarantine_dir().join(format!("{quarantine_id}.meta.json"));
    let Ok(raw) = fs::read_to_string(&meta_file) else {
        return json!({ "success": false, "error": "Entrée de quarantaine introuvable." });
    };
    let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
        return json!({ "success": false, "error": "Métadonnées corrompues." });
    };
    let orig = meta.get("originalPath").and_then(|v| v.as_str()).unwrap_or("");
    if orig.is_empty() {
        return json!({ "success": false, "error": "Chemin d'origine manquant." });
    }
    let res = fs::rename(&q_file, orig).or_else(|_| {
        fs::copy(&q_file, orig).and_then(|_| fs::remove_file(&q_file))
    });
    match res {
        Ok(_) => {
            let _ = fs::remove_file(&meta_file);
            json!({ "success": true, "restoredPath": orig })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn purge_threat(quarantine_id: &str) -> Value {
    let q_file = quarantine_dir().join(format!("{quarantine_id}.vanguard_quarantine"));
    let meta_file = quarantine_dir().join(format!("{quarantine_id}.meta.json"));
    let _ = fs::remove_file(&q_file);
    let _ = fs::remove_file(&meta_file);
    json!({ "success": true })
}

pub fn scan_file(path: &Path) -> Value {
    if !path.exists() {
        return json!({ "success": false, "error": "Fichier introuvable." });
    }
    let mut res = yara::scan_file_heuristics(path);
    let scan_id = uuid::Uuid::new_v4().to_string();
    let is_threat = res["isThreat"].as_bool().unwrap_or(false);
    let is_suspicious = res["isSuspicious"].as_bool().unwrap_or(false);
    let reason = res["reason"].as_str().unwrap_or("").to_string();
    let mut quarantine_id: Option<String> = None;

    if is_threat && get_config()["autoQuarantineThreats"].as_bool().unwrap_or(true) {
        if let Ok(qid) = quarantine_file(path, &reason) {
            quarantine_id = Some(qid);
        }
    }

    if let Some(obj) = res.as_object_mut() {
        obj.insert("success".into(), json!(true));
        obj.insert("scanId".into(), json!(scan_id));
        obj.insert("timestamp".into(), json!(chrono::Utc::now().timestamp_millis()));
        obj.insert("quarantineId".into(), json!(quarantine_id));
        obj.insert(
            "status".into(),
            json!(if is_threat {
                "quarantined"
            } else if is_suspicious {
                "suspicious"
            } else {
                "safe"
            }),
        );
    }
    append_history(res.clone());
    res
}

pub fn create_eicar_test_file() -> Value {
    let target = downloads_dir().join("vanguard-eicar-test.txt");
    match fs::write(&target, EICAR_STR) {
        Ok(_) => {
            let scan = scan_file(&target);
            json!({ "success": true, "path": target.to_string_lossy(), "scan": scan })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn start_watcher() -> Result<(), String> {
    if WATCHER_STARTED.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let folder = get_config()["watchFolder"]
        .as_str()
        .map(PathBuf::from)
        .unwrap_or_else(downloads_dir);
    if !folder.exists() {
        return Ok(());
    }

    std::thread::spawn(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let Ok(mut watcher): Result<RecommendedWatcher, _> = Watcher::new(
            move |res: Result<Event, notify::Error>| {
                if let Ok(ev) = res {
                    let _ = tx.send(ev);
                }
            },
            notify::Config::default(),
        ) else {
            return;
        };
        if watcher.watch(&folder, RecursiveMode::NonRecursive).is_err() {
            return;
        }
        for ev in rx {
            if !get_config()["enabled"].as_bool().unwrap_or(true) {
                continue;
            }
            if matches!(ev.kind, EventKind::Create(_) | EventKind::Modify(_)) {
                for p in ev.paths {
                    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                    if name.ends_with(".crdownload") || name.ends_with(".part") || name.ends_with(".tmp") {
                        continue;
                    }
                    if p.is_file() {
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        let _ = scan_file(&p);
                    }
                }
            }
        }
    });
    Ok(())
}
