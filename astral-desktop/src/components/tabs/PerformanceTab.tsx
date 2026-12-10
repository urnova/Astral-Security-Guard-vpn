import { useState, useEffect, useRef } from 'react';
import {
  Zap,
  HardDrive,
  Cpu,
  Trash2,
  CheckCircle2,
  RotateCw,
  Search,
  Database,
  Check,
  Monitor,
  ExternalLink,
  Calendar,
  Clock,
  X,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Power,
} from 'lucide-react';
import { useSystem } from '../../context/SystemContext';

const api = (window as any).vanguard;

interface HardwareGpu {
  id?: string;
  name: string;
  driverVersionRaw?: string;
  driverVersionDisplay?: string;
  driverDate?: string;
  manufacturer?: string;
  isVirtual?: boolean;
  isPrimary?: boolean;
  driverUrl?: string;
}

interface HardwareInfo {
  gpu?: string;
  gpus?: HardwareGpu[];
  driverVersion?: string;
  gpuUrl?: string;
  motherboard?: string;
  motherboardManufacturer?: string;
  biosVersion?: string;
  biosDate?: string;
  biosUrl?: string;
  cpuName?: string;
  cpuCores?: number;
  ramGB?: number;
}

interface StartupApp {
  name: string;
  rawName?: string;
  command?: string;
  location?: string;
  publisher: string;
  impact: string;
  impactLabel?: string;
  enabled: boolean;
}

interface CleanItem {
  id: string;
  label: string;
  size: string;
  sizeDisplay?: string;
  desc: string;
  bytes: number;
  selected: boolean;
  inaccessible?: boolean;
  warning?: string;
}

interface PhysicalDisk {
  diskNumber?: number;
  model?: string;
  FriendlyName?: string;
  mediaType: string;
  MediaType?: string;
  busType?: string;
  sizeGB: number;
  usedGB?: number;
  freeGB?: number;
  usedPercent?: number;
  health: string;
  status?: string;
  HealthStatus?: string;
  healthStatusText?: string;
  isSystemDisk?: boolean;
  driveLetters?: string;
  volumeLabel?: string;
  partitionStyle?: string;
  volumes?: Array<{ driveLetter?: string; fileSystem?: string; healthStatus?: string }>;
}

type Tone = 'ok' | 'warn' | 'bad';
type MaintSubTab = 'nettoyage' | 'automatisation' | 'materiel' | 'demarrage';

const TONE_VAR: Record<Tone, string> = { ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)' };

function toneBg(t: Tone, pct: number): string {
  const rgb = t === 'ok' ? '104, 184, 148' : t === 'warn' ? '214, 173, 104' : '223, 133, 133';
  return `rgba(${rgb}, ${(pct / 100).toFixed(2)})`;
}

function reportTone(report: any): Tone {
  if (!report) return 'ok';
  if (report.success) return 'ok';
  if (report.deletedFilesCount > 0 || report.partial) return 'warn';
  return 'bad';
}

function driveLetterOf(disk: PhysicalDisk): string | null {
  const raw = disk.driveLetters || disk.volumes?.[0]?.driveLetter || '';
  const m = String(raw).match(/[A-Za-z]/);
  return m ? `${m[0].toUpperCase()}:` : null;
}

function Ring({ size, val, label }: { size: number; val: number; label?: React.ReactNode }) {
  const clamped = Math.max(0, Math.min(1, val || 0));
  const r = 42;
  const circ = 2 * Math.PI * r;
  const strokeColor = clamped > 0.9 ? 'var(--bad)' : clamped > 0.75 ? 'var(--warn)' : 'var(--a1)';

  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg viewBox="0 0 100 100" style={{ width: '100%', height: '100%', transform: 'rotate(-90deg)' }}>
        <circle cx="50" cy="50" r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="8" />
        <circle
          cx="50"
          cy="50"
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth="8"
          strokeDasharray={circ}
          strokeDashoffset={circ * (1 - clamped)}
          strokeLinecap="round"
          style={{ transition: 'stroke-dashoffset 0.5s ease' }}
        />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}>
        {label}
      </div>
    </div>
  );
}

export default function PerformanceTab({ gamingActive }: { gamingActive?: boolean }) {
  const { metrics } = useSystem();
  const [subTab, setSubTab] = useState<MaintSubTab>('nettoyage');

  const [cleanItems, setCleanItems] = useState<CleanItem[]>([]);
  const [startupApps, setStartupApps] = useState<StartupApp[]>([]);
  const [physicalDisks, setPhysicalDisks] = useState<PhysicalDisk[]>([]);
  const [primaryDisk, setPrimaryDisk] = useState<{
    total: number;
    free: number;
    usedPct: number;
    model: string;
    health: string;
  } | null>(null);

  const [maintaining, setMaintaining] = useState(false);
  const [cleanProgress, setCleanProgress] = useState(-1);
  const [cleanMsg, setCleanMsg] = useState('');
  const [noticeState, setNoticeState] = useState<{ text: string; tone: Tone }>({ text: '', tone: 'ok' });
  const notice = noticeState.text;
  const setNotice = (text: string, tone?: Tone) =>
    setNoticeState({ text, tone: tone ?? (/^(Erreur|Échec|Impossible)/.test(text) ? 'bad' : 'ok') });
  const [emptyBinConfirmed, setEmptyBinConfirmed] = useState(false);
  const [diskEmptyBin, setDiskEmptyBin] = useState(false);
  const [selectedTotal, setSelectedTotal] = useState('0 Mo');
  const [startupSearch, setStartupSearch] = useState('');
  const [loadingDisks, setLoadingDisks] = useState(true);
  const [loadingClean, setLoadingClean] = useState(true);
  const [maintLogs, setMaintLogs] = useState<string[]>([]);
  const [showMaintLogs, setShowMaintLogs] = useState(false);
  const [lastReport, setLastReport] = useState<any | null>(null);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [showConfirmModal, setShowConfirmModal] = useState(false);

  const [schedule, setSchedule] = useState({
    enabled: true,
    frequency: 'weekly' as 'daily' | 'weekly' | 'monthly',
    time: '03:00',
    dayOfWeek: 3,
    dayOfMonth: 1,
    cleanRecycleBin: false,
  });
  const [nextRunText, setNextRunText] = useState('Calcul en cours…');

  const [gpuUpdate, setGpuUpdate] = useState<{
    checking: boolean;
    checked: boolean;
    updateAvailable: boolean;
    currentVersion?: string;
    latestVersion?: string;
    releaseDate?: string;
    downloadUrl?: string;
    fileSizeMB?: number;
    error?: string;
  }>({ checking: false, checked: false, updateAvailable: false });

  const [gpuDownload, setGpuDownload] = useState<{
    downloading: boolean;
    percent: number;
    transferredMB: number;
    totalMB: number;
    downloaded: boolean;
    filePath?: string;
    error?: string;
  }>({ downloading: false, percent: 0, transferredMB: 0, totalMB: 0, downloaded: false });

  const [gpuInstalling, setGpuInstalling] = useState(false);

  const [showDiskOptModal, setShowDiskOptModal] = useState(false);
  const [selectedDiskForOpt, setSelectedDiskForOpt] = useState<PhysicalDisk | null>(null);
  const [diskJunkScanResult, setDiskJunkScanResult] = useState<any | null>(null);
  const [diskJunkScanning, setDiskJunkScanning] = useState(false);
  const [diskJunkCleaning, setDiskJunkCleaning] = useState(false);
  const [diskJunkNotice, setDiskJunkNotice] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const diskJunkCleaningRef = useRef(false);
  const maintainingRef = useRef(false);
  const confirmPanelRef = useRef<HTMLDivElement>(null);
  const maintTerminalRef = useRef<HTMLDivElement>(null);

  const cpu = Math.round(metrics?.cpuPercent ?? 0);
  const ram =
    metrics?.ramPercent !== undefined && metrics.ramPercent > 0
      ? Math.round(metrics.ramPercent)
      : metrics?.ramTotal && metrics.ramTotal > 0
      ? Math.round((metrics.ramUsed / metrics.ramTotal) * 100)
      : 0;

  useEffect(() => {
    if (maintTerminalRef.current) {
      maintTerminalRef.current.scrollTop = maintTerminalRef.current.scrollHeight;
    }
  }, [maintLogs]);

  useEffect(() => {
    if (showConfirmModal) confirmPanelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [showConfirmModal]);

  useEffect(() => {
    loadData();

    const cleanupMaint = api?.on?.('perf:maintenance-progress', (d: any) => {
      if (typeof d.percent === 'number') setCleanProgress(d.percent);
      if (d.message) {
        setCleanMsg(d.message);
        const nowStr = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        setMaintLogs((prev) => [...prev.slice(-40), `[${nowStr}] ${d.message}`]);
      }
    });

    const cleanupGpuProg = api?.on?.('perf:gpu-download-progress', (d: any) => {
      setGpuDownload((prev) => ({
        ...prev,
        percent: typeof d.percent === 'number' ? d.percent : prev.percent,
        transferredMB: typeof d.transferredMB === 'number' ? d.transferredMB : prev.transferredMB,
        totalMB: typeof d.totalMB === 'number' ? d.totalMB : prev.totalMB,
      }));
    });

    return () => {
      cleanupMaint?.();
      cleanupGpuProg?.();
    };
  }, []);

  const loadData = () => {
    loadCleanupData();
    loadStartupData();
    loadDisksData();
    loadHardwareData();
    loadScheduleData();
  };

  const loadCleanupData = () => {
    if (!api) return;
    setLoadingClean(true);
    api.getCleanupItems?.()
      .then((items: any[]) => {
        setLoadingClean(false);
        if (Array.isArray(items) && items.length > 0) {
          const mapped: CleanItem[] = items.map((i) => ({
            id: i.id,
            label: i.label,
            size: i.sizeDisplay || i.size || '0 Mo',
            sizeDisplay: i.sizeDisplay || i.size || '0 Mo',
            desc: i.desc || '',
            bytes: i.bytes || 0,
            selected: i.inaccessible ? false : i.selected !== false,
            inaccessible: Boolean(i.inaccessible),
            warning: i.warning,
          }));
          setCleanItems(mapped);
          updateTotal(mapped);
        } else {
          setCleanItems([]);
          setSelectedTotal('0 Mo');
        }
      })
      .catch(() => {
        setLoadingClean(false);
        setCleanItems([]);
        setSelectedTotal('0 Mo');
      });
  };

  const loadStartupData = async () => {
    try {
      let apps = await api?.getStartupApps?.();
      if (!Array.isArray(apps) || apps.length === 0) {
        apps = await api?.getStartup?.();
      }
      if (Array.isArray(apps) && apps.length > 0) {
        setStartupApps(
          apps.map((a) => ({
            name: a.name || a.Name,
            rawName: a.rawName,
            command: a.command || a.Command,
            location: a.location || a.Location,
            publisher: a.publisher || 'Éditeur système',
            impact: a.impact || 'm',
            impactLabel: a.impactLabel || (a.impact === 'h' ? 'ÉLEVÉ' : a.impact === 'l' ? 'FAIBLE' : 'MOYEN'),
            enabled: a.enabled !== false,
          }))
        );
      }
    } catch {}
  };

  const loadDisksData = () => {
    if (!api) return;
    setLoadingDisks(true);
    api.getDiskHealth?.()
      .then((res: any) => {
        setLoadingDisks(false);
        if (res?.success && Array.isArray(res.disks)) {
          setPhysicalDisks([...res.disks]);
        }
      })
      .catch(() => setLoadingDisks(false));

    api.getDiskInfo?.()
      .then((d: any) => {
        if (d) {
          setPrimaryDisk({
            total: d.total,
            free: d.free,
            usedPct: d.usedPercent || d.percent || 0,
            model: d.model || 'Disque principal (C:)',
            health: d.health || 'En bonne santé',
          });
        }
      })
      .catch(() => {});
  };

  const loadHardwareData = () => {
    api?.getHardwareInfo?.()
      .then((res: any) => {
        if (res?.success && res.hardware) {
          setHardware(res.hardware);
        }
      })
      .catch(() => {});
  };

  const loadScheduleData = async () => {
    try {
      const res = await api?.getMaintenanceSchedule?.();
      if (res?.success && res.schedule) {
        setSchedule(res.schedule);
        if (res.nextRun?.formattedText) {
          setNextRunText(res.nextRun.formattedText);
        }
      }
    } catch {}
  };

  const handleUpdateSchedule = async (partial: any) => {
    const updated = { ...schedule, ...partial };
    setSchedule(updated);
    try {
      const res = await api?.saveMaintenanceSchedule?.(updated);
      if (res?.success && res.nextRun?.formattedText) {
        setNextRunText(res.nextRun.formattedText);
      }
    } catch {}
  };

  const updateTotal = (items: CleanItem[]) => {
    const bytes = items.filter((i) => i.selected && !i.inaccessible).reduce((s, i) => s + i.bytes, 0);
    if (bytes === 0) {
      setSelectedTotal('0 Mo');
    } else if (bytes < 1e9) {
      setSelectedTotal(`${(bytes / 1e6).toFixed(1)} Mo`);
    } else {
      setSelectedTotal(`${(bytes / 1e9).toFixed(1)} Go`);
    }
  };

  const toggleItem = (i: number) => {
    setCleanItems((prev) => {
      const n = prev.map((item, idx) => {
        if (idx === i) {
          if (item.inaccessible) return item;
          return { ...item, selected: !item.selected };
        }
        return item;
      });
      updateTotal(n);
      return n;
    });
  };

  const toggleAllCleanup = (val: boolean) => {
    setCleanItems((prev) => {
      const n = prev.map((item) => (item.inaccessible ? item : { ...item, selected: val }));
      updateTotal(n);
      return n;
    });
  };

  const handleLaunchCleanupClick = () => {
    if (!api || maintaining || maintainingRef.current || diskJunkCleaningRef.current) return;
    if (gamingActive) {
      setNotice('Nettoyage mis en pause pendant votre partie en cours.', 'warn');
      setTimeout(() => setNotice(''), 4000);
      return;
    }
    const selected = cleanItems.filter((i) => i.selected && !i.inaccessible);
    if (selected.length === 0) {
      setNotice('Sélectionnez au moins un élément à nettoyer.', 'warn');
      setTimeout(() => setNotice(''), 3000);
      return;
    }
    setEmptyBinConfirmed(false);
    setShowConfirmModal(true);
  };

  const handleCheckGpuUpdate = async () => {
    const primaryGpu = hardware?.gpus?.find((g) => g.isPrimary) || hardware?.gpus?.[0];
    if (!primaryGpu || gpuUpdate.checking) return;
    setGpuUpdate((prev) => ({ ...prev, checking: true, error: undefined }));
    try {
      const res = await api?.checkGpuDriverUpdate?.(primaryGpu);
      if (res?.success) {
        setGpuUpdate({
          checking: false,
          checked: true,
          updateAvailable: Boolean(res.updateAvailable),
          currentVersion: res.currentVersion,
          latestVersion: res.latestVersion,
          releaseDate: res.releaseDate,
          downloadUrl: res.downloadUrl,
          fileSizeMB: res.fileSizeMB,
        });
      } else {
        setGpuUpdate({
          checking: false,
          checked: true,
          updateAvailable: false,
          error: res?.error || 'Vérification indisponible pour cette carte graphique.',
        });
      }
    } catch (err: any) {
      setGpuUpdate({ checking: false, checked: true, updateAvailable: false, error: err.message });
    }
  };

  const handleDownloadGpuUpdate = async () => {
    if (!gpuUpdate.downloadUrl || gpuDownload.downloading) return;
    setGpuDownload({
      downloading: true,
      percent: 0,
      transferredMB: 0,
      totalMB: gpuUpdate.fileSizeMB || 0,
      downloaded: false,
    });
    try {
      const res = await api?.downloadGpuDriver?.({
        downloadUrl: gpuUpdate.downloadUrl || '',
        version: gpuUpdate.latestVersion || '',
      });
      if (res?.success) {
        setGpuDownload((prev) => ({ ...prev, downloading: false, downloaded: true, filePath: res.filePath }));
        setNotice('Pilote NVIDIA téléchargé. Vous pouvez lancer son installation.');
        setTimeout(() => setNotice(''), 5000);
      } else {
        setGpuDownload((prev) => ({ ...prev, downloading: false, error: res?.error || 'Téléchargement impossible.' }));
      }
    } catch (err: any) {
      setGpuDownload((prev) => ({ ...prev, downloading: false, error: err.message }));
    }
  };

  const handleLaunchGpuInstaller = async () => {
    if (gpuInstalling) return;
    setGpuInstalling(true);
    try {
      const res = await api?.launchGpuDriverInstaller?.({ filePath: gpuDownload.filePath || '' });
      if (res?.success) {
        setNotice("L'installateur NVIDIA s'est ouvert. Suivez les étapes à l'écran.");
        setTimeout(() => setNotice(''), 7000);
      } else {
        setNotice(res?.error || "Impossible d'ouvrir l'installateur.");
        setTimeout(() => setNotice(''), 5000);
      }
    } catch (err: any) {
      setNotice(`Erreur : ${err.message}`);
      setTimeout(() => setNotice(''), 5000);
    } finally {
      setGpuInstalling(false);
    }
  };

  const executeCleanup = async () => {
    if (maintainingRef.current || diskJunkCleaningRef.current) return;
    const selectedIds = cleanItems.filter((i) => i.selected && !i.inaccessible).map((i) => i.id);
    if (selectedIds.length === 0 || (selectedIds.includes('recycleBin') && !emptyBinConfirmed)) return;

    maintainingRef.current = true;
    setShowConfirmModal(false);
    setMaintaining(true);
    setCleanProgress(5);
    setCleanMsg('Préparation du nettoyage…');
    setLastReport(null);
    const nowStr = () => new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setMaintLogs([`[${nowStr()}] Démarrage du nettoyage`]);

    try {
      const report = await api.runCleanup?.({ items: selectedIds });
      setCleanProgress(100);
      if (report && !report.error && typeof report.deletedFilesCount === 'number') {
        setLastReport(report);
        const freed = report.freedDisplay || '0 Mo';
        const problems: string[] = Array.isArray(report.errors) ? report.errors : [];
        const incomplete = !report.success || report.partial;
        setCleanMsg(incomplete ? `Nettoyage partiel — ${freed} libérés` : `Nettoyage terminé — ${freed} libérés`);
        setNotice(
          `${incomplete ? (reportTone(report) === 'bad' ? 'Nettoyage bloqué' : 'Nettoyage partiel') : 'Nettoyage terminé'} : ${report.deletedFilesCount} fichier(s) supprimé(s), ${freed}.`,
          reportTone(report)
        );
        setMaintLogs((prev) => [
          ...prev,
          `[${nowStr()}] [${incomplete ? 'PARTIEL' : 'OK'}] ${report.deletedFilesCount} fichier(s) nettoyé(s) (${freed}).`,
          `[${nowStr()}] Éléments ignorés (en cours d'utilisation) : ${report.skippedFilesCount || 0}.`,
          ...problems.map((p) => `[${nowStr()}] [INFO] ${p}`),
        ]);
        loadCleanupData();
        loadDisksData();
      } else {
        const message = report?.error || 'Aucun fichier n’a pu être nettoyé.';
        setCleanMsg(message);
        setLastReport(null);
        setMaintLogs((prev) => [...prev, `[${nowStr()}] [ERREUR] ${message}`]);
        setNotice(message, 'bad');
      }
    } catch (err: any) {
      setCleanMsg(`Erreur : ${err.message}`);
      setMaintLogs((prev) => [...prev, `[${nowStr()}] [ERREUR] ${err.message}`]);
      setNotice(`Erreur : ${err.message}`, 'bad');
    } finally {
      maintainingRef.current = false;
      setMaintaining(false);
      setTimeout(() => setNotice(''), 7000);
    }
  };

  const openDiskOptimizer = async (disk: PhysicalDisk) => {
    setSelectedDiskForOpt(disk);
    setShowDiskOptModal(true);
    setDiskJunkScanResult(null);
    setDiskJunkNotice(null);
    setDiskEmptyBin(false);
    const letter = driveLetterOf(disk);
    if (!letter) {
      setDiskJunkScanning(false);
      setDiskJunkNotice({ tone: 'error', text: "Ce lecteur n'a pas de lettre attribuée sous Windows." });
      return;
    }
    setDiskJunkScanning(true);
    try {
      const res = await api?.scanDiskJunk?.(letter);
      setDiskJunkScanResult(res);
    } catch {
      setDiskJunkNotice({ tone: 'error', text: "Impossible d'analyser ce disque." });
    } finally {
      setDiskJunkScanning(false);
    }
  };

  const cleanDiskJunk = async () => {
    if (!selectedDiskForOpt || diskJunkCleaningRef.current || maintainingRef.current) return;
    const letter = driveLetterOf(selectedDiskForOpt);
    if (!letter) return;
    diskJunkCleaningRef.current = true;
    setDiskJunkCleaning(true);
    setDiskJunkNotice(null);
    try {
      const res = await api?.cleanDiskJunk?.(letter, { emptyRecycleBin: diskEmptyBin });
      if (res?.success) {
        setDiskJunkNotice({ tone: 'ok', text: res.message || 'Espace disque libéré.' });
      } else if (res?.partial || res?.deletedFilesCount > 0) {
        setDiskJunkNotice({ tone: 'warn', text: `${res.message || 'Nettoyage partiel.'} ${(res.errors || []).join(' ')}`.trim() });
      } else {
        setDiskJunkNotice({ tone: 'error', text: res?.error || 'Aucun fichier supprimé sur ce volume.' });
      }
      loadDisksData();
      const rescan = await api?.scanDiskJunk?.(letter);
      if (rescan) setDiskJunkScanResult(rescan);
    } catch (err: any) {
      setDiskJunkNotice({ tone: 'error', text: `Erreur : ${err.message}` });
    } finally {
      diskJunkCleaningRef.current = false;
      setDiskJunkCleaning(false);
    }
  };

  const toggleStartup = async (i: number, val: boolean) => {
    const app = startupApps[i];
    setStartupApps((prev) => prev.map((a, idx) => (idx === i ? { ...a, enabled: val } : a)));
    try {
      const res = await api?.setStartupApp?.({
        name: app.name,
        rawName: app.rawName || app.name,
        location: app.location || 'HKCU',
        command: app.command,
        enabled: val,
      });
      if (res && !res.success) {
        setStartupApps((prev) => prev.map((a, idx) => (idx === i ? { ...a, enabled: !val } : a)));
        setNotice(res.error || 'Modification refusée pour ce programme.', 'bad');
        setTimeout(() => setNotice(''), 5000);
      }
    } catch (err: any) {
      setStartupApps((prev) => prev.map((a, idx) => (idx === i ? { ...a, enabled: !val } : a)));
      setNotice(`Erreur : ${err.message}`, 'bad');
      setTimeout(() => setNotice(''), 5000);
    }
  };

  const filteredApps = startupApps.filter(
    (a) =>
      a.name.toLowerCase().includes(startupSearch.toLowerCase()) ||
      (a.publisher && a.publisher.toLowerCase().includes(startupSearch.toLowerCase()))
  );

  const selectedCount = cleanItems.filter((i) => i.selected && !i.inaccessible).length;
  const activeStartupCount = startupApps.filter((a) => a.enabled).length;

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 40 }}>
        {/* En-tête */}
        <div className="page-header" style={{ marginBottom: 18 }}>
          <div>
            <h1>Maintenance & Matériel</h1>
            <p className="sub">Libérez de l’espace disque, automatisez l’entretien et vérifiez la santé de vos composants.</p>
          </div>
          {notice && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                background: toneBg(noticeState.tone, 14),
                border: `1px solid ${toneBg(noticeState.tone, 38)}`,
                color: TONE_VAR[noticeState.tone],
                borderRadius: 'var(--r-sm)',
                padding: '7px 14px',
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {noticeState.tone === 'ok' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
              <span>{notice}</span>
            </div>
          )}
        </div>

        {/* Synthèse matérielle rapide */}
        <div className="grid g3" style={{ gap: 14, marginBottom: 20 }}>
          {[
            {
              label: 'Processeur',
              val: cpu / 100,
              display: `${cpu}%`,
              sub: `${hardware?.cpuCores || metrics?.cpuCores || '—'} cœurs · ${(hardware?.cpuName || 'CPU Windows').split('@')[0].trim()}`,
            },
            {
              label: 'Mémoire vive (RAM)',
              val: ram / 100,
              display: `${ram}%`,
              sub: (() => {
                const usedGB = metrics?.ramUsed ?? 0;
                const totalGB = metrics?.ramTotal || hardware?.ramGB || 0;
                if (totalGB <= 0) return 'Mesure en cours…';
                return usedGB > 0 ? `${usedGB.toFixed(1)} / ${totalGB.toFixed(1)} Go utilisés` : `${totalGB.toFixed(1)} Go installés`;
              })(),
            },
            {
              label: 'Disque principal (C:)',
              val: (primaryDisk?.usedPct || 0) / 100,
              display: `${Math.round(primaryDisk?.usedPct || 0)}%`,
              sub: primaryDisk ? `${(primaryDisk.free / 1e9).toFixed(0)} Go disponibles` : 'Lecture du disque…',
            },
          ].map(({ label, val, display, sub }) => (
            <div key={label} className="card card-hov" style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '16px 18px' }}>
              <Ring size={78} val={val} label={<div className="md" style={{ fontSize: 16 }}>{display}</div>} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="lbl" style={{ margin: '0 0 3px 0', fontSize: 10.5 }}>{label}</div>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg-1)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {sub}
                </div>
                <div style={{ marginTop: 6 }}>
                  <span className={`chip ${val > 0.9 ? 'bad' : val > 0.75 ? 'warn' : 'ok'}`} style={{ fontSize: 10 }}>
                    {val > 0.9 ? 'Charge élevée' : val > 0.75 ? 'Sollicité' : 'Optimal'}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Navigation claire par sous-sections */}
        <div className="card" style={{ padding: 6, marginBottom: 18, display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              { id: 'nettoyage', label: `Nettoyage & Disques (${physicalDisks.length})`, Icon: Zap },
              { id: 'automatisation', label: 'Automatisation', Icon: Calendar },
              { id: 'materiel', label: 'Matériel & Pilotes', Icon: Monitor },
              { id: 'demarrage', label: `Démarrage Windows (${activeStartupCount})`, Icon: Power },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = subTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setSubTab(id)}
                className={`btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`}
                style={{ border: active ? undefined : '1px solid transparent' }}
              >
                <Icon size={14} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {/* ── TAB 1 : NETTOYAGE & DISQUES UNIFIÉS ── */}
        {subTab === 'nettoyage' && (
          <>
          <div className="grid g12" style={{ gap: 16 }}>
            <div
              className="card card-p-lg card-hero"
              style={{
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: 24,
              }}
            >
              <div>
                <div className="lbl" style={{ margin: '0 0 14px', justifyContent: 'center', fontSize: 12.5 }}>
                  <Zap size={15} style={{ color: 'var(--a1)' }} />
                  <span>Espace récupérable</span>
                </div>

                <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
                  <div className={maintaining ? 'ring scanning' : 'ring'} style={{ width: 185, height: 185 }}>
                    <svg className="ring-gauge-svg" viewBox="0 0 200 200">
                      <circle className="bg-c" cx="100" cy="100" r="85" strokeWidth="11" />
                      <circle
                        className="fg-c"
                        cx="100"
                        cy="100"
                        r="85"
                        strokeWidth="11"
                        stroke="var(--a1)"
                        strokeDasharray={2 * Math.PI * 85}
                        strokeDashoffset={
                          maintaining
                            ? 2 * Math.PI * 85 * (1 - Math.max(0.1, cleanProgress / 100))
                            : lastReport
                            ? 0
                            : 2 * Math.PI * 85 * 0.15
                        }
                        style={{ transition: 'stroke-dashoffset 0.3s ease' }}
                      />
                    </svg>
                    <div className="center">
                      {maintaining ? (
                        <div>
                          <RotateCw size={30} className="spin" style={{ color: 'var(--a1)', margin: '0 auto 4px' }} />
                          <div style={{ fontSize: 22, fontWeight: 800, color: 'var(--a1)' }}>{Math.max(5, cleanProgress)}%</div>
                        </div>
                      ) : lastReport ? (
                        <div>
                          {reportTone(lastReport) === 'ok' ? (
                            <CheckCircle2 size={34} style={{ color: 'var(--ok)', margin: '0 auto 4px' }} />
                          ) : (
                            <AlertTriangle size={34} style={{ color: TONE_VAR[reportTone(lastReport)], margin: '0 auto 4px' }} />
                          )}
                          <div style={{ fontSize: 15, fontWeight: 800, color: TONE_VAR[reportTone(lastReport)] }}>{lastReport.freedDisplay}</div>
                          <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>libérés</div>
                        </div>
                      ) : (
                        <div>
                          <Zap size={30} style={{ color: 'var(--a1)', margin: '0 auto 6px' }} />
                          <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--fg-1)' }}>{selectedTotal}</div>
                          <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>à nettoyer</div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div style={{ fontSize: 12, color: maintaining ? 'var(--a1)' : 'var(--muted)', fontWeight: 600 }}>
                  {maintaining ? cleanMsg || 'Nettoyage en cours…' : `${selectedCount} catégorie(s) sélectionnée(s)`}
                </div>
              </div>

              <div style={{ width: '100%', marginTop: 18 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleLaunchCleanupClick}
                  disabled={maintaining || showConfirmModal || selectedCount === 0}
                  style={{ width: '100%', justifyContent: 'center', padding: '12px 18px' }}
                >
                  {maintaining ? (
                    <>
                      <span className="spinner spinner-sm" />
                      <span>Nettoyage en cours…</span>
                    </>
                  ) : (
                    <>
                      <Zap size={15} />
                      <span>Nettoyer maintenant ({selectedTotal})</span>
                    </>
                  )}
                </button>
                <p style={{ fontSize: 11, color: 'var(--muted)', margin: '10px 0 0', lineHeight: 1.45 }}>
                  Vos documents personnels, photos et jeux ne sont jamais touchés.
                </p>

                {showConfirmModal && !maintaining && (
                  <div
                    ref={confirmPanelRef}
                    role="alertdialog"
                    aria-label="Confirmation du nettoyage"
                    style={{
                      marginTop: 14,
                      textAlign: 'left',
                      borderRadius: 'var(--r-md)',
                      border: '1px solid rgba(var(--a1r), 0.35)',
                      background: 'rgba(var(--a1r), 0.06)',
                      padding: '14px 16px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, color: 'var(--a1)', fontWeight: 700, fontSize: 13 }}>
                      <CheckCircle2 size={15} />
                      <span>Confirmer le nettoyage ?</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginBottom: 10 }}>
                      {cleanItems.filter((i) => i.selected && !i.inaccessible).map((item) => (
                        <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5 }}>
                          <span style={{ color: 'var(--fg-2)' }}>{item.label}</span>
                          <b style={{ color: 'var(--a1)', whiteSpace: 'nowrap' }}>{item.sizeDisplay || item.size}</b>
                        </div>
                      ))}
                    </div>
                    {cleanItems.some((i) => i.selected && i.id === 'recycleBin') && (
                      <div style={{ padding: 8, borderRadius: 6, marginBottom: 8, fontSize: 11, background: 'rgba(223,133,133,0.08)', border: '1px solid rgba(223,133,133,0.3)', color: 'var(--bad)' }}>
                        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                          <input type="checkbox" checked={emptyBinConfirmed} onChange={(e) => setEmptyBinConfirmed(e.target.checked)} style={{ marginTop: 2 }} />
                          <span><b>Vider la Corbeille Windows</b> : les fichiers supprimés ne pourront pas être récupérés. Cochez pour confirmer.</span>
                        </label>
                      </div>
                    )}
                    {cleanItems.some((i) => i.selected && i.id === 'dxCache') && (
                      <div style={{ padding: 8, borderRadius: 6, marginBottom: 8, fontSize: 11, background: 'rgba(var(--a1r), 0.08)', border: '1px solid rgba(var(--a1r), 0.25)', color: 'var(--fg-2)' }}>
                        <b>Cache graphique DirectX :</b> le premier lancement de certains jeux après nettoyage peut prendre quelques secondes de plus.
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowConfirmModal(false)} style={{ flex: 1, justifyContent: 'center' }}>
                        Annuler
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={executeCleanup}
                        disabled={maintaining || (cleanItems.some((i) => i.selected && !i.inaccessible && i.id === 'recycleBin') && !emptyBinConfirmed)}
                        style={{ flex: 2, justifyContent: 'center' }}
                      >
                        Confirmer ({selectedTotal})
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="card card-p-lg" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: 22 }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                  <div>
                    <div className="lbl" style={{ margin: 0, fontSize: 13 }}>Éléments à nettoyer</div>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Cochez ce que vous souhaitez supprimer pour gagner de la place</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => toggleAllCleanup(true)} disabled={loadingClean || maintaining}>
                      Tout cocher
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => toggleAllCleanup(false)} disabled={loadingClean || maintaining}>
                      Tout décocher
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={loadCleanupData} disabled={loadingClean || maintaining}>
                      Actualiser
                    </button>
                  </div>
                </div>

                {loadingClean ? (
                  <div className="state-loading">
                    <span className="spinner" /> Analyse de l’espace récupérable…
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {cleanItems.map((item, i) => (
                      <div
                        key={item.id}
                        onClick={() => toggleItem(i)}
                        style={{
                          padding: '11px 14px',
                          borderRadius: 'var(--r-sm)',
                          border: item.selected ? '1px solid rgba(var(--a1r), 0.38)' : '1px solid var(--line)',
                          background: item.selected ? 'rgba(var(--a1r), 0.07)' : 'rgba(255,255,255,0.02)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          cursor: item.inaccessible ? 'not-allowed' : 'pointer',
                          opacity: item.inaccessible ? 0.5 : 1,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                          <div
                            style={{
                              width: 18,
                              height: 18,
                              borderRadius: 5,
                              border: item.selected ? '1px solid var(--a1)' : '1px solid var(--line)',
                              background: item.selected ? 'var(--a1)' : 'transparent',
                              color: '#0b0f17',
                              display: 'grid',
                              placeItems: 'center',
                              flexShrink: 0,
                            }}
                          >
                            {item.selected && <Check size={12} strokeWidth={3} />}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-1)' }}>{item.label}</div>
                            <div style={{ fontSize: 11, color: 'var(--muted)' }}>{item.desc}</div>
                          </div>
                        </div>
                        <span className="chip" style={{ flexShrink: 0, color: item.selected ? 'var(--a1)' : 'var(--muted)' }}>
                          {item.sizeDisplay || item.size}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ marginTop: 14 }}>
                {maintaining && (
                  <div style={{ background: 'rgba(0,0,0,0.22)', border: '1px solid var(--line)', borderRadius: 8, padding: 12, marginBottom: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
                      <span style={{ color: 'var(--a1)', fontWeight: 600 }}>{cleanMsg || 'Nettoyage en cours…'}</span>
                      <span style={{ fontWeight: 700 }}>{cleanProgress}%</span>
                    </div>
                    <div className="bar" style={{ height: 6 }}>
                      <i style={{ width: `${Math.max(5, cleanProgress)}%`, background: 'var(--a1)' }} />
                    </div>
                  </div>
                )}

                {lastReport && (() => {
                  const tone = reportTone(lastReport);
                  const accent = TONE_VAR[tone];
                  return (
                    <div
                      role="status"
                      style={{
                        background: toneBg(tone, 8),
                        border: `1px solid ${toneBg(tone, 34)}`,
                        borderRadius: 8,
                        padding: 12,
                        marginBottom: 10,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, fontSize: 12 }}>
                        <b style={{ color: accent }}>
                          {tone === 'ok' ? 'Nettoyage réussi' : tone === 'warn' ? 'Nettoyage partiel' : 'Nettoyage bloqué'} — {lastReport.freedDisplay} libérés
                        </b>
                        <span style={{ color: 'var(--muted)' }}>
                          {lastReport.deletedFilesCount} fichier(s) supprimé(s) · {lastReport.skippedFilesCount || 0} ignoré(s)
                        </span>
                      </div>
                    </div>
                  );
                })()}

                {maintLogs.length > 0 && (
                  <div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => setShowMaintLogs(!showMaintLogs)}
                    >
                      <span>{showMaintLogs ? 'Masquer les détails' : `Voir les détails (${maintLogs.length})`}</span>
                      {showMaintLogs ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </button>
                    {showMaintLogs && (
                      <div
                        className="custom-scroll"
                        ref={maintTerminalRef}
                        style={{
                          marginTop: 8,
                          maxHeight: 110,
                          overflowY: 'auto',
                          background: 'var(--bg)',
                          border: '1px solid var(--line)',
                          borderRadius: 6,
                          padding: '8px 12px',
                          fontSize: 11,
                          fontFamily: 'ui-monospace, monospace',
                          color: 'var(--muted)',
                        }}
                      >
                        {maintLogs.map((log, idx) => (
                          <div key={idx} style={{ color: log.includes('[OK]') ? 'var(--ok)' : log.includes('[ERREUR]') ? 'var(--bad)' : 'var(--muted)' }}>
                            {log}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

            {/* Nettoyage ciblé par disque physique unifié */}
            <div className="card card-p-lg" style={{ padding: 22, marginTop: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <HardDrive size={15} style={{ color: 'var(--a1)' }} />
                  <span>Nettoyage ciblé par lecteur ({physicalDisks.length})</span>
                </div>
                <button className="btn btn-ghost btn-xs" onClick={loadDisksData} disabled={loadingDisks}>
                  <RotateCw size={12} className={loadingDisks ? 'spin' : ''} /> Actualiser
                </button>
              </div>

              {loadingDisks ? (
                <div className="state-loading">
                  <span className="spinner" /> Lecture de l’état des disques…
                </div>
              ) : physicalDisks.length === 0 ? (
                <div className="state-empty">Aucun disque détecté.</div>
              ) : (
                <div className="grid g3" style={{ gap: 14 }}>
                  {physicalDisks.map((d, idx) => {
                    const diskNum = d.diskNumber ?? idx;
                    const isHdd = d.mediaType.includes('HDD') || Boolean(d.MediaType?.toLowerCase().includes('hdd'));
                    const sizeLabel = d.sizeGB >= 900 ? `${(d.sizeGB / 1000).toFixed(1)} To` : `${d.sizeGB} Go`;
                    const isHealthy = d.health?.includes('Sain') || d.status === 'OK' || d.HealthStatus?.includes('Sain') || d.healthStatusText?.includes('Sain');
                    const statusText = d.healthStatusText || d.HealthStatus || (isHealthy ? 'En bonne santé' : 'À vérifier');
                    const isBootDrive = Boolean(d.isSystemDisk);
                    const letter = driveLetterOf(d);

                    return (
                      <div
                        key={diskNum}
                        style={{
                          background: 'rgba(255,255,255,0.02)',
                          border: isBootDrive ? '1px solid rgba(var(--a1r), 0.4)' : '1px solid var(--line)',
                          borderRadius: 'var(--r-md)',
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--a1)' }}>
                              {letter ? `Disque ${letter}` : `Disque ${diskNum}`}
                              {isBootDrive ? ' · Système Windows' : ''}
                            </span>
                            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--fg-1)' }}>{sizeLabel}</span>
                          </div>

                          <b style={{ fontSize: 13, color: 'var(--fg-1)', display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {d.model || d.FriendlyName || 'Stockage'}
                          </b>

                          <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                            <span className="chip" style={{ fontSize: 10 }}>{d.mediaType || (isHdd ? 'Disque dur (HDD)' : 'SSD rapide')}</span>
                            <span className={`chip ${isHealthy ? 'ok' : 'warn'}`} style={{ fontSize: 10 }}>
                              {statusText}
                            </span>
                          </div>

                          {d.usedGB !== undefined && d.sizeGB > 0 && (
                            <div style={{ marginTop: 12 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                                <span>{d.usedGB} Go utilisés</span>
                                <span>{d.freeGB} Go libres</span>
                              </div>
                              <div className="bar" style={{ height: 5 }}>
                                <i
                                  style={{
                                    width: `${Math.min(100, Math.max(2, d.usedPercent || 0))}%`,
                                    background: (d.usedPercent || 0) > 90 ? 'var(--bad)' : (d.usedPercent || 0) > 75 ? 'var(--warn)' : 'var(--a1)',
                                  }}
                                />
                              </div>
                            </div>
                          )}
                        </div>

                        {letter && (
                          <button
                            type="button"
                            className={`btn btn-sm ${showDiskOptModal && selectedDiskForOpt?.driveLetters === d.driveLetters ? 'btn-primary' : 'btn-ghost'}`}
                            onClick={() => openDiskOptimizer(d)}
                            style={{ justifyContent: 'center' }}
                          >
                            <Trash2 size={13} /> Nettoyer ce disque
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Panneau inline de nettoyage par disque */}
              {showDiskOptModal && selectedDiskForOpt && (
                <div
                  style={{
                    marginTop: 18,
                    padding: 18,
                    borderRadius: 'var(--r-md)',
                    border: '1px solid rgba(var(--a1r), 0.35)',
                    background: 'rgba(var(--a1r), 0.05)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <div>
                      <b style={{ fontSize: 14, color: 'var(--fg-1)' }}>
                        Nettoyage du lecteur {selectedDiskForOpt.driveLetters || 'Disque'}
                      </b>
                      <span style={{ fontSize: 11.5, color: 'var(--muted)', marginLeft: 10 }}>
                        {selectedDiskForOpt.model || 'Disque local'}
                      </span>
                    </div>
                    <button type="button" onClick={() => setShowDiskOptModal(false)} className="btn btn-ghost btn-xs">
                      <X size={15} /> Fermer
                    </button>
                  </div>

                  {diskJunkScanning ? (
                    <div className="state-loading">
                      <span className="spinner" /> Analyse du lecteur {selectedDiskForOpt.driveLetters}…
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
                        {diskJunkScanResult?.errorMessage
                          ? `Analyse indisponible : ${diskJunkScanResult.errorMessage}`
                          : diskJunkScanResult?.summary || 'Fichiers temporaires détectés sur ce lecteur.'}
                      </div>

                      <div className="list">
                        {(diskJunkScanResult?.categories || []).map((cat: any) => (
                          <div className="row" key={cat.id} style={{ justifyContent: 'space-between' }}>
                            <div className="rt">
                              <b>{cat.label}</b>
                              <small>{cat.desc}</small>
                            </div>
                            <span className="chip">{cat.sizeDisplay}</span>
                          </div>
                        ))}
                      </div>

                      {diskJunkNotice && (
                        <div style={{ padding: '10px 12px', borderRadius: 8, fontSize: 12, background: toneBg(diskJunkNotice.tone === 'error' ? 'bad' : diskJunkNotice.tone, 12), color: TONE_VAR[diskJunkNotice.tone === 'error' ? 'bad' : diskJunkNotice.tone] }}>
                          {diskJunkNotice.text}
                        </div>
                      )}

                      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--fg-2)', cursor: 'pointer' }}>
                        <input type="checkbox" checked={diskEmptyBin} onChange={(e) => setDiskEmptyBin(e.target.checked)} disabled={diskJunkCleaning} />
                        <span>Vider aussi la Corbeille de ce disque (suppression définitive)</span>
                      </label>

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                        <div>
                          <span style={{ fontSize: 11, color: 'var(--muted)', display: 'block' }}>Espace récupérable</span>
                          <b style={{ fontSize: 16, color: 'var(--a1)' }}>{diskJunkScanResult?.totalFormatted || '0 Mo'}</b>
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={cleanDiskJunk}
                          disabled={diskJunkCleaning || maintaining || !diskJunkScanResult?.totalMB || !!diskJunkScanResult?.errorMessage}
                        >
                          <Trash2 size={14} />
                          <span>{diskJunkCleaning ? 'Nettoyage…' : `Nettoyer (${diskJunkScanResult?.totalFormatted || '0 Mo'})`}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {/* ── TAB 2 : AUTOMATISATION (alignée sur Planification Sécurité) ── */}
        {subTab === 'automatisation' && (
          <div className="card card-p-lg" style={{ padding: 22 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
              <div>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <Calendar size={15} style={{ color: 'var(--a1)' }} />
                  <span>Nettoyage automatique</span>
                </div>
                <p className="sub" style={{ marginTop: 4 }}>
                  Vanguard nettoie les fichiers temporaires automatiquement pour garder votre PC rapide et léger sans y penser.
                </p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className={`chip ${schedule.enabled ? 'ok' : ''}`}>
                  {schedule.enabled ? 'Activée' : 'Désactivée'}
                </span>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={schedule.enabled}
                    onChange={(e) => handleUpdateSchedule({ enabled: e.target.checked })}
                  />
                  <span className="toggle-track" />
                  <span className="toggle-thumb" />
                </label>
              </div>
            </div>

            <div className="list" style={{ opacity: schedule.enabled ? 1 : 0.55 }}>
              <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div className="rt">
                  <b>Fréquence du nettoyage</b>
                  <small>Une fois par semaine suffit largement pour la plupart des PC.</small>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(
                    [
                      ['daily', 'Tous les jours'],
                      ['weekly', 'Toutes les semaines (Recommandé)'],
                      ['monthly', 'Tous les mois'],
                    ] as const
                  ).map(([freqKey, label]) => (
                    <button
                      key={freqKey}
                      type="button"
                      disabled={!schedule.enabled}
                      onClick={() => handleUpdateSchedule({ frequency: freqKey })}
                      className={`btn btn-xs ${schedule.frequency === freqKey ? 'btn-primary' : 'btn-ghost'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div className="rt">
                  <b>Jour et heure d’exécution</b>
                  <small>Choisissez un moment où vous n’utilisez pas votre ordinateur (ou en pause).</small>
                </div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  {schedule.frequency === 'weekly' && (
                    <select
                      className="input"
                      value={schedule.dayOfWeek}
                      disabled={!schedule.enabled}
                      onChange={(e) => handleUpdateSchedule({ dayOfWeek: parseInt(e.target.value, 10) })}
                      style={{ width: 135, height: 34 }}
                    >
                      <option value={1}>Lundi</option>
                      <option value={2}>Mardi</option>
                      <option value={3}>Mercredi</option>
                      <option value={4}>Jeudi</option>
                      <option value={5}>Vendredi</option>
                      <option value={6}>Samedi</option>
                      <option value={0}>Dimanche</option>
                    </select>
                  )}
                  <input
                    className="input"
                    type="time"
                    value={schedule.time}
                    disabled={!schedule.enabled}
                    onChange={(e) => handleUpdateSchedule({ time: e.target.value })}
                    style={{ width: 115, height: 34 }}
                  />
                </div>
              </div>

              <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                <div className="rt">
                  <b>Vider aussi la Corbeille lors du passage automatique</b>
                  <small>Laissez désactivé si vous souhaitez pouvoir récupérer vos fichiers supprimés.</small>
                </div>
                <label className="toggle">
                  <input
                    type="checkbox"
                    disabled={!schedule.enabled}
                    checked={Boolean(schedule.cleanRecycleBin)}
                    onChange={(e) => handleUpdateSchedule({ cleanRecycleBin: e.target.checked })}
                  />
                  <span className="toggle-track" />
                  <span className="toggle-thumb" />
                </label>
              </div>
            </div>

            <div
              style={{
                marginTop: 16,
                padding: '12px 16px',
                borderRadius: 'var(--r-sm)',
                background: 'rgba(var(--a1r), 0.08)',
                border: '1px solid rgba(var(--a1r), 0.25)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--fg-1)' }}>
                <Clock size={15} style={{ color: 'var(--a1)' }} />
                Prochain nettoyage programmé : <b style={{ color: 'var(--a1)' }}>{nextRunText}</b>
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                Reporté automatiquement si un jeu est en cours.
              </span>
            </div>
          </div>
        )}

        {/* ── TAB 3 : MATÉRIEL & PILOTES ── */}
        {subTab === 'materiel' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {/* Cartes graphiques & Carte mère */}
            <div className="card card-p-lg" style={{ padding: 22 }}>
              <div className="lbl" style={{ marginBottom: 14, fontSize: 13 }}>
                <Monitor size={15} style={{ color: 'var(--a1)' }} />
                <span>Carte graphique & Carte mère</span>
              </div>

              <div className="grid g2" style={{ gap: 16 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {(hardware?.gpus || []).map((gpu, idx) => {
                    const isNvidia = gpu.manufacturer === 'nvidia' || gpu.name?.toLowerCase().includes('nvidia') || gpu.name?.toLowerCase().includes('geforce');
                    const isVirtual = gpu.isVirtual || gpu.name?.toLowerCase().includes('virtual');
                    return (
                      <div
                        key={gpu.id || idx}
                        style={{
                          background: 'rgba(255,255,255,0.02)',
                          border: gpu.isPrimary ? '1px solid rgba(var(--a1r), 0.35)' : '1px solid var(--line)',
                          borderRadius: 'var(--r-md)',
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, textTransform: 'uppercase' }}>
                            {gpu.isPrimary ? 'Carte graphique principale' : isVirtual ? 'Affichage virtuel' : 'Carte graphique secondaire'}
                          </span>
                          <span className="chip" style={{ fontSize: 10 }}>
                            Pilote v{gpu.driverVersionDisplay || '—'}
                          </span>
                        </div>
                        <b style={{ fontSize: 14, color: 'var(--fg-1)' }}>{gpu.name}</b>

                        {gpu.isPrimary && isNvidia && !isVirtual && (
                          <div style={{ padding: 10, borderRadius: 8, background: 'rgba(var(--a1r), 0.06)', border: '1px solid rgba(var(--a1r), 0.2)' }}>
                            {!gpuUpdate.checked ? (
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>Vérifier les mises à jour NVIDIA</span>
                                <button type="button" className="btn btn-primary btn-xs" onClick={handleCheckGpuUpdate} disabled={gpuUpdate.checking}>
                                  {gpuUpdate.checking ? 'Vérification…' : 'Vérifier'}
                                </button>
                              </div>
                            ) : gpuUpdate.updateAvailable ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                                  <b style={{ color: 'var(--warn)' }}>Mise à jour disponible : v{gpuUpdate.latestVersion}</b>
                                  {gpuUpdate.fileSizeMB && <span style={{ color: 'var(--muted)' }}>{gpuUpdate.fileSizeMB} Mo</span>}
                                </div>
                                {gpuDownload.downloaded ? (
                                  <button type="button" className="btn btn-success btn-sm" onClick={handleLaunchGpuInstaller} disabled={gpuInstalling}>
                                    {gpuInstalling ? 'Ouverture…' : 'Installer le nouveau pilote'}
                                  </button>
                                ) : gpuDownload.downloading ? (
                                  <div className="bar" style={{ height: 6 }}>
                                    <i style={{ width: `${gpuDownload.percent}%`, background: 'var(--a1)' }} />
                                  </div>
                                ) : (
                                  <button type="button" className="btn btn-primary btn-sm" onClick={handleDownloadGpuUpdate}>
                                    Télécharger la mise à jour
                                  </button>
                                )}
                              </div>
                            ) : gpuUpdate.error ? (
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: 'var(--bad)' }}>
                                <span>{gpuUpdate.error}</span>
                                <button type="button" className="btn btn-ghost btn-xs" onClick={handleCheckGpuUpdate}>Réessayer</button>
                              </div>
                            ) : (
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'var(--ok)' }}>
                                <span>Votre pilote graphique est à jour.</span>
                                <button type="button" className="btn btn-ghost btn-xs" onClick={handleCheckGpuUpdate}>Revérifier</button>
                              </div>
                            )}
                          </div>
                        )}

                        {gpu.driverUrl && !isVirtual && (
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => api?.openExternal?.(gpu.driverUrl)} style={{ alignSelf: 'flex-start' }}>
                            Site officiel du constructeur <ExternalLink size={11} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div
                  style={{
                    background: 'rgba(255,255,255,0.02)',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--r-md)',
                    padding: 16,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, textTransform: 'uppercase' }}>
                        Carte mère & BIOS
                      </span>
                      {hardware?.biosVersion && <span className="chip">BIOS v{hardware.biosVersion}</span>}
                    </div>
                    <b style={{ fontSize: 14, color: 'var(--fg-1)' }}>{hardware?.motherboard || 'Carte mère non détectée'}</b>
                    {hardware?.biosDate && (
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>Date du BIOS : {hardware.biosDate}</div>
                    )}
                  </div>

                  {hardware?.biosUrl && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => api?.openExternal?.(hardware.biosUrl)} style={{ alignSelf: 'flex-start' }}>
                      Support du fabricant <ExternalLink size={11} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── TAB 4 : DÉMARRAGE WINDOWS ── */}
        {subTab === 'demarrage' && (
          <div className="card card-p-lg" style={{ padding: 22 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
              <div>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <Power size={15} style={{ color: 'var(--a1)' }} />
                  <span>Programmes lancés au démarrage de Windows</span>
                </div>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  Désactivez les logiciels inutiles à l’allumage pour démarrer plus vite.
                </span>
              </div>

              <div style={{ position: 'relative' }}>
                <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
                <input
                  className="input"
                  type="text"
                  placeholder="Filtrer un programme…"
                  value={startupSearch}
                  onChange={(e) => setStartupSearch(e.target.value)}
                  style={{ paddingLeft: 30, width: 210, height: 34 }}
                />
              </div>
            </div>

            {filteredApps.length === 0 ? (
              <div className="state-empty">Aucun programme au démarrage trouvé.</div>
            ) : (
              <div className="list">
                {filteredApps.map((app, i) => {
                  const origIdx = startupApps.findIndex((a) => a.name === app.name);
                  const isHigh = app.impact === 'h';
                  const isLow = app.impact === 'l';
                  return (
                    <div className="row" key={app.name + i} style={{ alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                      <div className="rt" style={{ minWidth: 0, flex: 1 }}>
                        <b>{app.name}</b>
                        <small>{app.publisher}</small>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span className={`chip ${isHigh ? 'bad' : isLow ? 'ok' : 'warn'}`} style={{ fontSize: 10 }}>
                          Impact {isHigh ? 'élevé' : isLow ? 'faible' : 'moyen'}
                        </span>
                        <label className="toggle">
                          <input type="checkbox" checked={app.enabled} onChange={(e) => toggleStartup(origIdx, e.target.checked)} />
                          <span className="toggle-track" />
                          <span className="toggle-thumb" />
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
