/**
 * OpenVPN Guided Installer Module
 * 
 * Orchestration sécurisée de la préparation, vérification et installation
 * du paquet officiel OpenVPN Community x64 sans exécution silencieuse.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import cp from 'node:child_process';
import https from 'node:https';
import os from 'node:os';
import { logger } from './logger.ts';

export interface OfficialMsiPackageInfo {
  version: string;
  build: string;
  architecture: string;
  filename: string;
  downloadUrl: string;
  mirrorUrl: string;
  expectedSignerSubject: string;
  releaseNotesUrl: string;
  securityNotice: string;
}

export const OFFICIAL_OPENVPN_PACKAGE: OfficialMsiPackageInfo = {
  version: '2.6.23',
  build: 'I002',
  architecture: 'amd64',
  filename: 'OpenVPN-2.6.23-I002-amd64.msi',
  downloadUrl: 'https://build.openvpn.net/downloads/releases/OpenVPN-2.6.23-I002-amd64.msi',
  mirrorUrl: 'https://swupdate.openvpn.org/community/releases/OpenVPN-2.6.23-I002-amd64.msi',
  expectedSignerSubject: 'OpenVPN, Inc.',
  releaseNotesUrl: 'https://github.com/OpenVPN/openvpn/releases',
  securityNotice: 'Paquet officiel de maintenance OpenVPN 2.6. Intégrité et authenticité garanties par signature numérique Authenticode (OpenVPN, Inc.). L\'empreinte SHA-256 est calculée localement à des fins d\'audit (aucun fichier .sha256 séparé n\'est publié en amont). Les versions exactes des pilotes (wintun, ovpn-dco) et bibliothèques (OpenSSL) dépendent des composants packagés dans le MSI.',
};

export const OFFICIAL_WINTUN_PACKAGE = {
  version: '0.14.1',
  filename: 'wintun-0.14.1.zip',
  downloadUrl: 'https://www.wintun.net/builds/wintun-0.14.1.zip',
  expectedSignerSubjects: ['WireGuard LLC', 'OpenVPN, Inc.', 'OpenVPN Inc.'],
};

export interface ComponentDetectionResult {
  binaryInstalled: boolean;
  binaryPath: string | null;
  driverInstalled: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  portableEngineInstalled: boolean;
  engineLocation: 'bundled' | 'vanguard_local' | 'system' | 'none';
  userInAuthorizedGroup: boolean;
  authorizedGroupName: string;
  details: string[];
}

export interface EngineInstallProgress {
  percent: number;
  stage: 'preparing' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'error';
  message: string;
}

export interface AuthenticodeVerificationResult {
  valid: boolean;
  status: string;
  signerSubject: string | null;
  publisherMatched: boolean;
  reason?: string;
}

export interface MsiExecutionResult {
  success: boolean;
  exitCode: number;
  rebootRequired: boolean;
  cancelledByUser: boolean;
  message: string;
}

export interface VanguardTunnelRuntimeResult {
  ready: boolean;
  adapterName: string | null;
  serviceRunning: boolean;
  configDir: string;
  details: string;
}

export class OpenVpnInstaller {
  private customSignatureVerifier: ((filePath: string) => Promise<AuthenticodeVerificationResult>) | null = null;
  private customMsiExecutor: ((filePath: string) => Promise<MsiExecutionResult>) | null = null;
  private customDownloader: ((url: string, dest: string) => Promise<boolean>) | null = null;

  public setTestHooks(hooks: {
    signatureVerifier?: (filePath: string) => Promise<AuthenticodeVerificationResult>;
    msiExecutor?: (filePath: string) => Promise<MsiExecutionResult>;
    downloader?: (url: string, dest: string) => Promise<boolean>;
  } | null) {
    if (!hooks) {
      this.customSignatureVerifier = null;
      this.customMsiExecutor = null;
      this.customDownloader = null;
    } else {
      if (hooks.signatureVerifier) this.customSignatureVerifier = hooks.signatureVerifier;
      if (hooks.msiExecutor) this.customMsiExecutor = hooks.msiExecutor;
      if (hooks.downloader) this.customDownloader = hooks.downloader;
    }
  }

  private getUserDataRoot(): string {
    try {
      const electron = require('electron');
      const app = electron?.app || electron?.default?.app;
      if (app && typeof app.getPath === 'function') {
        return app.getPath('userData');
      }
    } catch {}
    return os.tmpdir();
  }

  /**
   * Répertoire interne réservé exclusivement au moteur VPN de Vanguard Core.
   */
  public getVanguardEngineDir(): string {
    return path.join(this.getUserDataRoot(), 'vpn-engine');
  }

  public getVanguardConfigDir(): string {
    const managed = this.findManagedVanguardBinary().binaryPath;
    if (managed) {
      return path.join(path.dirname(path.dirname(managed)), 'config');
    }
    return path.join(this.getVanguardEngineDir(), 'OpenVPN', 'config');
  }

  private listAdaptersFromBinary(openvpnExe: string): Array<{ name: string; guid: string; driver: string }> {
    try {
      const res = cp.spawnSync(openvpnExe, ['--show-adapters'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      });
      const out = res.stdout || '';
      const adapters: Array<{ name: string; guid: string; driver: string }> = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/'([^']+)'\s+(\{[^}]+\})\s+(\S+)/);
        if (m) {
          adapters.push({ name: m[1].trim(), guid: m[2].trim(), driver: m[3].trim().toLowerCase() });
        }
      }
      return adapters;
    } catch {
      return [];
    }
  }

  /**
   * Prépare de façon idempotente l'adaptateur Wintun dédié ("Vanguard Core Wintun")
   * et le service interactif isolé VanguardOpenVPNService (-instance interactive _Vanguard),
   * indispensable sous OpenVPN 2.6 Windows pour disposer des privilèges SYSTEM sur Wintun.
   */
  public async ensureVanguardTunnelRuntime(): Promise<VanguardTunnelRuntimeResult> {
    const configDir = this.getVanguardConfigDir();
    if (process.platform !== 'win32') {
      return { ready: false, adapterName: null, serviceRunning: false, configDir, details: 'Windows uniquement.' };
    }

    const managed = this.findManagedVanguardBinary();
    const openvpnExe = managed.binaryPath;
    if (!openvpnExe || !fs.existsSync(openvpnExe)) {
      return { ready: false, adapterName: null, serviceRunning: false, configDir, details: 'Binaire OpenVPN Vanguard absent.' };
    }

    const binDir = path.dirname(openvpnExe);
    const rootDir = path.dirname(binDir);
    const logDir = path.join(rootDir, 'log');
    try { fs.mkdirSync(configDir, { recursive: true }); } catch {}
    try { fs.mkdirSync(logDir, { recursive: true }); } catch {}

    // 1. S'assurer qu'un adaptateur Wintun dédié "Vanguard Core Wintun" existe et est activé
    const preferredName = 'Vanguard Core Wintun';
    let adapters = this.listAdaptersFromBinary(openvpnExe);
    let wintunAdapter =
      adapters.find((a) => a.driver === 'wintun' && a.name === preferredName) ||
      adapters.find((a) => a.driver === 'wintun') ||
      null;

    const tapctlExe = path.join(binDir, 'tapctl.exe');
    if (!wintunAdapter && fs.existsSync(tapctlExe)) {
      try {
        const createRes = cp.spawnSync(tapctlExe, ['create', '--hwid', 'wintun', '--name', preferredName], {
          cwd: binDir,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
        });
        if (createRes.status !== 0) {
          logger.warn('[VPN Runtime] tapctl create wintun code:', `${createRes.status} (${createRes.stderr || createRes.stdout || 'unknown'})`);
        }
      } catch (e: any) {
        logger.warn('[VPN Runtime] Erreur tapctl create wintun:', e?.message);
      }
      adapters = this.listAdaptersFromBinary(openvpnExe);
      wintunAdapter =
        adapters.find((a) => a.driver === 'wintun' && a.name === preferredName) ||
        adapters.find((a) => a.driver === 'wintun') ||
        null;
    }

    if (wintunAdapter) {
      const escapedAdapter = wintunAdapter.name.replace(/'/g, "''");
      try {
        cp.spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `$a = Get-NetAdapter -Name '${escapedAdapter}' -ErrorAction SilentlyContinue; if ($a -and $a.Status -eq 'Disabled') { Enable-NetAdapter -Name '${escapedAdapter}' -Confirm:$false -ErrorAction SilentlyContinue }`,
          ],
          { windowsHide: true, encoding: 'utf8', timeout: 5000 }
        );
      } catch {}
    }

    // 2. Enregistrer et démarrer le service interactif isolé VanguardOpenVPNService
    let serviceRunning = false;
    const servExe = path.join(binDir, 'openvpnserv.exe');
    if (fs.existsSync(servExe)) {
      const checkQuery = (): { installed: boolean; running: boolean } => {
        try {
          const r = cp.spawnSync('sc.exe', ['query', 'VanguardOpenVPNService'], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 2500,
          });
          const txt = (r.stdout || '').toUpperCase();
          return {
            installed: !txt.includes('1060') && !txt.includes('DOES NOT EXIST') && txt.includes('SERVICE_NAME'),
            running: txt.includes('STATE') && txt.includes('RUNNING'),
          };
        } catch {
          return { installed: false, running: false };
        }
      };

      let regSynced = false;
      try {
        const rq = cp.spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\OpenVPN_Vanguard', '/v', 'exe_path'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2000,
        });
        if (rq.status === 0 && (rq.stdout || '').toLowerCase().includes(openvpnExe.toLowerCase())) {
          regSynced = true;
        }
      } catch {}

      let status = checkQuery();
      if (!status.installed || !status.running || !regSynced) {
        const esc = (p: string) => p.replace(/'/g, "''");
        const setupPs = `
          $regPath = 'HKLM:\\SOFTWARE\\OpenVPN_Vanguard'
          if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }
          $adminSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
          $adminName = ($adminSid.Translate([System.Security.Principal.NTAccount]).Value -split '\\\\')[-1]
          Set-ItemProperty -Path $regPath -Name 'exe_path' -Value '${esc(openvpnExe)}' -Force
          Set-ItemProperty -Path $regPath -Name 'config_dir' -Value '${esc(configDir)}' -Force
          Set-ItemProperty -Path $regPath -Name 'config_ext' -Value 'ovpn' -Force
          Set-ItemProperty -Path $regPath -Name 'log_dir' -Value '${esc(logDir)}' -Force
          Set-ItemProperty -Path $regPath -Name 'ovpn_admin_group' -Value $adminName -Force
          $binVal = '"${esc(servExe)}" -instance interactive _Vanguard'
          $svc = Get-Service -Name 'VanguardOpenVPNService' -ErrorAction SilentlyContinue
          if (-not $svc) {
            sc.exe create VanguardOpenVPNService binPath= $binVal start= demand DisplayName= "Vanguard Core VPN Service" | Out-Null
          } else {
            sc.exe config VanguardOpenVPNService binPath= $binVal | Out-Null
          }
          $svc = Get-Service -Name 'VanguardOpenVPNService' -ErrorAction SilentlyContinue
          if ($svc -and $svc.Status -ne 'Running') {
            Start-Service -Name 'VanguardOpenVPNService' -ErrorAction SilentlyContinue
          }
        `;
        try {
          cp.spawnSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', setupPs],
            { windowsHide: true, encoding: 'utf8', timeout: 10000 }
          );
        } catch (e: any) {
          logger.warn('[VPN Runtime] Erreur configuration VanguardOpenVPNService:', e?.message);
        }

        // Attendre brièvement que le service passe à RUNNING
        for (let attempt = 0; attempt < 15; attempt++) {
          status = checkQuery();
          if (status.running) break;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      serviceRunning = status.running;
    }

    const ready = Boolean(wintunAdapter) && serviceRunning;
    const details = ready
      ? `Adaptateur '${wintunAdapter!.name}' (wintun) et VanguardOpenVPNService actifs.`
      : `Wintun: ${wintunAdapter ? wintunAdapter.name : 'absent'}, Service: ${serviceRunning ? 'actif' : 'arrêté'}.`;
    logger.info(`[VPN Runtime] ${details}`);
    return {
      ready,
      adapterName: wintunAdapter?.name || null,
      serviceRunning,
      configDir,
      details,
    };
  }

  private findFileRecursive(rootDir: string, targetName: string, maxDepth = 4): string | null {
    const targetLower = targetName.toLowerCase();
    const walk = (dir: string, depth: number): string | null => {
      if (depth > maxDepth || !fs.existsSync(dir)) return null;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
          return path.join(dir, entry.name);
        }
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const found = walk(path.join(dir, entry.name), depth + 1);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(rootDir, 0);
  }

  /**
   * Recherche le moteur VPN embarqué ou extrait dans les fichiers de Vanguard Core.
   */
  public findManagedVanguardBinary(): { binaryPath: string | null; location: 'bundled' | 'vanguard_local' | 'none' } {
    const resourcesPath = (process as any).resourcesPath;
    if (resourcesPath) {
      const bundled = path.join(resourcesPath, 'bin', 'openvpn', 'openvpn.exe');
      if (fs.existsSync(bundled)) {
        return { binaryPath: bundled, location: 'bundled' };
      }
    }

    const engineDir = this.getVanguardEngineDir();
    const fastCandidates = [
      path.join(engineDir, 'OpenVPN', 'bin', 'openvpn.exe'),
      path.join(engineDir, 'PFiles', 'OpenVPN', 'bin', 'openvpn.exe'),
      path.join(engineDir, 'Program Files', 'OpenVPN', 'bin', 'openvpn.exe'),
      path.join(engineDir, 'bin', 'openvpn.exe'),
      path.join(engineDir, 'openvpn.exe'),
    ];
    for (const candidate of fastCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          return { binaryPath: candidate, location: 'vanguard_local' };
        }
      } catch {}
    }

    const recursive = this.findFileRecursive(engineDir, 'openvpn.exe', 4);
    if (recursive) {
      return { binaryPath: recursive, location: 'vanguard_local' };
    }
    return { binaryPath: null, location: 'none' };
  }

  public isManagedVanguardBinary(binaryPath: string | null): boolean {
    if (!binaryPath) return false;
    const norm = path.resolve(binaryPath).toLowerCase();
    const engineDir = path.resolve(this.getVanguardEngineDir()).toLowerCase();
    const resourcesPath = (process as any).resourcesPath
      ? path.resolve((process as any).resourcesPath).toLowerCase()
      : '';
    return norm.startsWith(engineDir) || (Boolean(resourcesPath) && norm.startsWith(resourcesPath));
  }

  /**
   * Détection exhaustive des composants nécessaires à Vanguard
   */
  public async detectComponents(): Promise<ComponentDetectionResult> {
    const details: string[] = [];

    // 1. Priorité au moteur embarqué / interne à Vanguard Core, puis système
    let binaryPath: string | null = null;
    let engineLocation: 'bundled' | 'vanguard_local' | 'system' | 'none' = 'none';
    const managed = this.findManagedVanguardBinary();
    if (managed.binaryPath) {
      binaryPath = managed.binaryPath;
      engineLocation = managed.location;
    } else {
      const candidates = [
        'C:\\Program Files\\OpenVPN\\bin\\openvpn.exe',
        'C:\\Program Files (x86)\\OpenVPN\\bin\\openvpn.exe',
        'C:\\OpenVPN\\bin\\openvpn.exe',
      ];

      for (const p of candidates) {
        try {
          if (fs.existsSync(p)) {
            binaryPath = p;
            engineLocation = 'system';
            break;
          }
        } catch {}
      }
    }

    const binaryInstalled = Boolean(binaryPath);
    const portableEngineInstalled = engineLocation === 'bundled' || engineLocation === 'vanguard_local';
    details.push(binaryInstalled ? `Moteur VPN : Prêt (${binaryPath})` : 'Moteur VPN : Non installé');

    // 2. Détection du pilote Wintun
    let driverInstalled = false;
    if (binaryPath) {
      const binDir = path.dirname(binaryPath);
      driverInstalled =
        fs.existsSync(path.join(binDir, 'wintun.dll')) ||
        fs.existsSync(path.join(path.dirname(binDir), 'lib', 'wintun.dll')) ||
        Boolean(portableEngineInstalled && this.findFileRecursive(this.getVanguardEngineDir(), 'wintun.dll', 4)) ||
        fs.existsSync('C:\\Windows\\System32\\wintun.dll') ||
        fs.existsSync('C:\\Windows\\System32\\drivers\\wintun.sys');
    }
    details.push(driverInstalled ? 'Pilote réseau : Détecté' : 'Pilote réseau : Non trouvé');

    // 3. Détection du Service Interactif
    let serviceInstalled = false;
    let serviceRunning = false;
    if (process.platform === 'win32') {
      try {
        const scRes = cp.spawnSync('sc.exe', ['query', 'OpenVPNServiceInteractive'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2500,
        });
        if (scRes.stdout) {
          const out = scRes.stdout.toUpperCase();
          serviceInstalled = !out.includes('1060') && !out.includes('DOES NOT EXIST');
          serviceRunning = out.includes('STATE') && out.includes('RUNNING');
        }
      } catch {}
    }
    details.push(
      serviceInstalled
        ? `Service interactif : ${serviceRunning ? 'Actif (RUNNING)' : 'Installé mais arrêté'}`
        : 'Service interactif : Absent'
    );

    // 4. Détection du groupe administrateur OpenVPN et appartenance utilisateur
    let authorizedGroupName = 'OpenVPN Administrators';
    let userInAuthorizedGroup = false;

    if (process.platform === 'win32') {
      try {
        const regRes = cp.spawnSync(
          'reg.exe',
          ['query', 'HKLM\\Software\\OpenVPN', '/v', 'ovpn_admin_group'],
          { encoding: 'utf8', windowsHide: true, timeout: 2000 }
        );
        if (regRes.stdout) {
          const m = regRes.stdout.match(/ovpn_admin_group\s+REG_SZ\s+(.+)/i);
          if (m) authorizedGroupName = m[1].trim();
        }

        const whoamiRes = cp.spawnSync('whoami.exe', ['/groups', '/fo', 'csv'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2000,
        });
        if (whoamiRes.stdout) {
          const groups = whoamiRes.stdout;
          // S-1-5-32-544 (Administrateurs) ou nom du groupe configuré
          userInAuthorizedGroup =
            groups.includes('S-1-5-32-544') ||
            groups.toLowerCase().includes(authorizedGroupName.toLowerCase());
        }
      } catch {}
    }
    details.push(
      userInAuthorizedGroup
        ? `Droits d'accès : Compte autorisé (Administrateur ou membre de ${authorizedGroupName})`
        : `Droits d'accès : Compte non membre de ${authorizedGroupName}`
    );

    return {
      binaryInstalled,
      binaryPath,
      driverInstalled,
      serviceInstalled,
      serviceRunning,
      portableEngineInstalled,
      engineLocation,
      userInAuthorizedGroup,
      authorizedGroupName,
      details,
    };
  }

  /**
   * Calcule le hachage SHA-256 d'un fichier local
   */
  public async computeSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(filePath)) {
        return reject(new Error(`Fichier introuvable pour hachage : ${filePath}`));
      }
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (d) => hash.update(d));
      stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
      stream.on('error', reject);
    });
  }

  /**
   * Vérifie la signature Authenticode Windows d'un fichier MSI ou pilote téléchargé
   */
  public async verifyAuthenticodeSignature(
    filePath: string,
    allowedSubjects: string[] = [OFFICIAL_OPENVPN_PACKAGE.expectedSignerSubject, 'OpenVPN Inc.']
  ): Promise<AuthenticodeVerificationResult> {
    if (this.customSignatureVerifier) {
      return await this.customSignatureVerifier(filePath);
    }

    if (process.platform !== 'win32') {
      return {
        valid: false,
        status: 'UnsupportedPlatform',
        signerSubject: null,
        publisherMatched: false,
        reason: 'La vérification Authenticode requiert un système Windows.',
      };
    }

    const escaped = filePath.replace(/'/g, "''");
    const script = `
      $sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'
      [PSCustomObject]@{
        Status = $sig.Status.ToString()
        Subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { $null }
      } | ConvertTo-Json -Compress
    `;

    return new Promise((resolve) => {
      const child = cp.spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          try { child.kill(); } catch {}
          resolve({
            valid: false,
            status: 'Timeout',
            signerSubject: null,
            publisherMatched: false,
            reason: 'Délai dépassé lors de la vérification Authenticode PowerShell.',
          });
        }
      }, 20000);

      child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });

      child.on('error', (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({
          valid: false,
          status: 'ExecutionError',
          signerSubject: null,
          publisherMatched: false,
          reason: `Impossible d'exécuter PowerShell : ${err.message}`,
        });
      });

      child.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (code !== 0 || !stdout.trim()) {
          return resolve({
            valid: false,
            status: 'ExecutionError',
            signerSubject: null,
            publisherMatched: false,
            reason: stderr.trim() || 'Impossible d\'exécuter la vérification de signature Authenticode PowerShell.',
          });
        }

        try {
          const data = JSON.parse(stdout.trim());
          const isValid = data.Status === 'Valid';
          const subject = String(data.Subject || '');
          const publisherMatched = allowedSubjects.some((expected) => subject.includes(expected));

          if (!isValid) {
            return resolve({
              valid: false,
              status: data.Status,
              signerSubject: subject || null,
              publisherMatched: false,
              reason: `La signature Authenticode du fichier n'est pas valide (Statut : ${data.Status}).`,
            });
          }

          if (!publisherMatched) {
            return resolve({
              valid: false,
              status: data.Status,
              signerSubject: subject || null,
              publisherMatched: false,
              reason: `L'éditeur du certificat (${subject}) ne correspond pas à l'éditeur officiel attendu (${allowedSubjects[0]}).`,
            });
          }

          resolve({
            valid: true,
            status: 'Valid',
            signerSubject: subject,
            publisherMatched: true,
          });
        } catch (parseErr: any) {
          resolve({
            valid: false,
            status: 'ParseError',
            signerSubject: null,
            publisherMatched: false,
            reason: `Erreur d'analyse de la réponse Authenticode : ${parseErr.message}`,
          });
        }
      });
    });
  }

  /**
   * Télécharge le paquet MSI officiel vers un dossier temporaire isolé
   */
  public async downloadPackage(
    url: string = OFFICIAL_OPENVPN_PACKAGE.downloadUrl,
    destinationPath?: string
  ): Promise<{ success: boolean; filePath?: string; error?: string }> {
    if (this.customDownloader) {
      const dest = destinationPath || path.join(os.tmpdir(), OFFICIAL_OPENVPN_PACKAGE.filename);
      const ok = await this.customDownloader(url, dest);
      return ok ? { success: true, filePath: dest } : { success: false, error: 'Échec téléchargement bouchonné' };
    }

    const dest = destinationPath || path.join(os.tmpdir(), `vanguard_openvpn_${Date.now()}_amd64.msi`);

    return new Promise((resolve) => {
      const file = fs.createWriteStream(dest);

      const request = https.get(url, { timeout: 30000 }, (response) => {
        // Suivre les redirections 301 / 302
        if (response.statusCode === 301 || response.statusCode === 302) {
          const redirectUrl = response.headers.location;
          if (redirectUrl) {
            file.close();
            try { fs.unlinkSync(dest); } catch {}
            return resolve(this.downloadPackage(redirectUrl, dest));
          }
        }

        if (response.statusCode !== 200) {
          file.close();
          try { fs.unlinkSync(dest); } catch {}
          return resolve({
            success: false,
            error: `Le serveur a répondu avec le code HTTP ${response.statusCode}`,
          });
        }

        response.pipe(file);

        file.on('finish', () => {
          file.close(() => resolve({ success: true, filePath: dest }));
        });
      });

      request.on('error', (err) => {
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        resolve({ success: false, error: `Erreur réseau pendant le téléchargement : ${err.message}` });
      });

      request.on('timeout', () => {
        request.destroy();
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        resolve({ success: false, error: 'Délai d\'attente de téléchargement dépassé (30s).' });
      });
    });
  }

  /**
   * Retourne le chemin officiel et maîtrisé du fichier d'installation
   * situé dans le répertoire contrôlé de Vanguard sous userData.
   */
  public getControlledInstallerPath(): string {
    return path.join(this.getUserDataRoot(), 'vanguard_installers', OFFICIAL_OPENVPN_PACKAGE.filename);
  }

  /**
   * Télécharge le package officiel en remontant la progression réelle en pourcentage.
   */
  private downloadWithProgress(
    url: string,
    dest: string,
    onPercent?: (ratio: number) => void,
    redirectsLeft = 5
  ): Promise<{ success: boolean; filePath?: string; error?: string }> {
    const dir = path.dirname(dest);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    return new Promise((resolve) => {
      const file = fs.createWriteStream(dest);
      const request = https.get(url, { timeout: 60000 }, (response) => {
        if ((response.statusCode === 301 || response.statusCode === 302) && response.headers.location && redirectsLeft > 0) {
          file.close();
          try { fs.unlinkSync(dest); } catch {}
          return resolve(this.downloadWithProgress(response.headers.location, dest, onPercent, redirectsLeft - 1));
        }

        if (response.statusCode !== 200) {
          file.close();
          try { fs.unlinkSync(dest); } catch {}
          return resolve({ success: false, error: `Serveur indisponible (HTTP ${response.statusCode}).` });
        }

        const total = Number(response.headers['content-length'] || 0);
        let received = 0;

        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (onPercent && total > 0) {
            onPercent(Math.min(1, received / total));
          }
        });

        response.pipe(file);

        file.on('finish', () => {
          file.close(() => {
            if (onPercent) onPercent(1);
            resolve({ success: true, filePath: dest });
          });
        });
      });

      request.on('error', (err) => {
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        resolve({ success: false, error: `Erreur réseau : ${err.message}` });
      });

      request.on('timeout', () => {
        request.destroy();
        file.close();
        try { fs.unlinkSync(dest); } catch {}
        resolve({ success: false, error: 'Délai de téléchargement dépassé.' });
      });
    });
  }

  /**
   * Installe le moteur VPN exclusivement dans les fichiers de Vanguard Core (sans application externe).
   */
  public async installPortableEngine(
    onProgress?: (p: EngineInstallProgress) => void
  ): Promise<{ success: boolean; message: string; binaryPath?: string }> {
    const report = (percent: number, stage: EngineInstallProgress['stage'], message: string) => {
      try {
        onProgress?.({ percent, stage, message });
      } catch {}
    };

    const existing = await this.detectComponents();
    if (existing.portableEngineInstalled && existing.binaryInstalled && existing.driverInstalled) {
      report(100, 'ready', 'Le moteur VPN est déjà prêt.');
      return { success: true, message: 'Moteur VPN prêt.', binaryPath: existing.binaryPath || undefined };
    }

    if (process.platform !== 'win32') {
      const msg = 'Installation du moteur VPN disponible uniquement sous Windows.';
      report(0, 'error', msg);
      return { success: false, message: msg };
    }

    const controlledPath = this.getControlledInstallerPath();
    const engineDir = this.getVanguardEngineDir();

    try {
      report(5, 'preparing', 'Préparation de l’installation dans Vanguard...');

      // Toujours repartir d'un fichier sain si un ancien téléchargement partiel existe
      if (fs.existsSync(controlledPath)) {
        try {
          if (fs.statSync(controlledPath).size < 1000000) {
            fs.unlinkSync(controlledPath);
          }
        } catch {}
      }

      if (!fs.existsSync(controlledPath)) {
        report(10, 'downloading', 'Téléchargement du moteur VPN...');
        let dl = await this.downloadWithProgress(OFFICIAL_OPENVPN_PACKAGE.downloadUrl, controlledPath, (ratio) => {
          report(10 + Math.round(ratio * 42), 'downloading', 'Téléchargement du moteur VPN...');
        });
        if (!dl.success && OFFICIAL_OPENVPN_PACKAGE.mirrorUrl) {
          dl = await this.downloadWithProgress(OFFICIAL_OPENVPN_PACKAGE.mirrorUrl, controlledPath, (ratio) => {
            report(10 + Math.round(ratio * 42), 'downloading', 'Téléchargement du moteur VPN (miroir)...');
          });
        }
        if (!dl.success) {
          const msg = dl.error || 'Téléchargement impossible.';
          report(0, 'error', msg);
          return { success: false, message: msg };
        }
      }

      report(56, 'verifying', 'Vérification de l’intégrité du moteur...');
      const sigCheck = await this.verifyAuthenticodeSignature(controlledPath);
      if (!sigCheck.valid || !sigCheck.publisherMatched) {
        try { fs.unlinkSync(controlledPath); } catch {}
        const msg = sigCheck.reason || 'La vérification de sécurité du fichier a échoué.';
        report(0, 'error', msg);
        return { success: false, message: msg };
      }

      report(65, 'extracting', 'Installation dans les fichiers de Vanguard...');
      fs.mkdirSync(engineDir, { recursive: true });

      const extractResult = await new Promise<{ code: number; err?: string }>((resolve) => {
        const args = ['/a', controlledPath, '/qn', `TARGETDIR=${engineDir}`];
        const proc = cp.spawn('msiexec.exe', args, {
          windowsHide: true,
          stdio: 'ignore',
        });
        proc.on('error', (err) => resolve({ code: -1, err: err.message }));
        proc.on('close', (code) => resolve({ code: code ?? -1 }));
      });

      try {
        fs.unlinkSync(controlledPath);
      } catch {}

      if (extractResult.code !== 0) {
        const msg = extractResult.err
          ? `Impossible d'installer le moteur : ${extractResult.err}`
          : `Installation interrompue (code ${extractResult.code}).`;
        report(0, 'error', msg);
        return { success: false, message: msg };
      }

      report(88, 'extracting', 'Préparation du pilote réseau Wintun...');
      const openvpnExe = this.findFileRecursive(engineDir, 'openvpn.exe', 4);
      if (!openvpnExe) {
        const msg = 'Exécutable OpenVPN introuvable après extraction.';
        report(0, 'error', msg);
        return { success: false, message: msg };
      }

      const binDir = path.dirname(openvpnExe);
      const expectedWintun = path.join(binDir, 'wintun.dll');
      if (!fs.existsSync(expectedWintun)) {
        const extractedWintun = this.findFileRecursive(engineDir, 'wintun.dll', 4);
        if (extractedWintun) {
          try {
            fs.copyFileSync(extractedWintun, expectedWintun);
          } catch {}
        }
      }

      if (!fs.existsSync(expectedWintun)) {
        report(92, 'downloading', 'Téléchargement du pilote Wintun officiel...');
        const wintunRes = await this.installWintunIntoBinDir(binDir);
        if (!wintunRes.success) {
          const msg = wintunRes.error || 'Impossible de préparer le pilote réseau Wintun.';
          report(0, 'error', msg);
          return { success: false, message: msg };
        }
      }

      const verified = await this.detectComponents();
      if (!verified.binaryInstalled || !verified.driverInstalled) {
        const msg = !verified.binaryInstalled
          ? 'Le binaire VPN principal est manquant après installation.'
          : 'Le pilote Wintun n’a pas pu être installé dans le dossier Vanguard.';
        report(0, 'error', msg);
        return { success: false, message: msg };
      }

      report(96, 'extracting', 'Enregistrement du service et de l’adaptateur réseau Vanguard...');
      await this.ensureVanguardTunnelRuntime();

      report(100, 'ready', 'Moteur VPN installé dans Vanguard.');
      return {
        success: true,
        message: 'Moteur VPN installé et prêt.',
        binaryPath: verified.binaryPath || undefined,
      };
    } catch (err: any) {
      const msg = err?.message || 'Erreur inattendue lors de l’installation.';
      report(0, 'error', msg);
      return { success: false, message: msg };
    }
  }

  /**
   * Télécharge, vérifie (Authenticode WireGuard LLC) et extrait wintun.dll amd64
   * directement dans le dossier binaire VPN de Vanguard.
   */
  public async installWintunIntoBinDir(binDir: string): Promise<{ success: boolean; error?: string }> {
    const zipPath = path.join(os.tmpdir(), `vanguard-wintun-${Date.now()}.zip`);
    const extractDir = path.join(os.tmpdir(), `vanguard-wintun-extract-${Date.now()}`);
    try {
      const dl = await this.downloadWithProgress(OFFICIAL_WINTUN_PACKAGE.downloadUrl, zipPath);
      if (!dl.success) {
        return { success: false, error: dl.error || 'Échec du téléchargement du pilote Wintun.' };
      }

      fs.mkdirSync(extractDir, { recursive: true });
      const escapedZip = zipPath.replace(/'/g, "''");
      const escapedExtract = extractDir.replace(/'/g, "''");
      const expandRes = await new Promise<{ code: number; stderr: string }>((resolve) => {
        const ps = cp.spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedExtract}' -Force`,
          ],
          { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
        );
        let stderr = '';
        ps.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
        ps.on('error', (e) => resolve({ code: -1, stderr: e.message }));
        ps.on('close', (code) => resolve({ code: code ?? -1, stderr }));
      });

      if (expandRes.code !== 0) {
        return {
          success: false,
          error: expandRes.stderr.trim() || 'Impossible de décompresser l’archive Wintun.',
        };
      }

      const amd64Dll = path.join(extractDir, 'wintun', 'bin', 'amd64', 'wintun.dll');
      const dllSource = fs.existsSync(amd64Dll)
        ? amd64Dll
        : this.findFileRecursive(extractDir, 'wintun.dll', 4);

      if (!dllSource || !fs.existsSync(dllSource)) {
        return { success: false, error: 'Fichier wintun.dll introuvable dans l’archive officielle.' };
      }

      const sigCheck = await this.verifyAuthenticodeSignature(
        dllSource,
        OFFICIAL_WINTUN_PACKAGE.expectedSignerSubjects
      );
      if (!sigCheck.valid || !sigCheck.publisherMatched) {
        return {
          success: false,
          error: sigCheck.reason || 'La signature numérique du pilote Wintun est invalide.',
        };
      }

      fs.mkdirSync(binDir, { recursive: true });
      fs.copyFileSync(dllSource, path.join(binDir, 'wintun.dll'));
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erreur inattendue lors de la préparation Wintun.' };
    } finally {
      try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
      try { if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
    }
  }

  /**
   * Exécute l'installateur MSI avec msiexec.exe de manière contrôlée (/norestart /qb).
   * Vérifie au préalable l'intégrité Authenticode de l'exécutable pour interdire toute exécution
   * de binaire non signé ou falsifié.
   */
  public async executeInstaller(msiPath?: string): Promise<MsiExecutionResult> {
    const targetPath = msiPath || this.getControlledInstallerPath();

    if (this.customMsiExecutor) {
      return await this.customMsiExecutor(targetPath);
    }

    if (process.platform !== 'win32') {
      return {
        success: false,
        exitCode: -1,
        rebootRequired: false,
        cancelledByUser: false,
        message: 'msiexec est uniquement disponible sous Windows.',
      };
    }

    if (!fs.existsSync(targetPath)) {
      return {
        success: false,
        exitCode: -1,
        rebootRequired: false,
        cancelledByUser: false,
        message: `Fichier d'installation introuvable : ${targetPath}`,
      };
    }

    // Contrôle Authenticode obligatoire avant tout lancement
    const sigCheck = await this.verifyAuthenticodeSignature(targetPath);
    if (!sigCheck.valid || !sigCheck.publisherMatched) {
      return {
        success: false,
        exitCode: -1,
        rebootRequired: false,
        cancelledByUser: false,
        message: `Exécution refusée : signature Authenticode non valide ou éditeur non reconnu (${sigCheck.signerSubject || 'inconnu'}).`,
      };
    }

    return new Promise((resolve) => {
      // /i install, /qb interface basique avec barre de progression, /norestart empêche tout reboot sauvage
      const args = ['/i', targetPath, '/qb', '/norestart'];

      const proc = cp.spawn('msiexec.exe', args, {
        windowsHide: false, // Afficher l'interface de progression MSI à l'utilisateur
        stdio: 'ignore',
      });

      proc.on('error', (err) => {
        resolve({
          success: false,
          exitCode: -1,
          rebootRequired: false,
          cancelledByUser: false,
          message: `Impossible de lancer msiexec.exe : ${err.message}`,
        });
      });

      proc.on('close', (code) => {
        const exitCode = code ?? -1;

        if (exitCode === 0) {
          resolve({
            success: true,
            exitCode: 0,
            rebootRequired: false,
            cancelledByUser: false,
            message: 'Installation terminée avec succès.',
          });
        } else if (exitCode === 3010) {
          resolve({
            success: true,
            exitCode: 3010,
            rebootRequired: true,
            cancelledByUser: false,
            message: 'Installation terminée avec succès. Un redémarrage du système est nécessaire pour charger le pilote réseau.',
          });
        } else if (exitCode === 1602) {
          resolve({
            success: false,
            exitCode: 1602,
            rebootRequired: false,
            cancelledByUser: true,
            message: 'Installation annulée par l\'utilisateur (refus de l\'élévation UAC ou fermeture).',
          });
        } else {
          resolve({
            success: false,
            exitCode,
            rebootRequired: false,
            cancelledByUser: false,
            message: `L'installateur MSI s'est terminé avec le code d'erreur ${exitCode}.`,
          });
        }
      });
    });
  }
}

export const openVpnInstaller = new OpenVpnInstaller();

