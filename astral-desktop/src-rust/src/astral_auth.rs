// Authentification Employé Astral certifiée (AAAA-0000 + code rotatif 60s usage unique)
// Débloque le canal de mise à jour Bêta privé.

use crate::win_util;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

const VERIFY_URL: &str = "https://www.astraltechnologie.fr/api/connect/employee/verify";
const TOKEN_VERIFY_URL: &str = "https://www.astraltechnologie.fr/api/connect/verify";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeSession {
    #[serde(default)]
    pub uid: Option<String>,
    pub employee_id: String,
    pub display_name: String,
    pub email: Option<String>,
    pub grade: Option<String>,
    pub grade_level: u32,
    pub role_title: Option<String>,
    pub session_token: String,
    pub verified_at: i64,
    pub expires_at: i64,
}

fn session_path() -> PathBuf {
    win_util::app_data_dir().join("astral-employee-session.json")
}

pub fn load_session() -> Option<EmployeeSession> {
    let raw = fs::read_to_string(session_path()).ok()?;
    let sess: EmployeeSession = serde_json::from_str(&raw).ok()?;
    let now = chrono::Utc::now().timestamp_millis();
    if sess.expires_at > now {
        Some(sess)
    } else {
        let _ = fs::remove_file(session_path());
        None
    }
}

pub fn has_valid_session() -> bool {
    load_session().is_some()
}

pub fn get_status_json() -> Value {
    match load_session() {
        Some(s) => json!({
            "authenticated": true,
            "verified": true,
            "session": {
                "uid": s.uid,
                "employeeId": s.employee_id,
                "displayName": s.display_name,
                "email": s.email,
                "grade": s.grade,
                "gradeLevel": s.grade_level,
                "roleTitle": s.role_title,
                "verifiedAt": s.verified_at,
                "expiresAt": s.expires_at
            }
        }),
        None => json!({
            "authenticated": false,
            "verified": false,
            "session": Value::Null
        }),
    }
}

pub fn verify(employee_id: &str, code: &str) -> Value {
    let clean_id = employee_id.trim().to_uppercase();
    let clean_code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if clean_id.len() != 9 || clean_code.len() != 6 {
        return json!({
            "success": false,
            "error": "Format invalide : identifiant AAAA-0000 et code à 6 chiffres requis."
        });
    }

    let agent = win_util::http_agent(12);
    let body = json!({
        "employeeId": clean_id,
        "code": clean_code,
        "platform": "Vanguard Core Desktop",
        "minLevel": 2
    });

    let mut resp = match agent
        .post(VERIFY_URL)
        .header("Content-Type", "application/json")
        .header("User-Agent", "Vanguard-Core/2.0.0")
        .send_json(&body)
    {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(code)) => {
            let msg = match code {
                400 => "Champs manquants ou invalides.",
                401 => "Code invalide, expiré ou déjà utilisé.",
                403 => "Grade insuffisant pour accéder au canal Bêta.",
                404 => "Identifiant employé introuvable.",
                429 => "Trop de tentatives. Verrouillé pendant 5 minutes.",
                _ => "Refus d'authentification Astral Hub.",
            };
            return json!({ "success": false, "status": code, "error": msg });
        }
        Err(e) => {
            return json!({
                "success": false,
                "error": format!("Impossible de joindre Astral Hub : {e}")
            });
        }
    };

    let data: Value = match resp.body_mut().read_json() {
        Ok(v) => v,
        Err(e) => return json!({ "success": false, "error": format!("Réponse invalide : {e}") }),
    };

    if !data.get("valid").and_then(|v| v.as_bool()).unwrap_or(false) {
        return json!({
            "success": false,
            "error": data.get("error").and_then(|v| v.as_str()).unwrap_or("Authentification refusée.")
        });
    }

    let now = chrono::Utc::now().timestamp_millis();
    let token = data.get("sessionToken").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let sess = EmployeeSession {
        uid: data.get("uid").and_then(|v| v.as_str()).map(|s| s.to_string()),
        employee_id: data.get("employeeId").and_then(|v| v.as_str()).unwrap_or(&clean_id).to_string(),
        display_name: data.get("displayName").and_then(|v| v.as_str()).unwrap_or("Employé Astral").to_string(),
        email: data.get("email").and_then(|v| v.as_str()).map(|s| s.to_string()),
        grade: data.get("grade").and_then(|v| v.as_str()).map(|s| s.to_string()),
        grade_level: data.get("gradeLevel").and_then(|v| v.as_u64()).unwrap_or(2) as u32,
        role_title: data.get("roleTitle").and_then(|v| v.as_str()).map(|s| s.to_string()),
        session_token: token,
        verified_at: now,
        expires_at: now + 3_600_000, // 1 heure
    };

    if let Ok(s) = serde_json::to_string_pretty(&sess) {
        let _ = fs::write(session_path(), s);
    }
    crate::profile::save_profile_patch(&json!({
        "previewChannel": true,
        "updateChannel": "beta"
    }));
    crate::desktop_notifier::notify(
        "updater",
        "success",
        "Canal Bêta déverrouillé",
        &format!("Session Employé Astral validée pour {} ({}).", sess.display_name, sess.employee_id),
        Some("settings"),
    );

    json!({
        "success": true,
        "authenticated": true,
        "verified": true,
        "session": {
            "uid": sess.uid,
            "employeeId": sess.employee_id,
            "displayName": sess.display_name,
            "email": sess.email,
            "grade": sess.grade,
            "gradeLevel": sess.grade_level,
            "roleTitle": sess.role_title,
            "verifiedAt": sess.verified_at,
            "expiresAt": sess.expires_at
        }
    })
}

pub fn verify_token() -> Value {
    let Some(sess) = load_session() else {
        return json!({ "success": false, "valid": false, "tokenValid": false, "expired": true, "error": "Aucune session active." });
    };
    let url = format!("{TOKEN_VERIFY_URL}?token={}", sess.session_token);
    let agent = win_util::http_agent(10);
    match agent.get(&url).header("User-Agent", "Vanguard-Core/2.0.2").call() {
        Ok(mut r) => {
            let body: Value = r.body_mut().read_json().unwrap_or_else(|_| json!({}));
            let valid = body.get("valid").and_then(|v| v.as_bool()).unwrap_or(false);
            if !valid {
                logout();
            }
            json!({
                "success": true,
                "valid": valid,
                "tokenValid": valid,
                "expired": !valid,
                "session": {
                    "employeeId": sess.employee_id,
                    "displayName": sess.display_name,
                    "email": sess.email,
                    "grade": sess.grade,
                    "gradeLevel": sess.grade_level,
                    "roleTitle": sess.role_title,
                    "verifiedAt": sess.verified_at,
                    "expiresAt": sess.expires_at
                },
                "data": body
            })
        }
        Err(e) => json!({ "success": false, "valid": false, "tokenValid": false, "expired": false, "error": e.to_string() }),
    }
}

pub fn logout() -> Value {
    let _ = fs::remove_file(session_path());
    json!({ "success": true, "authenticated": false })
}
