//! Client SDK Officiel Astral Support & Télémétrie (v2) — adapté au proxy Vercel Vanguard Core.
//!
//! Aligné exactement sur les structs et contrats JSON de :
//! https://www.astraltechnologie.fr/templates/astral-sdk/astral_sdk.rs
//!
//! SÉCURITÉ : aucune clé `ask_sup_*` / `ask_tel_*` n'est embarquée dans le binaire.
//! Les appels passent exclusivement par le proxy Vercel officiel (`vanguardcore.astraltechnologie.fr`),
//! qui relaie directement vers `https://www.astraltechnologie.fr/api/services/*`.

use crate::{astral_auth, profile};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

pub const DEFAULT_SUPPORT_PROXY_URL: &str = "https://vanguardcore.astraltechnologie.fr/api/support";
pub const DEFAULT_TELEMETRY_PROXY_URL: &str = "https://vanguardcore.astraltechnologie.fr/api/telemetry";
#[allow(dead_code)]
pub const EVA_OFFICIAL_LOGO_URL: &str = "https://eva.astraltechnologie.fr/assets/images/eva-logo.png";

#[derive(Debug, Clone)]
pub struct AstralProxyClient {
    support_url: String,
    telemetry_url: String,
    app_version: String,
    platform: String,
    agent: Agent,
}

impl AstralProxyClient {
    pub fn new(app_version: impl Into<String>, platform: impl Into<String>) -> Self {
        let tls = TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        let agent = Agent::config_builder()
            .tls_config(tls)
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build()
            .into();

        Self {
            support_url: DEFAULT_SUPPORT_PROXY_URL.to_string(),
            telemetry_url: DEFAULT_TELEMETRY_PROXY_URL.to_string(),
            app_version: app_version.into(),
            platform: platform.into(),
            agent,
        }
    }

    fn parse_json<T: for<'de> Deserialize<'de>>(
        resp: ureq::http::Response<ureq::Body>,
    ) -> Result<T, String> {
        let status = resp.status().as_u16();
        let text = resp
            .into_body()
            .read_to_string()
            .map_err(|e| format!("Lecture réponse HTTP {status} impossible : {e}"))?;
        if !(200..300).contains(&status) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(msg) = v.get("error").and_then(|x| x.as_str()) {
                    return Err(msg.to_string());
                }
            }
            return Err(format!("Erreur HTTP {status}"));
        }
        serde_json::from_str::<T>(&text).map_err(|e| format!("JSON invalide ({e})"))
    }

    /// Discuter avec Eva — afficher `reply` avec `white-space: pre-line` (zéro `**` / coupures).
    pub fn ask_eva(
        &self,
        message: &str,
        history: &[EvaHistoryEntry],
        user_key: Option<&str>,
    ) -> Result<EvaChatResponse, String> {
        let payload = json!({
            "message": message,
            "history": history,
            "userKey": user_key,
        });
        let resp = self
            .agent
            .post(&self.support_url)
            .query("action", "chat")
            .header("Content-Type", "application/json")
            .send_json(payload)
            .map_err(|e| format!("Assistant support indisponible : {e}"))?;
        Self::parse_json(resp)
    }

    /// Créer un ticket support humain — sauvegarder `ticket_id` et `tracking_token` en local.
    pub fn create_ticket(
        &self,
        payload: &CreateTicketPayload,
    ) -> Result<CreateTicketResponse, String> {
        let body = json!({
            "userName": payload.user_name,
            "userEmail": payload.user_email,
            "userId": payload.user_id,
            "subject": payload.subject,
            "message": payload.message,
            "priority": payload.priority.as_deref().unwrap_or("normal"),
            "evaTranscript": payload.eva_transcript,
            "appVersion": self.app_version,
            "platform": self.platform,
        });
        let resp = self
            .agent
            .post(&self.support_url)
            .query("action", "ticket")
            .header("Content-Type", "application/json")
            .send_json(body)
            .map_err(|e| format!("Service support indisponible : {e}"))?;
        Self::parse_json(resp)
    }

    /// Charger un ticket complet. Chaque message contient `text`, `author_name`, `author_role` et `is_team`.
    pub fn get_ticket(&self, ticket_id: &str, tracking_token: &str) -> Result<TicketDetail, String> {
        let resp = self
            .agent
            .get(&self.support_url)
            .query("action", "ticket")
            .query("id", ticket_id)
            .query("token", tracking_token)
            .call()
            .map_err(|e| format!("Suivi ticket indisponible : {e}"))?;
        let env: TicketDetailEnvelope = Self::parse_json(resp)?;
        Ok(env.ticket)
    }

    /// Répondre à un ticket existant.
    pub fn reply_ticket(
        &self,
        ticket_id: &str,
        tracking_token: &str,
        text: &str,
        author_name: Option<&str>,
    ) -> Result<ReplyTicketResponse, String> {
        let body = json!({
            "ticketId": ticket_id,
            "token": tracking_token,
            "text": text,
            "authorName": author_name,
        });
        let resp = self
            .agent
            .post(&self.support_url)
            .query("action", "reply")
            .header("Content-Type", "application/json")
            .send_json(body)
            .map_err(|e| format!("Envoi de réponse impossible : {e}"))?;
        Self::parse_json(resp)
    }

    /// Resynchroniser en 1 appel les statuts et derniers messages de tous vos tickets locaux (max 30).
    pub fn sync_tickets(&self, refs: &[TicketRef]) -> Result<Vec<SyncTicketSummary>, String> {
        if refs.is_empty() {
            return Ok(vec![]);
        }
        let body = json!({
            "tickets": refs.iter().take(30).collect::<Vec<_>>(),
        });
        let resp = self
            .agent
            .post(&self.support_url)
            .query("action", "sync")
            .header("Content-Type", "application/json")
            .send_json(body)
            .map_err(|e| format!("Synchronisation des tickets impossible : {e}"))?;
        let env: SyncTicketsEnvelope = Self::parse_json(resp)?;
        Ok(env.tickets)
    }

    /// Signaler un crash ou une erreur (priorité #1 — auto-censuré et dédupliqué côté Hub).
    pub fn report_error(&self, payload: &ErrorReportPayload) -> Result<(), String> {
        let body = json!({
            "kind": "error",
            "level": payload.level.as_deref().unwrap_or("error"),
            "errorType": payload.error_type,
            "message": payload.message,
            "stackTrace": payload.stack_trace,
            "breadcrumbs": payload.breadcrumbs,
            "appVersion": self.app_version,
            "platform": self.platform,
        });
        let resp = self
            .agent
            .post(&self.telemetry_url)
            .header("Content-Type", "application/json")
            .send_json(body)
            .map_err(|e| format!("Service de rapports d'erreurs indisponible : {e}"))?;
        let _: Value = Self::parse_json(resp)?;
        Ok(())
    }

    /// Télémétrie strictement opt-in — n'appeler QUE si l'utilisateur l'a activée dans Paramètres.
    pub fn track_event(
        &self,
        consent_analytics: bool,
        payload: &TelemetryEventPayload,
    ) -> Result<(), String> {
        if !consent_analytics {
            return Ok(());
        }
        let body = json!({
            "kind": "event",
            "consent": { "analytics": true },
            "name": payload.name,
            "kindEvent": payload.kind.as_deref().unwrap_or("feature"),
            "category": payload.category,
            "label": payload.label,
            "durationMs": payload.duration_ms,
            "appVersion": self.app_version,
            "platform": self.platform,
        });
        let resp = self
            .agent
            .post(&self.telemetry_url)
            .header("Content-Type", "application/json")
            .send_json(body)
            .map_err(|e| format!("Service télémétrie indisponible : {e}"))?;
        let _: Value = Self::parse_json(resp)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvaHistoryEntry {
    pub role: String, // "user" | "eva"
    pub text: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaChatResponse {
    pub ok: bool,
    pub reply: String,
    pub reply_markdown: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub suggest_human: bool,
    #[serde(default)]
    pub mode: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateTicketPayload {
    pub user_name: String,
    pub user_email: Option<String>,
    pub user_id: Option<String>,
    pub subject: String,
    pub message: String,
    pub priority: Option<String>,
    pub eva_transcript: Option<Vec<EvaHistoryEntry>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTicketResponse {
    pub ok: bool,
    pub ticket_id: String,
    pub tracking_token: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketDetailEnvelope {
    #[allow(dead_code)]
    pub ok: bool,
    pub ticket: TicketDetail,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketDetail {
    pub id: String,
    pub subject: String,
    pub status: String,
    pub priority: String,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: String,
    #[serde(default)]
    pub message_count: usize,
    pub last_team_reply_at: Option<String>,
    #[serde(default)]
    pub messages: Vec<TicketMessage>,
}

/// Format EXACT renvoyé par Astral Hub (ne pas renommer `text` ni `author_role`).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketMessage {
    pub id: String,
    pub author_role: String, // "user" | "team" | "agent" | "eva"
    pub author_name: String,
    pub text: String,
    #[serde(default)]
    pub is_team: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ReplyTicketResponse {
    pub ok: bool,
    pub status: String,
    pub message: TicketMessage,
}

#[derive(Debug, Clone, Serialize)]
pub struct TicketRef {
    pub id: String,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncTicketsEnvelope {
    #[allow(dead_code)]
    pub ok: bool,
    #[serde(default)]
    pub tickets: Vec<SyncTicketSummary>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTicketSummary {
    pub id: String,
    pub subject: String,
    pub status: String,
    pub priority: String,
    pub updated_at: String,
    #[serde(default)]
    pub message_count: usize,
    #[serde(default)]
    pub last_message: String,
    pub last_author_role: Option<String>,
    #[serde(default)]
    pub last_is_team: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorReportPayload {
    pub level: Option<String>, // "warning" | "error" | "critical" | "fatal"
    pub error_type: String,
    pub message: String,
    pub stack_trace: Option<String>,
    pub breadcrumbs: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TelemetryEventPayload {
    /// Format obligatoire : `<domaine>.<action>` (ex: "feature.export_pdf").
    pub name: String,
    pub kind: Option<String>,     // "page_view" | "feature" | "perf"
    pub category: Option<String>, // "lifecycle" | "navigation" | "feature" | "perf" | "support" | "diagnostic"
    pub label: Option<String>,
    pub duration_ms: Option<u64>,
}

fn clean_non_generic_name(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_ascii_lowercase();
    if low == "utilisateur" || low == "user" || low == "employé astral" || low == "employe astral" {
        return None;
    }
    Some(trimmed.to_string())
}

fn resolve_user_name_from_parts(
    explicit: Option<&str>,
    employee_name: Option<&str>,
    profile_first: Option<&str>,
    profile_last: Option<&str>,
    profile_display: Option<&str>,
    profile_username: Option<&str>,
    os_username: Option<&str>,
) -> String {
    if let Some(name) = clean_non_generic_name(explicit) {
        return name;
    }
    if let Some(name) = clean_non_generic_name(employee_name) {
        return name;
    }
    let full = format!(
        "{} {}",
        profile_first.unwrap_or("").trim(),
        profile_last.unwrap_or("").trim()
    )
    .trim()
    .to_string();
    if let Some(name) = clean_non_generic_name(Some(&full)) {
        return name;
    }
    if let Some(name) = clean_non_generic_name(profile_display) {
        return name;
    }
    if let Some(name) = clean_non_generic_name(profile_username) {
        return name;
    }
    if let Some(name) = clean_non_generic_name(os_username) {
        return name;
    }
    "Utilisateur Vanguard".to_string()
}

pub fn resolve_user_name(explicit: Option<&str>) -> String {
    let employee = astral_auth::load_session();
    let prof = profile::load_profile();
    let os_user = std::env::var("USERNAME").ok();
    resolve_user_name_from_parts(
        explicit,
        employee.as_ref().map(|s| s.display_name.as_str()),
        prof.get("firstName").and_then(|v| v.as_str()),
        prof.get("lastName").and_then(|v| v.as_str()),
        prof.get("displayName").and_then(|v| v.as_str()),
        prof.get("username").and_then(|v| v.as_str()),
        os_user.as_deref(),
    )
}

pub fn normalize_eva_history(raw: Option<&Value>) -> Vec<EvaHistoryEntry> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let text = item
                .get("text")
                .or_else(|| item.get("content"))
                .and_then(|v| v.as_str())?
                .trim();
            if text.is_empty() {
                return None;
            }
            let role_raw = item
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("user")
                .trim()
                .to_ascii_lowercase();
            let role = if role_raw == "user" {
                "user".to_string()
            } else {
                "eva".to_string()
            };
            Some(EvaHistoryEntry {
                role,
                text: text.to_string(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_exact_hub_ticket_detail_and_messages() {
        let raw = r#"{
            "ok": true,
            "ticket": {
                "id": "tkt-abc-123",
                "subject": "Bug speedtest",
                "status": "waiting_user",
                "priority": "normal",
                "userName": "Enzo",
                "userEmail": "enzo@example.fr",
                "createdAt": "2027-01-02T16:04:15.668Z",
                "updatedAt": "2027-01-02T16:05:52.750Z",
                "messageCount": 2,
                "lastTeamReplyAt": "2027-01-02T16:05:52.750Z",
                "messages": [
                    {
                        "id": "tmsg-1",
                        "authorRole": "user",
                        "authorName": "Enzo",
                        "text": "Bonjour, j'ai un souci.",
                        "isTeam": false,
                        "createdAt": "2027-01-02T16:04:15.668Z"
                    },
                    {
                        "id": "tmsg-2",
                        "authorRole": "team",
                        "authorName": "Équipe Astral",
                        "text": "Bonjour Enzo, peux-tu préciser la version ?",
                        "isTeam": true,
                        "createdAt": "2027-01-02T16:05:52.750Z"
                    }
                ]
            }
        }"#;
        let env: TicketDetailEnvelope = serde_json::from_str(raw).expect("valid ticket detail");
        assert!(env.ok);
        assert_eq!(env.ticket.status, "waiting_user");
        assert_eq!(env.ticket.messages.len(), 2);
        assert!(!env.ticket.messages[0].is_team);
        assert_eq!(env.ticket.messages[0].author_name, "Enzo");
        assert_eq!(env.ticket.messages[0].text, "Bonjour, j'ai un souci.");
        assert!(env.ticket.messages[1].is_team);
        assert_eq!(env.ticket.messages[1].author_role, "team");
        assert_eq!(env.ticket.messages[1].author_name, "Équipe Astral");
        assert_eq!(env.ticket.messages[1].text, "Bonjour Enzo, peux-tu préciser la version ?");
    }

    #[test]
    fn deserializes_exact_hub_sync_tickets_response() {
        let raw = r#"{
            "ok": true,
            "tickets": [
                {
                    "id": "tkt-1",
                    "subject": "Sujet",
                    "status": "waiting_user",
                    "priority": "normal",
                    "updatedAt": "2027-01-02T16:05:52.750Z",
                    "messageCount": 2,
                    "lastMessage": "Bonjour Enzo, peux-tu préciser...",
                    "lastAuthorRole": "team",
                    "lastIsTeam": true
                }
            ]
        }"#;
        let env: SyncTicketsEnvelope = serde_json::from_str(raw).expect("valid sync response");
        assert!(env.ok);
        assert_eq!(env.tickets.len(), 1);
        assert_eq!(env.tickets[0].status, "waiting_user");
        assert!(env.tickets[0].last_is_team);
        assert_eq!(env.tickets[0].last_message, "Bonjour Enzo, peux-tu préciser...");
    }

    #[test]
    fn normalizes_eva_history_from_legacy_assistant_content_to_eva_text() {
        let raw = json!([
            { "role": "user", "content": "Mon FPS reste sur —" },
            { "role": "assistant", "content": "Vérifie Performance → Compteur de FPS." },
            { "role": "eva", "text": "   " },
            { "role": "USER", "text": "Merci !" }
        ]);
        let hist = normalize_eva_history(Some(&raw));
        assert_eq!(
            hist,
            vec![
                EvaHistoryEntry { role: "user".into(), text: "Mon FPS reste sur —".into() },
                EvaHistoryEntry { role: "eva".into(), text: "Vérifie Performance → Compteur de FPS.".into() },
                EvaHistoryEntry { role: "user".into(), text: "Merci !".into() },
            ]
        );
    }

    #[test]
    fn resolve_user_name_prefers_explicit_and_ignores_generic_utilisateur() {
        assert_eq!(
            resolve_user_name_from_parts(
                Some("EnzoDev"),
                Some("Autre"),
                Some("Jean"),
                Some("Dupont"),
                None,
                None,
                Some("pcuser"),
            ),
            "EnzoDev"
        );
        assert_eq!(
            resolve_user_name_from_parts(
                Some("Utilisateur"),
                Some("Employé Astral"),
                Some("Enzo"),
                Some("M"),
                None,
                None,
                Some("pcuser"),
            ),
            "Enzo M"
        );
        assert_eq!(
            resolve_user_name_from_parts(
                Some("  "),
                Some("Employé Astral"),
                Some(""),
                Some(""),
                None,
                None,
                Some("zozoo"),
            ),
            "zozoo"
        );
        assert_eq!(
            resolve_user_name_from_parts(Some("utilisateur"), None, None, None, None, None, None),
            "Utilisateur Vanguard"
        );
    }
}
