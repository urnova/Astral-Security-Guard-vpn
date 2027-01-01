// Orchestrateur Microsoft Defender (MpCmdRun.exe / PowerShell masqué CREATE_NO_WINDOW)

use crate::{profile, win_util};
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

static SCAN_RUNNING: AtomicBool = AtomicBool::new(false);
static STATUS_CACHE: Mutex<Option<(i64, Value)>> = Mutex::new(None);

pub fn get_status() -> Value {
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(g) = STATUS_CACHE.lock() {
        if let Some((ts, ref v)) = *g {
            if now - ts < 15_000 {
                return v.clone();
            }
        }
    }

    let ps = r#"
$s = Get-MpComputerStatus -ErrorAction SilentlyContinue
if ($s) {
  @{
    realTimeEnabled = [bool]$s.RealTimeProtectionEnabled
    antivirusEnabled = [bool]$s.AntivirusEnabled
    behaviorMonitor = [bool]$s.BehaviorMonitorEnabled
    signatureVersion = "$($s.AntivirusSignatureVersion)"
    quickScanAge = [int]$s.QuickScanAge
    fullScanAge = [int]$s.FullScanAge
    isTamperProtected = [bool]$s.IsTamperProtected
  } | ConvertTo-Json -Compress
}
"#;
    let parsed: Value = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));

    let rt = parsed.get("realTimeEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let av = parsed.get("antivirusEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let res = json!({
        "success": true,
        "realTimeEnabled": rt,
        "realTimeProtection": rt,
        "antivirusEnabled": av,
        "behaviorMonitor": parsed.get("behaviorMonitor").and_then(|v| v.as_bool()).unwrap_or(true),
        "signatureVersion": parsed.get("signatureVersion").and_then(|v| v.as_str()).unwrap_or(""),
        "quickScanAge": parsed.get("quickScanAge").and_then(|v| v.as_i64()).unwrap_or(0),
        "fullScanAge": parsed.get("fullScanAge").and_then(|v| v.as_i64()).unwrap_or(0),
        "isTamperProtected": parsed.get("isTamperProtected").and_then(|v| v.as_bool()).unwrap_or(false),
        "threatsCount": 0,
        "scanning": SCAN_RUNNING.load(Ordering::SeqCst),
        "engine": "Microsoft Defender"
    });
    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = Some((now, res.clone()));
    }
    res
}

pub fn start_scan(scan_type: &str) -> Value {
    if SCAN_RUNNING.swap(true, Ordering::SeqCst) {
        return json!({ "success": false, "error": "Une analyse est déjà en cours." });
    }
    let st = if scan_type.eq_ignore_ascii_case("full") { "FullScan" } else { "QuickScan" };
    let started = chrono::Utc::now().timestamp_millis();
    let res = win_util::run_ps(&format!("Start-MpScan -ScanType {st} -ErrorAction Stop"));
    let elapsed = (chrono::Utc::now().timestamp_millis() - started) / 1000;
    SCAN_RUNNING.store(false, Ordering::SeqCst);

    let (ok, err_msg) = match res {
        Ok(_) => (true, None),
        Err(e) => (false, Some(e)),
    };

    let mut hist = profile::load_profile()
        .get("scanHistory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    hist.insert(0, json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "type": if st == "FullScan" { "full" } else { "quick" },
        "timestamp": started,
        "durationSec": elapsed,
        "status": if ok { "clean" } else { "error" },
        "threatsFound": 0,
        "error": err_msg
    }));
    hist.truncate(50);
    profile::save_profile_patch(&json!({ "scanHistory": hist }));

    if ok {
        json!({ "success": true, "type": scan_type, "durationSec": elapsed, "threats": [] })
    } else {
        json!({ "success": false, "error": err_msg.unwrap_or_else(|| "Échec de l'analyse Defender.".into()) })
    }
}

pub fn cancel_scan() -> Value {
    SCAN_RUNNING.store(false, Ordering::SeqCst);
    let _ = win_util::cmd_hidden("taskkill").args(["/IM", "MpCmdRun.exe", "/F"]).output();
    json!({ "success": true })
}

pub fn toggle_realtime(enabled: bool) -> Value {
    let val = if enabled { "$false" } else { "$true" };
    let res = win_util::run_ps(&format!("Set-MpPreference -DisableRealtimeMonitoring {val} -ErrorAction Stop"));
    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = None;
    }
    match res {
        Ok(_) => json!({ "success": true, "enabled": enabled }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn get_exclusions() -> Value {
    let ps = "(Get-MpPreference -ErrorAction SilentlyContinue).ExclusionPath | ConvertTo-Json -Compress";
    let items: Vec<String> = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| match v {
            Value::Array(a) => a.into_iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect(),
            Value::String(s) if !s.is_empty() => vec![s],
            _ => vec![],
        })
        .unwrap_or_default();
    json!({ "success": true, "exclusions": items })
}

pub fn add_exclusion(path: &str) -> Value {
    let esc = path.trim().replace('\'', "''");
    if esc.is_empty() {
        return json!({ "success": false, "error": "Chemin vide." });
    }
    match win_util::run_ps(&format!("Add-MpPreference -ExclusionPath '{esc}' -ErrorAction Stop")) {
        Ok(_) => json!({ "success": true, "path": path }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn remove_exclusion(path: &str) -> Value {
    let esc = path.trim().replace('\'', "''");
    match win_util::run_ps(&format!("Remove-MpPreference -ExclusionPath '{esc}' -ErrorAction Stop")) {
        Ok(_) => json!({ "success": true, "path": path }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn update_signatures() -> Value {
    match win_util::run_ps("Update-MpSignature -ErrorAction Stop") {
        Ok(_) => {
            if let Ok(mut g) = STATUS_CACHE.lock() {
                *g = None;
            }
            json!({ "success": true, "message": "Signatures Microsoft Defender mises à jour." })
        }
        Err(e) => json!({ "success": false, "error": e }),
    }
}

pub fn get_scan_history() -> Value {
    let hist = profile::load_profile()
        .get("scanHistory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    json!({ "success": true, "history": hist })
}
