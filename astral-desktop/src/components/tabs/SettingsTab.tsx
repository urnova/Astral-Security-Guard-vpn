import { useState, useEffect } from 'react';
import { playNotificationTone } from '../../shared/notificationSound';
import {
  formatEmployeeIdInput,
  formatTotpCodeInput,
  isValidEmployeeIdFormat,
} from '../../shared/astralEmployeeFormat';
import {
  User, Palette, Sliders, Shield,
  Bell, RefreshCw, Info, Check, CheckCircle2,
  AlertTriangle, X, Save, Activity, Volume2, Zap, FlaskConical, Sparkles,
  Lock, KeyRound, LogOut, ShieldCheck, ExternalLink
} from 'lucide-react';

const api = (window as any).vanguard;

export interface SettingsTabProps {
  dndEnabled?:           boolean;
  onDndChange?:          (val: boolean) => void;
  onProfileSaved?:       () => void;
  onRelaunchOnboarding?: () => void;
  currentTheme?:         string;
  onThemeChange?:        (theme: string) => void;
  onOpenSupport?:        () => void;
}

type Section =
  | 'appearance'
  | 'general'
  | 'notifications'
  | 'updates'
  | 'diagnostic'
  | 'aibrief'
  | 'profile'
  | 'about';

const SECTIONS: { id: Section; label: string; icon: any }[] = [
  { id: 'appearance',    label: 'Apparence',        icon: Palette },
  { id: 'general',       label: 'Général & Système',icon: Sliders },
  { id: 'aibrief',       label: 'Brief IA & Synthèse', icon: Sparkles },
  { id: 'notifications', label: 'Notifications',    icon: Bell },
  { id: 'updates',       label: 'Mises à jour',     icon: RefreshCw },
  { id: 'diagnostic',    label: 'Diagnostic',       icon: Activity },
  { id: 'profile',       label: 'Profil',          icon: User },
  { id: 'about',         label: 'À propos',         icon: Info },
];

const THEMES = [
  {
    id: 'vanguard-dark',
    name: 'Graphite',
    desc: 'Neutre sobre — Recommandé',
    bg: '#131518',
    a1: '#8eaee8',
    a2: '#577bc0',
  },
  {
    id: 'cyber-cyan',
    name: 'Ardoise',
    desc: 'Nuances bleu minéral',
    bg: '#111619',
    a1: '#90b5ce',
    a2: '#507e9d',
  },
  {
    id: 'midnight-purple',
    name: 'Prune',
    desc: 'Ambiance feutrée indigo',
    bg: '#131218',
    a1: '#b4a9d6',
    a2: '#8172aa',
  },
  {
    id: 'stealth-oled',
    name: 'Noir OLED',
    desc: 'Noir absolu haute économie',
    bg: '#080909',
    a1: '#9bbdaa',
    a2: '#557e69',
  },
];

export default function SettingsTab({
  dndEnabled = false,
  onDndChange,
  onProfileSaved,
  onRelaunchOnboarding,
  currentTheme = 'vanguard-dark',
  onThemeChange,
  onOpenSupport,
}: SettingsTabProps) {
  const [activeSection, setActiveSection] = useState<Section>('appearance');
  const [aiConsent, setAiConsent] = useState<'granted' | 'declined' | 'unprompted'>('unprompted');
  const [aiConsentInfo, setAiConsentInfo] = useState<any>(null);

  // Profile
  const [firstName, setFirstName]         = useState('');
  const [lastName, setLastName]           = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaved, setProfileSaved]   = useState(false);

  // General & System
  const [autostart, setAutostart]               = useState(true);
  const [minimizeToTray, setMinimizeToTray]     = useState(true);
  const [reduceAnimations, setReduceAnimations] = useState(false);

  // Notifications
  const [notifEnabled, setNotifEnabled] = useState(true);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundVolume, setSoundVolume]   = useState(70);
  const [categories, setCategories]     = useState<Record<string, boolean>>({
    security: true,
    scanner: true,
    maintenance: true,
    network: true,
    vpn: true,
    vault: true,
    updater: true,
    system: true,
  });

  // Updates & Astral Employee Beta access
  const [autoUpdate, setAutoUpdate]         = useState(true);
  const [betaChannel, setBetaChannel]       = useState(false);
  const [employeeSession, setEmployeeSession] = useState<any>(null);
  const [betaAuthOpen, setBetaAuthOpen]     = useState(false);
  const [empIdInput, setEmpIdInput]         = useState('');
  const [empCodeInput, setEmpCodeInput]     = useState('');
  const [empVerifying, setEmpVerifying]     = useState(false);
  const [empError, setEmpError]             = useState('');
  const [checkingToken, setCheckingToken]   = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateStatus, setUpdateStatus]     = useState('');
  const [currentVersion, setCurrentVersion] = useState('');
  const [updateInfo, setUpdateInfo]         = useState<{ version?: string; hasUpdate?: boolean } | null>(null);
  const [updaterStatus, setUpdaterStatus]   = useState<string>('idle');
  const [updaterProgress, setUpdaterProgress] = useState<number>(0);
  const [fallbackUrl, setFallbackUrl]       = useState<string>('');

  const [notifHistory, setNotifHistory] = useState<any[]>([]);
  const [testingNotif, setTestingNotif] = useState(false);
  const [notifTestResult, setNotifTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const loadNotifHistory = () => {
    api?.notifications?.getHistory?.().then((h: any) => setNotifHistory(Array.isArray(h) ? h : [])).catch(() => {});
  };

  const REASONS: Record<string, string> = {
    notifications_disabled: 'Les notifications sont désactivées : l\'événement est dans l\'historique, sans fenêtre ni son.',
    category_disabled: 'La catégorie « Système et jeux » est désactivée : l\'événement est dans l\'historique, sans fenêtre ni son.',
    do_not_disturb: 'Le mode Ne pas déranger est actif : l\'événement est dans l\'historique, sans fenêtre ni son.',
  };
  const runNotificationTest = async (kind: 'success' | 'warning' | 'error') => {
    setTestingNotif(true);
    setNotifTestResult(null);
    try {
      const res = await api?.notifications?.test?.(kind);
      if (res?.delivered) {
        setNotifTestResult({ ok: true, text: soundEnabled && soundVolume > 0 ? 'Notification envoyée près de la zone de notification, avec son.' : 'Notification envoyée près de la zone de notification (sans son : sons désactivés ou volume à 0).' });
      } else {
        setNotifTestResult({ ok: false, text: REASONS[res?.reason] || 'La notification n\'a pas pu être envoyée.' });
      }
      loadNotifHistory();
    } catch (err: any) {
      setNotifTestResult({ ok: false, text: `Erreur : ${err?.message || 'envoi impossible'}` });
    } finally {
      setTestingNotif(false);
    }
  };

  // Admin status
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [adminPersistent, setAdminPersistent] = useState<boolean>(false);

  // Diagnostic
  const [diagResults, setDiagResults] = useState<{ name: string; status: string; ok: boolean }[]>([]);
  const [runningDiag, setRunningDiag] = useState(false);

  // Support Eva & Télémétrie opt-in
  const [telemetryConsent, setTelemetryConsent] = useState(false);
  const [telemetryStatus, setTelemetryStatus]   = useState('');
  const [supportMsgs, setSupportMsgs]           = useState<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const [supportInput, setSupportInput]         = useState('');
  const [supportSending, setSupportSending]     = useState(false);
  const [bugTitle, setBugTitle]                 = useState('');
  const [bugMessage, setBugMessage]             = useState('');
  const [bugIncludeDiag, setBugIncludeDiag]     = useState(true);
  const [bugSending, setBugSending]             = useState(false);
  const [bugFeedback, setBugFeedback]           = useState<{ ok: boolean; msg: string } | null>(null);

  // Error / notice
  const [notice, setNotice] = useState('');
  const [error, setError]   = useState('');

  useEffect(() => {
    if (activeSection !== 'notifications') return;
    loadNotifHistory();
    const off = api?.on?.('notifications:updated', () => loadNotifHistory());
    return () => { off?.(); };
  }, [activeSection]);

  const showToast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(''), 3500);
  };

  useEffect(() => {
    if (!api) return;

    // Load user profile
    api.getProfile?.().then((p: any) => {
      if (p) {
        if (p.firstName) setFirstName(p.firstName);
        if (p.lastName) setLastName(p.lastName);
        if (typeof p.soundEnabled === 'boolean') setSoundEnabled(p.soundEnabled);
        if (typeof p.notificationsEnabled === 'boolean') setNotifEnabled(p.notificationsEnabled);
        if (typeof p.reduceAnimations === 'boolean') {
          setReduceAnimations(p.reduceAnimations);
          document.documentElement.classList.toggle('reduce-motion', p.reduceAnimations);
        }
        if (typeof p.openAtLogin === 'boolean') setAutostart(p.openAtLogin);
        if (typeof p.minimizeToTray === 'boolean') setMinimizeToTray(p.minimizeToTray);
        if (typeof p.telemetryConsent === 'boolean') setTelemetryConsent(p.telemetryConsent);
      }
    }).catch(() => {});

    // Load autostart & minimizeToTray from main settings handler
    api.getSettings?.().then((res: any) => {
      if (res) {
        if (typeof res.openAtLogin === 'boolean') setAutostart(res.openAtLogin);
        if (typeof res.minimizeToTray === 'boolean') setMinimizeToTray(res.minimizeToTray);
      }
    }).catch(() => {});

    // Load AI Brief consent status
    api.getAiConsent?.().then((res: any) => {
      if (res?.consent) setAiConsent(res.consent);
      if (res) setAiConsentInfo(res);
    }).catch(() => {});

    // Load preview channel state & Astral employee session
    api.getPreviewChannel?.().then((res: any) => {
      if (typeof res?.previewChannel === 'boolean') setBetaChannel(res.previewChannel);
    }).catch(() => {});

    api.astralEmployee?.getStatus?.().then((st: any) => {
      if (st?.verified && st?.session) {
        setEmployeeSession(st.session);
      } else {
        setEmployeeSession(null);
      }
    }).catch(() => {});

    const unEmployee = api.on?.('astral:employee-session-changed', (payload: any) => {
      if (payload?.verified && payload?.session) {
        setEmployeeSession(payload.session);
        setBetaAuthOpen(false);
      } else {
        setEmployeeSession(null);
        setBetaChannel(false);
      }
    });

    // Load auto-update setting
    api.getAutoUpdate?.().then((res: any) => {
      if (typeof res?.autoUpdateEnabled === 'boolean') setAutoUpdate(res.autoUpdateEnabled);
    }).catch(() => {});

    // Load updater version info & subscribe live
    api.getUpdaterState?.().then((state: any) => {
      if (state?.currentVersion) setCurrentVersion(state.currentVersion);
      if (state?.status) setUpdaterStatus(state.status);
      if (typeof state?.progressPercent === 'number') setUpdaterProgress(state.progressPercent);
      if (state?.fallbackUrl) setFallbackUrl(state.fallbackUrl);
      if ((state?.status === 'available' || state?.status === 'downloaded' || state?.status === 'downloading') && state?.updateInfo?.version) {
        setUpdateInfo({ version: state.updateInfo.version, hasUpdate: true });
      }
    }).catch(() => {});

    const unUpdater = api.on?.('updater:state-changed', (state: any) => {
      if (!state) return;
      if (state.status) setUpdaterStatus(state.status);
      if (typeof state.progressPercent === 'number') setUpdaterProgress(state.progressPercent);
      if (state.fallbackUrl) setFallbackUrl(state.fallbackUrl);
      if (state.updateInfo?.version && (state.status === 'available' || state.status === 'downloaded' || state.status === 'downloading')) {
        setUpdateInfo({ version: state.updateInfo.version, hasUpdate: true });
        if (state.status === 'downloaded') {
          setUpdateStatus(`✓ Mise à jour v${state.updateInfo.version} prête à être installée`);
        }
      } else if (state.status === 'error' && state.error) {
        setUpdateStatus(`⚠ ${state.error}`);
      }
    });

    // Check admin status & persistent permissions
    api.getAdminStatus?.().then((res: any) => {
      if (typeof res?.isAdmin === 'boolean') {
        setIsAdmin(res.isAdmin);
        setAdminPersistent(Boolean(res.isPersistent || res.isAdmin));
      }
    }).catch(() => {});

    // Sync notification preferences & categories from central notificationManager
    api.notifications?.getPrefs?.().then((res: any) => {
      if (res) {
        if (typeof res.soundVolume === 'number') setSoundVolume(res.soundVolume);
        if (typeof res.soundEnabled === 'boolean') setSoundEnabled(res.soundEnabled);
        if (typeof res.notificationsEnabled === 'boolean') setNotifEnabled(res.notificationsEnabled);
        if (res.categories && typeof res.categories === 'object') {
          setCategories(prev => ({ ...prev, ...res.categories }));
        }
      }
    }).catch(() => {});

    const unAdmin = api.on?.('admin:status', (res: any) => {
      if (typeof res?.isAdmin === 'boolean') {
        setIsAdmin(res.isAdmin);
        setAdminPersistent(Boolean(res.isPersistent || res.isAdmin));
      }
    });

    return () => {
      unAdmin?.();
      unUpdater?.();
      unEmployee?.();
    };
  }, []);

  const handleSaveProfile = async () => {
    if (!api) return;
    setSavingProfile(true);
    setError('');
    try {
      await api.saveUserProfile?.({ firstName, lastName });
      setProfileSaved(true);
      onProfileSaved?.();
      showToast('Profil enregistré avec succès');
      setTimeout(() => setProfileSaved(false), 2500);
    } catch (err: any) {
      setError(err.message || 'Erreur lors de la sauvegarde');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleAutostart = async (val: boolean) => {
    setAutostart(val);
    if (api?.setAutostart) {
      await api.setAutostart(val);
      showToast(val ? 'Démarrage automatique activé' : 'Démarrage automatique désactivé');
    }
  };

  const handleToggleMinimize = async (val: boolean) => {
    setMinimizeToTray(val);
    if (api?.setMinimizeToTray) {
      await api.setMinimizeToTray(val);
      showToast(val ? 'Réduction dans la zone de notification' : 'Fermeture directe de l’application');
    }
  };

  const handleToggleReduceMotion = async (val: boolean) => {
    setReduceAnimations(val);
    document.documentElement.classList.toggle('reduce-motion', val);
    await api?.saveUserProfile?.({ reduceAnimations: val });
    showToast(val ? 'Animations réduites' : 'Animations standard rétablies');
  };

  const handleToggleCategory = async (catKey: string, val: boolean) => {
    const next = { ...categories, [catKey]: val };
    setCategories(next);
    await api?.notifications?.savePrefs?.({ categories: next });
    showToast(`Catégorie « ${catKey} » ${val ? 'activée' : 'désactivée'}`);
  };

  const handleVolumeChange = async (vol: number) => {
    setSoundVolume(vol);
    await api?.notifications?.savePrefs?.({ soundVolume: vol });
  };

  const isNewerVersion = (remote: string, current: string): boolean => {
    try {
      const r = remote.replace(/^v/i, '').split('-')[0].split('.').map(Number);
      const c = current.replace(/^v/i, '').split('-')[0].split('.').map(Number);
      for (let i = 0; i < Math.max(r.length, c.length); i++) {
        const rNum = r[i] || 0;
        const cNum = c[i] || 0;
        if (rNum > cNum) return true;
        if (rNum < cNum) return false;
      }
    } catch {}
    return false;
  };

  const handleCheckUpdate = async () => {
    if (!api) return;
    setCheckingUpdate(true);
    setUpdateInfo(null);
    setUpdateStatus('Connexion aux serveurs GitHub Releases…');
    try {
      const res = await api.checkUpdate?.();
      const remoteVer = res?.updateInfo?.version;
      if (remoteVer && isNewerVersion(remoteVer, currentVersion)) {
        setUpdateInfo({ version: remoteVer, hasUpdate: true });
        setUpdateStatus(`Nouvelle version v${remoteVer} disponible.`);
        showToast(`Mise à jour v${remoteVer} disponible`);
      } else if (res?.fallback?.status === 'fallback_new_version_detected' && res.fallback.release) {
        setUpdateInfo({ version: res.fallback.release.version, hasUpdate: true });
        setFallbackUrl(res.fallback.release.htmlUrl || 'https://github.com/urnova/Astral-Security-Guard-vpn/releases/latest');
        setUpdateStatus(`Version v${res.fallback.release.version} détectée sur GitHub Releases (téléchargement direct).`);
      } else if (res?.success === false) {
        setFallbackUrl(res?.fallback?.officialUrl || 'https://github.com/urnova/Astral-Security-Guard-vpn/releases/latest');
        setUpdateStatus(`⚠ ${res?.error || 'Impossible de contacter le serveur de mise à jour.'}`);
      } else {
        setUpdateInfo({ hasUpdate: false });
        setUpdateStatus(`✓ Version v${currentVersion} — vous utilisez la version la plus récente`);
        showToast('Votre système est à jour — aucune nouvelle version nécessaire');
      }
    } catch {
      setUpdateStatus('⚠ Impossible de contacter le serveur de mise à jour.');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleToggleBetaChannel = async (val: boolean) => {
    if (val && !employeeSession) {
      setBetaAuthOpen(true);
      showToast('Authentification employé Astral requise pour le canal Bêta');
      return;
    }
    try {
      const res = await api?.setPreviewChannel?.(val);
      if (res?.success === false) {
        setBetaChannel(false);
        showToast(res?.error || 'Accès réservé aux employés certifiés Astral');
        if (res?.blocked) setBetaAuthOpen(true);
        return;
      }
      setBetaChannel(Boolean(res?.previewChannel ?? val));
      showToast(val
        ? 'Canal Préversion (Bêta) activé'
        : 'Canal stable rétabli — versions officielles uniquement'
      );
    } catch {
      showToast('Erreur lors du changement de canal');
    }
  };

  const handleAstralEmployeeVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api?.astralEmployee?.verify) return;
    setEmpError('');
    setEmpVerifying(true);
    try {
      const res = await api.astralEmployee.verify({
        employeeId: empIdInput,
        code: empCodeInput,
      });
      if (res?.success && res?.session) {
        setEmployeeSession(res.session);
        setBetaChannel(true);
        setBetaAuthOpen(false);
        setEmpCodeInput('');
        showToast(`Canal Bêta débloqué (${res.session.displayName} · ${res.session.grade})`);
        handleCheckUpdate();
      } else {
        setEmpError(res?.error || 'Vérification employé refusée.');
      }
    } catch (err: any) {
      setEmpError(err?.message || 'Erreur lors de la vérification.');
    } finally {
      setEmpVerifying(false);
    }
  };

  const handleVerifyEmployeeToken = async () => {
    if (!api?.astralEmployee?.verifyToken) return;
    setCheckingToken(true);
    try {
      const res = await api.astralEmployee.verifyToken();
      if (res?.tokenValid && res?.session) {
        setEmployeeSession(res.session);
        showToast(`Identité certifiée confirmée (${res.session.displayName} · ${res.session.grade})`);
      } else if (res?.expired) {
        showToast('Jeton de session (1h) expiré — revalidez avec un code 60s si besoin');
      } else {
        showToast('Impossible de vérifier le jeton auprès d’Astral Hub');
      }
    } catch {
      showToast('Erreur de vérification du jeton');
    } finally {
      setCheckingToken(false);
    }
  };

  const handleAstralEmployeeLogout = async () => {
    try {
      await api?.astralEmployee?.logout?.();
      setEmployeeSession(null);
      setBetaChannel(false);
      setBetaAuthOpen(false);
      setEmpCodeInput('');
      setEmpError('');
      showToast('Session employé fermée — canal Bêta reverrouillé');
    } catch {}
  };

  const handleToggleAutoUpdate = async (val: boolean) => {
    setAutoUpdate(val);
    try {
      await api?.setAutoUpdate?.(val);
      showToast(val
        ? '⚡ Mises à jour automatiques activées — téléchargement silencieux en arrière-plan'
        : 'Mises à jour automatiques désactivées'
      );
    } catch {
      showToast('Erreur lors du paramétrage des mises à jour automatiques');
    }
  };

  const handleRunDiagnostic = async () => {
    setRunningDiag(true);
    setDiagResults([]);

    const items: { name: string; status: string; ok: boolean }[] = [];

    // 1. Defender Antivirus
    try {
      const def = await api.getDefenderStatus?.();
      const isActive = def?.data?.realTimeProtection ?? def?.antivirusEnabled ?? false;
      items.push({
        name: 'Protection Microsoft Defender',
        status: isActive ? 'Protection temps réel active' : 'Service arrêté ou non détecté',
        ok: Boolean(isActive),
      });
    } catch {
      items.push({ name: 'Protection Microsoft Defender', status: 'Vérification non disponible', ok: false });
    }

    // 2. Privilèges Administrateur
    try {
      const adm = await api.getAdminStatus?.();
      items.push({
        name: 'Privilèges Administrateur',
        status: adm?.isAdmin ? 'Session Administrateur active' : 'Session Standard (Mode restreint)',
        ok: true,
      });
    } catch {
      items.push({ name: 'Privilèges Administrateur', status: 'Non évalué', ok: false });
    }

    // 3. Espace disque C:
    try {
      const d = await api.getDiskInfo?.();
      const freeGB = d?.freeGB || 0;
      const pct = d?.usedPercent || 0;
      const isOk = pct < 90 && freeGB > 15;
      items.push({
        name: 'Espace Disque Système C:',
        status: `${freeGB} Go disponibles (${pct}% utilisé)`,
        ok: isOk,
      });
    } catch {
      items.push({ name: 'Espace Disque Système C:', status: 'Non mesuré', ok: false });
    }

    // 4. Latence réseau (Cloudflare 1.1.1.1)
    try {
      const p = await api.getPing?.();
      const pingMs = p?.ping || 0;
      items.push({
        name: 'Connectivité WAN & Latence (1.1.1.1)',
        status: pingMs > 0 ? `Liaison active (${pingMs} ms)` : 'Passerelle non jointe',
        ok: pingMs > 0,
      });
    } catch {
      items.push({ name: 'Connectivité WAN & Latence', status: 'Non mesuré', ok: false });
    }

    // 5. Moteur VPN intégré Vanguard
    try {
      const vpnInfo = await api.vpnGetInstallerInfo?.();
      const ready = Boolean(
        vpnInfo?.installed ||
        vpnInfo?.components?.portableEngineInstalled ||
        vpnInfo?.components?.serviceRunning
      );
      items.push({
        name: 'Moteur VPN Vanguard',
        status: ready ? 'Installé et prêt' : 'Non installé (à activer depuis l’onglet VPN)',
        ok: ready,
      });
    } catch {
      items.push({ name: 'Moteur VPN Vanguard', status: 'Non vérifié', ok: false });
    }

    // 6. Sentinelle de Téléchargements
    try {
      const sc = await api.getScannerConfig?.();
      const isEnabled = sc?.config?.enabled;
      items.push({
        name: 'Scanner Téléchargements & Sentinelle',
        status: isEnabled ? 'Surveillance active (%USERPROFILE%\\Downloads)' : 'Désactivé',
        ok: Boolean(isEnabled),
      });
    } catch {
      items.push({ name: 'Scanner Téléchargements & Sentinelle', status: 'Non configuré', ok: false });
    }

    setDiagResults(items);
    setRunningDiag(false);
    showToast('Diagnostic factuel terminé');
  };

  return (
    <div
      className="tab-container animate-fade-in"
      style={{ padding: '24px 32px' }}
      onKeyDown={e => {
        const el = e.target as HTMLElement;
        if (el?.getAttribute?.('role') === 'switch' && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); el.click(); }
      }}
    >
      {/* Confirmation affichée dans la page (pas de bulle flottante) */}
      {notice && (
        <div
          role="status"
          style={{
            marginBottom: 14,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            background: 'var(--surface)',
            border: '1px solid var(--line)',
            borderRadius: 'var(--r-md)',
            padding: '10px 16px',
            boxShadow: 'var(--shadow-md)',
            fontSize: 12,
            color: 'var(--text)',
          }}
        >
          <CheckCircle2 size={15} style={{ color: 'var(--ok)' }} />
          <span>{notice}</span>
        </div>
      )}

      {/* Header */}
      <div className="page-header" style={{ marginBottom: 24 }}>
        <h1>Paramètres</h1>
        <p className="sub">Apparence, système, sécurité, notifications et mises à jour</p>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 24, alignItems: 'start' }}>
        {/* Navigation Sidebar */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            background: 'var(--surface)',
            border: '1px solid var(--line)',
            borderRadius: 'var(--r-md)',
            padding: 6,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {SECTIONS.map(s => {
            const Icon = s.icon;
            const active = activeSection === s.id;
            return (
              <button
                key={s.id}
                onClick={() => setActiveSection(s.id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '9px 12px',
                  borderRadius: 'var(--r-sm)',
                  fontSize: 12,
                  fontWeight: active ? 600 : 400,
                  color: active ? 'var(--text)' : 'var(--muted)',
                  background: active ? 'var(--line)' : 'transparent',
                  transition: 'background var(--dur-fast), color var(--dur-fast)',
                  textAlign: 'left',
                }}
              >
                <Icon size={14} style={{ color: active ? 'var(--a1)' : 'var(--dim)' }} />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>

        {/* Content Pane */}
        <div
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--line)',
            borderRadius: 'var(--r-md)',
            padding: 24,
            minHeight: 480,
          }}
        >
          {/* ── Apparence ── */}
          {activeSection === 'appearance' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Thème de l'interface</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Palettes colorimétriques feutrées et professionnelles adaptées aux environnements sombres.
                </p>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 12 }}>
                {THEMES.map(th => {
                  const sel = currentTheme === th.id;
                  return (
                    <div
                      key={th.id}
                      onClick={() => onThemeChange?.(th.id)}
                      style={{
                        padding: 14,
                        borderRadius: 'var(--r-md)',
                        border: `1px solid ${sel ? 'var(--a1)' : 'var(--line)'}`,
                        background: sel ? 'rgba(var(--a1r), 0.04)' : 'var(--bg)',
                        cursor: 'pointer',
                        transition: 'border-color var(--dur-fast), background var(--dur-fast)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{th.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{th.desc}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                        <span style={{ width: 14, height: 14, borderRadius: '50%', background: th.bg, border: '1px solid #fff3' }} />
                        <span style={{ width: 14, height: 14, borderRadius: '50%', background: th.a1 }} />
                        <span style={{ width: 14, height: 14, borderRadius: '50%', background: th.a2 }} />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="setting-row" style={{ marginTop: 8 }}>
                <div className="setting-info">
                  <div className="setting-title">Réduire les animations</div>
                  <div className="setting-desc">Désactive les transitions CSS pour privilégier la réactivité maximale</div>
                </div>
                <div
                  className={`sw ${reduceAnimations ? 'on' : ''}`}
                  onClick={() => handleToggleReduceMotion(!reduceAnimations)}
                  role="switch"
                  aria-checked={reduceAnimations}
                  tabIndex={0}
                />
              </div>

              {onRelaunchOnboarding && (
                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
                  <button className="btn btn-secondary btn-sm" onClick={onRelaunchOnboarding}>
                    Relancer l'assistant de démarrage (Onboarding)
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── Général & Système ── */}
          {activeSection === 'general' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Général & Système</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Comportement de l'exécutable au démarrage de session et réduction en arrière-plan.
                </p>
              </div>

              {/* Admin Status Card */}
              <div style={{
                background: isAdmin ? 'rgba(34,197,94,.06)' : 'rgba(239,68,68,.06)',
                border: `1px solid ${isAdmin ? 'rgba(34,197,94,.3)' : 'rgba(239,68,68,.3)'}`,
                borderRadius: 'var(--r-md)',
                padding: '16px 20px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <Shield size={20} style={{ color: isAdmin ? '#22c55e' : '#ef4444', flexShrink: 0 }} />
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                        Permissions Administrateur
                      </span>
                      <span style={{
                        fontSize: 10,
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        padding: '2px 8px',
                        borderRadius: 4,
                        background: isAdmin ? 'rgba(34,197,94,.15)' : 'rgba(239,68,68,.15)',
                        color: isAdmin ? '#22c55e' : '#ef4444',
                        border: `1px solid ${isAdmin ? 'rgba(34,197,94,.3)' : 'rgba(239,68,68,.3)'}`,
                        letterSpacing: '0.04em',
                      }}>
                        {isAdmin ? '✓ Actif' : '⚠ Inactif'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, lineHeight: 1.4 }}>
                      {isAdmin
                        ? 'Droits administrateur actifs pour cette session et enregistrés pour le lancement système. Windows peut toutefois redemander une confirmation UAC lors de certaines mises à jour.'
                        : 'L’application s’exécute actuellement en mode utilisateur standard. Les optimisations système, VPN et antivirus nécessitent les privilèges administrateur.'}
                    </div>
                  </div>
                </div>

                {!isAdmin && (
                  <button
                    className="btn"
                    style={{
                      fontSize: 11,
                      flexShrink: 0,
                      borderColor: 'rgba(var(--a1r), 0.4)',
                      background: 'rgba(var(--a1r), 0.12)',
                      color: 'var(--a1)',
                      fontWeight: 600,
                    }}
                    onClick={async () => {
                      showToast('Demande des privilèges administrateur…');
                      await api?.relaunchElevated?.();
                    }}
                  >
                    Activer les privilèges administrateur
                  </button>
                )}
              </div>

              <div className="list">
                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Lancer au démarrage de Windows</div>
                    <div className="setting-desc">Démarre l'agent de sécurité discrètement en arrière-plan avec Windows</div>
                  </div>
                  <div
                    className={`sw ${autostart ? 'on' : ''}`}
                    onClick={() => handleToggleAutostart(!autostart)}
                    role="switch"
                    aria-checked={autostart}
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Réduire dans la zone de notification (systray)</div>
                    <div className="setting-desc">La croix de fermeture minimise l'application sans interrompre la protection</div>
                  </div>
                  <div
                    className={`sw ${minimizeToTray ? 'on' : ''}`}
                    onClick={() => handleToggleMinimize(!minimizeToTray)}
                    role="switch"
                    aria-checked={minimizeToTray}
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Langue de l'interface</div>
                    <div className="setting-desc">Français (système)</div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Brief Quotidien & IA ── */}
          {activeSection === 'aibrief' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)' }}>Brief Quotidien & Synthèse IA</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Configuration du moteur de synthèse du Brief Quotidien affiché sur l'écran d'accueil.
                </p>
              </div>

              <div className="list">
                <div className="setting-row" style={{ alignItems: 'flex-start', padding: '16px 0' }}>
                  <div className="setting-info">
                    <div className="setting-title" style={{ fontSize: 13.5, fontWeight: 600 }}>Mode de synthèse du Brief</div>
                    <div className="setting-desc" style={{ marginTop: 4, lineHeight: 1.5 }}>
                      Choisissez entre le résumé intelligent en ligne ou l'analyse 100 % locale hors-ligne.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                    <button
                      className={`btn btn-sm ${aiConsent === 'granted' ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ fontSize: 11 }}
                      onClick={async () => {
                        await api?.setAiConsent?.('granted');
                        setAiConsent('granted');
                        showToast('Brief intelligent en ligne activé');
                      }}
                    >
                      Brief intelligent
                    </button>
                    <button
                      className={`btn btn-sm ${aiConsent === 'declined' ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ fontSize: 11 }}
                      onClick={async () => {
                        await api?.setAiConsent?.('declined');
                        setAiConsent('declined');
                        showToast('Analyse locale hors-ligne activée');
                      }}
                    >
                      Analyse locale hors-ligne
                    </button>
                  </div>
                </div>
              </div>

              {/* Encadré d'information et de consentement */}
              <div style={{
                background: 'rgba(255,255,255,0.02)',
                border: '1px solid var(--line)',
                borderRadius: 'var(--r-md)',
                padding: 18,
                fontSize: 12,
                color: 'var(--text)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontWeight: 700 }}>
                  <Sparkles size={16} style={{ color: 'var(--a1)' }} />
                  <span>Transparence & Confidentialité des données</span>
                </div>
                <p style={{ color: 'var(--muted)', lineHeight: 1.5, margin: '0 0 12px' }}>
                  Lorsque le Brief IA est activé, Vanguard interroge <strong>OVHcloud AI Endpoints</strong> (modèle <em>Mistral-Small-3.2-24B-Instruct-2506</em>) en accès direct sans compte utilisateur ni clé API requise. Le quota public est de <strong>2 requêtes par minute par adresse IP</strong>.
                </p>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                  <span className={`chip ${aiConsent === 'granted' ? 'ok' : 'idle'}`} style={{ fontSize: 11 }}>
                    Statut actuel : {aiConsent === 'granted' ? 'Brief intelligent OVHcloud actif' : 'Analyse locale hors-ligne active'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={async () => {
                      const res = await api?.getDailyBrief?.(true);
                      if (res?.brief?.source === 'generated') {
                        showToast(`Synthèse IA active (${res.brief.modelName || 'OVHcloud'})`);
                      } else if (res?.brief?.errorMessage) {
                        showToast(res.brief.errorMessage);
                      } else {
                        showToast('Synthèse locale générée');
                      }
                    }}
                  >
                    Tester / actualiser le Bilan maintenant
                  </button>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginTop: 10 }}>
                  <div style={{ background: 'rgba(34,197,94,0.06)', border: '1px solid rgba(34,197,94,0.2)', borderRadius: 'var(--r-sm)', padding: 12 }}>
                    <b style={{ color: '#22c55e', display: 'block', marginBottom: 6 }}>✓ Données strictement minimisées transmises :</b>
                    <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--text)', fontSize: 11.5, lineHeight: 1.5 }}>
                      <li>Temps d'activité du système (heures)</li>
                      <li>Mémoire vive totale et utilisée (Go, arrondi)</li>
                      <li>Espace disque C: total et libre (Go, arrondi)</li>
                      <li>Statut de l'antivirus Defender (booléen)</li>
                      <li>Nombre de menaces actives isolées (entier)</li>
                    </ul>
                  </div>

                  <div style={{ background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 'var(--r-sm)', padding: 12 }}>
                    <b style={{ color: '#ef4444', display: 'block', marginBottom: 6 }}>✗ Données formellement exclues :</b>
                    <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--text)', fontSize: 11.5, lineHeight: 1.5 }}>
                      <li>Nom et prénom de l'utilisateur</li>
                      <li>Chemins et noms de fichiers sur le disque</li>
                      <li>Adresses IP dans le contenu du prompt</li>
                      <li>Mots de passe, tokens et clés de chiffrement</li>
                      <li>Fichiers et métadonnées du futur Astral Vault</li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Notifications ── */}
          {activeSection === 'notifications' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Notifications</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Les notifications s'affichent dans une petite fenêtre Vanguard près de la zone de notification Windows, y compris quand l'application est réduite dans la barre système. Ce ne sont pas des notifications natives du centre de notifications Windows. Aucune n'apparaît si Vanguard est fermé.
                </p>
              </div>

              <div className="list">
                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Afficher les notifications</div>
                    <div className="setting-desc">Désactivé : les événements restent dans l'historique ci-dessous, sans fenêtre ni son. Les alertes critiques s'affichent toujours.</div>
                  </div>
                  <div
                    className={`sw ${notifEnabled ? 'on' : ''}`}
                    onClick={async () => {
                      const next = !notifEnabled;
                      setNotifEnabled(next);
                      await api?.saveUserProfile?.({ notificationsEnabled: next });
                      await api?.notifications?.savePrefs?.({ notificationsEnabled: next });
                    }}
                    role="switch"
                    aria-checked={notifEnabled}
                    aria-label="Afficher les notifications"
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Ne pas déranger</div>
                    <div className="setting-desc">Masque les notifications non critiques et coupe leur son</div>
                  </div>
                  <div
                    className={`sw ${dndEnabled ? 'on' : ''}`}
                    onClick={async () => {
                      const next = !dndEnabled;
                      onDndChange?.(next);
                      await api?.notifications?.savePrefs?.({ dndEnabled: next });
                    }}
                    role="switch"
                    aria-checked={dndEnabled}
                    aria-label="Ne pas déranger"
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Sons</div>
                    <div className="setting-desc">Un son bref par notification affichée, selon sa gravité</div>
                  </div>
                  <div
                    className={`sw ${soundEnabled ? 'on' : ''}`}
                    onClick={async () => {
                      const next = !soundEnabled;
                      setSoundEnabled(next);
                      await api?.saveUserProfile?.({ soundEnabled: next });
                      await api?.notifications?.savePrefs?.({ soundEnabled: next });
                    }}
                    role="switch"
                    aria-checked={soundEnabled}
                    aria-label="Sons des notifications"
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Volume2 size={15} style={{ color: 'var(--a1)' }} />
                      Volume ({soundVolume}%)
                    </div>
                    <div className="setting-desc">{soundEnabled ? 'Écoutez un son pour régler le volume' : 'Les sons sont désactivés'}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={soundVolume}
                      disabled={!soundEnabled}
                      aria-label="Volume des notifications"
                      onChange={e => handleVolumeChange(Number(e.target.value))}
                      style={{ width: 140, accentColor: 'var(--a1)' }}
                    />
                    {(['success', 'warning', 'error'] as const).map(kind => (
                      <button
                        key={kind}
                        type="button"
                        className="btn-ghost"
                        disabled={!soundEnabled || soundVolume === 0}
                        onClick={() => playNotificationTone(kind === 'success' ? 'success' : kind === 'warning' ? 'warning' : 'alert', soundVolume / 100)}
                        style={{ fontSize: 11, padding: '5px 10px', borderRadius: 6, display: 'inline-flex', alignItems: 'center', gap: 5 }}
                        title="Écouter ce son"
                      >
                        <Volume2 size={12} />
                        {kind === 'success' ? 'Succès' : kind === 'warning' ? 'Avertissement' : 'Erreur'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
                <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>Catégories</h3>
                <p style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 12 }}>
                  Les alertes critiques ignorent ce filtre.
                </p>
                <div className="list">
                  {[
                    { key: 'security', title: 'Sécurité', desc: 'Détections et neutralisations' },
                    { key: 'scanner', title: 'Téléchargements et clés USB', desc: 'Fichiers analysés par la Sentinelle' },
                    { key: 'maintenance', title: 'Maintenance', desc: 'Nettoyages et résultats' },
                    { key: 'network', title: 'Réseau', desc: 'Déconnexions et instabilité' },
                    { key: 'vpn', title: 'VPN', desc: 'Connexion et déconnexion du tunnel' },
                    { key: 'vault', title: 'Vault', desc: 'Verrouillage et sauvegardes' },
                    { key: 'updater', title: 'Mises à jour', desc: 'Nouvelles versions' },
                    { key: 'system', title: 'Système et jeux', desc: 'Mode jeu, profils et divers' },
                  ].map(cat => {
                    const isChecked = categories[cat.key] !== false;
                    return (
                      <div key={cat.key} className="setting-row">
                        <div className="setting-info">
                          <div className="setting-title" style={{ fontSize: 13 }}>{cat.title}</div>
                          <div className="setting-desc" style={{ fontSize: 11 }}>{cat.desc}</div>
                        </div>
                        <div
                          className={`sw ${isChecked ? 'on' : ''}`}
                          onClick={() => handleToggleCategory(cat.key, !isChecked)}
                          role="switch"
                          aria-checked={isChecked}
                          aria-label={cat.title}
                          tabIndex={0}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
                <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>Tester</h3>
                <p style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 12 }}>
                  Envoie une vraie notification par le même circuit que les événements de l'application, avec vos réglages actuels. Aucun réglage n'est modifié.
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {([['success', 'Succès'], ['warning', 'Avertissement'], ['error', 'Erreur']] as const).map(([kind, label]) => (
                    <button key={kind} type="button" className="btn btn-ghost" disabled={testingNotif} onClick={() => runNotificationTest(kind)}>
                      Tester : {label}
                    </button>
                  ))}
                </div>
                {notifTestResult && (
                  <p role="status" style={{ fontSize: 12, marginTop: 10, color: notifTestResult.ok ? 'var(--ok)' : 'var(--warn)' }}>
                    {notifTestResult.text}
                  </p>
                )}
              </div>

              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>Historique</h3>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={notifHistory.length === 0}
                    onClick={async () => { await api?.notifications?.clearHistory?.(); setNotifHistory([]); }}
                    style={{ fontSize: 11, padding: '4px 10px' }}
                  >
                    Effacer l'historique
                  </button>
                </div>
                {notifHistory.length === 0 ? (
                  <p style={{ fontSize: 12, color: 'var(--muted)' }}>Aucun événement enregistré.</p>
                ) : (
                  <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {notifHistory.slice(0, 20).map((n: any) => (
                      <li key={n.id} style={{ display: 'flex', gap: 10, fontSize: 12, padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                        <span style={{ color: 'var(--dim)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                          {new Date(n.timestamp).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                        </span>
                        <span style={{ minWidth: 0 }}>
                          <b style={{ color: 'var(--text)', fontWeight: 600 }}>{n.title}</b>
                          <span style={{ color: 'var(--muted)' }}> — {n.message}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          {/* ── Mises à jour ── */}
          {activeSection === 'updates' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Mises à jour logicielles</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Mises à jour automatiques sécurisées via GitHub Releases avec vérification SHA-256.
                </p>
              </div>

              {/* Version Card */}
              <div style={{
                background: 'var(--bg)',
                border: `1px solid ${updateInfo?.hasUpdate ? 'var(--a1)' : 'var(--line)'}`,
                borderRadius: 'var(--r-md)',
                padding: '16px 20px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{
                    width: 36, height: 36, borderRadius: 'var(--r-sm)',
                    background: updateInfo?.hasUpdate ? 'rgba(var(--a1r),.12)' : 'var(--surface)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    border: '1px solid var(--line)',
                  }}>
                    <Zap size={16} style={{ color: updateInfo?.hasUpdate ? 'var(--a1)' : 'var(--muted)' }} />
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                        Vanguard Core v{currentVersion || '—'}
                      </span>
                      <span
                        style={{
                          fontSize: 9.5,
                          fontWeight: 700,
                          letterSpacing: '0.06em',
                          color: 'var(--a1)',
                          background: 'rgba(var(--a1r), 0.12)',
                          border: '1px solid rgba(var(--a1r), 0.35)',
                          padding: '1px 6px',
                          borderRadius: '4px',
                          textTransform: 'uppercase',
                        }}
                      >
                        {betaChannel ? 'Accès anticipé' : 'Version stable'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: updateInfo?.hasUpdate ? 'var(--a1)' : 'var(--muted)', marginTop: 2 }}>
                      {updateStatus || (betaChannel ? 'Mises à jour anticipées activées' : 'Canal de mises à jour officiel')}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
                  {updaterStatus === 'downloaded' && (
                    <button
                      className="btn btn-success btn-sm"
                      onClick={() => api?.installUpdate?.()}
                    >
                      Installer et redémarrer
                    </button>
                  )}
                  {updaterStatus === 'downloading' && (
                    <button className="btn btn-secondary btn-sm" disabled>
                      Téléchargement ({updaterProgress}%)…
                    </button>
                  )}
                  {updateInfo?.hasUpdate && updaterStatus !== 'downloaded' && updaterStatus !== 'downloading' && !fallbackUrl && (
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => api?.downloadUpdate?.()}
                    >
                      Télécharger v{updateInfo.version}
                    </button>
                  )}
                  {(fallbackUrl || updaterStatus === 'error') && updaterStatus !== 'downloaded' && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => api?.openExternal?.(fallbackUrl || 'https://github.com/urnova/Astral-Security-Guard-vpn/releases/latest')}
                    >
                      Télécharger sur GitHub
                    </button>
                  )}
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={handleCheckUpdate}
                    disabled={checkingUpdate}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <RefreshCw size={12} className={checkingUpdate ? 'animate-spin' : ''} />
                    {checkingUpdate ? 'Vérification…' : 'Rechercher'}
                  </button>
                </div>
              </div>

              <div className="list">
                <div className="setting-row">
                  <div className="setting-info">
                    <div className="setting-title">Mises à jour automatiques</div>
                    <div className="setting-desc">Téléchargement et préparation en arrière-plan sans interrompre l'utilisateur</div>
                  </div>
                  <div
                    className={`sw ${autoUpdate ? 'on' : ''}`}
                    onClick={() => handleToggleAutoUpdate(!autoUpdate)}
                    role="switch"
                    aria-checked={autoUpdate}
                    tabIndex={0}
                  />
                </div>

                <div className="setting-row" style={{ borderTop: '1px solid var(--line)', paddingTop: 14, flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                    <div className="setting-info">
                      <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <FlaskConical size={13} style={{ color: betaChannel && employeeSession ? 'var(--a1)' : 'var(--dim)' }} />
                        <span>Canal Préversion (Bêta)</span>
                        {!employeeSession && (
                          <span
                            style={{
                              fontSize: 9.5,
                              fontWeight: 600,
                              color: 'var(--dim)',
                              background: 'var(--bg)',
                              border: '1px solid var(--line)',
                              padding: '1px 6px',
                              borderRadius: 4,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                            }}
                          >
                            <Lock size={9} /> Privé · Astral
                          </span>
                        )}
                      </div>
                      <div className="setting-desc">
                        {employeeSession
                          ? 'Accès employé Astral certifié — recevez les préversions de test avant la sortie stable.'
                          : 'Canal interne réservé aux employés et administrateurs certifiés Astral Technologie.'}
                      </div>
                    </div>

                    {employeeSession ? (
                      <div
                        className={`sw ${betaChannel ? 'on' : ''}`}
                        onClick={() => handleToggleBetaChannel(!betaChannel)}
                        role="switch"
                        aria-checked={betaChannel}
                        tabIndex={0}
                      />
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setBetaAuthOpen(prev => !prev);
                          setEmpError('');
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
                      >
                        <KeyRound size={12} />
                        {betaAuthOpen ? 'Fermer' : 'Accès employé'}
                      </button>
                    )}
                  </div>

                  {/* Formulaire discret d'authentification Employé Astral (AAAA-0000 + Code 60s usage unique) */}
                  {!employeeSession && betaAuthOpen && (
                    <form
                      onSubmit={handleAstralEmployeeVerify}
                      style={{
                        background: 'var(--bg)',
                        border: '1px solid var(--line)',
                        borderRadius: 'var(--r-sm)',
                        padding: 14,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 12,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text)' }}>
                          Vérification Astral Hub (code rotatif 60 s · usage unique)
                        </span>
                        <button
                          type="button"
                          onClick={() => api?.openExternal?.('https://www.astraltechnologie.fr')}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            fontSize: 11,
                            color: 'var(--a1)',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <span>Mon Espace → Profil</span>
                          <ExternalLink size={10} />
                        </button>
                      </div>

                      {empError && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '8px 10px',
                            borderRadius: 'var(--r-sm)',
                            background: 'rgba(239, 68, 68, 0.1)',
                            border: '1px solid rgba(239, 68, 68, 0.3)',
                            color: '#fca5a5',
                            fontSize: 11,
                          }}
                        >
                          <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                          <span>{empError}</span>
                        </div>
                      )}

                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 10, alignItems: 'end' }}>
                        <div>
                          <label style={{ display: 'block', fontSize: 10.5, color: 'var(--muted)', marginBottom: 4 }}>
                            Identifiant (AAAA-0000)
                          </label>
                          <input
                            type="text"
                            value={empIdInput}
                            onChange={(e) => setEmpIdInput((prev) => formatEmployeeIdInput(e.target.value, prev))}
                            placeholder="AAAA-0000"
                            maxLength={9}
                            autoComplete="off"
                            disabled={empVerifying}
                            style={{
                              width: '100%',
                              padding: '7px 10px',
                              borderRadius: 'var(--r-sm)',
                              background: 'var(--surface)',
                              border: '1px solid var(--line)',
                              color: 'var(--text)',
                              fontFamily: 'var(--mono)',
                              fontSize: 12,
                              letterSpacing: '0.06em',
                            }}
                          />
                        </div>

                        <div>
                          <label style={{ display: 'block', fontSize: 10.5, color: 'var(--muted)', marginBottom: 4 }}>
                            Code rotatif (6 chiffres)
                          </label>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={empCodeInput}
                            onChange={(e) => setEmpCodeInput(formatTotpCodeInput(e.target.value))}
                            placeholder="000000"
                            maxLength={6}
                            autoComplete="one-time-code"
                            disabled={empVerifying}
                            style={{
                              width: '100%',
                              padding: '7px 10px',
                              borderRadius: 'var(--r-sm)',
                              background: 'var(--surface)',
                              border: '1px solid var(--line)',
                              color: 'var(--text)',
                              fontFamily: 'var(--mono)',
                              fontSize: 12,
                              letterSpacing: '0.18em',
                            }}
                          />
                        </div>

                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={empVerifying || !isValidEmployeeIdFormat(empIdInput) || empCodeInput.length !== 6}
                          style={{ height: 32 }}
                        >
                          {empVerifying ? 'Vérification…' : 'Débloquer'}
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Badge discret de session employé certifiée */}
                  {employeeSession && (
                    <div
                      style={{
                        background: 'var(--bg)',
                        border: '1px solid rgba(var(--a1r), 0.22)',
                        borderRadius: 'var(--r-sm)',
                        padding: '10px 12px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        {employeeSession.photoURL ? (
                          <img
                            src={employeeSession.photoURL}
                            alt=""
                            style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover', border: '1px solid var(--line)' }}
                          />
                        ) : (
                          <ShieldCheck size={16} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                        )}
                        <div style={{ fontSize: 11.5, color: 'var(--text)', minWidth: 0 }}>
                          <span style={{ fontWeight: 600 }}>{employeeSession.displayName}</span>
                          <span style={{ color: 'var(--muted)' }}>
                            {' · '}{employeeSession.roleTitle || `Grade ${employeeSession.grade}`}
                            {' · '}
                          </span>
                          <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--a1)' }}>
                            {employeeSession.employeeId}
                          </span>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={handleVerifyEmployeeToken}
                          disabled={checkingToken}
                          title="Vérifier le jeton de session sur Astral Hub"
                        >
                          {checkingToken ? 'Vérif…' : 'Vérifier jeton'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={handleAstralEmployeeLogout}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                        >
                          <LogOut size={11} />
                          Déconnecter
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Diagnostic système ── */}
          {activeSection === 'diagnostic' && (
            <div className="stack" style={{ gap: 20 }}>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Diagnostic de conformité système</h2>
                <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Vérification de l'intégrité des composants, privilèges Windows et services requis.
                </p>
              </div>

              <div>
                <button
                  className="btn"
                  onClick={handleRunDiagnostic}
                  disabled={runningDiag}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
                >
                  <Activity size={14} className={runningDiag ? 'animate-spin' : ''} />
                  <span>{runningDiag ? 'Analyse des composants…' : 'Lancer le diagnostic complet'}</span>
                </button>
              </div>

              {diagResults.length > 0 && (
                <div className="list" style={{ marginTop: 12 }}>
                  {diagResults.map((r, i) => (
                    <div key={i} className="setting-row">
                      <div className="setting-info">
                        <div className="setting-title">{r.name}</div>
                        <div className="setting-desc">{r.status}</div>
                      </div>
                      <span className={`chip ${r.ok ? 'ok' : 'bad'}`}>
                        {r.ok ? 'CONFORME' : 'ATTENTION'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div
                style={{
                  borderTop: '1px solid var(--line)',
                  paddingTop: 18,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 16,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Support intégré &amp; Télémétrie opt-in</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3, lineHeight: 1.5 }}>
                      Aucune donnée n’est envoyée sans votre action ou consentement explicite. Les échanges passent par le proxy sécurisé Astral Hub (zéro clé API dans l’application).
                    </div>
                  </div>
                  {onOpenSupport && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={onOpenSupport}
                      style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                    >
                      <ExternalLink size={12} />
                      <span>Ouvrir l’onglet Support &amp; Eva</span>
                    </button>
                  )}
                </div>

                {/* Télémétrie opt-in stricte */}
                <div className="setting-row" style={{ background: 'rgba(255,255,255,0.02)', padding: '12px 14px', borderRadius: 10, border: '1px solid var(--line)' }}>
                  <div className="setting-info">
                    <div className="setting-title">Partager des statistiques anonymes d’amélioration</div>
                    <div className="setting-desc">
                      Désactivé par défaut. Envoie uniquement la version et les événements d’usage agrégés vers Astral Hub.
                      {telemetryStatus && <span style={{ display: 'block', marginTop: 4, color: 'var(--a1)' }}>{telemetryStatus}</span>}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    {telemetryConsent && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={async () => {
                          setTelemetryStatus('Test en cours…');
                          const r = await api?.sendTelemetryEvent?.({ name: 'manual_diagnostic_ping' });
                          setTelemetryStatus(r?.ok || r?.success ? 'Signal reçu par Astral Hub.' : (r?.error || 'Échec de l’envoi.'));
                        }}
                      >
                        Tester
                      </button>
                    )}
                    <button
                      type="button"
                      className={`sw ${telemetryConsent ? 'on' : ''}`}
                      role="switch"
                      aria-checked={telemetryConsent}
                      onClick={async () => {
                        const next = !telemetryConsent;
                        setTelemetryConsent(next);
                        setTelemetryStatus('');
                        await api?.saveUserProfile?.({ telemetryConsent: next });
                        showToast(next ? 'Télémétrie opt-in activée.' : 'Télémétrie désactivée.');
                      }}
                    />
                  </div>
                </div>

                {/* Assistant Support Eva */}
                <div style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid var(--line)', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>Assistant Support Eva</div>
                  {supportMsgs.length > 0 && (
                    <div style={{ maxHeight: 170, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, padding: '6px 4px' }}>
                      {supportMsgs.map((m, idx) => (
                        <div
                          key={idx}
                          style={{
                            alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                            maxWidth: '88%',
                            padding: '8px 11px',
                            borderRadius: 9,
                            fontSize: 11.8,
                            lineHeight: 1.45,
                            background: m.role === 'user' ? 'rgba(var(--a1r), 0.16)' : 'rgba(255,255,255,0.05)',
                            border: `1px solid ${m.role === 'user' ? 'rgba(var(--a1r), 0.30)' : 'var(--line)'}`,
                            color: 'var(--text)',
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {m.content}
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      className="input"
                      placeholder="Posez une question à Eva (bug, VPN, coffre-fort, mise à jour)…"
                      value={supportInput}
                      onChange={(e) => setSupportInput(e.target.value)}
                      onKeyDown={async (e) => {
                        if (e.key === 'Enter' && supportInput.trim() && !supportSending) {
                          e.preventDefault();
                          const msg = supportInput.trim();
                          setSupportInput('');
                          const nextHist = [...supportMsgs, { role: 'user' as const, content: msg }];
                          setSupportMsgs(nextHist);
                          setSupportSending(true);
                          const res = await api?.supportChat?.({ message: msg, history: nextHist });
                          const reply = res?.reply || res?.message || res?.answer || res?.error || 'Le service Support Eva est temporairement indisponible.';
                          setSupportMsgs((prev) => [...prev, { role: 'assistant', content: String(reply) }]);
                          setSupportSending(false);
                        }
                      }}
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={supportSending || !supportInput.trim()}
                      onClick={async () => {
                        const msg = supportInput.trim();
                        if (!msg) return;
                        setSupportInput('');
                        const nextHist = [...supportMsgs, { role: 'user' as const, content: msg }];
                        setSupportMsgs(nextHist);
                        setSupportSending(true);
                        const res = await api?.supportChat?.({ message: msg, history: nextHist });
                        const reply = res?.reply || res?.message || res?.answer || res?.error || 'Le service Support Eva est temporairement indisponible.';
                        setSupportMsgs((prev) => [...prev, { role: 'assistant', content: String(reply) }]);
                        setSupportSending(false);
                      }}
                    >
                      {supportSending ? '…' : 'Envoyer'}
                    </button>
                  </div>
                </div>

                {/* Signaler un bug (ticket Astral Hub) */}
                <div style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid var(--line)', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 9 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>Signaler un bug (ticket Astral Hub)</div>
                  <input
                    type="text"
                    className="input"
                    placeholder="Titre court (ex : Icône manquante dans la bibliothèque)"
                    value={bugTitle}
                    onChange={(e) => setBugTitle(e.target.value)}
                  />
                  <textarea
                    className="input"
                    rows={3}
                    placeholder="Décrivez le problème rencontré…"
                    value={bugMessage}
                    onChange={(e) => setBugMessage(e.target.value)}
                    style={{ resize: 'vertical', fontFamily: 'inherit' }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 11.5, color: 'var(--muted)', cursor: 'pointer' }}>
                      <input type="checkbox" className="cb" checked={bugIncludeDiag} onChange={(e) => setBugIncludeDiag(e.target.checked)} />
                      <span>Joindre le résumé technique (version &amp; OS uniquement)</span>
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={bugSending || !bugTitle.trim() || !bugMessage.trim()}
                      onClick={async () => {
                        setBugSending(true);
                        setBugFeedback(null);
                        const res = await api?.reportIssue?.({
                          title: bugTitle.trim(),
                          message: bugMessage.trim(),
                          includeDiagnostics: bugIncludeDiag,
                        });
                        if (res?.ok || res?.success || res?.ticketId || res?.id) {
                          setBugTitle('');
                          setBugMessage('');
                          setBugFeedback({ ok: true, msg: 'Signalement transmis à Astral Hub. Merci !' });
                        } else {
                          setBugFeedback({ ok: false, msg: res?.error || 'Impossible d’envoyer le ticket pour le moment.' });
                        }
                        setBugSending(false);
                      }}
                    >
                      {bugSending ? 'Envoi…' : 'Envoyer le signalement'}
                    </button>
                  </div>
                  {bugFeedback && (
                    <div style={{ fontSize: 11.5, color: bugFeedback.ok ? 'var(--ok)' : 'var(--bad)' }}>{bugFeedback.msg}</div>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => api?.openExternal?.('https://vanguardcore.astraltechnologie.fr/')}
                  >
                    Site officiel
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => api?.openExternal?.('https://www.astraltechnologie.fr/')}
                  >
                    Centre Support Astral
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Profil utilisateur ── */}
          {activeSection === 'profile' && (
            <div className="stack" style={{ gap: 22 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                  <div
                    style={{
                      width: 58,
                      height: 58,
                      borderRadius: '50%',
                      background: 'linear-gradient(135deg, rgba(var(--a1r), 0.25), rgba(var(--a1r), 0.05))',
                      border: '2px solid var(--a1)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 20,
                      fontWeight: 800,
                      color: 'var(--a1)',
                      boxShadow: '0 0 18px rgba(var(--a1r), 0.25)',
                      flexShrink: 0,
                    }}
                  >
                    {((firstName?.[0] || '') + (lastName?.[0] || '')).toUpperCase() || 'VC'}
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <h2 style={{ fontSize: 17, fontWeight: 700, color: 'var(--text)', margin: 0 }}>
                        {firstName ? `${firstName} ${lastName}`.trim() : 'Utilisateur Vanguard'}
                      </h2>
                    </div>
                    <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Personnalisation locale du tableau de bord et du message d'accueil Astral Vanguard.
                    </p>
                  </div>
                </div>

                {onRelaunchOnboarding && (
                  <button
                    className="btn btn-ghost"
                    onClick={onRelaunchOnboarding}
                    style={{ fontSize: 12, padding: '7px 14px', borderRadius: 'var(--r-sm)' }}
                  >
                    <span>Relancer l'assistant initial</span>
                  </button>
                )}
              </div>

              {error && <div className="state-error">{error}</div>}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 6, letterSpacing: '0.04em' }}>
                    PRÉNOM
                  </label>
                  <input
                    type="text"
                    value={firstName}
                    onChange={e => setFirstName(e.target.value)}
                    placeholder="ex: Alex"
                    style={{
                      width: '100%',
                      background: 'var(--bg)',
                      border: '1px solid var(--line)',
                      borderRadius: 'var(--r-sm)',
                      padding: '10px 14px',
                      color: 'var(--text)',
                      fontSize: 13.5,
                      fontWeight: 600,
                    }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 6, letterSpacing: '0.04em' }}>
                    NOM (OPTIONNEL)
                  </label>
                  <input
                    type="text"
                    value={lastName}
                    onChange={e => setLastName(e.target.value)}
                    placeholder="ex: Dupont"
                    style={{
                      width: '100%',
                      background: 'var(--bg)',
                      border: '1px solid var(--line)',
                      borderRadius: 'var(--r-sm)',
                      padding: '10px 14px',
                      color: 'var(--text)',
                      fontSize: 13.5,
                      fontWeight: 600,
                    }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <button
                  className="btn"
                  onClick={handleSaveProfile}
                  disabled={savingProfile}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '10px 22px', fontSize: 13, fontWeight: 700 }}
                >
                  <Save size={15} />
                  <span>{savingProfile ? 'Enregistrement…' : profileSaved ? '✓ Enregistré !' : 'Sauvegarder mon profil'}</span>
                </button>

                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  🔒 Zéro télémétrie · Stockage local exclusif dans votre espace utilisateur
                </div>
              </div>
            </div>
          )}

          {/* ── À propos ── */}
          {activeSection === 'about' && (
            <div className="stack" style={{ gap: 20 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 'var(--r-md)',
                    background: 'var(--line)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    fontSize: 16,
                    color: 'var(--a1)',
                  }}
                >
                  VC
                </div>
                <div>
                  <h2 style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>Vanguard Core</h2>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>v{currentVersion || '—'} · Suite de protection et performance par Astral Security</div>
                </div>
              </div>

              <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.8 }}>
                Vanguard Core est une application PC autonome de sécurité et de performances. Elle coordonne
                la protection proactive des téléchargements, la maintenance système et les profils e-sport réversibles
                sans compte, sans publicité et avec un respect strict de la confidentialité locale.
              </div>

              <div
                style={{
                  borderTop: '1px solid var(--line)',
                  paddingTop: 16,
                  display: 'flex',
                  gap: 12,
                  fontSize: 11,
                  color: 'var(--dim)',
                }}
              >
                <span>Noyau : Rust natif · WebView2</span>
                <span>·</span>
                <span>Pilote : Wintun x64</span>
                <span>·</span>
                <span>FPS Engine : PresentMon v2.0.0</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
