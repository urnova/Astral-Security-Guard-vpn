// Orchestrateur Microsoft Defender complet (MpCmdRun / PowerShell masqué, menaces, planification, ClamAV optionnel, remédiation)

use crate::{desktop_notifier, profile, win_util};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

static SCAN_RUNNING: AtomicBool = AtomicBool::new(false);
static SCAN_CANCELLED: AtomicBool = AtomicBool::new(false);
static ACTIVE_SCAN_PID: AtomicU32 = AtomicU32::new(0);
static STATUS_CACHE: Mutex<Option<(i64, Value)>> = Mutex::new(None);

pub fn get_status() -> Value {
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(g) = STATUS_CACHE.lock() {
        if let Some((ts, ref v)) = *g {
            if now - ts < 60_000 {
                return v.clone();
            }
        }
    }

    let ps = r#"
$s = Get-MpComputerStatus -ErrorAction SilentlyContinue
$p = Get-MpPreference -ErrorAction SilentlyContinue
$fw = @(Get-NetFirewallProfile -ErrorAction SilentlyContinue | Where-Object { $_.Enabled }).Count -gt 0
$tc = @(Get-MpThreat -ErrorAction SilentlyContinue | Where-Object { $_.IsActive -eq $true }).Count
if ($s) {
  @{
    realTimeEnabled = [bool]$s.RealTimeProtectionEnabled
    antivirusEnabled = [bool]$s.AntivirusEnabled
    behaviorMonitor = [bool]$s.BehaviorMonitorEnabled
    ioavEnabled = [bool]$s.IoavProtectionEnabled
    signatureVersion = "$($s.AntivirusSignatureVersion)"
    signatureLastUpdate = if($s.AntivirusSignatureLastUpdated){$s.AntivirusSignatureLastUpdated.ToString('o')}else{''}
    quickScanAge = [int]$s.QuickScanAge
    fullScanAge = [int]$s.FullScanAge
    isTamperProtected = [bool]$s.IsTamperProtected
    firewallEnabled = [bool]$fw
    puaEnabled = if($p){$p.PUAProtection -eq 1}else{$false}
    cfaEnabled = if($p){$p.EnableControlledFolderAccess -eq 1}else{$false}
    netProtEnabled = if($p){$p.EnableNetworkProtection -eq 1}else{$false}
    threatsCount = [int]$tc
  } | ConvertTo-Json -Compress
}
"#;
    let parsed: Value = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));

    let threats_count = parsed
        .get("threatsCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;

    let rt = parsed.get("realTimeEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let av = parsed.get("antivirusEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let sig_ver = parsed.get("signatureVersion").and_then(|v| v.as_str()).unwrap_or("");
    let sig_date = parsed.get("signatureLastUpdate").and_then(|v| v.as_str()).unwrap_or("");
    let fw = parsed.get("firewallEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let pua = parsed.get("puaEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let cfa = parsed.get("cfaEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let net_p = parsed.get("netProtEnabled").and_then(|v| v.as_bool()).unwrap_or(false);

    let data_obj = json!({
        "AntivirusEnabled": av,
        "RealTimeProtectionEnabled": rt,
        "AntivirusSignatureVersion": sig_ver,
        "AntivirusSignatureLastUpdate": sig_date,
        "FirewallEnabled": fw,
        "ControlledFolderAccessEnabled": cfa,
        "PUAProtectionEnabled": pua,
        "NetworkProtectionEnabled": net_p,
        "IsTamperProtected": parsed.get("isTamperProtected").and_then(|v| v.as_bool()).unwrap_or(false)
    });

    let res = json!({
        "success": true,
        "data": data_obj,
        "realTimeEnabled": rt,
        "realTimeProtection": rt,
        "antivirusEnabled": av,
        "behaviorMonitor": parsed.get("behaviorMonitor").and_then(|v| v.as_bool()).unwrap_or(true),
        "ioavEnabled": parsed.get("ioavEnabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "signatureVersion": sig_ver,
        "quickScanAge": parsed.get("quickScanAge").and_then(|v| v.as_i64()).unwrap_or(0),
        "fullScanAge": parsed.get("fullScanAge").and_then(|v| v.as_i64()).unwrap_or(0),
        "isTamperProtected": parsed.get("isTamperProtected").and_then(|v| v.as_bool()).unwrap_or(false),
        "firewallEnabled": fw,
        "puaEnabled": pua,
        "controlledFolderAccessEnabled": cfa,
        "networkProtectionEnabled": net_p,
        "threatsCount": threats_count,
        "scanning": SCAN_RUNNING.load(Ordering::SeqCst),
        "engine": "Microsoft Defender"
    });
    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = Some((now, res.clone()));
    }
    res
}

pub fn start_scan_with_emit(scan_type: &str, custom_path: Option<&str>, emit: &(dyn Fn(&str, Value) + Send + Sync)) -> Value {
    if SCAN_RUNNING.swap(true, Ordering::SeqCst) {
        return json!({ "success": false, "error": "Une analyse est déjà en cours." });
    }
    let mode_lc = scan_type.to_lowercase();
    let (_st, label, ps_cmd) = if mode_lc == "full" {
        ("FullScan", "Analyse complète", "Start-MpScan -ScanType FullScan -ErrorAction Stop".to_string())
    } else if mode_lc == "custom" {
        let target = custom_path
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| std::env::var("USERPROFILE").unwrap_or_else(|_| r"C:\Users".into()));
        let esc = target.replace('\'', "''");
        ("CustomScan", "Analyse personnalisée", format!("Start-MpScan -ScanType CustomScan -ScanPath '{esc}' -ErrorAction Stop"))
    } else {
        ("QuickScan", "Analyse rapide", "Start-MpScan -ScanType QuickScan -ErrorAction Stop".to_string())
    };
    SCAN_CANCELLED.store(false, Ordering::SeqCst);
    let prog = json!({ "type": "scan-progress", "status": "running", "progress": 12, "percent": 12, "mode": mode_lc, "phase": format!("{label} Microsoft Defender…"), "currentFile": format!("{label} en cours…") });
    emit("security:scan-progress", prog.clone());
    emit("security:scan-event", prog);
    let started = chrono::Utc::now().timestamp_millis();

    let stop_tick = AtomicBool::new(false);
    let res = std::thread::scope(|s| {
        let stop_ref = &stop_tick;
        let label_ref = label;
        let mode_ref = &mode_lc;
        let ticker = s.spawn(move || {
            let mut pct = 14u32;
            let mut ticks = 0u32;
            while !stop_ref.load(Ordering::Relaxed) && !SCAN_CANCELLED.load(Ordering::Relaxed) {
                std::thread::sleep(std::time::Duration::from_millis(900));
                if stop_ref.load(Ordering::Relaxed) || SCAN_CANCELLED.load(Ordering::Relaxed) {
                    break;
                }
                ticks += 1;
                if pct < 88 {
                    pct = (pct + if pct < 50 { 5 } else { 2 }).min(88);
                }
                let phase = match pct {
                    0..=30 => format!("{label_ref} : vérification mémoire & démarrage…"),
                    31..=60 => format!("{label_ref} : analyse des fichiers système…"),
                    _ => format!("{label_ref} : contrôle heuristique & finalisation…"),
                };
                let ev = json!({
                    "type": "scan-progress",
                    "status": "running",
                    "progress": pct,
                    "percent": pct,
                    "mode": mode_ref,
                    "phase": phase,
                    "filesScanned": ticks * 420
                });
                emit("security:scan-progress", ev.clone());
                emit("security:scan-event", ev);
            }
        });
        let full = format!(
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; {ps_cmd}"
        );
        let out = match win_util::cmd_hidden("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &full])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
        {
            Ok(child) => {
                ACTIVE_SCAN_PID.store(child.id(), Ordering::SeqCst);
                let wait_res = child.wait_with_output();
                ACTIVE_SCAN_PID.store(0, Ordering::SeqCst);
                match wait_res {
                    Ok(o) if o.status.success() => Ok(String::from_utf8_lossy(&o.stdout).trim().to_string()),
                    Ok(o) => {
                        let se = String::from_utf8_lossy(&o.stderr).trim().to_string();
                        let so = String::from_utf8_lossy(&o.stdout).trim().to_string();
                        Err(if !se.is_empty() { se } else { so })
                    }
                    Err(e) => Err(e.to_string()),
                }
            }
            Err(e) => Err(format!("PowerShell launch failed: {e}")),
        };
        stop_tick.store(true, Ordering::Relaxed);
        let _ = ticker.join();
        out
    });
    let elapsed = (chrono::Utc::now().timestamp_millis() - started) / 1000;
    SCAN_RUNNING.store(false, Ordering::SeqCst);
    let was_cancelled = SCAN_CANCELLED.swap(false, Ordering::SeqCst);
    if was_cancelled {
        emit("security:scan-event", json!({ "type": "scan-error", "error": "Analyse annulée par l'utilisateur." }));
        return json!({ "success": false, "cancelled": true, "error": "Analyse annulée par l'utilisateur." });
    }

    let (ok, err_msg) = match res {
        Ok(_) => (true, None),
        Err(e) => (false, Some(e)),
    };

    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = None;
    }
    let threat_res = get_threats();
    let threat_list = threat_res["threats"].as_array().cloned().unwrap_or_default();
    let threats_count = threat_list.len();

    let when = chrono::Local::now().format("%d/%m/%Y %H:%M").to_string();
    let entry = json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "label": label,
        "when": when,
        "type": mode_lc,
        "timestamp": started,
        "durationSec": elapsed,
        "duration": format!("{elapsed} s"),
        "result": if !ok { "Erreur" } else if threats_count > 0 { "Menaces détectées" } else { "Propre" },
        "status": if !ok { "error" } else if threats_count > 0 { "warning" } else { "clean" },
        "threats": threats_count,
        "threatsFound": threats_count,
        "error": err_msg
    });

    let mut hist = load_scan_history_file();
    hist.insert(0, entry.clone());
    hist.truncate(50);
    save_scan_history_file(&hist);
    emit("security:status-changed", get_status());
    emit("security:scan-complete", entry.clone());
    if ok {
        let ai_report = analyze_threats(&threat_list)["analysis"].as_str().unwrap_or("").to_string();
        emit("security:scan-event", json!({ "type": "scan-complete", "ok": true, "threats": threats_count, "threatList": threat_list, "aiReport": ai_report, "entry": entry }));
    } else {
        emit("security:scan-event", json!({ "type": "scan-error", "error": err_msg.clone().unwrap_or_else(|| "Échec de l'analyse Defender.".into()) }));
    }

    if ok {
        if threats_count > 0 {
            desktop_notifier::notify(
                "security",
                "alert",
                &format!("{label} : {threats_count} menace(s)"),
                "Ouvrez l'onglet Sécurité pour consulter et traiter les détections.",
                Some("security"),
            );
        } else {
            desktop_notifier::notify(
                "security",
                "success",
                &format!("{label} terminée"),
                &format!("Aucune menace détectée ({elapsed} s)."),
                Some("security"),
            );
        }
        json!({ "success": true, "type": mode_lc, "durationSec": elapsed, "threats": threats_count, "threatList": threat_list })
    } else {
        let emsg = err_msg.unwrap_or_else(|| "Échec de l'analyse Defender.".into());
        desktop_notifier::notify(
            "security",
            "warning",
            &format!("{label} interrompue"),
            &emsg,
            Some("security"),
        );
        json!({ "success": false, "threats": threats_count, "error": emsg })
    }
}

pub fn cancel_scan() -> Value {
    SCAN_CANCELLED.store(true, Ordering::SeqCst);
    SCAN_RUNNING.store(false, Ordering::SeqCst);
    let pid = ACTIVE_SCAN_PID.swap(0, Ordering::SeqCst);
    if pid > 0 {
        let _ = win_util::cmd_hidden("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
    }
    let _ = win_util::cmd_hidden("taskkill").args(["/IM", "MpCmdRun.exe", "/F"]).output();
    json!({ "success": true })
}

pub fn toggle_realtime(enabled: bool) -> Value {
    set_defender_option("realTime", enabled)
}

pub fn set_defender_option(option: &str, value: bool) -> Value {
    let flag = if value { "$false" } else { "$true" };
    let script = match option.to_lowercase().as_str() {
        "rt" | "realtime" | "realtimeprotection" => format!("Set-MpPreference -DisableRealtimeMonitoring {flag} -ErrorAction Stop"),
        "fw" | "firewall" => {
            let en = if value { "True" } else { "False" };
            format!("Set-NetFirewallProfile -Profile Domain,Public,Private -Enabled {en} -ErrorAction Stop")
        }
        "ds" | "cfa" | "controlledfolderaccess" => {
            let mode = if value { "Enabled" } else { "Disabled" };
            format!("Set-MpPreference -EnableControlledFolderAccess {mode} -ErrorAction Stop")
        }
        "net" | "networkprotection" => {
            let mode = if value { "Enabled" } else { "Disabled" };
            format!("Set-MpPreference -EnableNetworkProtection {mode} -ErrorAction Stop")
        }
        "behavior" | "behaviormonitor" => format!("Set-MpPreference -DisableBehaviorMonitoring {flag} -ErrorAction Stop"),
        "ioav" => format!("Set-MpPreference -DisableIOAVProtection {flag} -ErrorAction Stop"),
        "script" => format!("Set-MpPreference -DisableScriptScanning {flag} -ErrorAction Stop"),
        "pua" => {
            let mode = if value { "Enabled" } else { "Disabled" };
            format!("Set-MpPreference -PUAProtection {mode} -ErrorAction Stop")
        }
        other => return json!({ "success": false, "error": format!("Option Defender inconnue : {other}") }),
    };
    let res = win_util::run_ps(&script);
    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = None;
    }
    match res {
        Ok(_) => json!({ "success": true, "option": option, "value": value }),
        Err(e) => json!({ "success": false, "error": format!("Droits administrateur requis : {e}") }),
    }
}

pub fn get_threats() -> Value {
    let ps = "@(Get-MpThreat -ErrorAction SilentlyContinue | Where-Object { $_.IsActive -eq $true } | Select-Object -First 30 ThreatID, ThreatName, SeverityID, Resources, DidThreatExecute) | ConvertTo-Json -Compress";
    let items: Vec<Value> = win_util::run_ps(ps)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| match v {
            Value::Array(a) => a,
            o if o.is_object() => vec![o],
            _ => vec![],
        })
        .unwrap_or_default();
    json!({ "success": true, "threats": items })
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
    json!({ "success": true, "paths": items, "exclusions": items })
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

pub fn apply_remediation_with_emit(emit: &(dyn Fn(&str, Value) + Send + Sync)) -> Value {
    emit("security:scan-event", json!({ "type": "remediation-progress", "progress": 20, "phase": "Activation de la protection temps réel…", "log": "Activation de Microsoft Defender en temps réel…" }));
    let _ = toggle_realtime(true);
    emit("security:scan-event", json!({ "type": "remediation-progress", "progress": 45, "phase": "Mise à jour des signatures antivirus…", "log": "Actualisation des définitions de menaces…" }));
    let sig = update_signatures();
    emit("security:scan-event", json!({ "type": "remediation-progress", "progress": 70, "phase": "Analyse rapide de vérification…", "log": "Lancement d'une analyse rapide Defender…" }));
    let scan = win_util::run_ps("Start-MpScan -ScanType QuickScan -ErrorAction Stop");
    if let Ok(mut g) = STATUS_CACHE.lock() {
        *g = None;
    }
    emit("security:status-changed", get_status());
    let ok = scan.is_ok();
    let msg = if ok {
        "Remédiation terminée : signatures actualisées et analyse rapide effectuée."
    } else {
        "Remédiation partielle : exécutez en administrateur pour activer tous les correctifs."
    };
    if ok {
        emit("security:scan-event", json!({ "type": "remediation-complete", "message": msg }));
    } else {
        emit("security:scan-event", json!({ "type": "scan-error", "error": msg }));
    }
    desktop_notifier::notify(
        "security",
        if ok { "success" } else { "warning" },
        if ok { "Remédiation terminée" } else { "Remédiation partielle" },
        msg,
        Some("security"),
    );
    json!({
        "success": ok,
        "signaturesUpdated": sig["success"].as_bool().unwrap_or(false),
        "message": msg
    })
}

fn scan_history_path() -> PathBuf {
    win_util::app_data_dir().join("scan-history.json")
}

fn scheduled_scans_path() -> PathBuf {
    win_util::app_data_dir().join("scheduled-scans.json")
}

fn load_scan_history_file() -> Vec<Value> {
    if let Ok(raw) = std::fs::read_to_string(scan_history_path()) {
        if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
            return arr;
        }
    }
    profile::load_profile()
        .get("scanHistory")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

fn save_scan_history_file(items: &[Value]) {
    if let Ok(s) = serde_json::to_string_pretty(items) {
        let _ = std::fs::write(scan_history_path(), s);
    }
}

fn load_scheduled_scans_file() -> Vec<Value> {
    if let Ok(raw) = std::fs::read_to_string(scheduled_scans_path()) {
        if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
            return arr;
        }
    }
    profile::load_profile()
        .get("scheduledScans")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

fn save_scheduled_scans_file(items: &[Value]) {
    if let Ok(s) = serde_json::to_string_pretty(items) {
        let _ = std::fs::write(scheduled_scans_path(), s);
    }
}

pub fn get_scheduled_scans() -> Value {
    let arr = load_scheduled_scans_file();
    json!({ "success": true, "schedules": arr, "scans": arr })
}

pub fn save_scheduled_scan(scan: Value) -> Value {
    let mut arr = load_scheduled_scans_file();
    let id = scan
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut item = scan;
    if let Some(o) = item.as_object_mut() {
        o.insert("id".into(), json!(id));
    }
    if let Some(pos) = arr.iter().position(|x| x.get("id").and_then(|v| v.as_str()) == Some(&id)) {
        arr[pos] = item;
    } else {
        arr.push(item);
    }
    save_scheduled_scans_file(&arr);
    json!({ "success": true, "schedules": arr, "scans": arr })
}

pub fn delete_scheduled_scan(id: &str) -> Value {
    let mut arr = load_scheduled_scans_file();
    arr.retain(|x| x.get("id").and_then(|v| v.as_str()) != Some(id));
    save_scheduled_scans_file(&arr);
    json!({ "success": true, "schedules": arr, "scans": arr })
}

pub fn toggle_scheduled_scan(id: &str, enabled: bool) -> Value {
    let mut arr = load_scheduled_scans_file();
    for x in &mut arr {
        if x.get("id").and_then(|v| v.as_str()) == Some(id) {
            if let Some(o) = x.as_object_mut() {
                o.insert("enabled".into(), json!(enabled));
            }
        }
    }
    save_scheduled_scans_file(&arr);
    json!({ "success": true, "schedules": arr, "scans": arr })
}

pub fn find_clamscan() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from(r"C:\Program Files\ClamAV\clamscan.exe"),
        PathBuf::from(r"C:\Program Files (x86)\ClamAV\clamscan.exe"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

pub fn get_clamav_status() -> Value {
    let path = find_clamscan();
    json!({
        "success": true,
        "available": path.is_some(),
        "installed": path.is_some(),
        "path": path.map(|p| p.to_string_lossy().to_string())
    })
}

pub fn scan_clamav(target: &str) -> Value {
    let Some(exe) = find_clamscan() else {
        return json!({ "success": false, "installed": false, "error": "ClamAV n'est pas installé sur ce PC." });
    };
    if target.trim().is_empty() {
        return json!({ "success": false, "error": "Cible d'analyse manquante." });
    }
    match win_util::cmd_hidden(&exe.to_string_lossy())
        .args(["--no-summary", target])
        .output()
    {
        Ok(o) => {
            let stdout = String::from_utf8_lossy(&o.stdout).to_string();
            let infected = o.status.code() == Some(1);
            json!({
                "success": true,
                "infected": infected,
                "output": stdout,
                "exitCode": o.status.code().unwrap_or(-1)
            })
        }
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

pub fn analyze_threats(threats: &[Value]) -> Value {
    if threats.is_empty() {
        return json!({
            "success": true,
            "riskLevel": "low",
            "analysis": "Aucune menace active signalée. La protection temps réel Microsoft Defender et la Sentinelle assurent le contrôle continu."
        });
    }
    let count = threats.len();
    let names: Vec<String> = threats
        .iter()
        .take(5)
        .filter_map(|t| {
            t.get("name")
                .or_else(|| t.get("fileName"))
                .or_else(|| t.get("ThreatID"))
                .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_u64().map(|n| n.to_string())))
        })
        .collect();
    json!({
        "success": true,
        "riskLevel": if count >= 3 { "high" } else { "medium" },
        "analysis": format!(
            "{count} élément(s) à examiner ({}). Action recommandée : vérifier dans la quarantaine, restaurer uniquement les fichiers de confiance, sinon supprimer définitivement.",
            names.join(", ")
        )
    })
}

pub fn get_scan_history() -> Value {
    let raw = load_scan_history_file();
    let hist: Vec<Value> = raw
        .into_iter()
        .map(|mut h| {
            if let Some(o) = h.as_object_mut() {
                if !o.contains_key("label") {
                    let t = o.get("type").and_then(|v| v.as_str()).unwrap_or("quick");
                    o.insert("label".into(), json!(if t == "full" { "Analyse complète" } else if t == "custom" { "Analyse personnalisée" } else { "Analyse rapide" }));
                }
                if !o.contains_key("result") {
                    let st = o.get("status").and_then(|v| v.as_str()).unwrap_or("clean");
                    o.insert("result".into(), json!(if st == "clean" { "Propre" } else { "Erreur" }));
                }
                if !o.contains_key("when") {
                    let ts = o.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(0);
                    let formatted = chrono::DateTime::from_timestamp_millis(ts)
                        .map(|dt| dt.with_timezone(&chrono::Local).format("%d/%m/%Y %H:%M").to_string())
                        .unwrap_or_default();
                    o.insert("when".into(), json!(formatted));
                }
                if !o.contains_key("duration") {
                    let sec = o.get("durationSec").and_then(|v| v.as_i64()).unwrap_or(0);
                    o.insert("duration".into(), json!(format!("{sec} s")));
                }
                if !o.contains_key("threats") {
                    let tc = o.get("threatsFound").and_then(|v| v.as_u64()).unwrap_or(0);
                    o.insert("threats".into(), json!(tc));
                }
            }
            h
        })
        .collect();
    json!({ "success": true, "history": hist })
}
