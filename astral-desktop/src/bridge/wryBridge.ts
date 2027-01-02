/**
 * Vanguard Core — Pont IPC WebView2 (wry / tao)
 * Expose exactement la même interface `window.vanguard` que l'ancien preload Electron
 * au-dessus de `window.ipc.postMessage(...)`.
 */

const ALLOWED_EVENT_CHANNELS = new Set([
  'notification:trigger',
  'notification:toast',
  'notifications:updated',
  'security:status-changed',
  'security:scan-event',
  'security:scan-progress',
  'security:scan-complete',
  'download-scanner:scan-start',
  'download-scanner:scan-complete',
  'download-scanner:history-updated',
  'admin:status',
  'network-event',
  'network:event',
  'network:issue',
  'vpn-event',
  'vpn:state-changed',
  'vpn:installer-progress',
  'vpn:quick-connect',
  'vpn:quick-disconnect',
  'action:trigger-scan',
  'navigation:go-to',
  'gaming-event',
  'gaming:game-started',
  'gaming:game-stopped',
  'gaming:running-games-changed',
  'gaming:toggle-manual',
  'perf:trigger-clean-ram',
  'perf:metrics-update',
  'perf:maintenance-progress',
  'perf:gpu-download-progress',
  'updater:status',
  'updater:state-changed',
  'doctor:ping-update',
  'doctor:status',
  'overlay:metrics',
  'overlay-presentmon',
  'overlay:state-changed',
  'overlay:toggle',
  'hud:state-changed',
  'overlay:options-changed',
  'profile:updated',
  'theme:changed',
  'vault:status-changed',
  'vault:progress',
  'daily-brief:consent-changed',
  'astral:employee-session-changed',
]);

type Listener = (...args: any[]) => void;

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: any) => void;
}

declare global {
  interface Window {
    ipc?: { postMessage: (message: string) => void };
    vanguard?: any;
    __vgResolve?: (id: number, ok: boolean, payload: any) => void;
    __vgEmit?: (channel: string, payload: any) => void;
  }
}

function installWryBridge() {
  if (typeof window === 'undefined') return;
  if (window.vanguard) return;
  if (!window.ipc || typeof window.ipc.postMessage !== 'function') return;

  let nextId = 1;
  const pending = new Map<number, PendingCall>();
  const listeners = new Map<string, Set<Listener>>();

  window.__vgResolve = (id: number, ok: boolean, payload: any) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) {
      entry.resolve(payload);
    } else {
      const msg =
        typeof payload === 'string'
          ? payload
          : payload?.message || payload?.error || 'Erreur IPC';
      entry.reject(new Error(msg));
    }
  };

  window.__vgEmit = (channel: string, payload: any) => {
    if (!ALLOWED_EVENT_CHANNELS.has(channel)) return;
    const set = listeners.get(channel);
    if (!set || set.size === 0) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (e) {
        console.warn(`[VanguardBridge] Listener error on ${channel}:`, e);
      }
    }
  };

  const invoke = (cmd: string, ...args: any[]): Promise<any> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        window.ipc!.postMessage(JSON.stringify({ id, cmd, args }));
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  };

  const send = (cmd: string, ...args: any[]) => {
    try {
      window.ipc!.postMessage(JSON.stringify({ id: 0, cmd, args }));
    } catch {}
  };

  const api = {
    // App & Window controls
    quit: () => invoke('app:quit'),
    minimize: () => invoke('app:minimize'),
    minimizeWindow: () => invoke('app:minimize'),
    maximizeWindow: () => invoke('app:toggle-maximize'),
    closeWindow: () => invoke('app:close'),
    dragWindow: () => send('app:drag'),

    // Support & Télémétrie (SDK officiel v2 via proxy Vercel)
    reportIssue: (payload: {
      title?: string;
      subject?: string;
      message: string;
      userName?: string;
      authorName?: string;
      email?: string;
      userEmail?: string;
      category?: string;
      priority?: string;
      includeDiagnostics?: boolean;
      sendAsTelemetryError?: boolean;
      evaTranscript?: Array<{ role: string; text?: string; content?: string }>;
    }) => invoke('support:report-issue', payload),
    supportChat: (payload: {
      message: string;
      history?: Array<{ role: string; text?: string; content?: string }>;
      userKey?: string;
    }) => invoke('support:chat', payload),
    supportGetTicket: (payload: { ticketId: string; trackingToken: string }) =>
      invoke('support:get-ticket', payload),
    supportReplyTicket: (payload: {
      ticketId: string;
      trackingToken: string;
      text?: string;
      message?: string;
      authorName?: string;
    }) => invoke('support:reply-ticket', payload),
    supportSyncTickets: (payload: { tickets: Array<{ id: string; token: string }> }) =>
      invoke('support:sync-tickets', payload),
    sendTelemetryEvent: (payload: { name: string; kind?: string; category?: string; label?: string; durationMs?: number }) =>
      invoke('telemetry:send-event', payload),
    reportError: (payload: {
      errorType?: string;
      level?: 'warning' | 'error' | 'critical' | 'fatal';
      message: string;
      stack?: string;
      stackTrace?: string;
      breadcrumbs?: string[];
    }) => invoke('telemetry:report-error', payload),

    // Admin & Elevation
    getAdminStatus: () => invoke('admin:get-status'),
    relaunchElevated: () => invoke('admin:relaunch-elevated'),
    getHelperStatus: () => invoke('helper:get-status'),

    // Settings & System Tray
    getSettings: () => invoke('settings:get'),
    setAutostart: (enabled: boolean) => invoke('settings:set-autostart', enabled),
    setMinimizeToTray: (enabled: boolean) => invoke('settings:set-minimize-tray', enabled),

    // Auto-Updater
    checkUpdate: (opts?: { manual?: boolean }) => invoke('updater:check', opts),
    downloadUpdate: () => invoke('updater:download'),
    installUpdate: (opts?: { forceDuringGame?: boolean }) => invoke('updater:install', opts),
    deferUpdate: () => invoke('updater:defer'),
    minimizeForUpdate: () => invoke('updater:minimize-window'),
    getUpdaterState: () => invoke('updater:get-state'),
    setPreviewChannel: (enabled: boolean) => invoke('updater:set-preview-channel', enabled),
    getPreviewChannel: () => invoke('updater:get-preview-channel'),
    setAutoUpdate: (enabled: boolean) => invoke('updater:set-auto-update', enabled),
    getAutoUpdate: () => invoke('updater:get-auto-update'),
    openInstallerFolder: () => invoke('updater:open-installer-folder'),

    // Security
    startScan: (scanType: 'quick' | 'full') => invoke('security:start-scan', scanType),
    cancelScan: () => invoke('security:cancel-scan'),
    quickScan: () => invoke('security:start-scan', 'quick'),
    fullScan: () => invoke('security:start-scan', 'full'),
    toggleRealTime: (enabled: boolean) => invoke('security:toggle-realtime', enabled),
    getSecurityStatus: () => invoke('security:get-status'),
    getDefenderStatus: () => invoke('security:get-status'),
    aiAnalyze: (threats: any[]) => invoke('security:ai-analyze', threats),
    addExclusion: (path: string) => invoke('security:add-exclusion', path),
    removeExclusion: (path: string) => invoke('security:remove-exclusion', path),
    getExclusions: () => invoke('security:get-exclusions'),
    getThreats: () => invoke('security:get-threats'),
    updateSignatures: () => invoke('security:update-signatures'),
    getMultiEngineReport: (targetPath?: string) => invoke('security:get-report', targetPath),
    scanYara: (targetPath: string) => invoke('security:scan-yara', targetPath),
    getClamAvStatus: () => invoke('security:get-clamav-status'),
    scanClamAv: (targetPath: string) => invoke('security:scan-clamav', targetPath),
    getDailyBrief: (forceRefresh?: boolean) => invoke('security:get-daily-brief', forceRefresh),
    getAiConsent: () => invoke('security:get-ai-consent'),
    setAiConsent: (consent: 'granted' | 'declined') => invoke('security:set-ai-consent', consent),
    selectScanTarget: (type?: 'folder' | 'file') => invoke('security:select-target', type),
    applyRemediation: () => invoke('security:apply-remediation'),
    getScheduledScans: () => invoke('security:get-scheduled-scans'),
    saveScheduledScan: (scan: any) => invoke('security:save-scheduled-scan', scan),
    deleteScheduledScan: (id: string) => invoke('security:delete-scheduled-scan', id),
    toggleScheduledScan: (payload: { id: string; enabled: boolean }) => invoke('security:toggle-scheduled-scan', payload),
    setDefenderOption: (payload: { option: string; value: boolean }) => invoke('security:set-defender-option', payload),
    getScanHistory: () => invoke('security:get-scan-history'),
    getQuarantine: () => invoke('security:get-quarantine'),
    restoreQuarantine: (id: string) => invoke('security:restore-quarantine', id),
    deleteQuarantine: (id: string) => invoke('security:delete-quarantine', id),

    // Performance & Maintenance
    getMetrics: () => invoke('perf:get-metrics'),
    getDiskInfo: async () => {
      try {
        const res = await invoke('perf:get-metrics');
        const diskHealth = await invoke('perf:get-disk-health').catch(() => null);
        const disks = diskHealth?.disks || [];
        if (res?.success && res.data) {
          const used = res.data.diskUsedGB || 0;
          const free = res.data.diskFreeGB || 0;
          const total = used + free;
          const percent = total > 0 ? Math.round((used / total) * 100) : 0;
          return {
            usedGB: used,
            freeGB: free,
            totalGB: total,
            total: total * 1e9,
            free: free * 1e9,
            percent,
            usedPercent: percent,
            model: disks[0]?.model || 'Disque Principal (C:)',
            health: disks[0]?.health || 'Sain (SMART OK)',
            temp: 0,
            disks,
          };
        }
      } catch {}
      return { usedGB: 0, freeGB: 0, totalGB: 0, total: 0, free: 0, percent: 0, usedPercent: 0, model: 'Disque Principal', health: 'Sain', temp: 0, disks: [] };
    },
    getStartupApps: async () => {
      try {
        const res = await invoke('perf:get-startup');
        return res?.items || [];
      } catch {
        return [];
      }
    },
    setStartupApp: (payload: { name: string; enabled: boolean; rawName?: string; location?: string; command?: string }) =>
      invoke('perf:set-startup-app', payload),
    getMaintenanceSchedule: () => invoke('perf:get-maintenance-schedule'),
    saveMaintenanceSchedule: (schedule: any) => invoke('perf:save-maintenance-schedule', schedule),
    getCleanupItems: async () => {
      try {
        const res = await invoke('perf:analyze-disk-cleanup');
        if (res?.items && Array.isArray(res.items)) return res.items;
        return [];
      } catch {
        return [];
      }
    },
    runCleanup: (params?: any) => invoke('perf:disk-cleanup', params),
    emptyWorkingSet: (opts?: { userConsent?: boolean }) => invoke('perf:empty-working-set', opts),
    gamingModeOn: () => invoke('perf:gaming-mode-on'),
    gamingModeOff: () => invoke('perf:gaming-mode-off'),
    cleanRam: (opts?: { userConsent?: boolean }) => invoke('perf:clean-ram', opts),
    diskCleanup: () => invoke('perf:disk-cleanup'),
    getStartup: () => invoke('perf:get-startup'),
    disableStartup: (name: string, location?: string) => invoke('perf:disable-startup', name, location),
    killProcess: (pid: number) => invoke('perf:kill-process', pid),
    getDiskHealth: () => invoke('perf:get-disk-health'),
    scanDiskJunk: (driveLetter: string) => invoke('perf:scan-disk-junk', driveLetter),
    cleanDiskJunk: (driveLetter: string, options?: { emptyRecycleBin?: boolean }) => invoke('perf:clean-disk-junk', driveLetter, options),
    getPowerPlans: () => invoke('perf:get-power-plans'),
    setPowerPlan: (guid: string) => invoke('perf:set-power-plan', guid),

    // Network
    speedtest: () => invoke('network:speedtest'),
    runSpeedTest: () => invoke('network:speedtest'),
    cancelSpeedtest: () => invoke('network:cancel-speedtest'),
    getAdapters: () => invoke('network:get-adapters'),
    networkGamingOn: () => invoke('network:gaming-mode-on'),
    networkGamingOff: () => invoke('network:gaming-mode-off'),
    setDns: (dns: string) => invoke('network:set-dns', dns),
    restorePreviousDns: (opts?: { force?: boolean }) => invoke('network:restore-previous-dns', opts),
    restoreTcpStack: (opts?: { force?: boolean }) => invoke('network:restore-tcp-stack', opts),
    flushDnsCache: () => invoke('network:flush-dns-cache'),
    testDnsLatencies: () => invoke('network:test-dns-latencies'),
    getNetworkProcesses: () => invoke('network:get-processes'),
    setQos: (opts: { name: string; appPath: string; throttleKbps: number }) => invoke('network:set-qos', opts),
    removeQos: (name: string) => invoke('network:remove-qos', name),
    getQosStatus: () => invoke('network:get-qos-status'),
    removeAllVanguardQos: () => invoke('network:remove-all-vanguard-qos'),
    wifiInterference: () => invoke('network:wifi-interference'),
    getWifiDiag: () => invoke('network:get-wifi-diag'),
    optimizeNetwork: () => invoke('network:optimize'),
    getTcpStackStatus: () => invoke('network:get-stack-status'),
    dnsBenchmark: () => invoke('network:dns-benchmark'),

    // Doctor & Anti-Lag
    getPing: () => invoke('doctor:get-ping'),
    getNetworkDiagnostics: () => invoke('network:get-diagnostics'),
    emergencyPingReset: () => invoke('doctor:emergency-ping-reset'),
    diagnoseLag: () => invoke('doctor:diagnose-lag'),
    fixKeyboard: () => invoke('doctor:fix-keyboard'),
    setSystemMode: (mode: 'gaming' | 'office' | 'shield' | 'eco') => invoke('doctor:set-mode', mode),
    getSystemMode: () => invoke('doctor:get-mode'),
    setPingWatchdog: (config: { enabled: boolean; threshold: number }) => invoke('doctor:set-watchdog', config),
    getPingWatchdog: () => invoke('doctor:get-watchdog'),

    // VPN
    vpnFetchServers: (forceRefresh?: boolean) => invoke('vpn:fetch-servers', forceRefresh),
    vpnConnect: (serverId: string) => invoke('vpn:connect', serverId),
    vpnDisconnect: () => invoke('vpn:disconnect'),
    vpnGetKillSwitch: () => invoke('vpn:get-killswitch'),
    vpnSetKillSwitch: (enabled: boolean) => invoke('vpn:set-killswitch', enabled),
    vpnGetCoexistenceStatus: () => invoke('vpn:get-coexistence-status'),
    detectThirdPartyVpns: () => invoke('vpn:detect-all'),
    detectInstalledVpns: () => invoke('vpn:detect-installed'),
    vpnSetProtocol: (proto: string) => invoke('vpn:set-protocol', proto),
    vpnGetProtocol: () => invoke('vpn:get-protocol'),
    vpnGetStatus: () => invoke('vpn:get-status'),
    vpnGetEngineStatus: () => invoke('vpn:get-engine-status'),
    vpnGetInstallerInfo: () => invoke('vpn:get-installer-info'),
    vpnInstallEngine: () => invoke('vpn:install-engine'),
    vpnVerifyPackage: () => invoke('vpn:verify-package'),
    vpnExecuteMsiInstaller: (payload: { consentGiven: boolean }) => invoke('vpn:execute-msi-installer', payload),
    vpnGetAutoFailover: () => invoke('vpn:get-auto-failover'),
    vpnSetAutoFailover: (cfg: any) => invoke('vpn:set-auto-failover', cfg),
    vpnConnectImportedProfile: (opts: { ovpnContent: string; username: string; password: string; label?: string }) =>
      invoke('vpn:connect-imported-profile', opts),
    vpnClearImportedProfile: () => invoke('vpn:clear-imported-profile'),

    // Gaming & Overlay
    getGamingStatus: () => invoke('gaming:get-status'),
    toggleGaming: (force?: boolean) => invoke('gaming:toggle', force),
    getProfiles: () => invoke('gaming:get-profiles'),
    saveProfile: (name: string, settings: any) => invoke('gaming:save-profile', name, settings),
    scanInstalledGames: () => invoke('gaming:scan-installed'),
    getInstalledGames: () => invoke('gaming:scan-installed'),
    getPresentMonStatus: () => invoke('gaming:get-presentmon-status'),
    getHudMetrics: () => invoke('gaming:get-hud-metrics'),
    restoreGamingSystemState: () => invoke('gaming:restore-system-state'),
    overlayToggle: (show?: boolean) => invoke('overlay:toggle', show),
    overlayShow: () => invoke('overlay:show'),
    overlayHide: () => invoke('overlay:hide'),
    dragOverlay: () => send('overlay:drag'),
    getOverlayStatus: () => invoke('overlay:status'),
    hudToggle: () => invoke('hud:toggle'),
    hudGetState: () => invoke('hud:get-state'),
    hudSetState: (enabled: boolean) => invoke('hud:set-state', enabled),
    setIgnoreMouseEvents: (ignore: boolean, options?: any) => send('overlay:set-ignore-mouse-events', ignore, options),
    getGamingSettings: () => invoke('gaming:get-settings'),
    getAutoDetect: () => invoke('gaming:get-auto-detect'),
    setAutoDetect: (enabled: boolean) => invoke('gaming:set-auto-detect', enabled),
    setGamingMode: (payload: { enabled: boolean; profile?: string }) => invoke('gaming:set-mode', payload),
    setGamingSetting: (payload: { key: string; value: boolean | number }) => invoke('gaming:set-setting', payload),
    setAllGamingAutomations: (enabled: boolean) => invoke('gaming:set-all-automations', enabled),
    applyGameProfile: (payload: { game: string; profile: string }) => invoke('gaming:apply-game-profile', payload),
    suspendBrowsers: (suspend: boolean) => invoke('gaming:suspend-browsers', suspend),
    confirmDetection: (payload: { pid: number; name: string; startTime?: string }) => invoke('gaming:confirm-detection', payload),
    rejectDetection: () => invoke('gaming:reject-detection'),
    getHardwareInfo: () => invoke('gaming:get-hardware-info'),
    checkGpuDriverUpdate: (gpuInfo: any) => invoke('perf:check-gpu-driver-update', gpuInfo),
    downloadGpuDriver: (opts: { downloadUrl: string; version: string }) => invoke('perf:download-gpu-driver', opts),
    launchGpuDriverInstaller: (opts: { filePath: string }) => invoke('perf:launch-gpu-driver-installer', opts),
    launchGame: (game: any) => invoke('gaming:launch-game', game),
    stopGame: (game: any) => invoke('gaming:stop-game', game),
    getRunningGames: () => invoke('gaming:get-running-games'),
    uninstallGame: (game: any) => invoke('gaming:uninstall-game', game),
    openExternal: (url: string) => invoke('app:open-external', url),

    // Rollback & System Restore
    createRestorePoint: (desc: string, options?: any) => invoke('rollback:create-restore-point', desc, options),
    restoreEntry: (id: string) => invoke('rollback:restore', id),
    listRollback: () => invoke('rollback:list'),
    openSystemRestore: () => invoke('rollback:open-system-restore'),
    listSystemRestore: () => invoke('rollback:list-system'),

    // Real-Time Download Scanner
    getScannerConfig: () => invoke('download-scanner:get-config'),
    saveScannerConfig: (cfg: any) => invoke('download-scanner:save-config', cfg),
    selectScannerFolder: () => invoke('download-scanner:select-folder'),
    scanFile: (filePath: string) => invoke('download-scanner:scan-file', filePath),
    deleteScannedFile: (scanId: string, confirmed = true) => invoke('download-scanner:delete', { scanId, confirmed }),
    quarantineScannedFile: (scanId: string) => invoke('download-scanner:quarantine', { scanId }),
    allowScannedFile: (scanId: string) => invoke('download-scanner:allow', { scanId }),
    restoreQuarantinedThreat: (quarantineId: string, scanId?: string) => invoke('download-scanner:restore-threat', { quarantineId, scanId }),
    purgeQuarantinedThreat: (quarantineId: string, scanId?: string) => invoke('download-scanner:purge-threat', { quarantineId, scanId }),
    openOrPromptDownload: (scanId: string) => invoke('download-scanner:launch-file', { scanId }),
    openDefenderHistory: () => invoke('download-scanner:open-defender-history'),
    openScannedFolder: (scanId: string) => invoke('download-scanner:open-folder', { scanId }),
    getScannerHistory: () => invoke('download-scanner:get-history'),
    getScannerQueueState: () => invoke('download-scanner:get-queue-state'),
    acknowledgeScannerOverflow: () => invoke('download-scanner:acknowledge-overflow'),
    createEicarTestFile: () => invoke('download-scanner:create-test-file'),

    // User Profile
    getProfile: () => invoke('profile:get'),
    saveUserProfile: (profile: any) => invoke('profile:save', profile),
    savePreferences: (prefs: any) => invoke('profile:save', prefs),

    // Notifications
    notifications: {
      getHistory: () => invoke('notifications:get-history'),
      markRead: (ids?: string[]) => invoke('notifications:mark-read', ids),
      clearHistory: () => invoke('notifications:clear-history'),
      getPrefs: () => invoke('notifications:get-prefs'),
      savePrefs: (prefs: any) => invoke('notifications:save-prefs', prefs),
      emit: (payload: any) => invoke('notifications:emit', payload),
      test: (kind: 'success' | 'warning' | 'error') => invoke('notifications:test', kind),
    },
    testNotification: (payload?: any) =>
      invoke('notification:test', typeof payload === 'string' ? { title: payload } : payload),
    sendNotification: (options: { title: string; body: string; critical?: boolean; type?: string }) =>
      invoke('notification:send', options),

    // Vanguard Vault (VGV1)
    vault: {
      getStatus: () => invoke('vault:get-status'),
      getDefaultPath: () => invoke('vault:get-default-path'),
      getKnownVaults: () => invoke('vault:get-known-vaults'),
      selectFolder: (options?: { title?: string }) => invoke('vault:select-folder', options),
      selectImportFiles: () => invoke('vault:select-import-files'),
      selectExtractDest: (options: { defaultFilename: string }) => invoke('vault:select-extract-dest', options),
      create: (params: { vaultRoot: string; password: string; withRecoveryKey?: boolean }) => invoke('vault:create', params),
      open: (params: { vaultRoot: string; password?: string; recoveryKeyString?: string; forceBreakStaleLock?: boolean }) => invoke('vault:open', params),
      lock: () => invoke('vault:lock'),
      close: () => invoke('vault:close'),
      importFiles: (params: { sourcePaths: string[] }) => invoke('vault:import-files', params),
      extractFile: (params: { virtualPath: string; destDiskPath: string; overwrite?: boolean }) => invoke('vault:extract-file', params),
      previewFile: (params: { virtualPath: string }) => invoke('vault:preview-file', params),
      openFileTemp: (params: { virtualPath: string }) => invoke('vault:open-temp', params),
      deleteFile: (params: { virtualPath: string }) => invoke('vault:delete-file', params),
      cancelOperation: () => invoke('vault:cancel-operation'),
      changePassword: (params: { newPassword: string }) => invoke('vault:change-password', params),
      configureRecovery: (params: { action: 'add' | 'remove' }) => invoke('vault:configure-recovery', params),
      exportRecoveryKit: (params: { vaultId: string; recoveryKeyFormatted: string }) => invoke('vault:export-recovery-kit', params),
      setAutoLockDelay: (params: { minutes: number }) => invoke('vault:set-autolock-delay', params),
      selectExportDest: (options?: { title?: string; defaultPath?: string }) => invoke('vault:select-export-dest', options),
      selectArchiveSavePath: (options?: { defaultFilename?: string }) => invoke('vault:select-archive-save-path', options),
      selectArchiveFile: () => invoke('vault:select-archive-file'),
      importArchive: (params: { archivePath: string; targetVaultDir: string }) => invoke('vault:import-archive', params),
      exportVault: (params: { destPath: string; mode: 'backup_encrypted' | 'extract_all_plaintext' | 'archive_portable_vgv'; overwrite?: boolean }) => invoke('vault:export', params),
    },

    // Astral Employee Auth v2
    astralEmployee: {
      getStatus: () => invoke('astral:employee-status'),
      verify: (payload: { employeeId: string; code: string }) => invoke('astral:employee-verify', payload),
      verifyToken: () => invoke('astral:employee-verify-token'),
      logout: () => invoke('astral:employee-logout'),
    },

    // Event listeners
    on: (channel: string, fn: Listener) => {
      if (!ALLOWED_EVENT_CHANNELS.has(channel)) {
        console.warn(`[VanguardBridge] Événement IPC non autorisé refusé : ${channel}`);
        return () => {};
      }
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(fn);
      return () => {
        const s = listeners.get(channel);
        if (s) s.delete(fn);
      };
    },
    once: (channel: string, fn: Listener) => {
      if (!ALLOWED_EVENT_CHANNELS.has(channel)) return;
      const wrapper: Listener = (...args: any[]) => {
        const s = listeners.get(channel);
        if (s) s.delete(wrapper);
        fn(...args);
      };
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(wrapper);
    },
  };

  window.vanguard = api;
}

installWryBridge();
export {};
