import { contextBridge, ipcRenderer } from 'electron';

// Explicit whitelist of authorized renderer event channels (Phase 1 Security Hardening)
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

const api = {
  // App controls
  quit: () => ipcRenderer.invoke('app:quit'),
  minimize: () => ipcRenderer.invoke('app:minimize'),
  minimizeWindow: () => ipcRenderer.invoke('app:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('app:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('app:close'),

  // Support & Télémétrie (SDK officiel v2 via proxy Vercel)
  reportIssue: (payload: any) => ipcRenderer.invoke('support:report-issue', payload),
  supportChat: (payload: any) => ipcRenderer.invoke('support:chat', payload),
  supportGetTicket: (payload: { ticketId: string; trackingToken: string }) =>
    ipcRenderer.invoke('support:get-ticket', payload),
  supportReplyTicket: (payload: any) => ipcRenderer.invoke('support:reply-ticket', payload),
  supportSyncTickets: (payload: { tickets: Array<{ id: string; token: string }> }) =>
    ipcRenderer.invoke('support:sync-tickets', payload),
  sendTelemetryEvent: (payload: any) => ipcRenderer.invoke('telemetry:send-event', payload),
  reportError: (payload: any) => ipcRenderer.invoke('telemetry:report-error', payload),

  // Admin & Elevation
  getAdminStatus: () => ipcRenderer.invoke('admin:get-status'),
  relaunchElevated: () => ipcRenderer.invoke('admin:relaunch-elevated'),
  getHelperStatus: () => ipcRenderer.invoke('helper:get-status'),

  // Settings & System Tray
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setAutostart: (enabled: boolean) => ipcRenderer.invoke('settings:set-autostart', enabled),
  setMinimizeToTray: (enabled: boolean) => ipcRenderer.invoke('settings:set-minimize-tray', enabled),

  // Auto-Updater
  checkUpdate: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: (opts?: { forceDuringGame?: boolean }) => ipcRenderer.invoke('updater:install', opts),
  deferUpdate: () => ipcRenderer.invoke('updater:defer'),
  minimizeForUpdate: () => ipcRenderer.invoke('updater:minimize-window'),
  getUpdaterState: () => ipcRenderer.invoke('updater:get-state'),
  setPreviewChannel: (enabled: boolean) => ipcRenderer.invoke('updater:set-preview-channel', enabled),
  getPreviewChannel: () => ipcRenderer.invoke('updater:get-preview-channel'),
  setAutoUpdate: (enabled: boolean) => ipcRenderer.invoke('updater:set-auto-update', enabled),
  getAutoUpdate: () => ipcRenderer.invoke('updater:get-auto-update'),
  openInstallerFolder: () => ipcRenderer.invoke('updater:open-installer-folder'),

  // Security (100% Offline & Autonomous)
  startScan: (scanType: 'quick' | 'full') => ipcRenderer.invoke('security:start-scan', scanType),
  cancelScan: () => ipcRenderer.invoke('security:cancel-scan'),
  quickScan: () => ipcRenderer.invoke('security:start-scan', 'quick'),
  fullScan: () => ipcRenderer.invoke('security:start-scan', 'full'),
  toggleRealTime: (enabled: boolean) => ipcRenderer.invoke('security:toggle-realtime', enabled),
  getSecurityStatus: () => ipcRenderer.invoke('security:get-status'),
  getDefenderStatus: () => ipcRenderer.invoke('security:get-status'),
  aiAnalyze: (threats: any[]) => ipcRenderer.invoke('security:ai-analyze', threats),
  addExclusion: (path: string) => ipcRenderer.invoke('security:add-exclusion', path),
  removeExclusion: (path: string) => ipcRenderer.invoke('security:remove-exclusion', path),
  getExclusions: () => ipcRenderer.invoke('security:get-exclusions'),
  getThreats: () => ipcRenderer.invoke('security:get-threats'),
  updateSignatures: () => ipcRenderer.invoke('security:update-signatures'),
  getMultiEngineReport: (targetPath?: string) => ipcRenderer.invoke('security:get-report', targetPath),
  scanYara: (targetPath: string) => ipcRenderer.invoke('security:scan-yara', targetPath),
  getClamAvStatus: () => ipcRenderer.invoke('security:get-clamav-status'),
  scanClamAv: (targetPath: string) => ipcRenderer.invoke('security:scan-clamav', targetPath),
  getDailyBrief: (forceRefresh?: boolean) => ipcRenderer.invoke('security:get-daily-brief', forceRefresh),
  getAiConsent: () => ipcRenderer.invoke('security:get-ai-consent'),
  setAiConsent: (consent: 'granted' | 'declined') => ipcRenderer.invoke('security:set-ai-consent', consent),
  selectScanTarget: (type?: 'folder' | 'file') => ipcRenderer.invoke('security:select-target', type),
  applyRemediation: () => ipcRenderer.invoke('security:apply-remediation'),
  getScheduledScans: () => ipcRenderer.invoke('security:get-scheduled-scans'),
  saveScheduledScan: (scan: any) => ipcRenderer.invoke('security:save-scheduled-scan', scan),
  deleteScheduledScan: (id: string) => ipcRenderer.invoke('security:delete-scheduled-scan', id),
  toggleScheduledScan: (payload: { id: string; enabled: boolean }) => ipcRenderer.invoke('security:toggle-scheduled-scan', payload),
  setDefenderOption: (payload: { option: string; value: boolean }) => ipcRenderer.invoke('security:set-defender-option', payload),
  getScanHistory: () => ipcRenderer.invoke('security:get-scan-history'),
  getQuarantine: () => ipcRenderer.invoke('security:get-quarantine'),
  restoreQuarantine: (id: string) => ipcRenderer.invoke('security:restore-quarantine', id),
  deleteQuarantine: (id: string) => ipcRenderer.invoke('security:delete-quarantine', id),

  // Performance & Maintenance
  getMetrics: () => ipcRenderer.invoke('perf:get-metrics'),
  getDiskInfo: async () => {
    try {
      const res = await ipcRenderer.invoke('perf:get-metrics');
      const diskHealth = await ipcRenderer.invoke('perf:get-disk-health').catch(() => null);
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
      const res = await ipcRenderer.invoke('perf:get-startup');
      return res?.items || [];
    } catch { return []; }
  },
  setStartupApp: (payload: { name: string; enabled: boolean; rawName?: string; location?: string; command?: string }) =>
    ipcRenderer.invoke('perf:set-startup-app', payload),
  getMaintenanceSchedule: () => ipcRenderer.invoke('perf:get-maintenance-schedule'),
  saveMaintenanceSchedule: (schedule: any) => ipcRenderer.invoke('perf:save-maintenance-schedule', schedule),
  getCleanupItems: async () => {
    try {
      const res = await ipcRenderer.invoke('perf:analyze-disk-cleanup');
      if (res?.items && Array.isArray(res.items)) return res.items;
      return [];
    } catch { return []; }
  },
  runCleanup: (params?: any) => ipcRenderer.invoke('perf:disk-cleanup', params),
  emptyWorkingSet: (opts?: { userConsent?: boolean }) => ipcRenderer.invoke('perf:empty-working-set', opts),
  gamingModeOn: () => ipcRenderer.invoke('perf:gaming-mode-on'),
  gamingModeOff: () => ipcRenderer.invoke('perf:gaming-mode-off'),
  cleanRam: (opts?: { userConsent?: boolean }) => ipcRenderer.invoke('perf:clean-ram', opts),
  diskCleanup: () => ipcRenderer.invoke('perf:disk-cleanup'),
  getStartup: () => ipcRenderer.invoke('perf:get-startup'),
  disableStartup: (name: string, location?: string) => ipcRenderer.invoke('perf:disable-startup', name, location),
  killProcess: (pid: number) => ipcRenderer.invoke('perf:kill-process', pid),
  getDiskHealth: () => ipcRenderer.invoke('perf:get-disk-health'),
  scanDiskJunk: (driveLetter: string) => ipcRenderer.invoke('perf:scan-disk-junk', driveLetter),
  cleanDiskJunk: (driveLetter: string, options?: { emptyRecycleBin?: boolean }) => ipcRenderer.invoke('perf:clean-disk-junk', driveLetter, options),
  getPowerPlans: () => ipcRenderer.invoke('perf:get-power-plans'),
  setPowerPlan: (guid: string) => ipcRenderer.invoke('perf:set-power-plan', guid),

  // Network
  speedtest: () => ipcRenderer.invoke('network:speedtest'),
  runSpeedTest: () => ipcRenderer.invoke('network:speedtest'),
  cancelSpeedtest: () => ipcRenderer.invoke('network:cancel-speedtest'),
  getAdapters: () => ipcRenderer.invoke('network:get-adapters'),
  networkGamingOn: () => ipcRenderer.invoke('network:gaming-mode-on'),
  networkGamingOff: () => ipcRenderer.invoke('network:gaming-mode-off'),
  setDns: (dns: 'cloudflare' | 'google' | 'quad9' | 'opendns' | 'auto' | string) => ipcRenderer.invoke('network:set-dns', dns),
  restorePreviousDns: (opts?: { force?: boolean }) => ipcRenderer.invoke('network:restore-previous-dns', opts),
  restoreTcpStack: (opts?: { force?: boolean }) => ipcRenderer.invoke('network:restore-tcp-stack', opts),
  flushDnsCache: () => ipcRenderer.invoke('network:flush-dns-cache'),
  testDnsLatencies: () => ipcRenderer.invoke('network:test-dns-latencies'),
  getNetworkProcesses: () => ipcRenderer.invoke('network:get-processes'),
  // QoS par application (New-NetQosPolicy, Windows 10+)
  setQos: (opts: { name: string; appPath: string; throttleKbps: number }) => ipcRenderer.invoke('network:set-qos', opts),
  removeQos: (name: string) => ipcRenderer.invoke('network:remove-qos', name),
  getQosStatus: () => ipcRenderer.invoke('network:get-qos-status'),
  removeAllVanguardQos: () => ipcRenderer.invoke('network:remove-all-vanguard-qos'),
  wifiInterference: () => ipcRenderer.invoke('network:wifi-interference'),
  getWifiDiag: () => ipcRenderer.invoke('network:get-wifi-diag'),
  optimizeNetwork: () => ipcRenderer.invoke('network:optimize'),
  getTcpStackStatus: () => ipcRenderer.invoke('network:get-stack-status'),
  dnsBenchmark: () => ipcRenderer.invoke('network:dns-benchmark'),

  // Doctor & Anti-Lag (Fix 1002 Ping & Keyboard)
  getPing: () => ipcRenderer.invoke('doctor:get-ping'),
  getNetworkDiagnostics: () => ipcRenderer.invoke('network:get-diagnostics'),
  emergencyPingReset: () => ipcRenderer.invoke('doctor:emergency-ping-reset'),
  diagnoseLag: () => ipcRenderer.invoke('doctor:diagnose-lag'),
  fixKeyboard: () => ipcRenderer.invoke('doctor:fix-keyboard'),
  setSystemMode: (mode: 'gaming' | 'office' | 'shield' | 'eco') => ipcRenderer.invoke('doctor:set-mode', mode),
  getSystemMode: () => ipcRenderer.invoke('doctor:get-mode'),
  setPingWatchdog: (config: { enabled: boolean; threshold: number }) =>
    ipcRenderer.invoke('doctor:set-watchdog', config),
  getPingWatchdog: () => ipcRenderer.invoke('doctor:get-watchdog'),

  // VPN
  vpnFetchServers: (forceRefresh?: boolean) => ipcRenderer.invoke('vpn:fetch-servers', forceRefresh),
  vpnConnect: (serverId: string) => ipcRenderer.invoke('vpn:connect', serverId),
  vpnDisconnect: () => ipcRenderer.invoke('vpn:disconnect'),
  vpnGetKillSwitch: () => ipcRenderer.invoke('vpn:get-killswitch'),
  vpnSetKillSwitch: (enabled: boolean) => ipcRenderer.invoke('vpn:set-killswitch', enabled),
  vpnGetCoexistenceStatus: () => ipcRenderer.invoke('vpn:get-coexistence-status'),
  detectThirdPartyVpns: () => ipcRenderer.invoke('vpn:detect-all'),
  detectInstalledVpns: () => ipcRenderer.invoke('vpn:detect-installed'),
  vpnSetProtocol: (proto: string) => ipcRenderer.invoke('vpn:set-protocol', proto),
  vpnGetProtocol: () => ipcRenderer.invoke('vpn:get-protocol'),
  vpnGetStatus: () => ipcRenderer.invoke('vpn:get-status'),
  vpnGetEngineStatus: () => ipcRenderer.invoke('vpn:get-engine-status'),
  vpnGetInstallerInfo: () => ipcRenderer.invoke('vpn:get-installer-info'),
  vpnInstallEngine: () => ipcRenderer.invoke('vpn:install-engine'),
  vpnVerifyPackage: () => ipcRenderer.invoke('vpn:verify-package'),
  vpnExecuteMsiInstaller: (payload: { consentGiven: boolean }) =>
    ipcRenderer.invoke('vpn:execute-msi-installer', payload),
  vpnGetAutoFailover: () => ipcRenderer.invoke('vpn:get-auto-failover'),
  vpnSetAutoFailover: (cfg: any) => ipcRenderer.invoke('vpn:set-auto-failover', cfg),
  vpnConnectImportedProfile: (opts: { ovpnContent: string; username: string; password: string; label?: string }) =>
    ipcRenderer.invoke('vpn:connect-imported-profile', opts),
  vpnClearImportedProfile: () => ipcRenderer.invoke('vpn:clear-imported-profile'),


  // Gaming & Overlay
  getGamingStatus: () => ipcRenderer.invoke('gaming:get-status'),
  toggleGaming: (force?: boolean) => ipcRenderer.invoke('gaming:toggle', force),
  getProfiles: () => ipcRenderer.invoke('gaming:get-profiles'),
  saveProfile: (name: string, settings: any) => ipcRenderer.invoke('gaming:save-profile', name, settings),
  scanInstalledGames: () => ipcRenderer.invoke('gaming:scan-installed'),
  getInstalledGames: () => ipcRenderer.invoke('gaming:scan-installed'),
  getPresentMonStatus: () => ipcRenderer.invoke('gaming:get-presentmon-status'),
  getHudMetrics: () => ipcRenderer.invoke('gaming:get-hud-metrics'),
  restoreGamingSystemState: () => ipcRenderer.invoke('gaming:restore-system-state'),
  overlayToggle: (show?: boolean) => ipcRenderer.invoke('overlay:toggle', show),
  overlayShow: () => ipcRenderer.invoke('overlay:show'),
  overlayHide: () => ipcRenderer.invoke('overlay:hide'),
  getOverlayStatus: () => ipcRenderer.invoke('overlay:status'),
  hudToggle: () => ipcRenderer.invoke('hud:toggle'),
  hudGetState: () => ipcRenderer.invoke('hud:get-state'),
  hudSetState: (enabled: boolean) => ipcRenderer.invoke('hud:set-state', enabled),
  setIgnoreMouseEvents: (ignore: boolean, options?: any) => ipcRenderer.send('overlay:set-ignore-mouse-events', ignore, options),
  // New gaming settings handlers
  getGamingSettings: () => ipcRenderer.invoke('gaming:get-settings'),
  getAutoDetect: () => ipcRenderer.invoke('gaming:get-auto-detect'),
  setAutoDetect: (enabled: boolean) => ipcRenderer.invoke('gaming:set-auto-detect', enabled),
  setGamingMode: (payload: { enabled: boolean; profile?: string }) => ipcRenderer.invoke('gaming:set-mode', payload),
  setGamingSetting: (payload: { key: string; value: boolean | number }) => ipcRenderer.invoke('gaming:set-setting', payload),
  setAllGamingAutomations: (enabled: boolean) => ipcRenderer.invoke('gaming:set-all-automations', enabled),
  applyGameProfile: (payload: { game: string; profile: string }) => ipcRenderer.invoke('gaming:apply-game-profile', payload),
  suspendBrowsers: (suspend: boolean) => ipcRenderer.invoke('gaming:suspend-browsers', suspend),
  confirmDetection: (payload: { pid: number; name: string; startTime?: string }) => ipcRenderer.invoke('gaming:confirm-detection', payload),
  rejectDetection: () => ipcRenderer.invoke('gaming:reject-detection'),
  getHardwareInfo: () => ipcRenderer.invoke('gaming:get-hardware-info'),
  checkGpuDriverUpdate: (gpuInfo: any) => ipcRenderer.invoke('perf:check-gpu-driver-update', gpuInfo),
  downloadGpuDriver: (opts: { downloadUrl: string; version: string }) => ipcRenderer.invoke('perf:download-gpu-driver', opts),
  launchGpuDriverInstaller: (opts: { filePath: string }) => ipcRenderer.invoke('perf:launch-gpu-driver-installer', opts),
  launchGame: (game: any) => ipcRenderer.invoke('gaming:launch-game', game),
  stopGame: (game: any) => ipcRenderer.invoke('gaming:stop-game', game),
  getRunningGames: () => ipcRenderer.invoke('gaming:get-running-games'),
  uninstallGame: (game: any) => ipcRenderer.invoke('gaming:uninstall-game', game),
  openExternal: (url: string) => ipcRenderer.invoke('app:open-external', url),

  // Rollback & System Restore
  createRestorePoint: (desc: string, options?: any) => ipcRenderer.invoke('rollback:create-restore-point', desc, options),
  restoreEntry: (id: string) => ipcRenderer.invoke('rollback:restore', id),
  listRollback: () => ipcRenderer.invoke('rollback:list'),
  openSystemRestore: () => ipcRenderer.invoke('rollback:open-system-restore'),
  listSystemRestore: () => ipcRenderer.invoke('rollback:list-system'),

  // Real-Time Download Scanner & USB Sentinel (Secured via scanId tokens)
  getScannerConfig: () => ipcRenderer.invoke('download-scanner:get-config'),
  saveScannerConfig: (cfg: any) => ipcRenderer.invoke('download-scanner:save-config', cfg),
  selectScannerFolder: () => ipcRenderer.invoke('download-scanner:select-folder'),
  scanFile: (filePath: string) => ipcRenderer.invoke('download-scanner:scan-file', filePath),
  deleteScannedFile: (scanId: string, confirmed = true) =>
    ipcRenderer.invoke('download-scanner:delete', { scanId, confirmed }),
  quarantineScannedFile: (scanId: string) =>
    ipcRenderer.invoke('download-scanner:quarantine', { scanId }),
  allowScannedFile: (scanId: string) =>
    ipcRenderer.invoke('download-scanner:allow', { scanId }),
  restoreQuarantinedThreat: (quarantineId: string, scanId?: string) =>
    ipcRenderer.invoke('download-scanner:restore-threat', { quarantineId, scanId }),
  purgeQuarantinedThreat: (quarantineId: string, scanId?: string) =>
    ipcRenderer.invoke('download-scanner:purge-threat', { quarantineId, scanId }),
  openOrPromptDownload: (scanId: string) =>
    ipcRenderer.invoke('download-scanner:launch-file', { scanId }),
  openDefenderHistory: () =>
    ipcRenderer.invoke('download-scanner:open-defender-history'),
  openScannedFolder: (scanId: string) =>
    ipcRenderer.invoke('download-scanner:open-folder', { scanId }),
  getScannerHistory: () => ipcRenderer.invoke('download-scanner:get-history'),
  getScannerQueueState: () => ipcRenderer.invoke('download-scanner:get-queue-state'),
  acknowledgeScannerOverflow: () => ipcRenderer.invoke('download-scanner:acknowledge-overflow'),
  createEicarTestFile: () => ipcRenderer.invoke('download-scanner:create-test-file'),

  // User Profile
  getProfile: () => ipcRenderer.invoke('profile:get'),
  saveUserProfile: (profile: any) => ipcRenderer.invoke('profile:save', profile),
  savePreferences: (prefs: any) => ipcRenderer.invoke('profile:save', prefs),

  // Notifications (Central Dispatcher & History)
  notifications: {
    getHistory: () => ipcRenderer.invoke('notifications:get-history'),
    markRead: (ids?: string[]) => ipcRenderer.invoke('notifications:mark-read', ids),
    clearHistory: () => ipcRenderer.invoke('notifications:clear-history'),
    getPrefs: () => ipcRenderer.invoke('notifications:get-prefs'),
    savePrefs: (prefs: any) => ipcRenderer.invoke('notifications:save-prefs', prefs),
    emit: (payload: any) => ipcRenderer.invoke('notifications:emit', payload),
    test: (kind: 'success' | 'warning' | 'error') => ipcRenderer.invoke('notifications:test', kind),
  },
  testNotification: (payload?: any) =>
    ipcRenderer.invoke('notification:test', typeof payload === 'string' ? { title: payload } : payload),
  sendNotification: (options: { title: string; body: string; critical?: boolean; type?: string }) =>
    ipcRenderer.invoke('notification:send', options),

  // Vanguard Vault (Moteur de Coffre Transactionnel Local)
  vault: {
    getStatus: () => ipcRenderer.invoke('vault:get-status'),
    getDefaultPath: () => ipcRenderer.invoke('vault:get-default-path'),
    getKnownVaults: () => ipcRenderer.invoke('vault:get-known-vaults'),
    selectFolder: (options?: { title?: string }) => ipcRenderer.invoke('vault:select-folder', options),
    selectImportFiles: () => ipcRenderer.invoke('vault:select-import-files'),
    selectExtractDest: (options: { defaultFilename: string }) => ipcRenderer.invoke('vault:select-extract-dest', options),
    create: (params: { vaultRoot: string; password: string; withRecoveryKey?: boolean }) => ipcRenderer.invoke('vault:create', params),
    open: (params: { vaultRoot: string; password?: string; recoveryKeyString?: string; forceBreakStaleLock?: boolean }) => ipcRenderer.invoke('vault:open', params),
    lock: () => ipcRenderer.invoke('vault:lock'),
    close: () => ipcRenderer.invoke('vault:close'),
    importFiles: (params: { sourcePaths: string[] }) => ipcRenderer.invoke('vault:import-files', params),
    extractFile: (params: { virtualPath: string; destDiskPath: string; overwrite?: boolean }) => ipcRenderer.invoke('vault:extract-file', params),
    previewFile: (params: { virtualPath: string }) => ipcRenderer.invoke('vault:preview-file', params),
    openFileTemp: (params: { virtualPath: string }) => ipcRenderer.invoke('vault:open-temp', params),
    deleteFile: (params: { virtualPath: string }) => ipcRenderer.invoke('vault:delete-file', params),
    cancelOperation: () => ipcRenderer.invoke('vault:cancel-operation'),
    changePassword: (params: { newPassword: string }) => ipcRenderer.invoke('vault:change-password', params),
    configureRecovery: (params: { action: 'add' | 'remove' }) => ipcRenderer.invoke('vault:configure-recovery', params),
    exportRecoveryKit: (params: { vaultId: string; recoveryKeyFormatted: string }) => ipcRenderer.invoke('vault:export-recovery-kit', params),
    setAutoLockDelay: (params: { minutes: number }) => ipcRenderer.invoke('vault:set-autolock-delay', params),
    selectExportDest: (options?: { title?: string; defaultPath?: string }) => ipcRenderer.invoke('vault:select-export-dest', options),
    selectArchiveSavePath: (options?: { defaultFilename?: string }) => ipcRenderer.invoke('vault:select-archive-save-path', options),
    selectArchiveFile: () => ipcRenderer.invoke('vault:select-archive-file'),
    importArchive: (params: { archivePath: string; targetVaultDir: string }) => ipcRenderer.invoke('vault:import-archive', params),
    exportVault: (params: { destPath: string; mode: 'backup_encrypted' | 'extract_all_plaintext' | 'archive_portable_vgv'; overwrite?: boolean }) => ipcRenderer.invoke('vault:export', params),
  },

  // Accès Employé Astral certifié (AAAA-0000 + Code rotatif 60s — débloque le canal Bêta)
  astralEmployee: {
    getStatus: () => ipcRenderer.invoke('astral:employee-status'),
    verify: (payload: { employeeId: string; code: string }) => ipcRenderer.invoke('astral:employee-verify', payload),
    verifyToken: () => ipcRenderer.invoke('astral:employee-verify-token'),
    logout: () => ipcRenderer.invoke('astral:employee-logout'),
  },

  // Hardened Event Listeners with Strict Whitelist
  on: (channel: string, fn: (...args: any[]) => void) => {
    if (!ALLOWED_EVENT_CHANNELS.has(channel)) {
      console.warn(`[Security Preload] Événement IPC non autorisé refusé : ${channel}`);
      return () => {};
    }
    const sub = (_: any, ...args: any[]) => fn(...args);
    ipcRenderer.on(channel, sub);
    return () => ipcRenderer.removeListener(channel, sub);
  },
  once: (channel: string, fn: (...args: any[]) => void) => {
    if (!ALLOWED_EVENT_CHANNELS.has(channel)) {
      console.warn(`[Security Preload] Événement IPC non autorisé refusé : ${channel}`);
      return;
    }
    ipcRenderer.once(channel, (_, ...args) => fn(...args));
  },
};

contextBridge.exposeInMainWorld('vanguard', api);
export type VanguardAPI = typeof api;
