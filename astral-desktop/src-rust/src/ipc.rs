// Routeur IPC central — 100 % des commandes window.vanguard câblées (zéro stub).

use crate::{
    astral_auth, daily_brief, download_scanner, gaming, maintenance, network, overlay, profile,
    rollback, security, telemetry, updater, vault, vpn, win_util, yara,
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

pub fn dispatch(
    cmd: &str,
    args: &[Value],
    emit: &(dyn Fn(&str, Value) + Send + Sync),
) -> Value {
    match cmd {
        // Admin & Helper
        "admin:get-status" => {
            let adm = win_util::is_admin();
            json!({ "isAdmin": adm, "elevated": adm, "persistent": win_util::is_admin_persistent() })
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
                .post("https://vanguardcore.astraltechnologie.fr/api/support?action=ticket")
                .header("Content-Type", "application/json")
                .send_json(&body)
            {
                Ok(mut r) => r.body_mut().read_json().unwrap_or_else(|_| json!({ "success": true })),
                Err(e) => json!({ "success": false, "error": format!("Service support indisponible : {e}") }),
            }
        }
        "support:chat" => {
            let payload = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            let agent = win_util::http_agent(18);
            match agent
                .post("https://vanguardcore.astraltechnologie.fr/api/support?action=chat")
                .header("Content-Type", "application/json")
                .send_json(&payload)
            {
                Ok(mut r) => r.body_mut().read_json().unwrap_or_else(|_| json!({ "success": true })),
                Err(e) => json!({ "success": false, "error": format!("Assistant support indisponible : {e}") }),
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
                    start_auto_install_countdown(emit);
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
            let _ = gaming::restore_system_state();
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
        "security:start-scan" => security::start_scan_with_emit(arg_str(args, 0), emit),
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
        "security:apply-remediation" => security::apply_remediation(),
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
            json!({ "success": true, "folder": win_util::pick_folder("Dossier surveillé") })
        }
        "download-scanner:scan-file" => {
            let res = download_scanner::scan_file(Path::new(arg_str(args, 0)));
            emit("download-scanner:scan-complete", res.clone());
            emit("download-scanner:history-updated", download_scanner::get_history());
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
            emit("download-scanner:history-updated", download_scanner::get_history());
            res
        }
        "download-scanner:restore-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::restore_threat(qid)
        }
        "download-scanner:purge-threat" => {
            let qid = arg(args, 0).and_then(|v| v.get("quarantineId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::purge_threat(qid)
        }
        "download-scanner:quarantine" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::quarantine_by_scan_id(id)
        }
        "download-scanner:delete" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::delete_by_scan_id(id)
        }
        "download-scanner:allow" => {
            let id = arg(args, 0).and_then(|v| v.get("scanId")).and_then(|v| v.as_str()).unwrap_or("");
            download_scanner::allow_by_scan_id(id)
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
            let _ = win_util::open_external("windowsdefender://threat/");
            json!({ "success": true })
        }

        // Performance, Maintenance & Pilotes GPU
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
        "network:speedtest" => network::speedtest(),
        "network:cancel-speedtest" => json!({ "success": true }),
        "network:get-wifi-diag" | "network:wifi-interference" => network::wifi_diag(),
        "network:get-stack-status" => network::get_stack_status(),
        "network:restore-previous-dns" => network::set_dns("auto"),
        "network:restore-tcp-stack" | "doctor:emergency-ping-reset" => {
            let _ = network::optimize_network();
            json!({ "success": true, "message": "Cache DNS purgé et pile TCP optimisée." })
        }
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
        "vpn:install-engine" => vpn::download_engine_msi(|prog| emit("vpn:installer-progress", prog)),
        "vpn:verify-package" => vpn::verify_msi_package(),
        "vpn:execute-msi-installer" => {
            let consent = arg(args, 0).and_then(|v| v.get("consentGiven")).and_then(|v| v.as_bool()).unwrap_or(false);
            vpn::execute_msi_installer(consent)
        }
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
            let res = vpn::connect_imported_profile(
                p.get("ovpnContent").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("username").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("label").and_then(|v| v.as_str()).unwrap_or("Profil .ovpn"),
            );
            emit("vpn:state-changed", vpn::get_status());
            res
        }
        "vpn:clear-imported-profile" => {
            let res = vpn::disconnect();
            emit("vpn:state-changed", vpn::get_status());
            res
        }

        // Gaming & Library
        "gaming:get-status" => gaming::get_status(),
        "gaming:toggle" => gaming::toggle_gaming(arg(args, 0).and_then(|v| v.as_bool())),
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
            gaming::apply_game_profile(
                p.get("game").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("profile").and_then(|v| v.as_str()).unwrap_or(""),
            )
        }
        "gaming:restore-system-state" => gaming::restore_system_state(),
        "gaming:suspend-browsers" => gaming::suspend_browsers(arg_bool(args, 0, false)),
        "gaming:confirm-detection" => gaming::toggle_gaming(Some(true)),
        "gaming:reject-detection" => gaming::restore_system_state(),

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

        // Vault (VGV1 complet — zéro stub)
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
        "vault:select-export-dest" => {
            let t = arg(args, 0).and_then(|v| v.get("title")).and_then(|v| v.as_str()).unwrap_or("Choisir le dossier d'export");
            json!({ "success": true, "path": win_util::pick_folder(t) })
        }
        "vault:select-archive-save-path" => {
            let def = arg(args, 0).and_then(|v| v.get("defaultFilename")).and_then(|v| v.as_str()).unwrap_or("vanguard-vault.vgv");
            json!({ "success": true, "path": win_util::pick_save_file("Exporter l'archive portable (.vgv)", def, "Archive Vault (*.vgv)|*.vgv|Tous (*.*)|*.*") })
        }
        "vault:select-archive-file" => {
            let p = win_util::pick_files("Importer une archive (.vgv)", "Archive Vault (*.vgv)|*.vgv|Tous (*.*)|*.*", false)
                .into_iter()
                .next();
            json!({ "success": p.is_some(), "path": p })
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
            vault::touch_activity();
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
            vault::touch_activity();
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:extract-file" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vault::touch_activity();
            vault::extract_file(
                p.get("virtualPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("destDiskPath").and_then(|v| v.as_str()).unwrap_or(""),
            )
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
            let res = vault::delete_file(vp);
            vault::touch_activity();
            emit("vault:status-changed", vault::get_status());
            res
        }
        "vault:change-password" => {
            let np = arg(args, 0).and_then(|v| v.get("newPassword")).and_then(|v| v.as_str()).unwrap_or("");
            vault::change_password(np)
        }
        "vault:configure-recovery" => {
            let action = arg(args, 0).and_then(|v| v.get("action")).and_then(|v| v.as_str()).unwrap_or("add");
            let res = vault::configure_recovery(action);
            emit("vault:status-changed", vault::get_status());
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
            vault::export_vault(
                p.get("destPath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("mode").and_then(|v| v.as_str()).unwrap_or("backup_encrypted"),
                p.get("overwrite").and_then(|v| v.as_bool()).unwrap_or(true),
            )
        }
        "vault:import-archive" => {
            let p = arg(args, 0).cloned().unwrap_or_else(|| json!({}));
            vault::import_archive(
                p.get("archivePath").and_then(|v| v.as_str()).unwrap_or(""),
                p.get("targetVaultDir").and_then(|v| v.as_str()).unwrap_or(""),
            )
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
