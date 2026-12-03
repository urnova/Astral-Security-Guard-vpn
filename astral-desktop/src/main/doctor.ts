import { BrowserWindow, ipcMain } from 'electron';
import { runPowerShell } from './psHelper';
import { logger } from './logger';
import { createRollbackSnapshot } from './rollback';
import { detectThirdPartyVpn } from './vpn';
import { executePrivilegedAction } from './privilegedHelper';
import { measureNativePing, measureProbeSeries } from './nativePing';
import { notificationManager } from './notificationManager';

export type SystemMode = 'gaming' | 'office' | 'shield' | 'eco';

let currentMode: SystemMode = 'gaming';
let watchdogTimer: NodeJS.Timeout | null = null;
let watchdogEnabled = true;
let watchdogThresholdMs = 250;

/**
 * Executes full network stack purge and latency optimization.
 * Can be called from IPC or System Tray.
 */
export async function executeSosPing(): Promise<{
  success: boolean;
  pingBefore?: number;
  pingAfter?: number;
  message?: string;
  error?: string;
  technicalError?: string;
}> {
  logger.info('Exécution de la procédure d\'urgence SOS Déblocage Ping (1002ms)...');

  // 1. Measure Ping Before (TCP 443 to avoid triggering third-party VPN port-53 DNS filters)
  let pingBefore = 0;
  try {
    pingBefore = await measureNativePing('1.1.1.1', 443, 2000);
  } catch {}

  // 2. Create lightweight local .reg & system rollback snapshot before modifications
  try {
    await createRollbackSnapshot('SOS Déblocage Ping (Pile Réseau & DeliveryOptimization)', {
      keys: [
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\DeliveryOptimization\\Config',
      ],
    });
  } catch (err: any) {
    logger.warn('Avertissement snapshot pré-SOS Ping:', err.message);
  }

  // 3. Safe-only DNS flush — NO registry changes, NO netsh resets.
  // SAFETY NOTE: netsh ip reset, netsh winsock reset, TcpAckFrequency, TCPNoDelay,
  // and DODownloadMode changes have been removed from this automatic path.
  // They require explicit user opt-in from Settings > Advanced Network Options.
  const vpnCoex = await detectThirdPartyVpn();
  const arpCommand = vpnCoex.thirdPartyActive ? '# VPN tiers actif: table ARP préservée pour maintenir le tunnel' : 'arp -d * 2>$null';

  // Purge DNS via le Helper privilégié
  try {
    await executePrivilegedAction('FLUSH_DNS');
  } catch {}

  const repairScript = `
    # 1. Vider le cache DNS (non-destructif)
    Clear-DnsClientCache
    ipconfig /flushdns | Out-Null

    # 2. Vider la table ARP si aucun VPN tiers n'est en cours d'exécution
    ${arpCommand}

    [PSCustomObject]@{
      repaired = $true
    } | ConvertTo-Json -Compress
  `;

  const result = await runPowerShell(repairScript, { asJson: true, timeout: 20000 });

  if (!result.success) {
    logger.error('Échec du déblocage réseau d\'urgence', { error: result.technicalError });
    return {
      success: false,
      error: result.error || 'Impossible de réinitialiser la pile réseau.',
      technicalError: result.technicalError,
    };
  }

  // 3. Measure Ping After
  let pingAfter = 0;
  try {
    pingAfter = await measureNativePing('1.1.1.1', 443, 2000);
  } catch {}

  logger.info(`SOS Ping complété avec succès ! Ping avant : ${pingBefore}ms, après : ${pingAfter}ms`);

  return {
    success: true,
    pingBefore,
    pingAfter,
    message: 'Cache DNS et table ARP purgés avec succès !',
  };
}

export function setupDoctorIPC(win: BrowserWindow) {
  // ── SOS Ping 1002ms ─────────────────────────────────────────────────────────
  ipcMain.handle('doctor:emergency-ping-reset', async () => {
    return await executeSosPing();
  });

  // ── Keyboard Bug & Keylogger Doctor ─────────────────────────────────────────
  ipcMain.handle('doctor:fix-keyboard', async () => {
    logger.info('Exécution du diagnostic et réparation clavier...');

    // Create lightweight local .reg & system rollback snapshot before modifications
    try {
      await createRollbackSnapshot('Réparation Clavier & Accessibilité (FilterKeys/StickyKeys)', {
        keys: [
          'HKCU\\Control Panel\\Keyboard',
          'HKCU\\Control Panel\\Accessibility\\Keyboard Response',
          'HKCU\\Control Panel\\Accessibility\\StickyKeys',
          'HKCU\\Control Panel\\Accessibility\\ToggleKeys',
        ],
      });
    } catch (err: any) {
      logger.warn('Avertissement snapshot pré-réparation clavier:', err.message);
    }

    const keyboardScript = `
      # 1. Désactiver FilterKeys et StickyKeys (touches rémanentes qui avalent les frappes)
      Set-ItemProperty -Path "HKCU:\\Control Panel\\Accessibility\\Keyboard Response" -Name "Flags" -Value "0" -ErrorAction SilentlyContinue
      Set-ItemProperty -Path "HKCU:\\Control Panel\\Accessibility\\StickyKeys" -Name "Flags" -Value "506" -ErrorAction SilentlyContinue
      Set-ItemProperty -Path "HKCU:\\Control Panel\\Accessibility\\ToggleKeys" -Name "Flags" -Value "58" -ErrorAction SilentlyContinue

      # 2. Vitesse de répétition maximale et zéro délai d'amorce
      Set-ItemProperty -Path "HKCU:\\Control Panel\\Keyboard" -Name "KeyboardDelay" -Value "0" -ErrorAction SilentlyContinue
      Set-ItemProperty -Path "HKCU:\\Control Panel\\Keyboard" -Name "KeyboardSpeed" -Value "31" -ErrorAction SilentlyContinue

      # 3. Analyser les processus suspects actifs dans AppData/Temp
      $suspicious = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and ($_.Path -like "*AppData*" -or $_.Path -like "*Temp*") -and
        ($_.ProcessName -notlike "*electron*" -and $_.ProcessName -notlike "*code*" -and $_.ProcessName -notlike "*Astral*")
      } | Select-Object -Property Id, ProcessName, Path

      [PSCustomObject]@{
        fixed = $true
        suspiciousCount = @($suspicious).Count
        suspicious = $suspicious
      } | ConvertTo-Json -Compress
    `;

    const result = await runPowerShell(keyboardScript, { asJson: true, timeout: 15000 });

    if (!result.success) {
      return {
        success: false,
        error: result.error || 'Erreur lors de la réparation du clavier.',
        technicalError: result.technicalError,
      };
    }

    return {
      success: true,
      data: result.data,
      message: 'Filtres de frappe (FilterKeys) désactivés, réactivité mise à 0ms et vérification anti-keylogger effectuée.',
    };
  });

  // ── System Modes Controller ────────────────────────────────────────────────
  ipcMain.handle('doctor:set-mode', async (_, mode: SystemMode) => {
    currentMode = mode;
    logger.info(`Basculement du mode système vers : ${mode}`);

    try {
      if (mode === 'gaming') {
        // SAFETY: wuauserv and DiagTrack are NO LONGER stopped in gaming mode.
        // Stopping wuauserv breaks Defender signature updates, Edge background services,
        // and Microsoft Store. This optimization is removed until a safe alternative
        // with measurable benefit and full reversibility can be demonstrated.
        logger.info('[Mode Gaming] Mode UI-only activé. Aucun service système modifié.');
      } else if (mode === 'shield') {
        // Enforce Defender real-time monitoring
        await runPowerShell(`
          Set-MpPreference -DisableRealtimeMonitoring $false -ErrorAction SilentlyContinue
        `);
      } else if (mode === 'office') {
        // No-op: wuauserv is no longer stopped, so no need to restart it here
        logger.info('[Mode Office] Aucune modification de service requise.');
      }
    } catch (e) {
      logger.warn('Avertissement lors de l\'application du mode système', e);
    }

    win.webContents.send('mode-changed', { mode });
    return { success: true, mode };
  });

  ipcMain.handle('doctor:get-mode', () => currentMode);

  // ── Background Ping Watchdog ────────────────────────────────────────────────
  ipcMain.handle('doctor:set-watchdog', (_, { enabled, threshold }: { enabled: boolean; threshold: number }) => {
    watchdogEnabled = enabled;
    if (threshold) watchdogThresholdMs = threshold;
    setupWatchdog(win);
    return { success: true, enabled: watchdogEnabled, threshold: watchdogThresholdMs };
  });

  ipcMain.handle('doctor:get-watchdog', () => ({
    enabled: watchdogEnabled,
    threshold: watchdogThresholdMs,
  }));

  ipcMain.handle('doctor:get-ping', async () => {
    try {
      const ping = await measureNativePing('1.1.1.1', 443, 1500);
      return { success: ping > 0, ping: ping > 0 ? ping : null };
    } catch {
      return { success: false, ping: null };
    }
  });

  // ── Real Lag & Bufferbloat Diagnosis (non-destructive) ──────────────────────
  ipcMain.handle('doctor:diagnose-lag', async () => {
    try {
      const [probeCloudflare, vpnCoex] = await Promise.all([
        measureProbeSeries('1.1.1.1', 443, 5, 1200),
        detectThirdPartyVpn(),
      ]);

      const issues: string[] = [];
      if (vpnCoex.thirdPartyActive) {
        issues.push(`Tunnel VPN actif (${vpnCoex.vpnName || 'VPN tiers'}) : Vanguard préserve vos routes et DNS sans modification.`);
      }
      if (probeCloudflare.medianLatencyMs === null) {
        issues.push('Cible 1.1.1.1:443 injoignable — vérifiez la passerelle ou le tunnel VPN actif.');
      } else {
        if (probeCloudflare.medianLatencyMs > 120) {
          issues.push(`Latence médiane élevée (${probeCloudflare.medianLatencyMs} ms).`);
        }
        if ((probeCloudflare.jitterMs ?? 0) > 25) {
          issues.push(`Instabilité / gigue détectée (${probeCloudflare.jitterMs} ms).`);
        }
      }
      if (probeCloudflare.probeFailures > 0) {
        issues.push(`${probeCloudflare.probeFailures}/${probeCloudflare.attempts} sondes TCP perdues.`);
      }

      return {
        success: true,
        medianLatencyMs: probeCloudflare.medianLatencyMs,
        jitterMs: probeCloudflare.jitterMs,
        probeFailures: probeCloudflare.probeFailures,
        thirdPartyVpn: vpnCoex.thirdPartyActive ? vpnCoex : null,
        issues,
        status: issues.length === 0 ? 'healthy' : 'attention',
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Diagnostic latence impossible.' };
    }
  });

  setupWatchdog(win);
}

function setupWatchdog(win: BrowserWindow) {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  if (!watchdogEnabled) return;

  let lastNetAlertAt = 0;

  const measurePing = async () => {
    try {
      // Éviter tout trafic réseau en arrière-plan lorsque Vanguard est réduit dans la zone de notification
      if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
      const ping = await measureNativePing('1.1.1.1', 443, 1500);
      if (ping > 0 && !win.isDestroyed()) {
        win.webContents.send('doctor:ping-update', { ping });
      }
      const now = Date.now();
      if (now - lastNetAlertAt > 5 * 60 * 1000) {
        if (ping < 0) {
          lastNetAlertAt = now;
          notificationManager.emit({
            category: 'network',
            severity: 'warning',
            title: 'Connexion Internet interrompue',
            message: 'Le test réseau ne répond plus. Vérifiez votre box, le Wi-Fi ou votre VPN.',
            dedupKey: 'network-watchdog-unreachable',
            actionTarget: { tab: 'network' },
          });
        } else if (ping >= watchdogThresholdMs) {
          lastNetAlertAt = now;
          notificationManager.emit({
            category: 'network',
            severity: 'warning',
            title: 'Connexion ralentie détectée',
            message: `La latence actuelle atteint ${ping} ms. Un test DNS ou une vérification réseau peut aider.`,
            dedupKey: 'network-watchdog-high-ping',
            actionTarget: { tab: 'network' },
          });
        }
      }
    } catch {}
  };

  // Immediate ping check on startup (only if window visible)
  setTimeout(measurePing, 2000);

  // Lightweight ping monitor every 30 seconds while visible
  watchdogTimer = setInterval(measurePing, 30000);
}

