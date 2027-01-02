// Sentinelle de téléchargements temps réel (notify + politique 2 niveaux Orange/Rouge + index scanId complet)

use crate::{desktop_notifier, profile, win_util, yara};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};

const EICAR_STR: &str =
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static HISTORY_LOCK: Mutex<()> = Mutex::new(());
static SCAN_INDEX: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
static ALLOWLIST: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static WATCH_RELOAD_SIGNAL: AtomicBool = AtomicBool::new(false);

fn scan_index() -> &'static Mutex<HashMap<String, Value>> {
    SCAN_INDEX.get_or_init(|| {
        let mut map = HashMap::new();
        if let Ok(raw) = fs::read_to_string(history_path()) {
            if let Ok(items) = serde_json::from_str::<Vec<Value>>(&raw) {
                for it in items {
                    if let Some(id) = it.get("scanId").and_then(|v| v.as_str()) {
                        map.insert(id.to_string(), it);
                    }
                }
            }
        }
        Mutex::new(map)
    })
}

fn allowed_downloads_path() -> PathBuf {
    win_util::app_data_dir().join("allowed_downloads.json")
}

fn sha256_file_hex(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut f = fs::File::open(path).ok()?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        match f.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => h.update(&buf[..n]),
            Err(_) => return None,
        }
    }
    Some(hex::encode(h.finalize()))
}

fn load_allowlist_entries() -> Vec<Value> {
    let mut entries: Vec<Value> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let roaming = win_util::app_data_dir()
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(win_util::app_data_dir);
    let candidates = [
        allowed_downloads_path(),
        roaming.join("AstralVanguard").join("allowed_downloads.json"),
    ];

    for fp in candidates {
        if let Ok(raw) = fs::read_to_string(&fp) {
            if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
                for item in arr {
                    let cp = item["canonicalPath"].as_str().unwrap_or("").to_lowercase();
                    let sh = item["sha256"].as_str().unwrap_or("").to_lowercase();
                    let key = format!("{cp}|{sh}");
                    if (!cp.is_empty() || !sh.is_empty()) && seen_keys.insert(key) {
                        entries.push(item);
                    }
                }
            }
        }
    }

    // Fusionner les éventuels chemins hérités de profile.json -> scannerAllowlist
    if let Some(arr) = profile::load_profile()
        .get("scannerAllowlist")
        .and_then(|v| v.as_array())
    {
        for x in arr {
            if let Some(s) = x.as_str() {
                let lc = s.to_lowercase();
                let key = format!("{lc}|");
                if !lc.is_empty() && seen_keys.insert(key) {
                    entries.push(json!({
                        "sha256": "",
                        "canonicalPath": s,
                        "fileName": Path::new(s).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                        "allowedAtUtc": chrono::Utc::now().to_rfc3339()
                    }));
                }
            }
        }
    }

    entries
}

fn save_allowlist_entries(entries: &[Value]) {
    if let Ok(s) = serde_json::to_string_pretty(entries) {
        let _ = fs::write(allowed_downloads_path(), s);
    }
}

fn allowlist() -> &'static Mutex<HashSet<String>> {
    ALLOWLIST.get_or_init(|| {
        let mut set = HashSet::new();
        for item in load_allowlist_entries() {
            if let Some(cp) = item["canonicalPath"].as_str().filter(|s| !s.is_empty()) {
                set.insert(cp.to_lowercase());
            }
            if let Some(sh) = item["sha256"].as_str().filter(|s| !s.is_empty()) {
                set.insert(format!("sha256:{}", sh.to_lowercase()));
            }
        }
        Mutex::new(set)
    })
}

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

fn default_config_obj() -> Value {
    let dl = downloads_dir().to_string_lossy().to_string();
    json!({
        "enabled": true,
        "watchFolder": dl.clone(),
        "watchDirs": [dl],
        "autoQuarantineThreats": true,
        "notifyOnClean": false,
        "showModalEvenIfSafe": false,
        "watchUsb": true,
        "usbScanEnabled": true,
        "soundEnabled": true,
        "discreteMode": "window"
    })
}

fn read_merged_config() -> Value {
    let mut cfg = default_config_obj();
    if let Some(saved) = profile::load_profile().get("scannerConfig").and_then(|v| v.as_object()) {
        if let Some(dst) = cfg.as_object_mut() {
            for (k, v) in saved {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    cfg
}

pub fn get_config() -> Value {
    let cfg = read_merged_config();
    let mut out = cfg.clone();
    if let Some(o) = out.as_object_mut() {
        o.insert("success".into(), json!(true));
        o.insert("config".into(), cfg);
    }
    out
}

pub fn save_config(patch: &Value) -> Value {
    let mut cfg = read_merged_config();
    if let (Some(dst), Some(src)) = (cfg.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
            match k.as_str() {
                "usbScanEnabled" => { dst.insert("watchUsb".into(), v.clone()); }
                "watchUsb" => { dst.insert("usbScanEnabled".into(), v.clone()); }
                "showModalEvenIfSafe" => { dst.insert("notifyOnClean".into(), v.clone()); }
                "notifyOnClean" => { dst.insert("showModalEvenIfSafe".into(), v.clone()); }
                "watchDirs" => {
                    if let Some(first) = v.as_array().and_then(|a| a.first()).and_then(|x| x.as_str()) {
                        dst.insert("watchFolder".into(), json!(first));
                    }
                }
                "watchFolder" => {
                    if let Some(s) = v.as_str() {
                        dst.insert("watchDirs".into(), json!([s]));
                    }
                }
                _ => {}
            }
        }
    }
    profile::save_profile_patch(&json!({ "scannerConfig": cfg }));
    WATCH_RELOAD_SIGNAL.store(true, Ordering::SeqCst);
    let mut out = cfg.clone();
    if let Some(o) = out.as_object_mut() {
        o.insert("success".into(), json!(true));
        o.insert("config".into(), cfg);
    }
    out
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
    if let Some(id) = entry.get("scanId").and_then(|v| v.as_str()) {
        if let Ok(mut idx) = scan_index().lock() {
            idx.insert(id.to_string(), entry.clone());
        }
    }
    let _g = HISTORY_LOCK.lock().ok();
    let mut items: Vec<Value> = fs::read_to_string(history_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Some(id) = entry.get("scanId").and_then(|v| v.as_str()) {
        items.retain(|x| x.get("scanId").and_then(|v| v.as_str()) != Some(id));
    }
    items.insert(0, entry);
    items.truncate(100);
    if let Ok(s) = serde_json::to_string_pretty(&items) {
        let _ = fs::write(history_path(), s);
    }
}

fn update_scan_status(scan_id: &str, status: &str, action_taken: Option<&str>, quarantine_id: Option<String>) -> Option<Value> {
    let updated = {
        let mut idx = scan_index().lock().ok()?;
        let entry = idx.get_mut(scan_id)?;
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("status".into(), json!(status));
            if let Some(act) = action_taken {
                obj.insert("actionTaken".into(), json!(act));
                if act == "allowed" || act == "restored" {
                    obj.insert("userAllowed".into(), json!(true));
                }
            }
            if let Some(qid) = quarantine_id {
                obj.insert("quarantineId".into(), json!(qid));
            }
        }
        entry.clone()
    };
    append_history(updated.clone());
    Some(updated)
}

fn lock_suspicious_exec(path: &Path) {
    let _ = win_util::cmd_hidden("icacls")
        .args([&path.to_string_lossy().to_string(), "/deny", "*S-1-1-0:(X)"])
        .output();
}

fn unlock_suspicious_exec(path: &Path) {
    let _ = win_util::cmd_hidden("icacls")
        .args([&path.to_string_lossy().to_string(), "/remove:d", "*S-1-1-0"])
        .output();
}

pub fn quarantine_file(path: &Path, reason: &str) -> Result<String, String> {
    if !path.exists() {
        return Err("Fichier introuvable.".into());
    }
    unlock_suspicious_exec(path);
    let id = uuid::Uuid::new_v4().to_string();
    let q_file = quarantine_dir().join(format!("{id}.vanguard_quarantine"));
    let meta_file = quarantine_dir().join(format!("{id}.meta.json"));
    let orig_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    fs::rename(path, &q_file)
        .or_else(|_| fs::copy(path, &q_file).and_then(|_| fs::remove_file(path)))
        .map_err(|e| e.to_string())?;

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
                    if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
                        if let Some(o) = v.as_object_mut() {
                            if !o.contains_key("threatName") {
                                let r = o.get("reason").cloned().unwrap_or_else(|| json!("Menace détectée"));
                                o.insert("threatName".into(), r);
                            }
                        }
                        items.push(v);
                    }
                }
            }
        }
    }
    items.sort_by(|a, b| b["quarantinedAt"].as_i64().cmp(&a["quarantinedAt"].as_i64()));
    json!({ "success": true, "items": items, "quarantine": items })
}

pub fn restore_threat(quarantine_id: &str) -> Value {
    restore_threat_with_scan(quarantine_id, None)
}

pub fn restore_threat_with_scan(quarantine_id: &str, scan_id: Option<&str>) -> Value {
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
    // Ajouter en allowlist AVANT la restauration pour éviter toute boucle de re-quarantaine immédiate par notify
    let sha_opt = sha256_file_hex(&q_file);
    if let Ok(mut al) = allowlist().lock() {
        al.insert(orig.to_lowercase());
        if let Some(ref s) = sha_opt {
            al.insert(format!("sha256:{}", s.to_lowercase()));
        }
    }
    let mut entries = load_allowlist_entries();
    let orig_lc = orig.to_lowercase();
    entries.retain(|x| x["canonicalPath"].as_str().unwrap_or("").to_lowercase() != orig_lc);
    entries.push(json!({
        "sha256": sha_opt.unwrap_or_default(),
        "canonicalPath": orig,
        "fileName": Path::new(orig).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "allowedAtUtc": chrono::Utc::now().to_rfc3339()
    }));
    save_allowlist_entries(&entries);
    let res = fs::rename(&q_file, orig)
        .or_else(|_| fs::copy(&q_file, orig).and_then(|_| fs::remove_file(&q_file)));
    match res {
        Ok(_) => {
            unlock_suspicious_exec(Path::new(orig));
            let _ = fs::remove_file(&meta_file);
            if let Some(sid) = scan_id.filter(|s| !s.is_empty()) {
                let _ = update_scan_status(sid, "safe", Some("restored"), None);
            } else {
                let match_id = scan_index().lock().ok().and_then(|idx| {
                    idx.iter()
                        .find(|(_, v)| v.get("quarantineId").and_then(|q| q.as_str()) == Some(quarantine_id))
                        .map(|(k, _)| k.clone())
                });
                if let Some(sid) = match_id {
                    let _ = update_scan_status(&sid, "safe", Some("restored"), None);
                }
            }
            json!({ "success": true, "restoredPath": orig })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn purge_threat(quarantine_id: &str) -> Value {
    purge_threat_with_scan(quarantine_id, None)
}

pub fn purge_threat_with_scan(quarantine_id: &str, scan_id: Option<&str>) -> Value {
    let q_file = quarantine_dir().join(format!("{quarantine_id}.vanguard_quarantine"));
    let meta_file = quarantine_dir().join(format!("{quarantine_id}.meta.json"));
    let _ = fs::remove_file(&q_file);
    let _ = fs::remove_file(&meta_file);
    if let Some(sid) = scan_id.filter(|s| !s.is_empty()) {
        let _ = update_scan_status(sid, "deleted", Some("deleted"), None);
    } else {
        let match_id = scan_index().lock().ok().and_then(|idx| {
            idx.iter()
                .find(|(_, v)| v.get("quarantineId").and_then(|q| q.as_str()) == Some(quarantine_id))
                .map(|(k, _)| k.clone())
        });
        if let Some(sid) = match_id {
            let _ = update_scan_status(&sid, "deleted", Some("deleted"), None);
        }
    }
    json!({ "success": true })
}

pub fn quarantine_by_scan_id(scan_id: &str) -> Value {
    let entry = scan_index().lock().ok().and_then(|m| m.get(scan_id).cloned());
    let Some(e) = entry else {
        return json!({ "success": false, "error": "Analyse introuvable." });
    };
    let fp = e["filePath"].as_str().unwrap_or("");
    let reason = e["reason"].as_str().unwrap_or("Mis en quarantaine par l'utilisateur");
    match quarantine_file(Path::new(fp), reason) {
        Ok(qid) => {
            let _ = update_scan_status(scan_id, "quarantined", Some("quarantined"), Some(qid.clone()));
            json!({ "success": true, "scanId": scan_id, "quarantineId": qid })
        }
        Err(err) => json!({ "success": false, "error": err }),
    }
}

pub fn delete_by_scan_id(scan_id: &str) -> Value {
    let entry = scan_index().lock().ok().and_then(|m| m.get(scan_id).cloned());
    let Some(e) = entry else {
        return json!({ "success": false, "error": "Analyse introuvable." });
    };
    let fp = PathBuf::from(e["filePath"].as_str().unwrap_or(""));
    if fp.exists() {
        unlock_suspicious_exec(&fp);
        if let Err(err) = fs::remove_file(&fp) {
            return json!({ "success": false, "error": err.to_string() });
        }
    }
    let _ = update_scan_status(scan_id, "deleted", Some("deleted"), None);
    json!({ "success": true, "scanId": scan_id })
}

pub fn allow_by_scan_id(scan_id: &str) -> Value {
    let entry = scan_index().lock().ok().and_then(|m| m.get(scan_id).cloned());
    let Some(e) = entry else {
        return json!({ "success": false, "error": "Analyse introuvable." });
    };
    let fp = e["filePath"].as_str().unwrap_or("");
    let path_obj = Path::new(fp);
    unlock_suspicious_exec(path_obj);
    let sha = sha256_file_hex(path_obj).unwrap_or_default();
    if let Ok(mut al) = allowlist().lock() {
        al.insert(fp.to_lowercase());
        if !sha.is_empty() {
            al.insert(format!("sha256:{}", sha.to_lowercase()));
        }
    }
    // Persister au format rétrocompatible Electron allowed_downloads.json
    let mut entries = load_allowlist_entries();
    let fp_lc = fp.to_lowercase();
    entries.retain(|x| x["canonicalPath"].as_str().unwrap_or("").to_lowercase() != fp_lc);
    entries.push(json!({
        "sha256": sha,
        "canonicalPath": fp,
        "fileName": path_obj.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "allowedAtUtc": chrono::Utc::now().to_rfc3339()
    }));
    save_allowlist_entries(&entries);
    let saved_paths: Vec<String> = entries
        .iter()
        .filter_map(|x| x["canonicalPath"].as_str().map(|s| s.to_lowercase()))
        .collect();
    profile::save_profile_patch(&json!({ "scannerAllowlist": saved_paths }));
    let _ = update_scan_status(scan_id, "safe", Some("allowed"), None);
    json!({ "success": true, "scanId": scan_id })
}

pub fn launch_by_scan_id(scan_id: &str) -> Value {
    let entry = scan_index().lock().ok().and_then(|m| m.get(scan_id).cloned());
    let Some(e) = entry else {
        return json!({ "success": false, "error": "Analyse introuvable." });
    };
    let fp = e["filePath"].as_str().unwrap_or("");
    let p = Path::new(fp);
    if !p.exists() {
        return json!({ "success": false, "error": "Fichier introuvable." });
    }
    unlock_suspicious_exec(p);
    match win_util::cmd_hidden("explorer.exe").arg(fp).spawn() {
        Ok(_) => json!({ "success": true }),
        Err(err) => json!({ "success": false, "error": err.to_string() }),
    }
}

pub fn open_folder_by_scan_id(scan_id: &str) -> Value {
    let entry = scan_index().lock().ok().and_then(|m| m.get(scan_id).cloned());
    let Some(e) = entry else {
        return json!({ "success": false, "error": "Analyse introuvable." });
    };
    let fp = Path::new(e["filePath"].as_str().unwrap_or(""));
    let arg = if fp.exists() {
        format!("/select,\"{}\"", fp.to_string_lossy())
    } else {
        fp.parent().unwrap_or_else(|| Path::new(".")).to_string_lossy().to_string()
    };
    match win_util::cmd_hidden("explorer.exe").raw_arg(&arg).spawn() {
        Ok(_) => json!({ "success": true }),
        Err(err) => json!({ "success": false, "error": err.to_string() }),
    }
}

pub fn scan_file(path: &Path) -> Value {
    if !path.exists() {
        return json!({ "success": false, "error": "Fichier introuvable." });
    }
    let path_lc = path.to_string_lossy().to_lowercase();
    let file_sha = sha256_file_hex(path).map(|s| format!("sha256:{}", s.to_lowercase()));
    let is_allowed = allowlist()
        .lock()
        .ok()
        .map(|a| a.contains(&path_lc) || file_sha.as_ref().map(|h| a.contains(h)).unwrap_or(false))
        .unwrap_or(false);
    if is_allowed {
        let fname = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let ext = path.extension().and_then(|e| e.to_str()).map(|s| format!(".{}", s.to_lowercase())).unwrap_or_default();
        let sid = uuid::Uuid::new_v4().to_string();
        return json!({
            "success": true,
            "id": sid,
            "scanId": sid,
            "status": "safe",
            "verdict": "clean",
            "actionTaken": "allowed",
            "filePath": path.to_string_lossy().to_string(),
            "fileName": fname,
            "ext": ext,
            "extension": ext
        });
    }

    let scan_started = std::time::Instant::now();
    let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut res = yara::scan_file_heuristics(path);
    let scan_duration_ms = scan_started.elapsed().as_millis() as u64;
    let scan_id = uuid::Uuid::new_v4().to_string();
    let is_threat = res["isThreat"].as_bool().unwrap_or(false);
    let is_suspicious = res["isSuspicious"].as_bool().unwrap_or(false);
    let reason = res["reason"].as_str().unwrap_or("").to_string();
    let mut quarantine_id: Option<String> = None;
    let mut auto_quarantined = false;

    if is_threat && get_config()["autoQuarantineThreats"].as_bool().unwrap_or(true) {
        if let Ok(qid) = quarantine_file(path, &reason) {
            quarantine_id = Some(qid);
            auto_quarantined = true;
        }
    } else if is_suspicious {
        // Politique Orange : verrou temporaire d'exécution réversible
        lock_suspicious_exec(path);
    }

    let ext = path.extension().and_then(|e| e.to_str()).map(|s| format!(".{}", s.to_lowercase())).unwrap_or_default();
    if let Some(obj) = res.as_object_mut() {
        obj.insert("success".into(), json!(true));
        obj.insert("id".into(), json!(scan_id));
        obj.insert("scanId".into(), json!(scan_id));
        obj.insert("ext".into(), json!(ext));
        obj.insert("extension".into(), json!(ext));
        obj.insert("sizeBytes".into(), json!(size_bytes));
        obj.insert("scanDurationMs".into(), json!(scan_duration_ms));
        obj.insert("executionHeld".into(), json!(is_suspicious));
        let cfg_now = get_config();
        let show_safe = cfg_now["showModalEvenIfSafe"].as_bool().unwrap_or(false);
        let discrete_mode = cfg_now["discreteMode"].as_str().unwrap_or("window");
        obj.insert("discreteMode".into(), json!(discrete_mode));
        obj.insert(
            "shouldDisplayModal".into(),
            json!(discrete_mode != "notification" && (is_threat || is_suspicious || show_safe)),
        );
        obj.insert("threatName".into(), json!(reason));
        obj.insert("timestamp".into(), json!(chrono::Utc::now().timestamp_millis()));
        obj.insert("quarantineId".into(), json!(quarantine_id));
        obj.insert("autoQuarantined".into(), json!(auto_quarantined));
        // NULL tant que l'utilisateur n'a pas effectué d'action explicite (permet à SecurityTab d'afficher les boutons d'action)
        obj.insert("actionTaken".into(), Value::Null);
        // Statuts alignés sur DownloadScanModal & SecurityTab (jamais undefined)
        obj.insert(
            "status".into(),
            json!(if is_threat {
                "threat"
            } else if is_suspicious {
                "suspect"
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

fn configured_watch_dirs() -> Vec<PathBuf> {
    let cfg = get_config();
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(arr) = cfg.get("watchDirs").and_then(|v| v.as_array()) {
        for x in arr {
            if let Some(s) = x.as_str() {
                let p = PathBuf::from(s.trim());
                if p.exists() && p.is_dir() && !dirs.iter().any(|d| d.to_string_lossy().eq_ignore_ascii_case(&p.to_string_lossy())) {
                    dirs.push(p);
                }
            }
        }
    }
    if dirs.is_empty() {
        let fallback = cfg
            .get("watchFolder")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(downloads_dir);
        if fallback.exists() {
            dirs.push(fallback);
        }
    }
    dirs
}

fn removable_drives() -> HashSet<String> {
    let mut out = HashSet::new();
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::Storage::FileSystem::GetDriveTypeW;
        use windows_core::PCWSTR;
        for b in b'A'..=b'Z' {
            let root = format!("{}:\\", b as char);
            let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
            // DRIVE_REMOVABLE = 2
            if GetDriveTypeW(PCWSTR(wide.as_ptr())) == 2 {
                out.insert(root);
            }
        }
    }
    out
}

pub fn start_watcher_with_emit(emit: Arc<dyn Fn(&str, Value) + Send + Sync>) -> Result<(), String> {
    if WATCHER_STARTED.swap(true, Ordering::SeqCst) {
        return Ok(());
    }

    // Surveilleur de clés USB amovibles (poll léger toutes les 3 s, activé uniquement si usbScanEnabled)
    let emit_usb = emit.clone();
    std::thread::spawn(move || {
        let mut known = removable_drives();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let current = removable_drives();
            if get_config()["usbScanEnabled"].as_bool().unwrap_or(true) {
                for drv in current.difference(&known) {
                    desktop_notifier::notify_dedup(
                        "scanner",
                        "info",
                        &format!("Périphérique USB détecté ({drv})"),
                        "Analyse de sécurité prête — ouvrez Sécurité pour inspecter ce lecteur.",
                        &format!("usb:{drv}"),
                        Some("security"),
                    );
                    emit_usb("download-scanner:usb-detected", json!({ "drive": drv }));
                }
            }
            known = current;
        }
    });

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
        let mut watched: Vec<PathBuf> = configured_watch_dirs();
        for d in &watched {
            let _ = watcher.watch(d, RecursiveMode::NonRecursive);
        }
        let mut recent_scans: HashMap<String, (u64, u64, std::time::Instant)> = HashMap::new();
        loop {
            if WATCH_RELOAD_SIGNAL.swap(false, Ordering::SeqCst) {
                let next_dirs = configured_watch_dirs();
                for old in &watched {
                    if !next_dirs.iter().any(|n| n.to_string_lossy().eq_ignore_ascii_case(&old.to_string_lossy())) {
                        let _ = watcher.unwatch(old);
                    }
                }
                for d in &next_dirs {
                    if !watched.iter().any(|o| o.to_string_lossy().eq_ignore_ascii_case(&d.to_string_lossy())) {
                        let _ = watcher.watch(d, RecursiveMode::NonRecursive);
                    }
                }
                watched = next_dirs;
            }
            let ev = match rx.recv_timeout(std::time::Duration::from_millis(800)) {
                Ok(e) => e,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            };
            if !get_config()["enabled"].as_bool().unwrap_or(true) {
                continue;
            }
            // Ignorer les événements Modify(Metadata(_)) (ex. icacls du scanner) pour éviter toute boucle infinie
            if matches!(ev.kind, EventKind::Modify(notify::event::ModifyKind::Metadata(_))) {
                continue;
            }
            if matches!(ev.kind, EventKind::Create(_) | EventKind::Modify(_)) {
                for p in ev.paths {
                    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                    if name.ends_with(".crdownload") || name.ends_with(".part") || name.ends_with(".tmp") || name.ends_with(".opdownload") {
                        continue;
                    }
                    if p.is_file() {
                        std::thread::sleep(std::time::Duration::from_millis(280));
                        let Ok(meta) = fs::metadata(&p) else { continue };
                        let sz_raw = meta.len();
                        let mtime_secs = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let key = p.to_string_lossy().to_lowercase();
                        let now = std::time::Instant::now();
                        if let Some((prev_sz, prev_mt, prev_at)) = recent_scans.get(&key) {
                            if *prev_sz == sz_raw && *prev_mt == mtime_secs && now.duration_since(*prev_at) < std::time::Duration::from_millis(2500) {
                                continue;
                            }
                        }
                        if recent_scans.len() > 256 {
                            recent_scans.retain(|_, (_, _, t)| now.duration_since(*t) < std::time::Duration::from_secs(30));
                        }
                        recent_scans.insert(key, (sz_raw, mtime_secs, now));
                        let fname_raw = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                        let ext_raw = p.extension().and_then(|e| e.to_str()).map(|s| format!(".{}", s.to_lowercase())).unwrap_or_default();
                        let cfg_now = get_config();
                        let discrete_mode = cfg_now["discreteMode"].as_str().unwrap_or("window");
                        if discrete_mode != "notification" {
                            emit("download-scanner:scan-start", json!({
                                "filePath": p.to_string_lossy().to_string(),
                                "fileName": fname_raw,
                                "sizeBytes": sz_raw,
                                "ext": ext_raw,
                                "discreteMode": discrete_mode
                            }));
                        }
                        let res = scan_file(&p);
                        let notify_clean = cfg_now["notifyOnClean"].as_bool().unwrap_or(false);
                        let sound_on = cfg_now["soundEnabled"].as_bool().unwrap_or(true);
                        let verdict = res["verdict"].as_str().unwrap_or("clean");
                        let fname = res["fileName"].as_str().unwrap_or("Fichier");
                        let reason = res["reason"].as_str().unwrap_or("Analyse de sécurité");
                        if verdict == "threat" || res["isThreat"].as_bool().unwrap_or(false) {
                            let auto_q = res["autoQuarantined"].as_bool().unwrap_or(false);
                            let _ = sound_on;
                            desktop_notifier::notify_dedup(
                                "scanner",
                                "critical",
                                &format!("Menace détectée : {fname}"),
                                &if auto_q {
                                    format!("{reason} — Placé en quarantaine automatiquement.")
                                } else {
                                    format!("{reason} — Action recommandée dans Sécurité.")
                                },
                                &format!("dl-threat:{fname}"),
                                Some("security"),
                            );
                        } else if verdict == "suspicious" || res["isSuspicious"].as_bool().unwrap_or(false) {
                            desktop_notifier::notify_dedup(
                                "scanner",
                                "warning",
                                &format!("Fichier suspect : {fname}"),
                                &format!("{reason} — Exécution verrouillée en attente de votre choix."),
                                &format!("dl-susp:{fname}"),
                                Some("security"),
                            );
                        } else if notify_clean {
                            desktop_notifier::notify_dedup(
                                "scanner",
                                "success",
                                &format!("Téléchargement vérifié : {fname}"),
                                "Aucune menace détectée dans ce fichier.",
                                &format!("dl-clean:{fname}"),
                                Some("security"),
                            );
                        }
                        // Toujours émettre scan-complete pour débloquer DownloadScanModal même si le fichier est sain
                        emit("download-scanner:scan-complete", res);
                        let hist_arr = get_history()["history"].clone();
                        emit("download-scanner:history-updated", hist_arr);
                    }
                }
            }
        }
    });
    Ok(())
}

// Import trait CommandExt pour raw_arg sur explorer /select
use std::os::windows::process::CommandExt;
