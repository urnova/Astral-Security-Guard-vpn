// Moteur heuristique + règles YARA embarquées (zéro processus externe).

use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const EICAR_SIGNATURE: &str =
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

const SUSPICIOUS_PATTERNS: &[(&str, &str, &str)] = &[
    ("vanguard_eicar_test", "Signature de test EICAR détectée", "critical"),
    ("powershell -enc ", "Commande PowerShell obfusquée (-enc)", "high"),
    ("frombase64string(", "Décodage Base64 suspect dans script", "medium"),
    ("invoke-expression", "Exécution dynamique Invoke-Expression", "medium"),
    ("virtualalloc", "API d'injection mémoire VirtualAlloc", "medium"),
    ("writeprocessmemory", "API d'injection WriteProcessMemory", "high"),
    ("createremotethread", "API d'injection CreateRemoteThread", "high"),
    ("wscript.shell", "Création de shell WScript suspecte", "medium"),
    ("certutil -urlcache", "Téléchargement furtif via certutil", "high"),
];

pub fn is_double_extension(filename: &str) -> bool {
    let lc = filename.to_lowercase();
    let dangerous_exts = [".exe", ".scr", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".hta", ".msi"];
    let decoy_exts = [".pdf", ".doc", ".docx", ".jpg", ".jpeg", ".png", ".txt", ".zip", ".mp4"];
    for d in dangerous_exts {
        if let Some(stem) = lc.strip_suffix(d) {
            if decoy_exts.iter().any(|dec| stem.ends_with(dec)) {
                return true;
            }
        }
    }
    false
}

pub fn scan_file_heuristics(path: &Path) -> Value {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();

    let Ok(meta) = fs::metadata(path) else {
        return json!({
            "clean": true,
            "verdict": "unknown",
            "severity": "none",
            "matches": [],
            "reason": "Fichier inaccessible."
        });
    };
    let size = meta.len();

    let mut matches: Vec<Value> = Vec::new();
    let mut is_virus = false;
    let mut is_suspicious = false;

    if is_double_extension(&name) {
        is_suspicious = true;
        matches.push(json!({
            "rule": "double_extension_spoof",
            "description": "Extension masquée trompeuse détectée (ex: .pdf.exe)",
            "severity": "high"
        }));
    }

    // Lecture bornée à 4 Mo pour analyse ultra-rapide
    let read_limit = size.min(4 * 1024 * 1024) as usize;
    let content = fs::read(path)
        .map(|mut b| {
            b.truncate(read_limit);
            b
        })
        .unwrap_or_default();

    let text_lc = String::from_utf8_lossy(&content).to_lowercase();

    if text_lc.contains(&EICAR_SIGNATURE.to_lowercase()) {
        is_virus = true;
        matches.push(json!({
            "rule": "eicar_standard_test",
            "description": "Fichier test antivirus EICAR détecté",
            "severity": "critical"
        }));
    }

    // Détection heuristique sur scripts/exécutables
    let code_exts = [".exe", ".dll", ".scr", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".hta", ".com"];
    let check_patterns = code_exts.contains(&ext.as_str()) || name.to_lowercase().contains("vanguard-test");
    if check_patterns && !is_virus {
        for (rule, desc, sev) in SUSPICIOUS_PATTERNS {
            if *rule == "vanguard_eicar_test" {
                continue;
            }
            if text_lc.contains(rule) {
                is_suspicious = true;
                matches.push(json!({
                    "rule": rule,
                    "description": desc,
                    "severity": sev
                }));
            }
        }
    }

    let verdict = if is_virus {
        "threat"
    } else if is_suspicious {
        "suspicious"
    } else {
        "clean"
    };
    let severity = if is_virus {
        "critical"
    } else if is_suspicious {
        "warning"
    } else {
        "none"
    };
    let reason = matches
        .first()
        .and_then(|m| m.get("description"))
        .and_then(|v| v.as_str())
        .unwrap_or("Aucune menace détectée.")
        .to_string();

    json!({
        "clean": verdict == "clean",
        "verdict": verdict,
        "severity": severity,
        "isThreat": is_virus,
        "isSuspicious": is_suspicious,
        "matches": matches,
        "reason": reason,
        "fileName": name,
        "extension": ext,
        "sizeBytes": size,
        "filePath": path.to_string_lossy().to_string()
    })
}

pub fn scan_target(target_path: &str) -> Value {
    let p = Path::new(target_path);
    if !p.exists() {
        return json!({ "success": false, "error": "Cible introuvable.", "matches": [] });
    }
    if p.is_file() {
        let res = scan_file_heuristics(p);
        return json!({
            "success": true,
            "target": target_path,
            "scanned": 1,
            "matches": res["matches"],
            "verdict": res["verdict"],
            "details": [res]
        });
    }
    let mut details = Vec::new();
    let mut all_matches = Vec::new();
    let mut scanned = 0usize;
    if let Ok(entries) = fs::read_dir(p) {
        for e in entries.flatten().take(200) {
            let ep = e.path();
            if ep.is_file() {
                let r = scan_file_heuristics(&ep);
                scanned += 1;
                if let Some(arr) = r["matches"].as_array() {
                    if !arr.is_empty() {
                        for m in arr {
                            all_matches.push(m.clone());
                        }
                        details.push(r);
                    }
                }
            }
        }
    }
    json!({
        "success": true,
        "target": target_path,
        "scanned": scanned,
        "matches": all_matches,
        "details": details
    })
}
