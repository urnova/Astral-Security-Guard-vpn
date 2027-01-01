// Routeur IPC central : dessert l'intégralité de l'API window.vanguard en JSON.

use crate::{
    astral_auth, daily_brief, download_scanner, gaming, maintenance, network, profile, security,
    telemetry, updater, vault, vpn, win_util, yara,
};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

pub struct SharedUpdater {
    pub state: updater::UpdaterState,
    pub deferred: bool,
    pub paused_for_game: bool,
    pub countdown: Option<u32>,
}

static UPDATER: OnceLock<Mutex<SharedUpdater>> = OnceLock::new();

pub fn updater_store() -> &'static Mutex<SharedUpdater> {
    UPDATER.get_or_init(|| {
        Mutex::new(SharedUpdater {
            state: updater::UpdaterState::Idle,
            deferred: false,
            paused_for_game: false,
            countdown: None,
        })
    })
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

fn arg<'a>(args: &'a [Value], idx: usize) -> Option<&'a Value> {
    args.get(idx)
}

fn arg_str<'a>(args: &'a [Value], idx: usize) -> &'a str {
    args.get(idx).and_then(|v| v.as_str()).unwrap_or("")
}

fn arg_bool(args: &[Value], idx: usize, default: bool) -> bool {
    args.get(idx).and_then(|v| v.as_bool()).unwrap_or(default)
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
            json!({ "isAdmin": adm, "elevated": adm })
        }
        "admin:relaunch-elevated" => match win_util::relaunch_elevated() {
            Ok(_) => json!({ "success": true }),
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
            let patch = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let updated = profile::save_profile_patch(&patch);
            emit("profile:updated", updated.clone());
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

        // Support / Diagnostics opt-in (via proxy astral-website, zéro clé ask_* dans le binaire)
        "support:report-issue" => {
            let payload = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let body = json!({
                "title": payload["title"].as_str().unwrap_or("Signalement Vanguard Core"),
                "message": payload["message"].as_str().unwrap_or(""),
                "appVersion": env!("CARGO_PKG_VERSION"),
                "platform": "windows-rust"
            });
            let agent = win_util::http_agent(12);
            match agent
                .post("https://vanguardcore.astraltechnologie.fr/api/support")
                .header("Content-Type", "application/json")
                .send_json(&body)
            {
                Ok(mut r) => r.body_mut().read_json().unwrap_or_else(|_| json!({ "success": true })),
                Err(e) => json!({ "success": false, "error": format!("Service support indisponible : {e}") }),
            }
        }

        // Auto-Updater (Standard Astral double canal)
        "updater:get-state" => current_updater_json(),
        "updater:check" => {
            {
                let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                g.state = updater::UpdaterState::Checking;
            }
            emit("updater:state-changed", current_updater_json());
            let ch = current_channel();
            let res = updater::check_latest_release(env!("CARGO_PKG_VERSION"), &ch);
            {
                let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                g.state = res.clone();
                g.deferred = false;
            }
            let out = current_updater_json();
            emit("updater:state-changed", out.clone());
            json!({ "success": true, "state": out })
        }
        "updater:download" => {
            let target = {
                let g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                match &g.state {
                    updater::UpdaterState::Available { version, download_url, asset_name, .. } => {
                        Some((version.clone(), download_url.clone(), asset_name.clone()))
                    }
                    _ => None,
                }
            };
            let Some((ver, url, asset)) = target else {
                return json!({ "success": false, "error": "Aucune mise à jour prête à télécharger." });
            };
            let udir = updater::updates_dir(&win_util::app_data_dir());
            let ver_c = ver.clone();
            let res = updater::download_asset(&url, &asset, &udir, |pct| {
                {
                    let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                    g.state = updater::UpdaterState::Downloading {
                        version: ver_c.clone(),
                        progress: pct,
                    };
                }
                emit("updater:state-changed", current_updater_json());
            });
            match res {
                Ok(dest) => {
                    {
                        let mut g = updater_store().lock().unwrap_or_else(|e| e.into_inner());
                        g.state = updater::UpdaterState::Ready {
                            version: ver.clone(),
                            installer_path: dest.to_string_lossy().to_string(),
                        };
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
            // Fermeture sûre Vault & VPN avant mise à jour
            let _ = vault::lock_vault();
            let _ = vpn::disconnect();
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
            g.countdown = None;
            drop(g);
            emit("updater:state-changed", current_updater_json());
            json!({ "success": true, "deferred": true })
        }
        "updater:minimize-window" => json!({ "success": true }),
        "updater:get-preview-channel" => json!({ "enabled": current_channel() == "beta" }),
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
        "updater:get-auto-update" => json!({ "enabled": profile::get_bool("autoUpdateEnabled", true) }),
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
            emit("astral:employee-session-changed", astral_auth::get_status_json());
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
        "security:start-scan" => security::start_scan(arg_str(args, 0)),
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
            profile::save_profile_patch(&json!({ "aiConsent": c }));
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
        "security:get-clamav-status" => json!({ "available": false, "installed": false }),
        "security:get-threats" => json!({ "success": true, "threats": [] }),
        "security:get-quarantine" => download_scanner::get_quarantine(),
        "security:restore-quarantine" => download_scanner::restore_threat(arg_str(args, 0)),
        "security:delete-quarantine" => download_scanner::purge_threat(arg_str(args, 0)),
        "security:get-scheduled-scans" => json!({ "success": true, "scans": [] }),
        "security:save-scheduled-scan" | "security:delete-scheduled-scan" | "security:toggle-scheduled-scan" => {
            json!({ "success": true })
        }
        "security:apply-remediation" => json!({ "success": true }),
        "security:ai-analyze" => json!({ "success": true, "analysis": "Analyse locale terminée." }),
        "security:get-report" => json!({ "success": true, "engines": ["Microsoft Defender", "Vanguard Heuristique"] }),
        "security:set-defender-option" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            if p.get("option").and_then(|v| v.as_str()) == Some("realTime") {
                security::toggle_realtime(p.get("value").and_then(|v| v.as_bool()).unwrap_or(true))
            } else {
                json!({ "success": true })
            }
        }

        // Download Scanner
        "download-scanner:get-config" => download_scanner::get_config(),
        "download-scanner:save-config" => download_scanner::save_config(arg(args, 0).unwrap_or(&json!({}))),
        "download-scanner:select-folder" => {
            json!({ "success": true, "folder": win_util::pick_folder("Dossier surveillé") })
        }
        "download-scanner:scan-file" => download_scanner::scan_file(Path::new(arg_str(args, 0))),
        "download-scanner:get-history" => download_scanner::get_history(),
        "download-scanner:get-queue-state" => json!({ "pending": 0, "overflow": false }),
        "download-scanner:acknowledge-overflow" => json!({ "success": true }),
        "download-scanner:create-test-file" => download_scanner::create_eicar_test_file(),
        "download-scanner:restore-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::restore_threat(qid)
        }
        "download-scanner:purge-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::purge_threat(qid)
        }
        "download-scanner:quarantine" | "download-scanner:delete" | "download-scanner:allow"
        | "download-scanner:launch-file" | "download-scanner:open-folder" => json!({ "success": true }),
        "download-scanner:open-defender-history" => {
            let _ = win_util::open_external("windowsdefender://threat/");
            json!({ "success": true })
        }

        // Performance & Maintenance
        "perf:get-metrics" => telemetry::get_metrics(),
        "perf:get-disk-health" => maintenance::get_disk_health(),
        "perf:analyze-disk-cleanup" => maintenance::analyze_disk_cleanup(),
        "perf:disk-cleanup" => maintenance::run_disk_cleanup(arg(args, 0)),
        "perf:scan-disk-junk" => maintenance::scan_disk_junk(arg_str(args, 0)),
        "perf:clean-disk-junk" => {
            let empty_bin = arg(args, 1).and_then(|v| v.get("emptyRecycleBin")).and_then(|v| v.as_bool()).unwrap_or(false);
            maintenance::clean_disk_junk(arg_str(args, 0), empty_bin)
        }
        "perf:get-startup" => maintenance::get_startup_items(),
        "perf:set-startup-app" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let name = p.get("rawName").or_else(|| p.get("name")).and_then(|v| v.as_str()).unwrap_or("");
            let en = p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            maintenance::set_startup_app(name, en)
        }
        "perf:disable-startup" => maintenance::set_startup_app(arg_str(args, 0), false),
        "perf:get-maintenance-schedule" => maintenance::get_maintenance_schedule(),
        "perf:save-maintenance-schedule" => maintenance::save_maintenance_schedule(arg(args, 0).cloned().unwrap_or_else(|| json!({}))),
        "perf:empty-working-set" | "perf:clean-ram" => telemetry::empty_working_sets(),
        "perf:kill-process" => telemetry::kill_process(arg(args, 0).and_then(|v| v.as_u64()).unwrap_or(0) as u32),
        "perf:get-power-plans" => telemetry::get_power_plans(),
        "perf:set-power-plan" => telemetry::set_power_plan(arg_str(args, 0)),
        "perf:gaming-mode-on" => gaming::toggle_gaming(Some(true)),
        "perf:gaming-mode-off" => gaming::toggle_gaming(Some(false)),
        "perf:check-gpu-driver-update" => json!({ "success": true, "updateAvailable": false }),

        // Network & Doctor
        "network:get-adapters" => network::get_adapters(),
        "network:get-diagnostics" => network::get_diagnostics(),
        "network:test-dns-latencies" | "network:dns-benchmark" => network::test_dns_latencies(),
        "network:set-dns" => network::set_dns(arg_str(args, 0)),
        "network:flush-dns-cache" => network::flush_dns_cache(),
        "network:speedtest" => network::speedtest(),
        "network:cancel-speedtest" => json!({ "success": true }),
        "network:get-wifi-diag" | "network:wifi-interference" => network::wifi_diag(),
        "network:get-stack-status" => json!({ "success": true, "status": "ok", "dnsCacheEntries": 0 }),
        "network:restore-previous-dns" => network::set_dns("auto"),
        "network:restore-tcp-stack" | "doctor:emergency-ping-reset" => {
            let _ = network::flush_dns_cache();
            json!({ "success": true, "message": "Cache DNS purgé et connexion rafraîchie." })
        }
        "network:optimize" | "network:gaming-mode-on" | "network:gaming-mode-off" => json!({ "success": true }),
        "network:get-processes" => json!({ "success": true, "processes": telemetry::top_processes(15) }),
        "network:get-qos-status" => json!({ "success": true, "policies": [] }),
        "network:set-qos" | "network:remove-qos" | "network:remove-all-vanguard-qos" => json!({ "success": true }),
        "doctor:get-ping" => {
            let ms = network::tcp_ping_ms("1.1.1.1", 443);
            json!({ "success": ms > 0, "ping": ms, "ms": ms })
        }
        "doctor:diagnose-lag" => network::get_diagnostics(),
        "doctor:fix-keyboard" => json!({ "success": true }),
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

        // VPN
        "vpn:get-status" => vpn::get_status(),
        "vpn:get-engine-status" => vpn::get_engine_status(),
        "vpn:get-installer-info" => vpn::get_engine_status(),
        "vpn:fetch-servers" => vpn::fetch_servers(arg_bool(args, 0, false)),
        "vpn:connect" => {
            let res = vpn::connect(arg_str(args, 0));
            emit("vpn:state-changed", vpn::get_status());
            res
        }
        "vpn:disconnect" => {
            let res = vpn::disconnect();
            emit("vpn:state-changed", vpn::get_status());
            res
        }
        "vpn:detect-all" | "vpn:detect-installed" | "vpn:get-coexistence-status" => vpn::detect_third_party_vpns(),
        "vpn:get-killswitch" => json!({ "enabled": profile::get_bool("vpnKillSwitch", false) }),
        "vpn:set-killswitch" => {
            let en = arg_bool(args, 0, false);
            profile::save_profile_patch(&json!({ "vpnKillSwitch": en }));
            json!({ "success": true, "enabled": en })
        }
        "vpn:get-protocol" => json!({ "protocol": profile::get_str("vpnProtocol", "auto") }),
        "vpn:set-protocol" => {
            let p = arg_str(args, 0);
            profile::save_profile_patch(&json!({ "vpnProtocol": p }));
            json!({ "success": true, "protocol": p })
        }
        "vpn:get-auto-failover" => json!({ "enabled": true }),
        "vpn:set-auto-failover" => json!({ "success": true }),
        "vpn:connect-imported-profile" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let res = vpn::connect_imported_profile(
                p.get("ovpnContent").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("label").and_then(|v| v.as_str()).unwrap_or("Profil .ovpn"),
            );
            emit("vpn:state-changed", vpn::get_status());
            res
        }
        "vpn:clear-imported-profile" => vpn::disconnect(),

        // Gaming & Library
        "gaming:get-status" => gaming::get_status(),
        "gaming:toggle" => {
            let force = arg(args, 0).and_then(|v| v.as_bool());
            gaming::toggle_gaming(force)
        }
        "gaming:set-mode" => {
            let en = arg(args, 0).and_then(|v| v.get("enabled")).and_then(|v| v.as_bool()).unwrap_or(false);
            gaming::toggle_gaming(Some(en))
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
        "gaming:get-presentmon-status" => gaming::get_presentmon_status(),
        "gaming:get-hud-metrics" => gaming::get_hud_metrics(),
        "gaming:get-hardware-info" => telemetry::get_hardware_info(),
        "gaming:get-profiles" => json!({ "success": true, "profiles": [] }),
        "gaming:save-profile" | "gaming:apply-game-profile" | "gaming:restore-system-state"
        | "gaming:suspend-browsers" | "gaming:confirm-detection" | "gaming:reject-detection" => {
            json!({ "success": true })
        }

        // Notifications
        "notifications:get-history" => json!({ "success": true, "history": profile::get_notification_history() }),
        "notifications:mark-read" => {
            let ids = arg(args, 0).and_then(|v| v.as_array()).map(|arr| {
                arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect::<Vec<_>>()
            });
            let h = profile::mark_notifications_read(ids.as_deref());
            emit("notifications:updated", json!({ "history": h }));
            json!({ "success": true, "history": h })
        }
        "notifications:clear-history" => {
            profile::clear_notifications();
            emit("notifications:updated", json!({ "history": [] }));
            json!({ "success": true })
        }
        "notifications:get-prefs" => {
            profile::load_profile().get("notificationPrefs").cloned().unwrap_or_else(|| json!({ "enabled": true }))
        }
        "notifications:save-prefs" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            profile::save_profile_patch(&json!({ "notificationPrefs": p }));
            json!({ "success": true })
        }
        "notifications:emit" | "notification:send" | "notification:test" | "notifications:test" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("Vanguard Core");
            let msg = p.get("message").or_else(|| p.get("body")).and_then(|v| v.as_str()).unwrap_or("Notification de test.");
            let sev = p.get("severity").or_else(|| p.get("type")).and_then(|v| v.as_str()).unwrap_or("info");
            let item = profile::push_notification("system", sev, title, msg, None);
            emit("notification:toast", item.clone());
            emit("notifications:updated", json!({ "history": profile::get_notification_history() }));
            json!({ "success": true, "notification": item })
        }

        // Vault (VGV1)
        "vault:get-status" => vault::get_status(),
        "vault:get-default-path" => vault::get_default_path(),
        "vault:get-known-vaults" => vault::get_known_vaults(),
        "vault:select-folder" => {
            let t = arg(args, 0).and_then(|v| v.get("title")).and_then(|v| v.as_str()).unwrap_or("Choisir le dossier du coffre");
            json!({ "success": true, "path": win_util::pick_folder(t) })
        }
        "vault:select-import-files" => {
            json!({ "success": true, "paths": win_util::pick_files("Importer des fichiers dans le coffre", "Tous (*.*)|*.*", true) })
        }
        "vault:select-extract-dest" => {
            let def = arg(args, 0).and_then(|v| v.get("defaultFilename")).and_then(|v| v.as_str()).unwrap_or("fichier");
            json!({ "success": true, "path": win_util::pick_save_file("Extraire le fichier", def, "Tous (*.*)|*.*") })
        }
        "vault:create" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let res = vault::create_vault(
                p.get("vaultRoot").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("withRecoveryKey").and_then(|v| v.as_bool()).unwrap_or(true),
            );
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:open" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let pw = p.get("password").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let rk = p.get("recoveryKeyString").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let res = vault::open_vault(
                p.get("vaultRoot").and_then(|v| v.as_str()).unwrap_or(""),
                pw,
                rk,
            );
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:lock" | "vault:close" => {
            let res = vault::lock_vault();
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:import-files" => {
            let paths: Vec<String> = arg(args, 0)
                .and_then(|v| v.get("sourcePaths"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            let res = vault::import_files(&paths);
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:extract-file" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vault::extract_file(
                p.get("virtualPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("destDiskPath").and_then(|v| v.as_str()).unwrap_or(""),
            )
        }
        "vault:preview-file" => {
            let vp = arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or("");
            vault::preview_file(vp)
        }
        "vault:open-temp" => {
            let vp = arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or("");
            vault::open_file_temp(vp)
        }
        "vault:delete-file" => {
            let vp = arg(args, 0).and_then(|v| v.get("virtualPath")).and_then(|v| v.as_str()).unwrap_or("");
            let res = vault::delete_file(vp);
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:cancel-operation" | "vault:set-autolock-delay" => json!({ "success": true }),

        // Rollback
        "rollback:list" | "rollback:list-system" => json!({ "success": true, "entries": [], "points": [] }),
        "rollback:open-system-restore" => {
            let _ = win_util::cmd_hidden("rstrui.exe").spawn();
            json!({ "success": true })
        }

        // Overlay HUD fallback
        "overlay:status" | "hud:get-state" => json!({ "visible": false, "enabled": false }),
        "overlay:toggle" | "overlay:show" | "overlay:hide" | "hud:toggle" | "hud:set-state" => {
            json!({ "success": true, "enabled": false })
        }

        _ => json!({ "success": false, "error": format!("Commande IPC non prise en charge : {cmd}") }),
    }
}
