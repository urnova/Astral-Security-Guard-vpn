// Routeur IPC central — 100 % des commandes window.vanguard câblées (zéro stub).

use crate::{
    astral_auth, astral_sdk, daily_brief, desktop_notifier, download_scanner, gaming, maintenance,
    network, overlay, profile, rollback, security, telemetry, tray, updater, vault, vpn, win_util,
    yara,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

pub struct SharedUpdater {
    pub state: updater::UpdaterState,
    pub deferred: bool,
    pub deferred_version: Option<String>,
    pub notified_versions: HashSet<String>,
    pub paused_for_game: bool,
    pub countdown: Option<u32>,
}

static UPDATER: OnceLock<Mutex<SharedUpdater>> = OnceLock::new();

pub fn updater_store() -> &'static Mutex<SharedUpdater> {
    UPDATER.get_or_init(|| {
        Mutex::new(SharedUpdater {
            state: updater::UpdaterState::Idle,
            deferred: false,
            deferred_version: None,
            notified_versions: HashSet::new(),
            paused_for_game: false,
            countdown: None,
        })
    })
}

fn state_version(st: &updater::UpdaterState) -> Option<String> {
    match st {
        updater::UpdaterState::Available { version, .. }
        | updater::UpdaterState::Downloading { version, .. }
        | updater::UpdaterState::Ready { version, .. } => Some(version.clone()),
        _ => None,
    }
}

pub fn current_updater_json() -> Value {
    let cur = env!("CARGO_PKG_VERSION");
    let g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
    g.state.to_ui_json(cur, g.deferred, g.paused_for_game, g.countdown)
}

fn current_channel() -> String {
    let wants_beta = profile::get_bool("previewChannel", false)
        || profile::get_str("updateChannel", "stable").eq_ignore_ascii_case("beta");
    if wants_beta && astral_auth::has_valid_session() {
        "beta".into()
    } else {
        "stable".into()
    }
}

fn start_auto_install_countdown(emit: &(dyn Fn(&str, Value) + Send + Sync)) {
    let auto_enabled = profile::get_bool("autoUpdateEnabled", true);
    if !auto_enabled {
        return;
    }
    if gaming::is_game_active() {
        let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
        g.paused_for_game = true;
        g.countdown = None;
        drop(g);
        emit("updater:state-changed", current_updater_json());
        return;
    }
    {
        let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
        g.deferred = false;
        g.paused_for_game = false;
        g.countdown = Some(30);
    }
    emit("updater:state-changed", current_updater_json());
}

fn arg<'a>(args: &'a [Value], idx: usize) -> Option<&'a Value> {
    args.get(idx)
}

fn arg_str<'a>(args: &'a [Value], idx: usize) -> &'a str {
    args.get(idx).and_then(|v| v.as_str()).unwrap_or("")
}

fn arg_bool(args: &[Value], idx: usize, default: bool) -> bool {
    args.get(idx).and_then(|v| v.as_bool()).unwrap_or(default)
}

const VALID_TELEMETRY_CATEGORIES: &[&str] = &[
    "lifecycle",
    "navigation",
    "feature",
    "perf",
    "support",
    "diagnostic",
];

fn normalize_telemetry_event_name(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() || s.len() > 64 {
        return None;
    }
    const FORBIDDEN: &[&str] = &[
        "app_launch",
        "app-lunch",
        "app_heartbeat",
        "support_tab_ping",
        "support-app-ping",
        "manual_diagnostic_ping",
        "ping",
        "event",
        "test",
        "click",
    ];
    if FORBIDDEN.contains(&s.as_str()) {
        return None;
    }
    let mut parts = s.split('.');
    let domain = parts.next()?;
    let action = parts.next()?;
    if parts.next().is_some() || domain.is_empty() || action.is_empty() {
        return None;
    }
    let valid_seg = |seg: &str| {
        seg.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    };
    if valid_seg(domain) && valid_seg(action) {
        Some(format!("{domain}.{action}"))
    } else {
        None
    }
}

fn infer_telemetry_category(event_name: &str, requested: Option<&str>) -> &'static str {
    if let Some(req) = requested {
        let low = req.trim().to_ascii_lowercase();
        for &cat in VALID_TELEMETRY_CATEGORIES {
            if low == cat {
                return cat;
            }
        }
    }
    let prefix = event_name.split('.').next().unwrap_or("");
    for &cat in VALID_TELEMETRY_CATEGORIES {
        if prefix == cat {
            return cat;
        }
    }
    "feature"
}

fn spawn_telemetry_event(name: &'static str, category: &'static str, label: &'static str) {
    if !profile::get_bool("telemetryConsent", false) {
        return;
    }
    let Some(clean_name) = normalize_telemetry_event_name(name) else {
        return;
    };
    let cat = infer_telemetry_category(&clean_name, Some(category));
    std::thread::spawn(move || {
        let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
        let _ = client.track_event(
            true,
            &astral_sdk::TelemetryEventPayload {
                name: clean_name,
                kind: Some("feature".into()),
                category: Some(cat.to_string()),
                label: Some(label.to_string()),
                duration_ms: None,
            },
        );
    });
}

pub fn dispatch(
    cmd: &str,
    args: &[Value],
    emit: &(dyn Fn(&str, Value) + Send + Sync),
) -> Value {
    match cmd {
        // Admin & Helper
        "admin:get-status" => {
            let adm = win_util::is_admin();
            let pers = win_util::is_admin_persistent();
            json!({ "isAdmin": adm, "elevated": adm, "persistent": pers, "isPersistent": pers })
        }
        "admin:relaunch-elevated" => match win_util::relaunch_elevated() {
            Ok(_) => {
                profile::save_profile_patch(&json!({ "preferAdmin": true }));
                json!({ "success": true, "relaunching": true })
            }
            Err(e) => json!({ "success": false, "error": e }),
        },
        "helper:get-status" => {
            let p = win_util::bin_dir().join("astral-helper.exe");
            json!({ "available": p.exists(), "path": p.to_string_lossy() })
        }

        // Settings & Profile
        "settings:get" | "profile:get" => {
            let mut p = profile::load_profile();
            if let Some(obj) = p.as_object_mut() {
                obj.insert("openAtLogin".into(), json!(win_util::get_autostart()));
                obj.insert("version".into(), json!(env!("CARGO_PKG_VERSION")));
            }
            p
        }
        "profile:save" => {
            let mut patch = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            // Synchroniser les clés racine audio/notifications vers notificationPrefs pour zéro divergence UI/backend
            let has_sync = ["soundEnabled", "notificationsEnabled", "dndEnabled", "soundVolume"]
                .iter()
                .any(|k| patch.get(*k).is_some());
            if has_sync {
                let mut cur_prefs = profile::load_profile()
                    .get("notificationPrefs")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if let Some(np) = patch.get("notificationPrefs").and_then(|v| v.as_object()) {
                    if let Some(dst) = cur_prefs.as_object_mut() {
                        for (k, v) in np {
                            dst.insert(k.clone(), v.clone());
                        }
                    }
                }
                if let Some(dst) = cur_prefs.as_object_mut() {
                    if let Some(v) = patch.get("soundEnabled").cloned() {
                        dst.insert("soundEnabled".into(), v.clone());
                        dst.insert("sound".into(), v);
                    }
                    if let Some(v) = patch.get("notificationsEnabled").cloned() {
                        dst.insert("notificationsEnabled".into(), v.clone());
                        dst.insert("enabled".into(), v);
                    }
                    if let Some(v) = patch.get("dndEnabled").cloned() {
                        dst.insert("dndEnabled".into(), v);
                    }
                    if let Some(v) = patch.get("soundVolume").cloned() {
                        dst.insert("soundVolume".into(), v);
                    }
                }
                if let Some(obj) = patch.as_object_mut() {
                    obj.insert("notificationPrefs".into(), cur_prefs);
                }
            }
            let updated = profile::save_profile_patch(&patch);
            emit("profile:updated", updated.clone());
            if let Some(t) = patch.get("theme").and_then(|v| v.as_str()) {
                emit("theme:changed", json!({ "theme": t }));
            }
            if patch.get("overlayFPS").is_some() || patch.get("overlayCPU").is_some() {
                emit("overlay:options-changed", json!({
                    "overlayFPS": updated.get("overlayFPS").and_then(|v| v.as_bool()).unwrap_or(true),
                    "overlayCPU": updated.get("overlayCPU").and_then(|v| v.as_bool()).unwrap_or(true),
                }));
            }
            json!({ "success": true, "profile": updated })
        }
        "settings:set-autostart" => {
            let en = arg_bool(args, 0, false);
            let res = win_util::set_autostart(en);
            profile::save_profile_patch(&json!({ "openAtLogin": en }));
            match res {
                Ok(_) => json!({ "success": true, "enabled": en }),
                Err(e) => json!({ "success": false, "error": e }),
            }
        }
        "settings:set-minimize-tray" => {
            let en = arg_bool(args, 0, true);
            profile::save_profile_patch(&json!({ "minimizeToTray": en }));
            json!({ "success": true, "enabled": en })
        }
        "app:open-external" => match win_util::open_external(arg_str(args, 0)) {
            Ok(_) => json!({ "success": true }),
            Err(e) => json!({ "success": false, "error": e }),
        },

        // Support / Diagnostics opt-in (SDK officiel v2 via proxy Vercel, zéro clé ask_* dans le binaire)
        "support:report-issue" => {
            let payload = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let title = payload
                .get("subject")
                .or_else(|| payload.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("Signalement Vanguard Core")
                .trim();
            let msg = payload
                .get("message")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let session = astral_auth::load_session();
            let raw_email = payload
                .get("userEmail")
                .or_else(|| payload.get("email"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let effective_email = if !raw_email.trim().is_empty() {
                Some(raw_email.trim().to_string())
            } else {
                session.as_ref().and_then(|s| s.email.clone())
            };
            let user_id = session.as_ref().and_then(|s| s.uid.clone());
            let user_name = astral_sdk::resolve_user_name(
                payload
                    .get("userName")
                    .or_else(|| payload.get("authorName"))
                    .and_then(|v| v.as_str()),
            );
            let eva_hist = astral_sdk::normalize_eva_history(payload.get("evaTranscript"));
            let include_diag = payload.get("includeDiagnostics").and_then(|v| v.as_bool()).unwrap_or(true);
            let priority = payload
                .get("priority")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let app_ver = if include_diag { env!("CARGO_PKG_VERSION") } else { "" };
            let plat = if include_diag { "windows-rust" } else { "" };
            let client = astral_sdk::AstralProxyClient::new(app_ver, plat);
            let ticket_res = match client.create_ticket(&astral_sdk::CreateTicketPayload {
                user_name,
                user_email: effective_email,
                user_id,
                subject: title.to_string(),
                message: msg.to_string(),
                priority,
                eva_transcript: if eva_hist.is_empty() { None } else { Some(eva_hist) },
            }) {
                Ok(res) => {
                    spawn_telemetry_event("support.ticket_opened", "support", "Ticket support ouvert");
                    json!({
                        "ok": res.ok,
                        "success": res.ok,
                        "ticketId": res.ticket_id,
                        "trackingToken": res.tracking_token,
                        "status": res.status,
                        "createdAt": res.created_at
                    })
                }
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            };
            if payload.get("sendAsTelemetryError").and_then(|v| v.as_bool()).unwrap_or(false)
                && profile::get_bool("crashReportingEnabled", true)
                && !msg.is_empty()
            {
                let _ = client.report_error(&astral_sdk::ErrorReportPayload {
                    level: Some("error".into()),
                    error_type: "UserBugReport".into(),
                    message: desktop_notifier::sanitize_text(&format!("{title}: {msg}")),
                    stack_trace: None,
                    breadcrumbs: None,
                });
            }
            ticket_res
        }
        "support:chat" => {
            let payload = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let message = payload
                .get("message")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let history = astral_sdk::normalize_eva_history(payload.get("history"));
            let user_key = payload
                .get("userKey")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(profile::get_or_create_install_id);
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.ask_eva(message, &history, Some(&user_key)) {
                Ok(res) => json!({
                    "ok": res.ok,
                    "success": res.ok,
                    "reply": res.reply,
                    "replyMarkdown": res.reply_markdown,
                    "truncated": res.truncated,
                    "suggestHuman": res.suggest_human,
                    "mode": res.mode
                }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }
        "support:get-ticket" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let id = p.get("ticketId").or_else(|| p.get("id")).and_then(|v| v.as_str()).unwrap_or("");
            let tok = p.get("trackingToken").or_else(|| p.get("token")).and_then(|v| v.as_str()).unwrap_or("");
            if id.is_empty() || tok.is_empty() {
                return json!({ "ok": false, "success": false, "error": "Identifiant ou jeton de suivi manquant." });
            }
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.get_ticket(id, tok) {
                Ok(ticket) => json!({ "ok": true, "success": true, "ticket": ticket }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }
        "support:reply-ticket" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let id = p.get("ticketId").or_else(|| p.get("id")).and_then(|v| v.as_str()).unwrap_or("");
            let tok = p.get("trackingToken").or_else(|| p.get("token")).and_then(|v| v.as_str()).unwrap_or("");
            let text = p.get("text").or_else(|| p.get("message")).and_then(|v| v.as_str()).unwrap_or("").trim();
            if id.is_empty() || tok.is_empty() || text.is_empty() {
                return json!({ "ok": false, "success": false, "error": "Message ou identifiant de ticket manquant." });
            }
            let author_name = astral_sdk::resolve_user_name(
                p.get("authorName")
                    .or_else(|| p.get("userName"))
                    .and_then(|v| v.as_str()),
            );
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.reply_ticket(id, tok, text, Some(&author_name)) {
                Ok(res) => json!({
                    "ok": res.ok,
                    "success": res.ok,
                    "status": res.status,
                    "message": res.message
                }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }
        "support:sync-tickets" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let refs: Vec<astral_sdk::TicketRef> = p
                .get("tickets")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let id = item
                                .get("id")
                                .or_else(|| item.get("ticketId"))
                                .and_then(|v| v.as_str())?
                                .trim();
                            let token = item
                                .get("token")
                                .or_else(|| item.get("trackingToken"))
                                .and_then(|v| v.as_str())?
                                .trim();
                            if id.is_empty() || token.is_empty() {
                                return None;
                            }
                            Some(astral_sdk::TicketRef {
                                id: id.to_string(),
                                token: token.to_string(),
                            })
                        })
                        .take(30)
                        .collect()
                })
                .unwrap_or_default();
            if refs.is_empty() {
                return json!({ "ok": true, "success": true, "tickets": [] });
            }
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.sync_tickets(&refs) {
                Ok(list) => json!({ "ok": true, "success": true, "tickets": list }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }
        "telemetry:report-error" => {
            if !profile::get_bool("crashReportingEnabled", true) {
                return json!({ "success": false, "skipped": true, "error": "Rapports automatiques de crashs désactivés." });
            }
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let level = match p.get("level").and_then(|v| v.as_str()).unwrap_or("error") {
                "fatal" => "fatal",
                "critical" => "critical",
                "warning" => "warning",
                _ => "error",
            };
            let err_type = p.get("errorType").and_then(|v| v.as_str()).unwrap_or("RendererError");
            let msg = desktop_notifier::sanitize_text(p.get("message").and_then(|v| v.as_str()).unwrap_or(""));
            if msg.trim().is_empty() {
                return json!({ "success": false, "error": "Message d'erreur vide." });
            }
            let stack_trace = p
                .get("stackTrace")
                .or_else(|| p.get("stack"))
                .and_then(|v| v.as_str())
                .map(desktop_notifier::sanitize_text)
                .filter(|s| !s.is_empty());
            let breadcrumbs = p
                .get("breadcrumbs")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(desktop_notifier::sanitize_text))
                        .take(20)
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.report_error(&astral_sdk::ErrorReportPayload {
                level: Some(level.to_string()),
                error_type: err_type.to_string(),
                message: msg,
                stack_trace,
                breadcrumbs,
            }) {
                Ok(_) => json!({ "ok": true, "success": true }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }
        "telemetry:send-event" => {
            if !profile::get_bool("telemetryConsent", false) {
                return json!({ "success": false, "error": "Consentement télémétrie non accordé (opt-in strict)." });
            }
            let payload = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let raw_name = payload.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let Some(clean_name) = normalize_telemetry_event_name(raw_name) else {
                return json!({
                    "success": false,
                    "error": "Nom d'événement invalide (format requis : <domaine>.<action>, noms génériques ou pings refusés)."
                });
            };
            let cat = infer_telemetry_category(&clean_name, payload.get("category").and_then(|v| v.as_str()));
            let label = payload
                .get("label")
                .and_then(|v| v.as_str())
                .map(|s| desktop_notifier::sanitize_text(&s.chars().take(80).collect::<String>()));
            let kind = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let duration_ms = payload.get("durationMs").and_then(|v| v.as_u64());
            let client = astral_sdk::AstralProxyClient::new(env!("CARGO_PKG_VERSION"), "windows-rust");
            match client.track_event(
                true,
                &astral_sdk::TelemetryEventPayload {
                    name: clean_name,
                    kind,
                    category: Some(cat.to_string()),
                    label,
                    duration_ms,
                },
            ) {
                Ok(_) => json!({ "ok": true, "success": true }),
                Err(e) => json!({ "ok": false, "success": false, "error": e }),
            }
        }

        // Auto-Updater (Standard Astral double canal)
        "updater:get-state" => current_updater_json(),
        "updater:check" => {
            let manual = arg(args, 0)
                .and_then(|v| v.get("manual"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let prev_state = {
                let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                let prev = g.state.clone();
                if !manual && matches!(prev, updater::UpdaterState::Downloading { .. } | updater::UpdaterState::Ready { .. }) {
                    let out = prev.to_ui_json(env!("CARGO_PKG_VERSION"), g.deferred, g.paused_for_game, g.countdown);
                    return json!({
                        "success": true,
                        "status": out["status"],
                        "updateInfo": out["updateInfo"],
                        "error": Value::Null,
                        "state": out
                    });
                }
                if manual {
                    g.state = updater::UpdaterState::Checking;
                }
                prev
            };
            if manual {
                emit("updater:state-changed", current_updater_json());
            }
            let ch = current_channel();
            let res = updater::check_latest_release(env!("CARGO_PKG_VERSION"), &ch);
            let game_running = gaming::is_game_active();
            let mut should_notify_avail: Option<String> = None;
            {
                let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                match &res {
                    updater::UpdaterState::Available { version, .. } => {
                        let is_deferred_same = !manual && g.deferred_version.as_deref() == Some(version.as_str());
                        if !updater::should_start_download(&prev_state, version) {
                            g.state = prev_state;
                        } else {
                            g.state = res.clone();
                            if is_deferred_same {
                                g.deferred = true;
                                g.countdown = None;
                            } else {
                                g.deferred = false;
                                if manual {
                                    g.deferred_version = None;
                                }
                            }
                        }
                        if game_running {
                            g.paused_for_game = true;
                        }
                        let auto_dl = profile::get_bool("autoUpdateEnabled", true);
                        // Notification unique par version/session : si auto-update actif et vérif silencieuse,
                        // laisser updater:download émettre l'unique toast une fois prêt.
                        if !is_deferred_same && (!auto_dl || manual) && g.notified_versions.insert(format!("avail:{version}")) {
                            should_notify_avail = Some(version.clone());
                        }
                    }
                    _ => {
                        g.state = res.clone();
                    }
                }
            }
            let out = current_updater_json();
            emit("updater:state-changed", out.clone());
            if let Some(version) = should_notify_avail {
                desktop_notifier::notify_dedup(
                    "updater",
                    "info",
                    &format!("Mise à jour v{version} disponible"),
                    if game_running {
                        "Une nouvelle version est disponible (installation reportée pendant votre partie)."
                    } else {
                        "Une nouvelle version de Vanguard Core est prête à être téléchargée."
                    },
                    &format!("upd-avail:{version}"),
                    Some("settings"),
                );
            }
            let has_err = out.get("error").map(|v| !v.is_null()).unwrap_or(false);
            json!({
                "success": !has_err,
                "status": out["status"],
                "updateInfo": out["updateInfo"],
                "error": out["error"],
                "state": out
            })
        }
        "updater:download" => {
            let (already_ready, is_deferred, target) = {
                let g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                match &g.state {
                    updater::UpdaterState::Ready { installer_path, .. } => {
                        (Some(installer_path.clone()), g.deferred, None)
                    }
                    updater::UpdaterState::Available { version, notes, download_url, asset_name, .. } => {
                        (None, g.deferred, Some((version.clone(), notes.clone(), download_url.clone(), asset_name.clone())))
                    }
                    _ => (None, g.deferred, None),
                }
            };
            if let Some(existing_path) = already_ready {
                if !is_deferred && !gaming::is_game_active() {
                    start_auto_install_countdown(emit);
                }
                let out = current_updater_json();
                emit("updater:state-changed", out.clone());
                return json!({ "success": true, "path": existing_path, "state": out });
            }
            let Some((ver, notes, url, asset)) = target else {
                return json!({ "success": false, "error": "Aucune mise à jour prête à télécharger." });
            };
            let udir = updater::updates_dir(&win_util::app_data_dir());
            let ver_c = ver.clone();
            let notes_c = notes.clone();
            let res = updater::download_asset(&url, &asset, &udir, |pct| {
                {
                    let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                    g.state = updater::UpdaterState::Downloading {
                        version: ver_c.clone(),
                        progress: pct,
                        notes: notes_c.clone(),
                    };
                }
                emit("updater:state-changed", current_updater_json());
            });
            match res {
                Ok(dest) => {
                    let (should_notify, should_countdown) = {
                        let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                        g.state = updater::UpdaterState::Ready {
                            version: ver.clone(),
                            installer_path: dest.to_string_lossy().to_string(),
                            notes: notes.clone(),
                        };
                        let notify = g.notified_versions.insert(format!("ready:{ver}"));
                        let cd = !g.deferred && g.deferred_version.as_deref() != Some(ver.as_str()) && !gaming::is_game_active();
                        (notify, cd)
                    };
                    if should_notify {
                        desktop_notifier::notify_dedup(
                            "updater",
                            "success",
                            &format!("Mise à jour v{ver} prête"),
                            if gaming::is_game_active() {
                                "Téléchargement terminé. Installation en pause pendant votre jeu."
                            } else {
                                "Téléchargement terminé. Cliquez pour installer et redémarrer."
                            },
                            &format!("upd-ready:{ver}"),
                            Some("settings"),
                        );
                    }
                    if should_countdown {
                        start_auto_install_countdown(emit);
                    }
                    let out = current_updater_json();
                    emit("updater:state-changed", out.clone());
                    json!({ "success": true, "path": dest.to_string_lossy(), "state": out })
                }
                Err(e) => {
                    {
                        let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                        g.state = updater::UpdaterState::Error { message: e.clone() };
                    }
                    emit("updater:state-changed", current_updater_json());
                    json!({ "success": false, "error": e })
                }
            }
        }
        "updater:install" => {
            let force = arg(args, 0)
                .and_then(|v| v.get("forceDuringGame"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if gaming::is_game_active() && !force {
                let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                g.paused_for_game = true;
                g.countdown = None;
                drop(g);
                emit("updater:state-changed", current_updater_json());
                return json!({ "success": false, "error": "Jeu en cours : mise à jour en pause." });
            }
            let path_opt = {
                let g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                match &g.state {
                    updater::UpdaterState::Ready { installer_path, .. } => Some(installer_path.clone()),
                    _ => None,
                }
            };
            let Some(p) = path_opt else {
                return json!({ "success": false, "error": "Aucun installateur téléchargé." });
            };
            let _ = vault::lock_vault();
            let _ = vpn::disconnect();
            gaming::stop_presentmon();
            let _ = gaming::restore_system_state();
            tray::remove_tray_icon();
            match updater::launch_update_installer(Path::new(&p)) {
                Ok(_) => {
                    std::thread::spawn(|| {
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        std::process::exit(0);
                    });
                    json!({ "success": true })
                }
                Err(e) => json!({ "success": false, "error": e }),
            }
        }
        "updater:defer" => {
            let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
            g.deferred = true;
            g.deferred_version = state_version(&g.state);
            g.countdown = None;
            drop(g);
            desktop_notifier::notify_dedup(
                "updater",
                "info",
                "Mise à jour reportée",
                "Vous pourrez relancer l'installation à tout moment depuis Paramètres → Mises à jour.",
                "upd-deferred",
                Some("settings"),
            );
            emit("updater:state-changed", current_updater_json());
            json!({ "success": true, "deferred": true })
        }
        "updater:minimize-window" => json!({ "success": true }),
        "updater:get-preview-channel" => {
            let en = current_channel() == "beta";
            json!({ "enabled": en, "previewChannel": en })
        }
        "updater:set-preview-channel" => {
            let en = arg_bool(args, 0, false);
            if en && !astral_auth::has_valid_session() {
                return json!({ "success": false, "error": "Authentification employé Astral requise." });
            }
            profile::save_profile_patch(&json!({
                "previewChannel": en,
                "updateChannel": if en { "beta" } else { "stable" }
            }));
            json!({ "success": true, "enabled": en })
        }
        "updater:get-auto-update" => {
            let en = profile::get_bool("autoUpdateEnabled", true);
            json!({ "enabled": en, "autoUpdateEnabled": en })
        }
        "updater:set-auto-update" => {
            let en = arg_bool(args, 0, true);
            profile::save_profile_patch(&json!({ "autoUpdateEnabled": en }));
            json!({ "success": true, "enabled": en })
        }
        "updater:open-installer-folder" => {
            let udir = updater::updates_dir(&win_util::app_data_dir());
            let _ = std::fs::create_dir_all(&udir);
            match win_util::open_folder(&udir) {
                Ok(_) => json!({ "success": true }),
                Err(e) => json!({ "success": false, "error": e }),
            }
        }

        // Astral Employee Auth v2
        "astral:employee-status" => astral_auth::get_status_json(),
        "astral:employee-verify" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let res = astral_auth::verify(
                p.get("employeeId").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("code").and_then(|v| v.as_str()).unwrap_or(""),
            );
            if res.get("success").and_then(|v| v.as_bool()) == Some(true) {
                emit("astral:employee-session-changed", astral_auth::get_status_json());
            }
            res
        }
        "astral:employee-verify-token" => astral_auth::verify_token(),
        "astral:employee-logout" => {
            let res = astral_auth::logout();
            profile::save_profile_patch(&json!({ "previewChannel": false, "updateChannel": "stable" }));
            emit("astral:employee-session-changed", res.clone());
            res
        }

        // Security & Defender
        "security:get-status" => security::get_status(),
        "security:start-scan" => {
            if let Some(obj) = arg(args, 0).and_then(|v| v.as_object()) {
                let mode = obj.get("mode").or_else(|| obj.get("type")).and_then(|v| v.as_str()).unwrap_or("quick");
                let cp = obj.get("customPath").and_then(|v| v.as_str());
                security::start_scan_with_emit(mode, cp, emit)
            } else {
                security::start_scan_with_emit(arg_str(args, 0), None, emit)
            }
        }
        "security:cancel-scan" => security::cancel_scan(),
        "security:toggle-realtime" => security::toggle_realtime(arg_bool(args, 0, true)),
        "security:get-exclusions" => security::get_exclusions(),
        "security:add-exclusion" => security::add_exclusion(arg_str(args, 0)),
        "security:remove-exclusion" => security::remove_exclusion(arg_str(args, 0)),
        "security:update-signatures" => security::update_signatures(),
        "security:get-scan-history" => security::get_scan_history(),
        "security:get-daily-brief" => daily_brief::get_daily_brief(arg_bool(args, 0, false)),
        "security:get-ai-consent" => json!({ "consent": profile::get_str("aiConsent", "declined") }),
        "security:set-ai-consent" => {
            let c = arg_str(args, 0);
            let _ = daily_brief::set_ai_consent(c);
            emit("daily-brief:consent-changed", json!({ "consent": c }));
            json!({ "success": true, "consent": c })
        }
        "security:select-target" => {
            let kind = arg_str(args, 0);
            if kind == "folder" {
                json!({ "success": true, "path": win_util::pick_folder("Sélectionner un dossier à analyser") })
            } else {
                let f = win_util::pick_files("Sélectionner un fichier à analyser", "Tous (*.*)|*.*", false);
                json!({ "success": true, "path": f.first().cloned() })
            }
        }
        "security:scan-yara" => yara::scan_target(arg_str(args, 0)),
        "security:get-clamav-status" => security::get_clamav_status(),
        "security:scan-clamav" => security::scan_clamav(arg_str(args, 0)),
        "security:get-threats" => security::get_threats(),
        "security:get-quarantine" => download_scanner::get_quarantine(),
        "security:restore-quarantine" => download_scanner::restore_threat(arg_str(args, 0)),
        "security:delete-quarantine" => download_scanner::purge_threat(arg_str(args, 0)),
        "security:get-scheduled-scans" => security::get_scheduled_scans(),
        "security:save-scheduled-scan" => security::save_scheduled_scan(arg(args, 0).cloned().unwrap_or_else(|| json!({}))),
        "security:delete-scheduled-scan" => security::delete_scheduled_scan(arg_str(args, 0)),
        "security:toggle-scheduled-scan" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            security::toggle_scheduled_scan(
                p.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false),
            )
        }
        "security:apply-remediation" => security::apply_remediation_with_emit(emit),
        "security:ai-analyze" => {
            let list = arg(args, 0).and_then(|v| v.as_array()).map(|a| a.as_slice()).unwrap_or(&[]);
            security::analyze_threats(list)
        }
        "security:get-report" => {
            let target = arg_str(args, 0);
            if target.is_empty() {
                json!({
                    "success": true,
                    "engines": ["Microsoft Defender", "Vanguard Heuristique"],
                    "defender": security::get_status(),
                    "clamav": security::get_clamav_status()
                })
            } else {
                yara::scan_target(target)
            }
        }
        "security:set-defender-option" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            security::set_defender_option(
                p.get("option").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("value").and_then(|v| v.as_bool()).unwrap_or(true),
            )
        }

        // Download Scanner (2-tier Orange/Red + actions complètes par scanId)
        "download-scanner:get-config" => download_scanner::get_config(),
        "download-scanner:save-config" => download_scanner::save_config(arg(args, 0).unwrap_or(&json!({}))),
        "download-scanner:select-folder" => {
            let f = win_util::pick_folder("Dossier surveillé");
            json!({ "success": f.is_some(), "folder": f, "folderPath": f })
        }
        "download-scanner:scan-file" => {
            let res = download_scanner::scan_file(Path::new(arg_str(args, 0)));
            emit("download-scanner:scan-complete", res.clone());
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:get-history" => download_scanner::get_history(),
        "download-scanner:get-queue-state" => json!({ "pending": 0, "overflow": false }),
        "download-scanner:acknowledge-overflow" => json!({ "success": true }),
        "download-scanner:create-test-file" => {
            let res = download_scanner::create_eicar_test_file();
            if let Some(sc) = res.get("scan") {
                emit("download-scanner:scan-complete", sc.clone());
            }
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:restore-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            let sid = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str());
            let res = download_scanner::restore_threat_with_scan(qid, sid);
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:purge-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            let sid = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str());
            let res = download_scanner::purge_threat_with_scan(qid, sid);
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:quarantine" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            let res = download_scanner::quarantine_by_scan_id(id);
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:delete" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            let res = download_scanner::delete_by_scan_id(id);
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:allow" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            let res = download_scanner::allow_by_scan_id(id);
            emit("download-scanner:history-updated", download_scanner::get_history()["history"].clone());
            res
        }
        "download-scanner:launch-file" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::launch_by_scan_id(id)
        }
        "download-scanner:open-folder" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::open_folder_by_scan_id(id)
        }
        "download-scanner:open-defender-history" => {
            let ok = win_util::cmd_hidden("explorer.exe")
                .arg("windowsdefender://threat/")
                .spawn()
                .is_ok();
            json!({ "success": ok })
        }

        // Performance, Maintenance & Pilotes GPU
        "perf:get-metrics" => telemetry::get_metrics(),
        "perf:get-disk-health" => maintenance::get_disk_health(),
        "perf:analyze-disk-cleanup" => maintenance::analyze_disk_cleanup(),
        "perf:disk-cleanup" => maintenance::run_disk_cleanup_with_emit(arg(args, 0), emit),
        "perf:scan-disk-junk" => maintenance::scan_disk_junk(arg_str(args, 0)),
        "perf:clean-disk-junk" => {
            let empty_bin = arg(args, 1).and_then(|v| v.get("emptyRecycleBin")).and_then(|v| v.as_bool()).unwrap_or(false);
            maintenance::clean_disk_junk_with_emit(arg_str(args, 0), empty_bin, emit)
        }
        "perf:get-startup" => maintenance::get_startup_items(),
        "perf:set-startup-app" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let name = p.get("rawName").or_else(|| p.get("name")).and_then(|v| v.as_str()).unwrap_or("");
            let en = p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            let loc = p.get("location").and_then(|v| v.as_str()).unwrap_or("HKCU");
            maintenance::set_startup_app_at_location(name, en, loc)
        }
        "perf:disable-startup" => {
            let loc = arg_str(args, 1);
            maintenance::set_startup_app_at_location(arg_str(args, 0), false, if loc.is_empty() { "HKCU" } else { loc })
        }
        "perf:get-maintenance-schedule" => maintenance::get_maintenance_schedule(),
        "perf:save-maintenance-schedule" => maintenance::save_maintenance_schedule(arg(args, 0).cloned().unwrap_or_else(|| json!({}))),
        "perf:empty-working-set" | "perf:clean-ram" => {
            let res = telemetry::empty_working_sets();
            if res["success"].as_bool().unwrap_or(false) {
                let freed = res["freedFormatted"].as_str().unwrap_or("0 Mo");
                let cnt = res["trimmedProcesses"].as_u64().or_else(|| res["trimmedCount"].as_u64()).unwrap_or(0);
                desktop_notifier::notify(
                    "maintenance",
                    "success",
                    "Mémoire vive optimisée",
                    &format!("{freed} libérés ({cnt} processus allégés)."),
                    Some("gaming"),
                );
            }
            res
        }
        "perf:kill-process" => telemetry::kill_process(arg(args, 0).and_then(|v| v.as_u64()).unwrap_or(0) as u32),
        "perf:get-power-plans" => telemetry::get_power_plans(),
        "perf:set-power-plan" => telemetry::set_power_plan(arg_str(args, 0)),
        "perf:gaming-mode-on" => {
            let res = gaming::toggle_gaming(Some(true));
            emit("gaming:game-started", json!({ "gameName": res["currentGame"].as_str().unwrap_or("Boost manuel") }));
            res
        }
        "perf:gaming-mode-off" => {
            let res = gaming::toggle_gaming(Some(false));
            emit("gaming:game-stopped", json!({}));
            res
        }
        "perf:check-gpu-driver-update" => telemetry::check_gpu_driver_update(arg(args, 0)),
        "perf:download-gpu-driver" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let url = p.get("downloadUrl").and_then(|v| v.as_str()).unwrap_or("");
            let ver = p.get("version").and_then(|v| v.as_str()).unwrap_or("");
            telemetry::download_gpu_driver(url, ver, |prog| {
                emit("perf:gpu-download-progress", prog);
            })
        }
        "perf:launch-gpu-driver-installer" => {
            let p = arg(args, 0).and_then(|v| v.get("filePath")).and_then(|v| v.as_str()).unwrap_or("");
            telemetry::launch_gpu_driver_installer(p)
        }

        // Network & Doctor
        "network:get-adapters" => network::get_adapters(),
        "network:get-diagnostics" => network::get_diagnostics(),
        "network:test-dns-latencies" | "network:dns-benchmark" => network::test_dns_latencies(),
        "network:set-dns" => network::set_dns(arg_str(args, 0)),
        "network:flush-dns-cache" => network::flush_dns_cache(),
        "network:speedtest" => network::speedtest_with_emit(emit),
        "network:cancel-speedtest" => {
            network::cancel_speedtest();
            json!({ "success": true })
        }
        "network:get-wifi-diag" | "network:wifi-interference" => network::wifi_diag(),
        "network:get-stack-status" => network::get_stack_status(),
        "network:restore-previous-dns" => network::set_dns("auto"),
        "network:restore-tcp-stack" | "doctor:emergency-ping-reset" => network::restore_tcp_stack(),
        "network:optimize" | "network:gaming-mode-on" => network::optimize_network(),
        "network:gaming-mode-off" => json!({ "success": true }),
        "network:get-processes" => json!({ "success": true, "processes": telemetry::top_processes(15) }),
        "network:get-qos-status" => network::get_qos_status(),
        "network:set-qos" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            network::set_qos(
                p.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("appPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("throttleKbps").and_then(|v| v.as_u64()).unwrap_or(0),
            )
        }
        "network:remove-qos" => network::remove_qos(arg_str(args, 0)),
        "network:remove-all-vanguard-qos" => network::remove_all_vanguard_qos(),
        "doctor:get-ping" => {
            let ms = network::tcp_ping_ms("1.1.1.1", 443);
            json!({ "success": ms > 0, "ping": ms, "ms": ms })
        }
        "doctor:diagnose-lag" => network::get_diagnostics(),
        "doctor:fix-keyboard" => network::fix_keyboard(),
        "doctor:get-mode" => json!({ "mode": profile::get_str("systemMode", "office") }),
        "doctor:set-mode" => {
            let m = arg_str(args, 0);
            profile::save_profile_patch(&json!({ "systemMode": m }));
            json!({ "success": true, "mode": m })
        }
        "doctor:get-watchdog" => profile::load_profile().get("pingWatchdog").cloned().unwrap_or_else(|| json!({ "enabled": false, "threshold": 120 })),
        "doctor:set-watchdog" => {
            let cfg = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            profile::save_profile_patch(&json!({ "pingWatchdog": cfg }));
            json!({ "success": true, "config": cfg })
        }

        // VPN complet (installateur MSI officiel, Authenticode, auto-failover, management TCP, Kill Switch)
        "vpn:get-status" => vpn::get_status(),
        "vpn:get-engine-status" => vpn::get_engine_status(),
        "vpn:get-installer-info" => vpn::get_installer_info(),
        "vpn:install-engine" => {
            let eng = vpn::get_engine_status();
            if eng["installed"].as_bool().unwrap_or(false) {
                json!({ "success": true, "installed": true, "engine": eng, "message": "Moteur OpenVPN déjà prêt." })
            } else {
                let dl = vpn::download_engine_msi(|prog| emit("vpn:installer-progress", prog));
                if dl["success"].as_bool().unwrap_or(false) {
                    vpn::execute_msi_installer(true)
                } else {
                    dl
                }
            }
        }
        "vpn:verify-package" => vpn::verify_msi_package(),
        "vpn:execute-msi-installer" => {
            let consent = arg(args, 0).and_then(|v| v.get("consentGiven")).and_then(|v| v.as_bool()).unwrap_or(false);
            vpn::execute_msi_installer(consent)
        }
        "vpn:fetch-servers" => vpn::fetch_servers(arg_bool(args, 0, false)),
        "vpn:connect" => {
            let res = vpn::connect_with_emit(arg_str(args, 0), emit);
            let st = vpn::get_status();
            emit("vpn:state-changed", st.clone());
            emit("vpn-event", json!({ "type": "state-change", "status": st["status"] }));
            if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
                spawn_telemetry_event("feature.vpn_connected", "feature", "Connexion VPN établie");
            }
            res
        }
        "vpn:disconnect" => {
            let res = vpn::disconnect();
            let st = vpn::get_status();
            emit("vpn:state-changed", st.clone());
            emit("vpn-event", json!({ "type": "disconnected" }));
            emit("vpn-event", json!({ "type": "state-change", "status": st["status"] }));
            res
        }
        "vpn:detect-all" | "vpn:detect-installed" | "vpn:get-coexistence-status" => vpn::detect_third_party_vpns(),
        "vpn:get-killswitch" => vpn::get_killswitch(),
        "vpn:set-killswitch" => vpn::set_killswitch(arg_bool(args, 0, false)),
        "vpn:get-protocol" => json!({ "protocol": profile::get_str("vpnProtocol", "auto") }),
        "vpn:set-protocol" => {
            let p = arg_str(args, 0);
            profile::save_profile_patch(&json!({ "vpnProtocol": p }));
            json!({ "success": true, "protocol": p })
        }
        "vpn:get-auto-failover" => vpn::get_auto_failover(),
        "vpn:set-auto-failover" => vpn::set_auto_failover(arg(args, 0).cloned().unwrap_or_else(|| json!({}))),
        "vpn:connect-imported-profile" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vpn::stage_imported_profile(
                p.get("ovpnContent").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("username").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("label").and_then(|v| v.as_str()).unwrap_or("Profil .ovpn"),
            )
        }
        "vpn:clear-imported-profile" => {
            let res = vpn::clear_imported_profile();
            let st = vpn::get_status();
            emit("vpn:state-changed", st.clone());
            emit("vpn-event", json!({ "type": "state-change", "status": st["status"] }));
            res
        }

        // Gaming & Library
        "gaming:get-status" => gaming::get_status(),
        "gaming:toggle" => {
            let res = gaming::toggle_gaming(arg(args, 0).and_then(|v| v.as_bool()));
            let act = res["active"].as_bool().unwrap_or(false);
            let game = res.get("currentGame").cloned().unwrap_or(Value::Null);
            if act {
                emit("gaming:game-started", json!({ "gameName": game.as_str().unwrap_or("Boost manuel") }));
            } else {
                emit("gaming:game-stopped", json!({}));
            }
            emit("gaming-event", json!({ "type": "mode-changed", "state": if act { "active" } else { "finished" }, "active": act, "game": game }));
            res
        }
        "gaming:set-mode" => {
            let en = arg(args, 0).and_then(|v| v.get("enabled")).and_then(|v| v.as_bool()).unwrap_or(false);
            let res = gaming::toggle_gaming(Some(en));
            let game = res.get("currentGame").cloned().unwrap_or(Value::Null);
            if en {
                emit("gaming:game-started", json!({ "gameName": game.as_str().unwrap_or("Boost manuel") }));
            } else {
                emit("gaming:game-stopped", json!({}));
            }
            emit("gaming-event", json!({ "type": "mode-changed", "state": if en { "active" } else { "finished" }, "active": en, "game": game }));
            res
        }
        "gaming:get-settings" => gaming::get_settings(),
        "gaming:set-setting" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            gaming::set_setting(
                p.get("key").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("value").cloned().unwrap_or(Value::Null),
            )
        }
        "gaming:set-all-automations" => gaming::set_all_automations(arg_bool(args, 0, false)),
        "gaming:get-auto-detect" => gaming::get_auto_detect(),
        "gaming:set-auto-detect" => gaming::set_auto_detect(arg_bool(args, 0, true)),
        "gaming:scan-installed" => gaming::scan_installed_games(),
        "gaming:get-running-games" => gaming::get_running_games(),
        "gaming:launch-game" => gaming::launch_game(arg(args, 0).unwrap_or(&json!({}))),
        "gaming:stop-game" => gaming::stop_game(arg(args, 0).unwrap_or(&json!({}))),
        "gaming:uninstall-game" => gaming::uninstall_game(arg(args, 0).unwrap_or(&json!({}))),
        "gaming:get-presentmon-status" => gaming::get_presentmon_status(),
        "gaming:get-hud-metrics" => gaming::get_hud_metrics(),
        "gaming:get-hardware-info" => telemetry::get_hardware_info(),
        "gaming:get-profiles" => gaming::get_profiles(),
        "gaming:save-profile" => {
            let name = arg_str(args, 0);
            let settings = arg(args, 1).cloned().unwrap_or_else(|| json!({}));
            gaming::save_profile(name, settings)
        }
        "gaming:apply-game-profile" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let game = p.get("game").and_then(|v| v.as_str()).unwrap_or("").to_string();
            gaming::apply_game_profile(&game, p)
        }
        "gaming:restore-system-state" => gaming::restore_system_state(),
        "gaming:suspend-browsers" => gaming::suspend_browsers(arg_bool(args, 0, false)),
        "gaming:confirm-detection" => gaming::toggle_gaming(Some(true)),
        "gaming:reject-detection" => gaming::restore_system_state(),

        // Notifications (tableaux bruts + merge prefs + test string/objet)
        "notifications:get-history" => Value::Array(profile::get_notification_history()),
        "notifications:mark-read" => {
            let ids = arg(args, 0).and_then(|v| v.as_array()).map(|arr| {
                arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect::<Vec<_>>()
            });
            let h = profile::mark_notifications_read(ids.as_deref());
            emit("notifications:updated", Value::Array(h.clone()));
            json!({ "success": true, "history": h })
        }
        "notifications:clear-history" => {
            profile::clear_notifications();
            emit("notifications:updated", Value::Array(vec![]));
            json!({ "success": true })
        }
        "notifications:get-prefs" => {
            let prof = profile::load_profile();
            let mut prefs = prof.get("notificationPrefs").cloned().unwrap_or_else(|| json!({
                "enabled": true,
                "notificationsEnabled": true,
                "dndEnabled": false,
                "sound": true,
                "soundEnabled": true,
                "soundVolume": 70
            }));
            if let Some(obj) = prefs.as_object_mut() {
                if obj.get("soundEnabled").is_none() {
                    let v = desktop_notifier::resolve_sound_enabled(&prof);
                    obj.insert("soundEnabled".into(), json!(v));
                    obj.insert("sound".into(), json!(v));
                }
                if obj.get("soundVolume").is_none() {
                    let vol = (desktop_notifier::resolve_sound_volume(&prof) * 100.0).round() as u32;
                    obj.insert("soundVolume".into(), json!(vol));
                }
                if obj.get("notificationsEnabled").is_none() {
                    let en = obj
                        .get("enabled")
                        .or_else(|| prof.get("notificationsEnabled"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    obj.insert("notificationsEnabled".into(), json!(en));
                    obj.insert("enabled".into(), json!(en));
                }
                if obj.get("dndEnabled").is_none() {
                    let dnd = prof.get("dndEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
                    obj.insert("dndEnabled".into(), json!(dnd));
                }
            }
            prefs
        }
        "notifications:save-prefs" => {
            let patch = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let mut cur = profile::load_profile()
                .get("notificationPrefs")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if let (Some(dst), Some(src)) = (cur.as_object_mut(), patch.as_object()) {
                for (k, v) in src {
                    if k == "categories" && v.is_object() {
                        let mut cats = dst.get("categories").and_then(|c| c.as_object().cloned()).unwrap_or_default();
                        if let Some(sc) = v.as_object() {
                            for (ck, cv) in sc {
                                cats.insert(ck.clone(), cv.clone());
                            }
                        }
                        dst.insert("categories".into(), Value::Object(cats));
                    } else {
                        dst.insert(k.clone(), v.clone());
                        match k.as_str() {
                            "notificationsEnabled" => { dst.insert("enabled".into(), v.clone()); }
                            "enabled" => { dst.insert("notificationsEnabled".into(), v.clone()); }
                            "soundEnabled" => { dst.insert("sound".into(), v.clone()); }
                            "sound" => { dst.insert("soundEnabled".into(), v.clone()); }
                            _ => {}
                        }
                    }
                }
            }
            let mut prof_patch = serde_json::Map::new();
            prof_patch.insert("notificationPrefs".into(), cur.clone());
            if let Some(dnd) = patch.get("dndEnabled") {
                prof_patch.insert("dndEnabled".into(), dnd.clone());
            }
            profile::save_profile_patch(&Value::Object(prof_patch));
            json!({ "success": true, "prefs": cur })
        }
        "notifications:emit" | "notification:send" | "notification:test" | "notifications:test" => {
            let (cat, sev, title, msg, tab) = if let Some(s) = arg(args, 0).and_then(|v| v.as_str()) {
                match s {
                    "warning" => ("system", "warning", "Test d'avertissement".to_string(), "Exemple d'avertissement affiché près de la zone de notification.".to_string(), Some("settings")),
                    "error" => ("system", "alert", "Test d'erreur".to_string(), "Exemple d'erreur : la fenêtre reste affichée plus longtemps.".to_string(), Some("settings")),
                    _ => ("system", "success", "Test réussi".to_string(), "Les notifications de bureau Vanguard fonctionnent.".to_string(), Some("settings")),
                }
            } else {
                let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
                let c = p.get("category").and_then(|v| v.as_str()).unwrap_or("system");
                let sv = p.get("severity").or_else(|| p.get("type")).and_then(|v| v.as_str()).unwrap_or("info");
                let t = p.get("title").and_then(|v| v.as_str()).unwrap_or("Vanguard Core").to_string();
                let m = p.get("message").or_else(|| p.get("body")).and_then(|v| v.as_str()).unwrap_or("Notification de test.").to_string();
                let tb = p.get("actionTarget").and_then(|a| a.get("tab")).and_then(|v| v.as_str());
                return desktop_notifier::evaluate_and_enqueue(c, sv, p.get("tone").and_then(|v| v.as_str()), &t, &m, p.get("dedupKey").and_then(|v| v.as_str()), tb);
            };
            desktop_notifier::evaluate_and_enqueue(cat, sev, None, &title, &msg, None, tab)
        }

        // Vault (VGV1 complet — pickers directs + rejet IPC sur success:false)
        "vault:get-status" => vault::get_status(),
        "vault:get-default-path" => vault::get_default_path(),
        "vault:get-known-vaults" => vault::get_known_vaults(),
        "vault:select-folder" => {
            let t = arg(args, 0).and_then(|v| v.get("title")).and_then(|v| v.as_str()).unwrap_or("Choisir le dossier du coffre");
            match win_util::pick_folder(t) {
                Some(p) => Value::String(p),
                None => Value::Null,
            }
        }
        "vault:select-import-files" => {
            json!(win_util::pick_files("Importer des fichiers dans le coffre", "Tous (*.*)|*.*", true))
        }
        "vault:select-extract-dest" => {
            let def = arg(args, 0).and_then(|v| v.get("defaultFilename")).and_then(|v| v.as_str()).unwrap_or("fichier");
            match win_util::pick_save_file("Extraire le fichier", def, "Tous (*.*)|*.*") {
                Some(p) => Value::String(p),
                None => Value::Null,
            }
        }
        "vault:select-export-dest" => {
            let t = arg(args, 0).and_then(|v| v.get("title")).and_then(|v| v.as_str()).unwrap_or("Choisir le dossier d'export");
            match win_util::pick_folder(t) {
                Some(p) => Value::String(p),
                None => Value::Null,
            }
        }
        "vault:select-archive-save-path" => {
            let def = arg(args, 0).and_then(|v| v.get("defaultFilename")).and_then(|v| v.as_str()).unwrap_or("vanguard-vault.vgv");
            match win_util::pick_save_file("Exporter l'archive portable (.vgv)", def, "Archive Vault (*.vgv)|*.vgv|Tous (*.*)|*.*") {
                Some(p) => Value::String(p),
                None => Value::Null,
            }
        }
        "vault:select-archive-file" => {
            match win_util::pick_files("Importer une archive (.vgv)", "Archive Vault (*.vgv)|*.vgv|Tous (*.*)|*.*", false)
                .into_iter()
                .next()
            {
                Some(p) => Value::String(p),
                None => Value::Null,
            }
        }
        "vault:create" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let mut res = vault::create_vault(
                p.get("vaultRoot").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("withRecoveryKey").and_then(|v| v.as_bool()).unwrap_or(true),
            );
            emit("vault:status-changed", vault::get_status());
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:open" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let pw = p.get("password").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let rk = p.get("recoveryKeyString").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let mut res = vault::open_vault(
                p.get("vaultRoot").and_then(|v| v.as_str()).unwrap_or(""),
                pw,
                rk,
            );
            vault::touch_activity();
            emit("vault:status-changed", vault::get_status());
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:lock" | "vault:close" => {
            let was_open = vault::get_status()["isOpen"].as_bool().unwrap_or(false);
            let res = vault::lock_vault();
            emit("vault:status-changed", vault::get_status());
            if was_open {
                desktop_notifier::notify(
                    "vault",
                    "info",
                    "Coffre Vanguard verrouillé",
                    "Le coffre local a été verrouillé pour préserver la sécurité de vos données.",
                    Some("vault"),
                );
            }
            res
        }
        "vault:import-files" => {
            let paths: Vec<String> = arg(args, 0)
                .and_then(|v| v.get("sourcePaths"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            let mut res = vault::import_files(&paths);
            vault::touch_activity();
            emit("vault:status-changed", vault::get_status());
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:extract-file" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vault::touch_activity();
            let mut res = vault::extract_file(
                p.get("virtualPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("destDiskPath").and_then(|v| v.as_str()).unwrap_or(""),
            );
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:preview-file" => {
            vault::touch_activity();
            vault::preview_file(arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or(""))
        }
        "vault:open-temp" => {
            vault::touch_activity();
            vault::open_file_temp(arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or(""))
        }
        "vault:delete-file" => {
            let vp = arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or("");
            let mut res = vault::delete_file(vp);
            vault::touch_activity();
            emit("vault:status-changed", vault::get_status());
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:change-password" => {
            let np = arg(args, 0).and_then(|v| v.get("newPassword")).and_then(|v| v.as_str()).unwrap_or("");
            let mut res = vault::change_password(np);
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:configure-recovery" => {
            let action = arg(args, 0).and_then(|v| v.get("action")).and_then(|v| v.as_str()).unwrap_or("add");
            let mut res = vault::configure_recovery(action);
            emit("vault:status-changed", vault::get_status());
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:export-recovery-kit" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vault::export_recovery_kit(
                p.get("vaultId").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("recoveryKeyFormatted").and_then(|v| v.as_str()).unwrap_or(""),
            )
        }
        "vault:set-autolock-delay" => {
            let mins = arg(args, 0).and_then(|v| v.get("minutes")).and_then(|v| v.as_u64()).unwrap_or(15);
            vault::set_autolock_delay(mins)
        }
        "vault:export" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let mut res = vault::export_vault(
                p.get("destPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("mode").and_then(|v| v.as_str()).unwrap_or("backup_encrypted"),
                p.get("overwrite").and_then(|v| v.as_bool()).unwrap_or(true),
            );
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:import-archive" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let mut res = vault::import_archive(
                p.get("archivePath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("targetVaultDir").and_then(|v| v.as_str()).unwrap_or(""),
            );
            if res.get("success").and_then(|v| v.as_bool()) == Some(false) {
                if let Some(o) = res.as_object_mut() { o.insert("__reject".into(), json!(true)); }
            }
            res
        }
        "vault:cancel-operation" => json!({ "success": true }),

        // Rollback & Restauration Système
        "rollback:list" => rollback::list_entries(),
        "rollback:list-system" => rollback::list_system_restore(),
        "rollback:create-restore-point" => rollback::create_restore_point(arg_str(args, 0)),
        "rollback:restore" => rollback::open_system_restore(),
        "rollback:open-system-restore" => rollback::open_system_restore(),

        // Overlay HUD status (contrôle fenêtre dans main.rs)
        "overlay:status" | "hud:get-state" => overlay::status_json(),

        _ => json!({ "success": false, "error": format!("Commande IPC non prise en charge : {cmd}") }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_event_naming_enforces_domain_action_and_rejects_noise() {
        assert_eq!(normalize_telemetry_event_name("support.ticket_opened").as_deref(), Some("support.ticket_opened"));
        assert_eq!(normalize_telemetry_event_name("Feature.VPN_Connected").as_deref(), Some("feature.vpn_connected"));
        assert_eq!(normalize_telemetry_event_name("app_launch"), None);
        assert_eq!(normalize_telemetry_event_name("app-lunch"), None);
        assert_eq!(normalize_telemetry_event_name("support_tab_ping"), None);
        assert_eq!(normalize_telemetry_event_name("support-app-ping"), None);
        assert_eq!(normalize_telemetry_event_name("manual_diagnostic_ping"), None);
        assert_eq!(normalize_telemetry_event_name("ping"), None);
        assert_eq!(normalize_telemetry_event_name("event"), None);
        assert_eq!(normalize_telemetry_event_name("test"), None);
        assert_eq!(normalize_telemetry_event_name("click"), None);
        assert_eq!(normalize_telemetry_event_name("a.b.c"), None);
        assert_eq!(normalize_telemetry_event_name("bad-domain.action"), None);
    }
}
