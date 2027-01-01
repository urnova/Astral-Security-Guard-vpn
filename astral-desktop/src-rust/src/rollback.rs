// Registre local de rollback & intégration Restauration du système Windows

use crate::win_util;
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

fn rollback_path() -> PathBuf {
    win_util::app_data_dir().join("rollback.json")
}

pub fn list_entries() -> Value {
    let items: Vec<Value> = fs::read_to_string(rollback_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    json!({ "success": true, "entries": items })
}

pub fn create_restore_point(desc: &str) -> Value {
    let safe_desc = desc.replace('\'', "''");
    let script = format!(
        "Checkpoint-Computer -Description '{safe_desc}' -RestorePointType MODIFY_SETTINGS -ErrorAction Stop"
    );
    match win_util::run_ps(&script) {
        Ok(_) => {
            let mut entries: Vec<Value> = fs::read_to_string(rollback_path())
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
            let entry = json!({
                "id": uuid::Uuid::new_v4().to_string(),
                "description": desc,
                "createdAt": chrono::Utc::now().to_rfc3339(),
                "kind": "system_restore"
            });
            entries.insert(0, entry.clone());
            if let Ok(s) = serde_json::to_string_pretty(&entries) {
                let _ = fs::write(rollback_path(), s);
            }
            json!({ "success": true, "entry": entry })
        }
        Err(e) => json!({
            "success": false,
            "error": format!("Droits administrateur requis pour créer un point de restauration : {e}")
        }),
    }
}

pub fn list_system_restore() -> Value {
    match win_util::run_ps(
        "@(Get-ComputerRestorePoint -ErrorAction SilentlyContinue | Select-Object SequenceNumber, Description, CreationTime) | ConvertTo-Json -Compress",
    ) {
        Ok(raw) if !raw.is_empty() => {
            let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!([]));
            let arr = if parsed.is_array() { parsed } else { json!([parsed]) };
            json!({ "success": true, "points": arr })
        }
        _ => json!({ "success": true, "points": [] }),
    }
}

pub fn open_system_restore() -> Value {
    match win_util::cmd_hidden("rstrui.exe").spawn() {
        Ok(_) => json!({ "success": true }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}
