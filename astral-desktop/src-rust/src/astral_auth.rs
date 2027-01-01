// Authentification Employé Astral certifiée (AAAA-0000 + code rotatif 60s usage unique)
// Débloque le canal de mise à jour Bêta privé.

use crate::win_util;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

const VERIFY_URL: &str = "https://www.astraltechnologie.fr/api/connect/employee/verify";
const TOKEN_VERIFY_URL: &str = "https://www.astraltechnologie.fr/api/connect/verify";
const PLATFORM_LABEL: &str = "Vanguard Core — Canal Préversion (Bêta)";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeSession {
    #[serde(default)]
    pub uid: Option<String>,
    pub employee_id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default, rename = "photoURL")]
    pub photo_url: Option<String>,
    #[serde(default)]
    pub grade: Option<String>,
    #[serde(default)]
    pub grade_level: u32,
    #[serde(default)]
    pub role_title: Option<String>,
    #[serde(default)]
    pub is_employee: Option<bool>,
    #[serde(default)]
    pub experimental_enabled: Option<bool>,
    #[serde(default)]
    pub session_token: String,
    #[serde(default)]
    pub verified_at: Value,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

fn session_path() -> PathBuf {
    win_util::app_data_dir().join("astral-employee-session.json")
}

fn http_agent_raw(timeout_secs: u64) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .new_agent()
}

pub fn normalize_employee_id(raw: &str) -> String {
    let clean: String = raw
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    if clean.len() == 8 {
        let (left, right) = clean.split_at(4);
        if left.chars().all(|c| c.is_ascii_alphabetic())
            && right.chars().all(|c| c.is_ascii_digit())
        {
            return format!("{left}-{right}");
        }
    }
    raw.trim().to_uppercase()
}

pub fn is_valid_employee_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 9
        && bytes[4] == b'-'
        && bytes[..4].iter().all(|b| b.is_ascii_alphabetic())
        && bytes[5..].iter().all(|b| b.is_ascii_digit())
}

fn parse_valid_session(raw: &str) -> Option<EmployeeSession> {
    let mut sess: EmployeeSession = serde_json::from_str(raw).ok()?;
    sess.employee_id = normalize_employee_id(&sess.employee_id);
    if !is_valid_employee_id(&sess.employee_id) {
        return None;
    }
    if sess.grade_level < 2 {
        return None;
    }
    if sess.is_employee == Some(false) || sess.experimental_enabled == Some(false) {
        return None;
    }
    if sess.display_name.trim().is_empty() {
        sess.display_name = "Employé Astral".into();
    }
    Some(sess)
}

fn session_to_json(s: &EmployeeSession) -> Value {
    json!({
        "uid": s.uid,
        "employeeId": s.employee_id,
        "displayName": s.display_name,
        "email": s.email,
        "photoURL": s.photo_url,
        "grade": s.grade,
        "gradeLevel": s.grade_level,
        "roleTitle": s.role_title,
        "isEmployee": true,
        "verifiedAt": s.verified_at,
        "expiresAt": s.expires_at
    })
}

pub fn load_session() -> Option<EmployeeSession> {
    let raw = fs::read_to_string(session_path()).ok()?;
    // Ne jamais supprimer la session locale après l'expiration indicative (1h) du JWT :
    // seul un logout explicite reverrouille le canal Bêta.
    parse_valid_session(&raw)
}

pub fn has_valid_session() -> bool {
    load_session().is_some()
}

pub fn get_status_json() -> Value {
    match load_session() {
        Some(s) => json!({
            "authenticated": true,
            "verified": true,
            "session": session_to_json(&s)
        }),
        None => json!({
            "authenticated": false,
            "verified": false,
            "session": Value::Null
        }),
    }
}

pub fn verify(employee_id: &str, code: &str) -> Value {
    let clean_id = normalize_employee_id(employee_id);
    let clean_code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if !is_valid_employee_id(&clean_id) || clean_code.len() != 6 {
        return json!({
            "success": false,
            "error": "Format invalide : identifiant AAAA-0000 et code à 6 chiffres requis."
        });
    }

    let agent = http_agent_raw(12);
    let body = json!({
        "employeeId": clean_id,
        "code": clean_code,
        "platform": PLATFORM_LABEL,
        "minLevel": 2
    });

    let mut resp = match agent
        .post(VERIFY_URL)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", concat!("VanguardCore/", env!("CARGO_PKG_VERSION")))
        .send_json(&body)
    {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "success": false,
                "error": format!("Impossible de joindre Astral Hub : {e}")
            });
        }
    };

    let status = resp.status().as_u16();
    let data: Value = resp.body_mut().read_json().unwrap_or_else(|_| json!({}));

    if status != 200 {
        let server_msg = data
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let fallback = match status {
            400 => "Champs manquants ou invalides (AAAA-0000 et 6 chiffres).",
            401 => "Code invalide, expiré (> 60 s) ou déjà utilisé.",
            403 => "Grade insuffisant pour accéder au canal Bêta.",
            404 => "Identifiant employé introuvable sur Astral Hub.",
            429 => "Trop de tentatives. Verrouillé pendant 5 minutes.",
            503 => "Service d'authentification Astral Hub temporairement indisponible.",
            _ => "Refus d'authentification Astral Hub.",
        };
        return json!({
            "success": false,
            "status": status,
            "error": server_msg.unwrap_or_else(|| fallback.to_string())
        });
    }

    let valid = data.get("valid").and_then(|v| v.as_bool()).unwrap_or(false);
    let certified = data.get("certified").and_then(|v| v.as_bool()).unwrap_or(true);
    if !valid || !certified {
        return json!({
            "success": false,
            "error": data
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Authentification refusée.")
        });
    }

    let now = chrono::Utc::now().timestamp_millis();
    let verified_at = data
        .get("verifiedAt")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!(chrono::Utc::now().to_rfc3339()));
    let token = data
        .get("sessionToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let sess = EmployeeSession {
        uid: data.get("uid").and_then(|v| v.as_str()).map(|s| s.to_string()),
        employee_id: normalize_employee_id(
            data.get("employeeId").and_then(|v| v.as_str()).unwrap_or(&clean_id),
        ),
        display_name: data
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or("Employé Astral")
            .to_string(),
        email: data.get("email").and_then(|v| v.as_str()).map(|s| s.to_string()),
        photo_url: data
            .get("photoURL")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        grade: data.get("grade").and_then(|v| v.as_str()).map(|s| s.to_string()),
        grade_level: data.get("gradeLevel").and_then(|v| v.as_u64()).unwrap_or(2) as u32,
        role_title: data.get("roleTitle").and_then(|v| v.as_str()).map(|s| s.to_string()),
        is_employee: data.get("isEmployee").and_then(|v| v.as_bool()).or(Some(true)),
        experimental_enabled: data
            .get("experimentalEnabled")
            .and_then(|v| v.as_bool())
            .or(Some(true)),
        session_token: token,
        verified_at,
        expires_at: Some(now + 3_600_000), // Durée indicative du JWT (1 h)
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
        "session": session_to_json(&sess)
    })
}

pub fn verify_token() -> Value {
    let Some(sess) = load_session() else {
        return json!({
            "success": false,
            "valid": false,
            "tokenValid": false,
            "expired": true,
            "error": "Aucune session active."
        });
    };
    if sess.session_token.trim().is_empty() {
        return json!({
            "success": true,
            "valid": false,
            "tokenValid": false,
            "expired": true,
            "session": session_to_json(&sess)
        });
    }
    let url = format!("{TOKEN_VERIFY_URL}?token={}", sess.session_token);
    let agent = http_agent_raw(10);
    match agent
        .get(&url)
        .header("Accept", "application/json")
        .header("User-Agent", concat!("VanguardCore/", env!("CARGO_PKG_VERSION")))
        .call()
    {
        Ok(mut r) => {
            let status = r.status().as_u16();
            let body: Value = r.body_mut().read_json().unwrap_or_else(|_| json!({}));
            let valid = status == 200 && body.get("valid").and_then(|v| v.as_bool()).unwrap_or(false);
            let expired = status == 401 || !valid;
            // Conserver la session locale certifiée même lorsque le JWT 1h expire (zéro logout forcé).
            json!({
                "success": true,
                "valid": valid,
                "tokenValid": valid,
                "expired": expired,
                "status": status,
                "session": session_to_json(&sess),
                "data": body
            })
        }
        Err(e) => json!({
            "success": false,
            "valid": false,
            "tokenValid": false,
            "expired": false,
            "session": session_to_json(&sess),
            "error": e.to_string()
        }),
    }
}

pub fn logout() -> Value {
    let _ = fs::remove_file(session_path());
    json!({ "success": true, "authenticated": false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_validates_employee_ids() {
        assert_eq!(normalize_employee_id("aaaa0000"), "AAAA-0000");
        assert_eq!(normalize_employee_id(" abCd-1234 "), "ABCD-1234");
        assert!(is_valid_employee_id(&normalize_employee_id("aaaa0000")));
        assert!(is_valid_employee_id("ABCD-1234"));
        assert!(!is_valid_employee_id("AAA-1234"));
        assert!(!is_valid_employee_id("1234-ABCD"));
        assert!(!is_valid_employee_id("ABCD-123"));
        assert!(!is_valid_employee_id(""));
    }

    #[test]
    fn deserializes_legacy_v1_and_expired_v2_sessions_without_dropping() {
        let legacy_v1 = r#"{
            "employeeId": "abcd1234",
            "uid": "u1",
            "displayName": "Enzo",
            "email": "enzo@astraltechnologie.fr",
            "photoURL": "https://example.com/a.png",
            "grade": "OMEGA",
            "gradeLevel": 99,
            "roleTitle": "Opérateur",
            "isEmployee": true,
            "experimentalEnabled": true,
            "verifiedAt": "2026-12-20T12:00:00.000Z"
        }"#;
        let s1 = parse_valid_session(legacy_v1).expect("legacy v1 session must deserialize");
        assert_eq!(s1.employee_id, "ABCD-1234");
        assert_eq!(s1.photo_url.as_deref(), Some("https://example.com/a.png"));
        assert_eq!(s1.expires_at, None);

        let expired_ms = chrono::Utc::now().timestamp_millis() - 86_400_000;
        let expired_v2 = format!(
            r#"{{
                "employeeId": "ABCD-5678",
                "displayName": "Staff",
                "grade": "4",
                "gradeLevel": 4,
                "sessionToken": "jwt.tok",
                "verifiedAt": 1790000000000,
                "expiresAt": {expired_ms}
            }}"#
        );
        let s2 = parse_valid_session(&expired_v2).expect("expired v2 JWT must NOT drop local session");
        assert_eq!(s2.employee_id, "ABCD-5678");
        assert_eq!(s2.grade_level, 4);
    }

    #[test]
    #[ignore = "Nécessite accès réseau — vérifier endpoint Astral Hub live"]
    fn live_astral_hub_employee_verify_endpoint_check() {
        let res = verify("ZZZZ-9999", "000000");
        assert_eq!(res["success"], false);
        assert_eq!(res["status"], 404, "unexpected response: {res}");
        let msg = res["error"].as_str().unwrap_or("").to_lowercase();
        assert!(msg.contains("introuvable"), "unexpected error message: {msg}");
    }
}
