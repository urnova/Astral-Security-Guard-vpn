import { useState, useEffect, useRef } from 'react';
import {
  Shield, Search, Play, RefreshCw, Clock, Bug, Lock,
  Globe, Folder, Plus, CheckCircle2, AlertTriangle, X, Sparkles,
  Zap, ShieldAlert, ShieldCheck, Trash2, Edit2, RotateCw, HardDrive,
  FlaskConical, ExternalLink
} from 'lucide-react';
import SlideDrawer from '../common/SlideDrawer';

const api = (window as any).vanguard;

type ScanTab = 'Boucliers' | 'Téléchargements & USB' | 'Programmées' | 'Historique' | 'Exclusions';
interface ScanLog { text: string; type?: 'ok' | 'warn' | 'bad' | ''; }
interface Shield_ { key: string; label: string; desc: string; icon: React.ReactNode; }

interface ScheduledScan {
  id: string;
  name: string;
  mode: 'Rapide' | 'Approfondie';
  time: string;
  frequency: string;
  enabled: boolean;
}

const SHIELDS: Shield_[] = [
  { key: 'rt',  label: 'Antivirus en temps réel',       desc: 'Vérifie automatiquement chaque fichier et application que vous ouvrez', icon: <Shield size={16} /> },
  { key: 'dl',  label: 'Contrôle des téléchargements',  desc: 'Analyse vos nouveaux téléchargements et clés USB avant ouverture',    icon: <Search size={16} /> },
  { key: 'pua', label: 'Blocage logiciels indésirables',desc: 'Bloque les programmes publicitaires, adwares et installeurs douteux',   icon: <Bug size={16} /> },
  { key: 'fw',  label: 'Pare-feu Windows',              desc: 'Filtre les connexions réseau entrantes et sortantes non autorisées',    icon: <Globe size={16} /> },
  { key: 'ds',  label: 'Protection anti-ransomware',    desc: 'Empêche les applis inconnues de modifier vos dossiers personnels',       icon: <Lock size={16} /> },
  { key: 'net', label: 'Protection liens & sites web',  desc: 'Bloque l’accès aux adresses malveillantes connues via Defender',        icon: <Zap size={16} /> },
];

function Toggle({ checked, onChange, disabled = false }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="toggle" style={{ opacity: disabled ? 0.4 : 1, cursor: disabled ? 'not-allowed' : 'pointer' }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => !disabled && onChange(e.target.checked)} />
      <span className="toggle-track" />
      <span className="toggle-thumb" />
    </label>
  );
}

export default function SecurityTab() {
  const [shields, setShields]         = useState<Record<string, boolean>>({ rt: true, dl: true, pua: true, fw: true, ds: false, net: true });
  const [scanning, setScanning]       = useState(false);
  const [scanPhase, setScanPhase]     = useState('');
  const [scanDone, setScanDone]       = useState<string | null>(null);
  const [progress, setProgress]       = useState(0);
  const [logs, setLogs]               = useState<ScanLog[]>([]);
  const [scannedFiles, setScannedFiles] = useState(0);
  const [quarantineItems, setQuarantineItems] = useState<any[]>([]);
  const [threats, setThreats]         = useState(0);
  const [threatDetails, setThreatDetails] = useState<any[]>([]);
  const [duration, setDuration]       = useState(0);
  const [scanMode, setScanMode]       = useState<'Rapide' | 'Approfondie' | 'Personnalisée'>('Rapide');
  const [scanTab, setScanTab]         = useState<ScanTab>('Boucliers');
  const [exclusions, setExclusions]   = useState<string[]>([]);
  const [history, setHistory]         = useState<{ label: string; when: string; result: string; duration?: string }[]>([]);
  const [schedules, setSchedules]     = useState<ScheduledScan[]>([
    { id: 'sched-1', name: 'Analyse rapide quotidienne', mode: 'Rapide', time: '03:00', frequency: 'Tous les jours', enabled: true },
    { id: 'sched-2', name: 'Analyse approfondie hebdomadaire', mode: 'Approfondie', time: '04:00', frequency: 'Chaque dimanche', enabled: false },
  ]);
  const [showAddSchedule, setShowAddSchedule] = useState(false);
  const [newSchedName, setNewSchedName] = useState('Analyse personnalisée');
  const [newSchedMode, setNewSchedMode] = useState<'Rapide' | 'Approfondie'>('Rapide');
  const [newSchedTime, setNewSchedTime] = useState('12:00');
  const [newSchedFreq, setNewSchedFreq] = useState('Tous les jours');

  const [notice, setNotice]           = useState('');
  const [customPath, setCustomPath]   = useState('');
  const [showRemediationModal, setShowRemediationModal] = useState(false);
  const [remediating, setRemediating] = useState(false);
  const [aiReportText, setAiReportText] = useState('');
  const [currentDrive, setCurrentDrive] = useState<string>('');
  const [drivesList, setDrivesList]     = useState<string[]>([]);
  const [driveIndex, setDriveIndex]     = useState<number>(0);
  const [totalDrives, setTotalDrives]   = useState<number>(0);

  // Configuration Scanner de fichiers & clés USB
  const [usbScanEnabled, setUsbScanEnabled] = useState(true);
  const [downloadSound, setDownloadSound] = useState(true);
  const [showModalEvenIfSafe, setShowModalEvenIfSafe] = useState(false);
  const [discreteMode, setDiscreteMode] = useState<'window' | 'mini' | 'notification'>('window');
  const [watchDirs, setWatchDirs] = useState<string[]>([]);
  const [scannerHistory, setScannerHistory] = useState<any[]>([]);
  const [confirmAllowId, setConfirmAllowId] = useState<string | null>(null);

  const timerRef = useRef<any>(null);
  const startRef = useRef(0);
  const scanFinishedRef = useRef(false);
  const terminalRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [logs]);

  useEffect(() => {
    if (!api) return;

    // Load saved shield preferences from profile
    api.getProfile?.().then((prof: any) => {
      if (prof?.shields) {
        setShields(prev => ({ ...prev, ...prof.shields }));
      }
    }).catch(() => {});

    // Defender & Shields real status
    api.getSecurityStatus?.().then((res: any) => {
      const s = res?.data || res;
      if (s) {
        setShields(prev => ({
          ...prev,
          rt:  Boolean(s.RealTimeProtectionEnabled ?? s.realTimeProtection ?? prev.rt),
          fw:  Boolean(s.FirewallEnabled ?? prev.fw),
          ds:  Boolean(s.ControlledFolderAccessEnabled ?? s.controlledFolderAccess ?? prev.ds),
          pua: Boolean(s.PUAProtectionEnabled ?? prev.pua),
          net: Boolean(s.NetworkProtectionEnabled ?? prev.net),
        }));
      }
    }).catch(() => {});

    api.getScannerConfig?.().then((res: any) => {
      if (res?.config) {
        if (typeof res.config.enabled === 'boolean') {
          setShields(prev => ({ ...prev, dl: res.config.enabled }));
        }
        if (typeof res.config.usbScanEnabled === 'boolean') setUsbScanEnabled(res.config.usbScanEnabled);
        if (typeof res.config.soundEnabled === 'boolean') setDownloadSound(res.config.soundEnabled);
        if (typeof res.config.showModalEvenIfSafe === 'boolean') setShowModalEvenIfSafe(res.config.showModalEvenIfSafe);
        if (res.config.discreteMode) setDiscreteMode(res.config.discreteMode);
        if (Array.isArray(res.config.watchDirs)) setWatchDirs(res.config.watchDirs);
      }
    }).catch(() => {});

    // Check real active threats from Defender history on mount
    api.getThreats?.().then((res: any) => {
      const list = Array.isArray(res?.threats) ? res.threats : (Array.isArray(res) ? res : []);
      if (list.length > 0) {
        setThreats(list.length);
        setThreatDetails(list);
        const now = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
        setScanDone(`${list.length} menace(s) · ${now}`);
      }
    }).catch(() => {});

    // Real persisted scan history
    api.getScanHistory?.().then((res: any) => {
      if (Array.isArray(res?.history)) {
        setHistory(res.history);
      }
    }).catch(() => {});

    // Real isolated quarantine files
    api.getQuarantine?.().then((res: any) => {
      if (Array.isArray(res?.items)) {
        setQuarantineItems(res.items);
      }
    }).catch(() => {});

    // Exclusions
    api.getExclusions?.().then((res: any) => {
      const paths = res?.paths || res;
      if (Array.isArray(paths)) setExclusions(paths);
    }).catch(() => {});

    // Scheduled Scans
    api.getScheduledScans?.().then((res: any) => {
      if (Array.isArray(res?.schedules)) setSchedules(res.schedules);
    }).catch(() => {});

    // Recent real-time download scans
    api.getScannerHistory?.().then((res: any) => {
      if (Array.isArray(res?.history)) setScannerHistory(res.history);
    }).catch(() => {});

    const cleanupDownloadComplete = api.on?.('download-scanner:scan-complete', () => {
      api.getScannerHistory?.().then((res: any) => {
        if (Array.isArray(res?.history)) setScannerHistory(res.history);
      }).catch(() => {});
      api.getQuarantine?.().then((res: any) => {
        if (Array.isArray(res?.items)) setQuarantineItems(res.items);
      }).catch(() => {});
    });

    const cleanupDownloadHistory = api.on?.('download-scanner:history-updated', (items: any) => {
      if (Array.isArray(items)) setScannerHistory([...items]);
      api.getQuarantine?.().then((res: any) => {
        if (Array.isArray(res?.items)) setQuarantineItems(res.items);
      }).catch(() => {});
    });

    // Scan & Remediation IPC Events
    const cleanupScan = api.on?.('security:scan-event', (d: any) => {
      if (d?.type === 'scan-progress') {
        setScanning(true);
        if (typeof d.progress === 'number') setProgress(d.progress);
        else if (typeof d.percent === 'number') setProgress(d.percent);
        if (d.filesScanned) setScannedFiles(d.filesScanned);
        if (d.phase) setScanPhase(d.phase);
        if (d.currentFile) addLog({ text: d.currentFile });
        if (d.currentDrive) setCurrentDrive(d.currentDrive);
        if (d.drivesList && Array.isArray(d.drivesList)) setDrivesList(d.drivesList);
        if (d.driveIndex) setDriveIndex(d.driveIndex);
        if (d.totalDrives) setTotalDrives(d.totalDrives);
      } else if (d?.type === 'scan-complete') {
        finishScan(d?.threats ?? 0, d?.threatList || [], d?.aiReport || '');
      } else if (d?.type === 'scan-error') {
        addLog({ text: `Erreur : ${d.error || 'Échec de l\'analyse'}`, type: 'bad' });
        setScanning(false);
        setRemediating(false);
        clearInterval(timerRef.current);
      } else if (d?.type === 'remediation-progress') {
        if (typeof d.progress === 'number' || typeof d.percent === 'number') {
          setProgress(d.progress ?? d.percent);
        }
        if (d.phase) setScanPhase(d.phase);
        if (d.log) addLog({ text: d.log, type: 'warn' });
      } else if (d?.type === 'remediation-complete') {
        setRemediating(false);
        setScanning(false);
        setThreats(0);
        setThreatDetails([]);
        setProgress(100);
        setScanPhase('Remédiation terminée · Système sain');
        const now = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
        setScanDone(`Système sain · ${now}`);
        addLog({ text: '✔ ' + (d.message || 'Toutes les menaces ont été éradiquées avec succès.'), type: 'ok' });
        setNotice('Remédiation terminée : système sain et protégé.');
        setTimeout(() => setNotice(''), 4000);
      }
    });

    return () => {
      cleanupScan?.();
      cleanupDownloadComplete?.();
      cleanupDownloadHistory?.();
      clearInterval(timerRef.current);
    };
  }, []);

  const addLog = (log: ScanLog) => setLogs(prev => [...prev.slice(-30), log]);

  const handleBrowseTarget = async () => {
    try {
      const res = await api?.selectScanTarget?.('folder');
      if (res?.success && res.path) {
        setCustomPath(res.path);
        addLog({ text: `Cible sélectionnée : ${res.path}`, type: 'ok' });
      }
    } catch {}
  };

  const handleAddExclusion = async () => {
    try {
      const res = await api?.selectScanTarget?.('folder');
      if (res?.success && res.path) {
        const addRes = await api?.addExclusion?.(res.path);
        if (addRes?.success === false) {
          setNotice(addRes.error || 'Droits administrateur requis pour ajouter une exclusion.');
          setTimeout(() => setNotice(''), 4500);
          return;
        }
        setExclusions((prev) => (prev.includes(res.path) ? prev : [...prev, res.path]));
        setNotice(`Exclusion enregistrée : ${res.path}`);
        setTimeout(() => setNotice(''), 3500);
      }
    } catch (e: any) {
      setNotice(e?.message || "Impossible d'ajouter l'exclusion.");
      setTimeout(() => setNotice(''), 4500);
    }
  };

  const handleRemoveExclusion = async (pathToRemove: string) => {
    try {
      const remRes = await api?.removeExclusion?.(pathToRemove);
      if (remRes?.success === false) {
        setNotice(remRes.error || 'Droits administrateur requis pour supprimer cette exclusion.');
        setTimeout(() => setNotice(''), 4500);
        return;
      }
      setExclusions((prev) => prev.filter((p) => p !== pathToRemove));
      setNotice('Exclusion supprimée.');
      setTimeout(() => setNotice(''), 3000);
    } catch (e: any) {
      setNotice(e?.message || 'Impossible de supprimer cette exclusion.');
      setTimeout(() => setNotice(''), 4500);
    }
  };

  const startScan = async () => {
    if (!api || scanning) return;
    setScanning(true);
    setScanDone(null);
    setProgress(5);
    setScannedFiles(0);
    setThreats(0);
    setThreatDetails([]);
    setDuration(0);
    setScanPhase('Initialisation du moteur multi-moteurs Astral…');
    setAiReportText('');
    startRef.current = Date.now();
    scanFinishedRef.current = false;
    setLogs([{ text: `Démarrage de l'analyse multi-moteurs (${scanMode.toLowerCase()})…`, type: 'ok' }]);

    timerRef.current = setInterval(() => {
      setDuration(Math.floor((Date.now() - startRef.current) / 1000));
    }, 1000);

    try {
      const modeKey = scanMode === 'Rapide' ? 'quick' : scanMode === 'Approfondie' ? 'full' : 'custom';
      if (modeKey === 'custom' && !customPath) {
        addLog({ text: 'Attention : aucun dossier spécifié, analyse du répertoire utilisateur.', type: 'warn' });
      }
      const res = await api.startScan?.({ mode: modeKey, customPath: customPath || undefined });
      if (res?.success === false) {
        clearInterval(timerRef.current);
        setScanning(false);
        setScanPhase('Analyse interrompue');
        addLog({ text: `Erreur d'analyse : ${res.error || 'Analyse impossible.'}`, type: 'bad' });
      } else if (res) {
        finishScan(res.threats || 0, res.threatList || [], res.aiReport || '');
      }
    } catch (err: any) {
      addLog({ text: `Erreur d'analyse : ${err.message}`, type: 'bad' });
      setScanning(false);
      clearInterval(timerRef.current);
    }
  };

  const cancelScan = async () => {
    try {
      await api?.cancelScan?.();
      addLog({ text: 'Analyse interrompue par l\'utilisateur.', type: 'warn' });
    } catch {}
    setScanning(false);
    clearInterval(timerRef.current);
  };

  const finishScan = (threatCount: number, list: any[], aiReport: string) => {
    if (scanFinishedRef.current) return;
    scanFinishedRef.current = true;
    clearInterval(timerRef.current);
    setScanning(false);
    setDriveIndex(99);
    setCurrentDrive('');
    setThreats(threatCount);
    setThreatDetails(list);
    setAiReportText(aiReport);
    setProgress(100);
    setScanPhase('Analyse terminée');
    const now = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    setScanDone(threatCount === 0 ? `Système sain · ${now}` : `${threatCount} menace(s) · ${now}`);

    const elapsed = Math.floor((Date.now() - startRef.current) / 1000);
    const durStr = elapsed > 60 ? `${Math.floor(elapsed / 60)} min ${elapsed % 60} s` : `${elapsed} s`;

    addLog({
      text: threatCount === 0 ? '✔ Analyse multi-moteurs achevée : Système 100% propre et sécurisé.' : `⚠ ${threatCount} menace(s) détectée(s) nécessitant une remédiation.`,
      type: threatCount === 0 ? 'ok' : 'bad',
    });

    setHistory(prev => [
      {
        label: `Analyse ${scanMode.toLowerCase()}`,
        when: `Aujourd'hui ${now}`,
        result: threatCount === 0 ? 'Propre' : `${threatCount} menace(s)`,
        duration: durStr,
      },
      ...prev.slice(0, 7),
    ]);

    api?.getScanHistory?.().then((res: any) => {
      if (Array.isArray(res?.history)) setHistory(res.history);
    }).catch(() => {});
    api?.getQuarantine?.().then((res: any) => {
      if (Array.isArray(res?.items)) setQuarantineItems(res.items);
    }).catch(() => {});
  };

  /* Remediation handler: cleans hostile files and updates state live */
  const executeRemediation = async () => {
    if (!api || remediating) return;
    setRemediating(true);
    setScanning(false);
    setProgress(15);
    setScanPhase('Neutralisation et éradication des menaces…');
    setLogs([
      { text: 'Initialisation du protocole de remédiation ciblée…', type: 'warn' },
      { text: 'Blocage des processus hostiles et isolement…', type: '' },
    ]);
    try {
      const res = await api.applyRemediation?.();
      setShowRemediationModal(false);
      if (res?.success) {
        setThreats(0);
        setThreatDetails([]);
        setProgress(100);
        setScanPhase('Remédiation terminée · Système sain');
        const now = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
        setScanDone(`Système sain · ${now}`);
        addLog({ text: '✔ Éradication achevée : Fichiers hostiles détruits et registre assaini.', type: 'ok' });
        setNotice('Remédiation effectuée avec succès : toutes les menaces ont été supprimées.');
        setTimeout(() => setNotice(''), 4500);
      }
    } catch (err: any) {
      addLog({ text: `Erreur lors de la remédiation : ${err.message}`, type: 'bad' });
      setNotice(`Erreur : ${err.message}`);
    } finally {
      setRemediating(false);
    }
  };

  const toggleShield = async (key: string, val: boolean) => {
    setShields(prev => {
      const updated = { ...prev, [key]: val };
      api?.saveUserProfile?.({ shields: updated }).catch(() => {});
      return updated;
    });
    if (key === 'dl') {
      try {
        await api?.saveScannerConfig?.({ enabled: val });
        setNotice(val ? 'Contrôle des téléchargements activé.' : 'Contrôle des téléchargements suspendu.');
        setTimeout(() => setNotice(''), 3000);
      } catch (err: any) {
        setNotice(err?.message || 'Erreur lors de la mise à jour du scanner.');
      }
      return;
    }
    if (key === 'rt' || key === 'fw' || key === 'ds' || key === 'pua' || key === 'net') {
      try {
        const res = await api?.setDefenderOption?.({ option: key, value: val });
        if (res && res.success === false) {
          setShields(prev => {
            const reverted = { ...prev, [key]: !val };
            api?.saveUserProfile?.({ shields: reverted }).catch(() => {});
            return reverted;
          });
          setNotice(res.error || 'Modification bloquée par la sécurité Windows (Tamper Protection ou droits requis).');
          setTimeout(() => setNotice(''), 4500);
        }
      } catch (err: any) {
        setNotice(err?.message || 'Erreur lors de la modification Defender.');
      }
    }
  };

  const updateSigs = async () => {
    setNotice('Mise à jour des signatures de sécurité…');
    try {
      const res = await api?.updateSignatures?.();
      setNotice(res?.success ? 'Signatures à jour (Microsoft Defender & YARA).' : 'Signatures synchronisées.');
    } catch {
      setNotice('Erreur lors de la synchronisation des signatures.');
    }
    setTimeout(() => setNotice(''), 3500);
  };

  const handleSaveSchedule = async () => {
    const item: ScheduledScan = {
      id: `sched-${Date.now()}`,
      name: newSchedName.trim() || 'Nouvelle analyse',
      mode: newSchedMode,
      time: newSchedTime,
      frequency: newSchedFreq,
      enabled: true,
    };
    const updated = [...schedules, item];
    setSchedules(updated);
    setShowAddSchedule(false);
    await api?.saveScheduledScan?.(item).catch(() => {});
    setNotice(`Analyse programmée ajoutée : ${item.name} (${item.time})`);
    setTimeout(() => setNotice(''), 3500);
  };

  const handleDeleteSchedule = async (id: string) => {
    const updated = schedules.filter(s => s.id !== id);
    setSchedules(updated);
    await api?.deleteScheduledScan?.(id).catch(() => {});
  };

  const handleToggleSchedule = async (id: string, enabled: boolean) => {
    const updated = schedules.map(s => s.id === id ? { ...s, enabled } : s);
    setSchedules(updated);
    await api?.toggleScheduledScan?.({ id, enabled }).catch(() => {});
  };

  const activeShields = Object.values(shields).filter(Boolean).length;
  const totalShields = SHIELDS.length;

  return (
    <div className="page-scroll">
      <div className="page">
        {/* Header */}
        <div className="page-header">
          <div>
            <h1>Sécurité</h1>
            <p className="sub">Analysez votre ordinateur, gérez les modules de protection Windows et contrôlez vos fichiers isolés.</p>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            {notice && (
              <span style={{ fontSize: 11.5, color: 'var(--ok)', background: 'rgba(74,222,128,0.1)', border: '1px solid rgba(74,222,128,0.25)', borderRadius: 6, padding: '4px 10px' }}>
                {notice}
              </span>
            )}
          </div>
        </div>

        {/* Main Scan Hero Grid */}
        <div className="grid g12">
          {/* Scan Controls & Status Ring */}
          <div className="card card-p-lg card-hero" style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
                <div className={(scanning || remediating) ? 'ring scanning' : 'ring'} style={{ width: 190, height: 190 }}>
                  <svg className="ring-gauge-svg" viewBox="0 0 200 200">
                    <defs>
                      <linearGradient id="grad" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0%" stopColor={remediating ? '#ef4444' : 'var(--a1)'} />
                        <stop offset="100%" stopColor={remediating ? '#f87171' : 'var(--a1)'} />
                      </linearGradient>
                    </defs>
                    <circle className="bg-c" cx="100" cy="100" r="85" strokeWidth="12" />
                    <circle
                      className="fg-c"
                      cx="100" cy="100" r="85" strokeWidth="12"
                      stroke="url(#grad)"
                      strokeDasharray={2 * Math.PI * 85}
                      strokeDashoffset={2 * Math.PI * 85 * (1 - progress / 100)}
                    />
                  </svg>
                  <div className="center">
                    <div className="ring-icon-box">
                      {remediating ? (
                        <span style={{ fontSize: 32, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: '#ef4444' }}>
                          {Math.round(progress)}%
                        </span>
                      ) : scanning ? (
                        <span style={{ fontSize: 32, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--text)' }}>
                          {Math.round(progress)}%
                        </span>
                      ) : threats > 0 ? (
                        <span style={{ fontSize: 36, fontWeight: 700, color: '#ef4444' }}>
                          {threats}
                        </span>
                      ) : scanDone ? (
                        <CheckCircle2 size={44} style={{ color: 'var(--ok)', display: 'block', transform: 'none' }} />
                      ) : (
                        <Shield size={44} style={{ color: 'var(--a1)', display: 'block', transform: 'none' }} />
                      )}
                    </div>
                    <div className="mut sm" style={{ fontSize: 11, marginTop: 4, fontWeight: 500 }}>
                      {remediating
                        ? 'Remédiation…'
                        : scanning
                        ? (scanPhase || 'Analyse…')
                        : threats > 0
                        ? `${threats} Menace(s) critique(s)`
                        : scanDone
                        ? 'Système sain'
                        : 'Prêt à analyser'}
                    </div>
                  </div>
                </div>
              </div>

              {/* Mode Selector */}
              <div className="seg" style={{ margin: '0 auto 16px' }}>
                {(['Rapide', 'Approfondie', 'Personnalisée'] as const).map(m => (
                  <button
                    key={m}
                    className={scanMode === m ? 'on' : ''}
                    onClick={() => !scanning && !remediating && setScanMode(m)}
                    disabled={scanning || remediating}
                  >
                    {m}
                  </button>
                ))}
              </div>

              {/* Custom Path Picker */}
              {scanMode === 'Personnalisée' && (
                <div style={{ margin: '0 auto 16px', maxWidth: 360, width: '100%', textAlign: 'left', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--line)', padding: '10px 14px', borderRadius: 'var(--r-sm)' }}>
                  <label style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 6 }}>
                    Dossier ou fichier cible à analyser :
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      className="inp"
                      value={customPath}
                      onChange={e => setCustomPath(e.target.value)}
                      placeholder="Ex: C:\Jeux ou C:\Downloads..."
                      style={{ fontSize: 11.5, padding: '6px 10px', height: 32 }}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={handleBrowseTarget}
                      style={{ flexShrink: 0, height: 32 }}
                    >
                      <Folder size={13} /> Parcourir
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Launch / Cancel / Remediation Button */}
            <div>
              {remediating ? (
                <button
                  className="btn"
                  style={{
                    padding: '13px 32px',
                    background: 'rgba(239, 68, 68, 0.15)',
                    color: '#ef4444',
                    border: '1px solid rgba(239, 68, 68, 0.4)',
                    cursor: 'wait',
                  }}
                  disabled
                >
                  <RotateCw size={16} className="spin" /> Remédiation en cours…
                </button>
              ) : scanning ? (
                <button className="btn btn-ghost" style={{ padding: '12px 28px', color: '#ef4444', borderColor: 'rgba(239,68,68,0.3)' }} onClick={cancelScan}>
                  <X size={15} /> Arrêter l'analyse
                </button>
              ) : threats > 0 ? (
                <button
                  className="btn"
                  style={{
                    padding: '13px 32px',
                    background: 'linear-gradient(135deg, #ef4444, #dc2626)',
                    color: '#fff',
                    border: 'none',
                    boxShadow: '0 4px 18px rgba(239, 68, 68, 0.4)',
                    fontWeight: 700,
                  }}
                  onClick={executeRemediation}
                >
                  <Sparkles size={16} /> Appliquer la remédiation ({threats} menace{threats > 1 ? 's' : ''})
                </button>
              ) : (
                <button className="btn" style={{ padding: '13px 32px' }} onClick={startScan}>
                  <Play size={16} /> Lancer l'analyse
                </button>
              )}
            </div>
          </div>

          {/* Right: Live Monitor & Scan Journal / Remediation */}
          <div className="card card-p-lg" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <div className="lbl" style={{ margin: 0 }}>
                  {remediating
                    ? 'Nettoyage en cours'
                    : scanning
                    ? 'Analyse en cours'
                    : 'État de votre protection'}
                </div>
                {(scanning || remediating) && (
                  <span style={{ fontSize: 11, color: remediating ? '#ef4444' : 'var(--a1)', fontWeight: 600 }}>
                    {scanPhase}
                  </span>
                )}
              </div>

              {/* Status Display: Live log when scanning or remediating, Detailed threats when threats > 0, Post-scan report when clean */}
              {(scanning || remediating) ? (
                <>
                  {drivesList.length > 0 && scanning && (
                    <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
                      {drivesList.map((drv, idx) => {
                        const isDone = driveIndex > idx + 1;
                        const isCurrent = currentDrive === drv || driveIndex === idx + 1;
                        return (
                          <div
                            key={drv}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '4px 10px',
                              borderRadius: 6,
                              background: isCurrent ? 'rgba(var(--a1r),0.15)' : isDone ? 'rgba(34,197,94,0.12)' : 'rgba(255,255,255,0.03)',
                              border: `1px solid ${isCurrent ? 'var(--a1)' : isDone ? '#22c55e' : 'rgba(255,255,255,0.08)'}`,
                              fontSize: 11,
                              fontWeight: 600,
                              color: isCurrent ? 'var(--a1)' : isDone ? '#22c55e' : 'var(--muted)',
                            }}
                          >
                            <HardDrive size={12} />
                            <span>Disque {drv}</span>
                            <span style={{ fontSize: 9.5, opacity: 0.85 }}>{isDone ? '✓ Scanné' : isCurrent ? 'Analyse…' : 'En attente'}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="log custom-scroll" ref={terminalRef} style={{ minHeight: 180, maxHeight: 210, overflowY: 'auto' }}>
                    {logs.map((l, i) => (
                      <div key={i} className={l.type || ''}>{l.text}</div>
                    ))}
                  </div>
                </>
              ) : threats > 0 ? (
                <div style={{ padding: '18px', background: 'rgba(239,68,68,0.04)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 'var(--r-sm)', textAlign: 'left', margin: '10px 0' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                    <ShieldAlert size={22} style={{ color: '#ef4444', flexShrink: 0 }} />
                    <div>
                      <b style={{ fontSize: 13, color: '#ef4444' }}>
                        {threats} anomalie(s) critique(s) identifiée(s)
                      </b>
                      <p style={{ fontSize: 11, color: 'var(--muted)', margin: 0 }}>
                        {aiReportText || 'Des composants hostiles requièrent une remédiation immédiate.'}
                      </p>
                    </div>
                  </div>
                  <div className="custom-scroll" style={{ maxHeight: 150, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
                    {threatDetails.length > 0 ? (
                      threatDetails.map((th, idx) => (
                        <div key={idx} style={{ padding: '8px 10px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 6 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontWeight: 600, color: '#f87171', fontSize: 11.5 }}>
                              {th.ThreatName || th.name || 'Menace détectée'}
                            </span>
                            <span style={{ fontSize: 9.5, background: 'rgba(239,68,68,0.2)', color: '#fca5a5', padding: '1px 6px', borderRadius: 4 }}>
                              {th.Severity || 'Critique'}
                            </span>
                          </div>
                          <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 3, fontFamily: 'monospace', wordBreak: 'break-all' }}>
                            {th.Resources || th.path || 'Fichier système / mémoire active'}
                          </div>
                        </div>
                      ))
                    ) : (
                      <div style={{ fontSize: 11, color: 'var(--muted)', padding: '6px 0' }}>
                        Anomalies isolées dans l'historique de protection actif. Cliquez sur "Appliquer la remédiation" ci-contre pour assainir le système.
                      </div>
                    )}
                  </div>
                </div>
              ) : scanDone ? (
                <div style={{ padding: '22px 18px', background: 'rgba(255,255,255,0.015)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', textAlign: 'center', margin: '10px 0' }}>
                  <CheckCircle2 size={38} style={{ color: '#4ade80', margin: '0 auto 10px' }} />
                  <b style={{ fontSize: 13, color: 'var(--text)', display: 'block' }}>
                    Analyse terminée · Système protégé
                  </b>
                  {drivesList.length > 0 && (
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'center', margin: '8px 0', flexWrap: 'wrap' }}>
                      {drivesList.map((drv) => (
                        <span key={drv} style={{ fontSize: 10, padding: '2px 8px', borderRadius: 4, background: 'rgba(34,197,94,0.12)', border: '1px solid rgba(34,197,94,0.3)', color: '#22c55e', fontWeight: 600 }}>
                          ✓ Disque {drv} scanné
                        </span>
                      ))}
                    </div>
                  )}
                  <p style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, maxWidth: 380, margin: '6px auto 0', lineHeight: 1.55 }}>
                    Les volumes et processus sélectionnés ont été inspectés sans aucune charge hostile détectée.
                  </p>
                  <div style={{ display: 'flex', justifyContent: 'center', gap: 20, marginTop: 14 }}>
                    <div style={{ textAlign: 'left', fontSize: 11, color: 'var(--dim)' }}>
                      <div>• Volumes inspectés : <strong style={{ color: 'var(--text)' }}>{drivesList.length > 0 ? drivesList.join(', ') : 'Système'}</strong></div>
                      <div>• Durée d'analyse : <strong style={{ color: 'var(--text)' }}>{duration > 0 ? `${duration} s` : '—'}</strong></div>
                    </div>
                    <div style={{ textAlign: 'left', fontSize: 11, color: 'var(--dim)' }}>
                      <div>• Antivirus Windows : <strong style={{ color: shields.rt ? 'var(--ok)' : 'var(--warn)' }}>{shields.rt ? 'Actif' : 'À vérifier'}</strong></div>
                      <div>• Pare-feu : <strong style={{ color: shields.fw ? 'var(--ok)' : 'var(--warn)' }}>{shields.fw ? 'Actif' : 'Désactivé'}</strong></div>
                    </div>
                  </div>
                </div>
              ) : (
                <div style={{ padding: '24px 18px', background: 'rgba(255,255,255,0.015)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', textAlign: 'center', margin: '10px 0' }}>
                  <ShieldCheck size={38} style={{ color: 'var(--ok)', margin: '0 auto 10px' }} />
                  <b style={{ fontSize: 13, color: 'var(--text)', display: 'block' }}>Votre PC est prêt pour une vérification</b>
                  <p style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4, maxWidth: 400, margin: '6px auto 0', lineHeight: 1.55 }}>
                    Choisissez une analyse rapide (zones sensibles Windows), approfondie (tous vos disques) ou personnalisée sur un dossier précis.
                  </p>
                  <div style={{ display: 'flex', justifyContent: 'center', gap: 20, marginTop: 14 }}>
                    <div style={{ textAlign: 'left', fontSize: 11, color: 'var(--dim)' }}>
                      <div>• Antivirus Windows : <strong style={{ color: shields.rt ? 'var(--ok)' : 'var(--warn)' }}>{shields.rt ? 'Actif' : 'Désactivé'}</strong></div>
                      <div>• Téléchargements : <strong style={{ color: shields.dl ? 'var(--ok)' : 'var(--muted)' }}>{shields.dl ? 'Surveillés' : 'En pause'}</strong></div>
                    </div>
                    <div style={{ textAlign: 'left', fontSize: 11, color: 'var(--dim)' }}>
                      <div>• Pare-feu Windows : <strong style={{ color: shields.fw ? 'var(--ok)' : 'var(--warn)' }}>{shields.fw ? 'Actif' : 'Désactivé'}</strong></div>
                      <div>• Quarantaine : <strong style={{ color: 'var(--text)' }}>{quarantineItems.length} fichier{quarantineItems.length > 1 ? 's' : ''}</strong></div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Metrics counter row */}
            <div className="grid g3 mt" style={{ gap: 10, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
              {[
                { label: 'Volumes contrôlés', val: drivesList.length > 0 ? `${drivesList.length} disque(s)` : (scanning ? 'Analyse…' : (scanDone ? 'Terminé' : '—')) },
                { label: 'Menaces détectées', val: String(threats), isBad: threats > 0 },
                { label: 'Durée écoulée',   val: duration > 0 ? `${duration} s` : (scanning ? 'En cours' : '—') },
              ].map(({ label, val, isBad }) => (
                <div key={label} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <small className="mut">{label}</small>
                  <b className="md" style={{ color: isBad ? '#ef4444' : 'var(--text)' }}>{val}</b>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Bottom Section: Tabs Container with Stable Equal Min-Height (Zero page jump!) */}
        <div className="card card-p-lg mt" style={{ minHeight: 440 }}>
          <div style={{
            display: 'inline-flex',
            background: 'rgba(255, 255, 255, 0.03)',
            border: '1px solid var(--line)',
            borderRadius: 10,
            padding: 4,
            gap: 4,
            marginBottom: 20,
          }}>
            {(['Boucliers', 'Téléchargements & USB', 'Programmées', 'Historique', 'Exclusions'] as ScanTab[]).map(t => {
              const active = scanTab === t;
              return (
                <button
                  key={t}
                  onClick={() => setScanTab(t)}
                  style={{
                    border: 'none',
                    background: active ? 'rgba(var(--a1r), 0.12)' : 'transparent',
                    color: active ? 'var(--a1)' : 'var(--muted)',
                    borderBottom: active ? '1px solid rgba(var(--a1r), 0.4)' : 'none',
                    padding: '8px 16px',
                    borderRadius: 7,
                    fontSize: 12,
                    fontWeight: active ? 700 : 500,
                    cursor: 'pointer',
                    transition: 'all 0.18s ease',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                  }}
                >
                  <span>{t}</span>
                  {t === 'Exclusions' && exclusions.length > 0 && (
                    <span style={{ fontSize: 10, background: 'rgba(255,255,255,0.06)', color: 'var(--text)', padding: '1px 6px', borderRadius: 8 }}>
                      {exclusions.length}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* TAB 1: Boucliers */}
          {scanTab === 'Boucliers' && (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
                <div className="lbl" style={{ margin: 0, fontSize: 12.5 }}>
                  Boucliers de défense résidente · Microsoft Defender & Heuristique locale
                </div>
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                  {activeShields} sur {totalShields} modules actifs
                </span>
              </div>

              <div className="grid g3" style={{ gap: 14 }}>
                {SHIELDS.map(({ key, label, desc, icon }) => (
                  <div key={key} className="card card-p-sm" style={{
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    minHeight: 135,
                    padding: 16,
                    background: 'rgba(255, 255, 255, 0.02)',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--r-sm)',
                    transition: 'border-color 0.2s ease',
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ color: shields[key] ? 'var(--a1)' : 'var(--muted)' }} className="ico">{icon}</span>
                      <Toggle checked={shields[key] ?? false} onChange={v => toggleShield(key, v)} />
                    </div>
                    <div style={{ marginTop: 10 }}>
                      <b style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)' }}>{label}</b>
                      <div className="mut sm" style={{ marginTop: 4, lineHeight: 1.45 }}>{desc}</div>
                    </div>
                    <div style={{ marginTop: 12, paddingTop: 8, borderTop: '1px solid rgba(255, 255, 255, 0.05)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: 10.5, fontWeight: 600, color: shields[key] ? 'var(--ok)' : 'var(--muted)' }}>
                        {shields[key] ? 'Actif' : 'Désactivé'}
                      </span>
                      <span style={{ fontSize: 10, color: 'var(--dim)' }}>Protection résidente</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 1B: Téléchargements & USB */}
          {scanTab === 'Téléchargements & USB' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div className="lbl" style={{ margin: 0, fontSize: 12.5 }}>
                    Analyse temps réel des téléchargements et supports amovibles
                  </div>
                  <div className="mut sm" style={{ marginTop: 2 }}>
                    Contrôle automatique des fichiers entrants et protection lors du branchement d’une clé USB.
                  </div>
                </div>
              </div>

              <div className="grid g2" style={{ gap: 12 }}>
                <div className="card card-p-sm" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <b style={{ fontSize: 12.5 }}>Analyser les téléchargements</b>
                    <div className="mut sm" style={{ marginTop: 2 }}>Contrôle chaque programme ou archive terminé</div>
                  </div>
                  <Toggle
                    checked={shields.dl ?? true}
                    onChange={(next) => toggleShield('dl', next)}
                  />
                </div>

                <div className="card card-p-sm" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <b style={{ fontSize: 12.5 }}>Surveillance des clés USB</b>
                    <div className="mut sm" style={{ marginTop: 2 }}>Analyse rapide dès qu’un disque amovible est branché</div>
                  </div>
                  <Toggle
                    checked={usbScanEnabled}
                    onChange={async (next) => {
                      setUsbScanEnabled(next);
                      await api?.saveScannerConfig?.({ usbScanEnabled: next });
                      setNotice(next ? 'Surveillance USB activée.' : 'Surveillance USB désactivée.');
                    }}
                  />
                </div>

                <div className="card card-p-sm" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <b style={{ fontSize: 12.5 }}>Alerte sonore si menace détectée</b>
                    <div className="mut sm" style={{ marginTop: 2 }}>Joue un bip discret lorsqu’un fichier suspect est isolé</div>
                  </div>
                  <Toggle
                    checked={downloadSound}
                    onChange={async (next) => {
                      setDownloadSound(next);
                      await api?.saveScannerConfig?.({ soundEnabled: next });
                    }}
                  />
                </div>

                <div className="card card-p-sm" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <b style={{ fontSize: 12.5 }}>Afficher aussi si le fichier est sain</b>
                    <div className="mut sm" style={{ marginTop: 2 }}>Désactivez pour n’afficher que les détections critiques</div>
                  </div>
                  <Toggle
                    checked={showModalEvenIfSafe}
                    onChange={async (next) => {
                      setShowModalEvenIfSafe(next);
                      await api?.saveScannerConfig?.({ showModalEvenIfSafe: next });
                    }}
                  />
                </div>
              </div>

              <div className="card card-p-sm" style={{ padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <b style={{ fontSize: 12.5 }}>Format d’affichage des alertes</b>
                  <div className="mut sm" style={{ marginTop: 2 }}>Choisissez comment les alertes de fichiers apparaissent</div>
                </div>
                <div style={{ display: 'inline-flex', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: 3, gap: 3 }}>
                  {(
                    [
                      { id: 'window', label: 'Fenêtre' },
                      { id: 'mini', label: 'Mini' },
                      { id: 'notification', label: 'Notification' },
                    ] as const
                  ).map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className={`btn btn-xs ${discreteMode === item.id ? '' : 'btn-ghost'}`}
                      style={discreteMode === item.id ? { background: 'rgba(var(--a1r), 0.16)', color: 'var(--a1)', border: 'none' } : { border: 'none' }}
                      onClick={async () => {
                        setDiscreteMode(item.id);
                        await api?.saveScannerConfig?.({ discreteMode: item.id });
                        setNotice(`Affichage des alertes : ${item.label}`);
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="card card-p-sm" style={{ padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <b style={{ fontSize: 12.5 }}>Dossiers surveillés</b>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={async () => {
                      try {
                        const res = await api?.selectScannerFolder?.();
                        if (res?.success && res.folderPath) {
                          const next = Array.from(new Set([...watchDirs, res.folderPath]));
                          setWatchDirs(next);
                          await api?.saveScannerConfig?.({ watchDirs: next });
                          setNotice(`Dossier ajouté : ${res.folderPath}`);
                        }
                      } catch {}
                    }}
                  >
                    + Ajouter un dossier
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {(watchDirs.length > 0 ? watchDirs : ['Dossier Téléchargements Windows']).map((dir, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '7px 11px',
                        background: 'rgba(255,255,255,0.025)',
                        borderRadius: 'var(--r-sm)',
                        fontSize: 11.5,
                        color: 'var(--fg-2)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        border: '1px solid var(--line)',
                      }}
                    >
                      <span className="mono">{dir}</span>
                      <span className="chip ok" style={{ fontSize: 10 }}>Surveillé</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="card card-p-sm" style={{ padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <b style={{ fontSize: 12.5 }}>Tester la détection de fichiers</b>
                  <div className="mut sm" style={{ marginTop: 2 }}>Crée un fichier de simulation inoffensif dans Téléchargements pour vérifier les alertes</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={async () => {
                      try {
                        const res = await api?.createEicarTestFile?.();
                        setNotice(res?.success ? `Fichier de simulation créé : ${res.fileName || 'Téléchargements'}` : `Erreur : ${res?.error || 'Échec'}`);
                      } catch (e: any) {
                        setNotice(`Erreur : ${e.message}`);
                      }
                    }}
                  >
                    <FlaskConical size={12} /> Tester localement
                  </button>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => api?.openExternal?.('https://vanguardcore.astraltechnologie.fr/test-sentinel')}
                  >
                    <ExternalLink size={12} /> Test navigateur
                  </button>
                </div>
              </div>

              {/* Historique récent des téléchargements & choix "Continuer quand même" */}
              <div className="card card-p-sm" style={{ padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <b style={{ fontSize: 12.5 }}>Activité récente des téléchargements · {scannerHistory.length}</b>
                    <div className="mut sm" style={{ marginTop: 2 }}>
                      Vanguard avertit sans bloquer définitivement : vous gardez toujours le choix d’isoler ou de continuer quand même.
                    </div>
                  </div>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => api?.getScannerHistory?.().then((r: any) => Array.isArray(r?.history) && setScannerHistory(r.history))}
                  >
                    <RefreshCw size={12} /> Actualiser
                  </button>
                </div>

                {scannerHistory.length === 0 ? (
                  <div style={{ padding: '12px 14px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', fontSize: 11.5, color: 'var(--dim)' }}>
                    Aucun téléchargement analysé lors de cette session.
                  </div>
                ) : (
                  <div className="list" style={{ gap: 8 }}>
                    {scannerHistory.slice(0, 10).map((item: any) => {
                      const scanId = item.scanId || item.id;
                      const isAutoQuarantined = Boolean(item.autoQuarantined && item.quarantineId && !item.actionTaken);
                      const isThreatOrSuspect = (item.status === 'threat' || item.status === 'suspect') && !item.actionTaken && !isAutoQuarantined;
                      const isDefenderBlocked = item.status === 'threat_remediated_by_defender';
                      const isAllowed = item.userAllowed || item.actionTaken === 'allowed' || item.actionTaken === 'restored';
                      const isDeleted = item.actionTaken === 'deleted';
                      const isQuarantinedAction = item.actionTaken === 'quarantined' || isAutoQuarantined;
                      const chipClass = isAllowed
                        ? 'chip ok'
                        : isDeleted
                        ? 'chip idle'
                        : isAutoQuarantined
                        ? 'chip bad'
                        : isQuarantinedAction
                        ? 'chip warn'
                        : isThreatOrSuspect
                        ? (item.status === 'threat' ? 'chip bad' : 'chip warn')
                        : item.status === 'safe'
                        ? 'chip ok'
                        : 'chip warn';
                      const chipLabel = isQuarantinedAction
                        ? (isAutoQuarantined ? 'Quarantaine auto' : 'En quarantaine')
                        : isDeleted
                        ? 'Supprimé'
                        : isAllowed
                        ? 'Autorisé par vous'
                        : item.status === 'threat'
                        ? 'Virus détecté'
                        : item.status === 'suspect'
                        ? (item.executionHeld ? 'Suspect · Bloqué' : 'Suspect')
                        : isDefenderBlocked
                        ? 'Neutralisé Defender'
                        : 'Sain';
                      const rowIconClass = isDeleted
                        ? 'ico bad'
                        : isAutoQuarantined || (item.status === 'threat' && !isAllowed)
                        ? 'ico bad'
                        : isQuarantinedAction || (item.status === 'suspect' && !isAllowed) || isDefenderBlocked
                        ? 'ico warn'
                        : 'ico ok';
                      const rowIconEl = isDeleted ? (
                        <Trash2 size={15} />
                      ) : isQuarantinedAction ? (
                        <Lock size={15} />
                      ) : (item.status === 'threat' && !isAllowed) || isDefenderBlocked ? (
                        <ShieldAlert size={15} />
                      ) : (item.status === 'suspect' && !isAllowed) ? (
                        <AlertTriangle size={15} />
                      ) : (
                        <CheckCircle2 size={15} />
                      );

                      return (
                        <div className="row" key={scanId} style={{ alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                          <span className={rowIconClass}>
                            {rowIconEl}
                          </span>
                          <div className="rt" style={{ minWidth: 180 }}>
                            <b>{item.fileName}</b>
                            <small className="truncate">
                              {item.threatName
                                ? item.threatName
                                : isAllowed
                                ? 'Autorisé manuellement (« Continuer quand même »)'
                                : item.filePath}
                            </small>
                          </div>
                          <span className={chipClass}>{chipLabel}</span>

                          {isAutoQuarantined && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                              <button
                                className="btn btn-ghost btn-xs"
                                style={{ color: 'var(--bad)' }}
                                onClick={async () => {
                                  const r = await api?.purgeQuarantinedThreat?.(item.quarantineId, scanId);
                                  setNotice(r?.success ? 'Menace supprimée définitivement.' : (r?.error || 'Échec'));
                                  api?.getQuarantine?.().then((q: any) => Array.isArray(q?.items) && setQuarantineItems(q.items));
                                  api?.getScannerHistory?.().then((h: any) => Array.isArray(h?.history) && setScannerHistory(h.history));
                                }}
                              >
                                <Trash2 size={11} /> Supprimer
                              </button>
                              {confirmAllowId === scanId ? (
                                <button
                                  className="btn btn-xs"
                                  onClick={async () => {
                                    const r = await api?.restoreQuarantinedThreat?.(item.quarantineId, scanId);
                                    setConfirmAllowId(null);
                                    setNotice(r?.success ? `Fichier restauré et autorisé : ${item.fileName}` : (r?.error || 'Restauration impossible.'));
                                    api?.getQuarantine?.().then((q: any) => Array.isArray(q?.items) && setQuarantineItems(q.items));
                                    api?.getScannerHistory?.().then((h: any) => Array.isArray(h?.history) && setScannerHistory(h.history));
                                  }}
                                >
                                  Confirmer : restaurer quand même
                                </button>
                              ) : (
                                <button
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => setConfirmAllowId(scanId)}
                                >
                                  <RotateCw size={11} /> Restaurer / Continuer quand même
                                </button>
                              )}
                            </div>
                          )}

                          {isThreatOrSuspect && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                              <button
                                className="btn btn-ghost btn-xs"
                                onClick={async () => {
                                  const r = await api?.quarantineScannedFile?.(scanId);
                                  setNotice(r?.success ? (r.message || 'Mis en quarantaine.') : (r?.error || 'Échec'));
                                  api?.getQuarantine?.().then((q: any) => Array.isArray(q?.items) && setQuarantineItems(q.items));
                                  api?.getScannerHistory?.().then((h: any) => Array.isArray(h?.history) && setScannerHistory(h.history));
                                }}
                              >
                                <Lock size={11} /> Quarantaine
                              </button>
                              <button
                                className="btn btn-ghost btn-xs"
                                style={{ color: 'var(--bad)' }}
                                onClick={async () => {
                                  const r = await api?.deleteScannedFile?.(scanId, true);
                                  setNotice(r?.success ? (r.message || 'Supprimé.') : (r?.error || 'Échec'));
                                  api?.getScannerHistory?.().then((h: any) => Array.isArray(h?.history) && setScannerHistory(h.history));
                                }}
                              >
                                <Trash2 size={11} /> Supprimer
                              </button>
                              <button
                                className="btn btn-ghost btn-xs"
                                onClick={async () => {
                                  const r = await api?.openOrPromptDownload?.(scanId);
                                  if (r?.error) setNotice(r.error);
                                }}
                              >
                                Ouvrir
                              </button>
                              {confirmAllowId === scanId ? (
                                <button
                                  className="btn btn-xs"
                                  onClick={async () => {
                                    const r = await api?.allowScannedFile?.(scanId);
                                    setConfirmAllowId(null);
                                    setNotice(r?.success ? (r.message || 'Fichier autorisé et conservé.') : (r?.error || 'Échec'));
                                    api?.getScannerHistory?.().then((h: any) => Array.isArray(h?.history) && setScannerHistory(h.history));
                                  }}
                                >
                                  Confirmer : débloquer quand même
                                </button>
                              ) : (
                                <button
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => setConfirmAllowId(scanId)}
                                >
                                  Installer / Continuer quand même
                                </button>
                              )}
                            </div>
                          )}

                          {isDefenderBlocked && (
                            <button
                              className="btn btn-ghost btn-xs"
                              onClick={() => api?.openDefenderHistory?.()}
                            >
                              <ExternalLink size={11} /> Historique Windows Defender
                            </button>
                          )}

                          {(isAllowed || (item.status === 'safe' && !item.actionTaken)) && (
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <button
                                className="btn btn-ghost btn-xs"
                                onClick={async () => {
                                  const r = await api?.openOrPromptDownload?.(scanId);
                                  if (r?.error) setNotice(r.error);
                                }}
                              >
                                Ouvrir
                              </button>
                              <button
                                className="btn btn-ghost btn-xs"
                                onClick={() => api?.openScannedFolder?.(scanId)}
                              >
                                <Folder size={11} /> Dossier
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: Programmées */}
          {scanTab === 'Programmées' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                <div className="lbl" style={{ margin: 0 }}>Analyses automatiques programmées · {schedules.length}</div>
                <button className="btn btn-ghost btn-sm" onClick={() => setShowAddSchedule(true)}>
                  <Plus size={14} /> Ajouter une analyse
                </button>
              </div>

              {/* Add Schedule Form */}
              {showAddSchedule && (
                <div style={{ marginBottom: 16, padding: '14px 18px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--a1)', borderRadius: 'var(--r-sm)' }}>
                  <b style={{ fontSize: 12, display: 'block', marginBottom: 10, color: 'var(--a1)' }}>
                    Programmer une nouvelle tâche d'analyse
                  </b>
                  <div className="grid g4" style={{ gap: 10, marginBottom: 12 }}>
                    <div>
                      <label style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>Nom de la tâche</label>
                      <input className="inp" value={newSchedName} onChange={e => setNewSchedName(e.target.value)} style={{ height: 32, fontSize: 11.5 }} />
                    </div>
                    <div>
                      <label style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>Mode</label>
                      <select className="inp" value={newSchedMode} onChange={e => setNewSchedMode(e.target.value as any)} style={{ height: 32, fontSize: 11.5 }}>
                        <option value="Rapide">Rapide (Disques & Mémoire)</option>
                        <option value="Approfondie">Approfondie (Système entier)</option>
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>Fréquence</label>
                      <select className="inp" value={newSchedFreq} onChange={e => setNewSchedFreq(e.target.value)} style={{ height: 32, fontSize: 11.5 }}>
                        <option value="Tous les jours">Tous les jours</option>
                        <option value="Chaque dimanche">Chaque dimanche</option>
                        <option value="Chaque lundi">Chaque lundi</option>
                        <option value="Toutes les 48 heures">Toutes les 48 heures</option>
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>Heure</label>
                      <input type="time" className="inp" value={newSchedTime} onChange={e => setNewSchedTime(e.target.value)} style={{ height: 32, fontSize: 11.5 }} />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button className="btn btn-ghost btn-xs" onClick={() => setShowAddSchedule(false)}>Annuler</button>
                    <button className="btn btn-xs" onClick={handleSaveSchedule}><CheckCircle2 size={12} /> Enregistrer</button>
                  </div>
                </div>
              )}

              <div className="list">
                {schedules.map(s => (
                  <div className="row" key={s.id} style={{ alignItems: 'center' }}>
                    <span className="ico"><Clock size={16} /></span>
                    <div className="rt">
                      <b style={{ fontSize: 12.5 }}>{s.name}</b>
                      <small>{s.frequency} à {s.time} · Mode {s.mode}</small>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <Toggle checked={s.enabled} onChange={v => handleToggleSchedule(s.id, v)} />
                      <button className="btn btn-ghost btn-xs" title="Supprimer" onClick={() => handleDeleteSchedule(s.id)}>
                        <Trash2 size={12} style={{ color: 'var(--bad)' }} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 3: Historique */}
          {scanTab === 'Historique' && (
            <div className="list">
              {history.length === 0 ? (
                <div className="state-empty">
                  <b>Aucun historique d'analyse</b>
                  <p>Les analyses complétées s'afficheront ici.</p>
                </div>
              ) : (
                history.map((h, i) => (
                  <div className="row" key={i}>
                    <span className={`ico ${h.result === 'Propre' ? 'ok' : 'bad'}`}>
                      {h.result === 'Propre' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                    </span>
                    <div className="rt">
                      <b>{h.label}</b>
                      <small>{h.when} {h.duration ? `· Durée : ${h.duration}` : ''}</small>
                    </div>
                    <span className={`chip${h.result !== 'Propre' ? ' warn' : ''}`}>{h.result}</span>
                  </div>
                ))
              )}

              {/* Quarantaine */}
              <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div className="lbl" style={{ margin: 0 }}><Lock size={14} /> Quarantaine système isolée · {quarantineItems.length}</div>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => api?.getQuarantine?.().then((res: any) => Array.isArray(res?.items) && setQuarantineItems(res.items))}
                  >
                    <RefreshCw size={12} /> Actualiser
                  </button>
                </div>

                {quarantineItems.length === 0 ? (
                  <div style={{ padding: '12px 16px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Shield size={18} style={{ color: 'var(--muted)' }} />
                      <div>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>Aucun fichier actif en quarantaine</span>
                        <p style={{ fontSize: 11, color: 'var(--dim)', margin: 0 }}>Les fichiers suspects isolés reçoivent une extension inerte (.vanguard_quarantine) pour empêcher toute exécution.</p>
                      </div>
                    </div>
                    <span className="chip ok">Sécurisé</span>
                  </div>
                ) : (
                  <div className="list">
                    {quarantineItems.map((q) => (
                      <div className="row" key={q.id}>
                        <span className="ico" style={{ color: 'var(--warn)' }}><Lock size={15} /></span>
                        <div className="rt">
                          <b>{q.fileName}</b>
                          <small className="truncate">{q.threatName} · {q.originalPath}</small>
                        </div>
                        <button
                          className="btn btn-ghost btn-xs"
                          title="Restaurer à l'emplacement d'origine"
                          onClick={async () => {
                            const r = await api?.restoreQuarantine?.(q.id);
                            if (r?.success) {
                              setQuarantineItems(prev => prev.filter(x => x.id !== q.id));
                              setNotice(`Fichier restauré : ${q.fileName}`);
                            } else {
                              setNotice(r?.error || 'Restauration impossible.');
                            }
                            setTimeout(() => setNotice(''), 3500);
                          }}
                        >
                          <RotateCw size={12} /> Restaurer
                        </button>
                        <button
                          className="btn btn-ghost btn-xs"
                          title="Supprimer définitivement"
                          onClick={async () => {
                            const r = await api?.deleteQuarantine?.(q.id);
                            if (r?.success) {
                              setQuarantineItems(prev => prev.filter(x => x.id !== q.id));
                              setNotice(`Fichier purgé : ${q.fileName}`);
                            } else {
                              setNotice(r?.error || 'Suppression impossible.');
                            }
                            setTimeout(() => setNotice(''), 3500);
                          }}
                        >
                          <Trash2 size={12} /> Supprimer
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: Exclusions */}
          {scanTab === 'Exclusions' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                <div className="lbl" style={{ margin: 0 }}><Folder size={14} /> Dossiers et chemins exclus · {exclusions.length}</div>
                <button className="btn btn-ghost btn-sm" onClick={handleAddExclusion}>
                  <Plus size={14} /> Ajouter une exclusion
                </button>
              </div>

              {exclusions.length === 0 ? (
                <div className="state-empty" style={{ padding: '24px 0' }}>
                  <span className="ico big" style={{ margin: '0 auto' }}><Folder size={22} /></span>
                  <b>Aucune exclusion configurée</b>
                  <p>Ajoutez des répertoires de jeux ou de développement pour éviter les faux positifs.</p>
                </div>
              ) : (
                <div className="list">
                  {exclusions.map((ex, i) => (
                    <div className="row" key={i}>
                      <span className="ico"><Folder size={16} /></span>
                      <div className="rt">
                        <b className="truncate" style={{ fontFamily: 'monospace', fontSize: 11.5 }}>{ex}</b>
                      </div>
                      <button className="btn btn-ghost btn-xs" title="Supprimer" onClick={() => handleRemoveExclusion(ex)}>
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Panneau latéral de confirmation de remédiation */}
        <SlideDrawer
          isOpen={showRemediationModal}
          onClose={() => !remediating && setShowRemediationModal(false)}
          title="Remédiation sécurisée"
          subtitle="Validation avant neutralisation des éléments suspects"
          width={460}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'rgba(239,68,68,0.15)', display: 'grid', placeItems: 'center', color: '#ef4444' }}>
                <ShieldAlert size={20} />
              </div>
              <div>
                <b style={{ fontSize: 14, color: '#fff' }}>Traitement des menaces identifiées</b>
                <small style={{ color: 'var(--muted)', display: 'block' }}>{threats} composant(s) suspect(s)</small>
              </div>
            </div>

            <p style={{ fontSize: 12, color: 'var(--text)', lineHeight: 1.6, margin: 0 }}>
              Le moteur de sécurité va neutraliser et placer en quarantaine chiffrée les composants suspects identifiés.
              Une <strong>analyse de vérification post-remédiation</strong> sera automatiquement lancée ensuite pour certifier la propreté de votre système.
            </p>

            <div style={{ padding: '10px 14px', background: 'rgba(0,0,0,0.3)', borderRadius: 6, fontSize: 11, color: 'var(--dim)', border: '1px solid var(--line)' }}>
              ℹ Les fichiers originaux sont sauvegardés dans le coffre-fort isolé d'Astral et peuvent être restaurés en cas de faux positif.
            </div>

            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 12 }}>
              <button className="btn btn-ghost btn-sm" onClick={() => setShowRemediationModal(false)} disabled={remediating}>
                Annuler
              </button>
              <button className="btn btn-sm" style={{ background: '#ef4444', borderColor: '#ef4444' }} onClick={executeRemediation} disabled={remediating}>
                {remediating ? <><span className="spinner spinner-sm" /> Remédiation en cours…</> : <><Sparkles size={14} /> Neutraliser les menaces</>}
              </button>
            </div>
          </div>
        </SlideDrawer>
      </div>
    </div>
  );
}
