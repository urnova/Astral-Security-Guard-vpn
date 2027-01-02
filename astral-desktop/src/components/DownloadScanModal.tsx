import { useState, useEffect } from 'react';
import {
  ShieldCheck, ShieldAlert, AlertTriangle,
  FileCode, FileArchive, FileText, File,
  Trash2, Lock, X, CheckCircle2, ShieldOff, FolderOpen
} from 'lucide-react';

const api = (window as any).vanguard;

interface ScanData {
  id:               string;
  filePath:         string;
  fileName:         string;
  sizeBytes:        number;
  ext:              string;
  status:           'scanning' | 'safe' | 'suspect' | 'threat' | 'threat_remediated_by_defender' | 'file_missing';
  threatName?:      string;
  isUnsigned?:      boolean;
  userAllowed?:     boolean;
  autoQuarantined?: boolean;
  quarantineId?:    string;
  executionHeld?:   boolean;
  scanDurationMs?:  number;
}

function fileIcon(ext: string) {
  const e = (ext || '').toLowerCase();
  if (['.exe', '.msi', '.bat', '.cmd', '.ps1'].includes(e)) return <FileCode size={16} style={{ color: 'var(--a1)' }} />;
  if (['.zip', '.rar', '.7z', '.tar', '.gz', '.iso'].includes(e))  return <FileArchive size={16} style={{ color: 'var(--warn)' }} />;
  if (['.pdf', '.doc', '.docx', '.txt'].includes(e))                return <FileText size={16} style={{ color: 'var(--info)' }} />;
  return <File size={16} style={{ color: 'var(--muted)' }} />;
}

function formatSize(bytes: number) {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / 1024 / 1024).toFixed(1)} Mo`;
}

export default function DownloadScanModal() {
  const [scan, setScan]                 = useState<ScanData | null>(null);
  const [autoCloseProgress, setACP]     = useState(100);
  const [actionNotice, setActionNotice] = useState('');
  const [confirmAllow, setConfirmAllow] = useState(false);

  useEffect(() => {
    if (!api?.on) return;

    const unsubStart = api.on('download-scanner:scan-start', (d: any) => {
      if (d?.discreteMode === 'notification') {
        setScan(null);
        return;
      }
      setActionNotice('');
      setConfirmAllow(false);
      setACP(100);
      setScan({
        id: Date.now().toString(),
        filePath: d.filePath,
        fileName: d.fileName,
        sizeBytes: d.sizeBytes,
        ext: d.ext,
        status: 'scanning',
      });
    });

    const unsubComplete = api.on('download-scanner:scan-complete', (d: any) => {
      if (d.shouldDisplayModal === false) {
        setScan(null);
        return;
      }
      setActionNotice('');
      setConfirmAllow(false);
      setScan({
        id: d.id || Date.now().toString(),
        filePath:       d.filePath,
        fileName:       d.fileName,
        sizeBytes:      d.sizeBytes,
        ext:            d.ext,
        status:         d.status,
        threatName:     d.threatName,
        isUnsigned:     d.isUnsigned,
        userAllowed:    d.userAllowed,
        autoQuarantined: d.autoQuarantined,
        quarantineId:   d.quarantineId,
        executionHeld:  d.executionHeld,
        scanDurationMs: d.scanDurationMs,
      });
    });

    return () => {
      unsubStart?.();
      unsubComplete?.();
    };
  }, []);

  // Auto-dismiss after 3.5s when safe or 7.5s when Defender already remediated
  useEffect(() => {
    if (!scan || (scan.status !== 'safe' && scan.status !== 'threat_remediated_by_defender')) return;
    const dur = scan.status === 'threat_remediated_by_defender' ? 7500 : 3500;
    const step = 50;
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += step;
      setACP(Math.max(0, 100 - (elapsed / dur) * 100));
      if (elapsed >= dur) {
        clearInterval(timer);
        setScan(null);
      }
    }, step);
    return () => clearInterval(timer);
  }, [scan?.status]);

  if (!scan) return null;

  const handleDelete = async () => {
    if (!api || !scan) return;
    try {
      const res = (scan.autoQuarantined && scan.quarantineId)
        ? await api.purgeQuarantinedThreat?.(scan.quarantineId, scan.id)
        : await api.deleteScannedFile(scan.id, true);
      if (res?.success) {
        setActionNotice(res.message || 'Fichier supprimé définitivement.');
        setTimeout(() => setScan(null), 2200);
      } else {
        setActionNotice(res?.error || 'Échec de la suppression.');
      }
    } catch (err: any) {
      setActionNotice(err.message);
    }
  };

  const handleQuarantine = async () => {
    if (!api || !scan) return;
    try {
      const res = await api.quarantineScannedFile?.(scan.id);
      if (res?.success) {
        setActionNotice(res.message || "Déplacé vers l'espace d'isolement Vanguard.");
        setTimeout(() => setScan(null), 2200);
      } else {
        setActionNotice(res?.error || 'Échec de mise en quarantaine.');
      }
    } catch (err: any) {
      setActionNotice(err.message);
    }
  };

  const handleAllowAnyway = async () => {
    if (!api || !scan) return;
    try {
      const res = (scan.autoQuarantined && scan.quarantineId)
        ? await api.restoreQuarantinedThreat?.(scan.quarantineId, scan.id)
        : await api.allowScannedFile?.(scan.id);
      if (res?.success) {
        setConfirmAllow(false);
        setActionNotice(
          scan.autoQuarantined
            ? 'Fichier restauré depuis la quarantaine et autorisé.'
            : (res.message || 'Fichier conservé et autorisé par votre choix.')
        );
        setTimeout(() => setScan(null), 2400);
      } else {
        setActionNotice(res?.error || 'Opération impossible.');
      }
    } catch (err: any) {
      setActionNotice(err.message);
    }
  };

  const statusConfig = {
    scanning: {
      icon:    <div className="spinner spinner-sm" />,
      label:   'Analyse en cours…',
      color:   'var(--a1)',
      bg:      'rgba(var(--a1r), 0.08)',
      border:  'rgba(var(--a1r), 0.20)',
    },
    safe: {
      icon:    <ShieldCheck size={18} style={{ color: 'var(--ok)' }} />,
      label:   scan.userAllowed ? 'Autorisé par l’utilisateur' : 'Aucune menace détectée',
      color:   'var(--ok)',
      bg:      'rgba(104, 184, 148, 0.08)',
      border:  'rgba(104, 184, 148, 0.20)',
    },
    threat_remediated_by_defender: {
      icon:    <CheckCircle2 size={18} style={{ color: 'var(--ok)' }} />,
      label:   'Intercepté par Windows Defender',
      color:   'var(--ok)',
      bg:      'rgba(104, 184, 148, 0.08)',
      border:  'rgba(104, 184, 148, 0.20)',
    },
    file_missing: {
      icon:    <AlertTriangle size={18} style={{ color: 'var(--warn)' }} />,
      label:   'Fichier introuvable',
      color:   'var(--warn)',
      bg:      'rgba(214, 173, 104, 0.08)',
      border:  'rgba(214, 173, 104, 0.20)',
    },
    suspect: {
      icon:    <AlertTriangle size={18} style={{ color: 'var(--warn)' }} />,
      label:   'Téléchargement suspect — Blocage temporaire',
      color:   'var(--warn)',
      bg:      'rgba(214, 173, 104, 0.08)',
      border:  'rgba(214, 173, 104, 0.20)',
    },
    threat: {
      icon:    <ShieldAlert size={18} style={{ color: 'var(--bad)' }} />,
      label:   scan.autoQuarantined ? 'Virus détecté — Mis en quarantaine' : 'Fichier dangereux — Voulez-vous continuer ?',
      color:   'var(--bad)',
      bg:      'rgba(223, 133, 133, 0.08)',
      border:  'rgba(223, 133, 133, 0.20)',
    },
  };

  const cfg = statusConfig[scan.status] || statusConfig.safe;

  return (
    <div
      style={{
        position: 'fixed',
        bottom: 24,
        right: 24,
        zIndex: 9998,
        width: 350,
        fontFamily: 'Inter, -apple-system, sans-serif',
        animation: 'toastIn .2s var(--ease) both',
      }}
    >
      <div
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          borderRadius: 'var(--r-md)',
          boxShadow: 'var(--shadow-lg)',
          overflow: 'hidden',
        }}
      >
        {/* Status header banner */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '10px 14px',
            background: cfg.bg,
            borderBottom: `1px solid ${cfg.border}`,
          }}
        >
          {cfg.icon}
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: cfg.color }}>
              {cfg.label}
            </div>
            {scan.scanDurationMs ? (
              <div style={{ fontSize: 10, color: 'var(--dim)', fontFamily: 'JetBrains Mono, monospace' }}>
                Temps : {scan.scanDurationMs} ms
              </div>
            ) : null}
          </div>

          {scan.status !== 'scanning' && (
            <button
              onClick={() => setScan(null)}
              style={{ color: 'var(--muted)', padding: 3, borderRadius: 'var(--r-xs)' }}
              aria-label="Fermer"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {/* File details */}
        <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--r-sm)',
                background: 'var(--bg)',
                border: '1px solid var(--line)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              {fileIcon(scan.ext)}
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: 'var(--text)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={scan.fileName}
              >
                {scan.fileName}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2, display: 'flex', gap: 6, alignItems: 'center' }}>
                <span>{formatSize(scan.sizeBytes)}</span>
                <span>·</span>
                <span className="mono">{scan.ext || 'BIN'}</span>
                {scan.isUnsigned && (
                  <span className="chip warn" style={{ fontSize: 9, padding: '1px 5px' }}>
                    Non signé
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Threat Name if detected */}
          {scan.threatName && (
            <div
              style={{
                padding: '6px 10px',
                background: 'rgba(223, 133, 133, 0.08)',
                border: '1px solid rgba(223, 133, 133, 0.20)',
                borderRadius: 'var(--r-sm)',
                fontSize: 11,
              }}
            >
              <span style={{ color: 'var(--bad)', fontWeight: 600 }}>Détection : </span>
              <span className="mono" style={{ color: 'var(--text)' }}>{scan.threatName}</span>
            </div>
          )}

          {/* Notice */}
          {actionNotice && (
            <div style={{ fontSize: 11, color: 'var(--ok)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={13} />
              <span>{actionNotice}</span>
            </div>
          )}

          {/* Action buttons */}
          {(scan.status === 'threat' || scan.status === 'suspect') && !actionNotice && (
            !confirmAllow ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                <div style={{ display: 'flex', gap: 8 }}>
                  {!scan.autoQuarantined && (
                    <button
                      className="btn-secondary btn-sm"
                      onClick={handleQuarantine}
                      style={{
                        flex: 1,
                        padding: '7px 10px',
                        fontSize: 11,
                        borderRadius: 'var(--r-sm)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        color: 'var(--warn)',
                        borderColor: 'rgba(214, 173, 104, 0.35)',
                        background: 'rgba(214, 173, 104, 0.10)',
                        cursor: 'pointer',
                      }}
                    >
                      <Lock size={12} />
                      <span>Quarantaine</span>
                    </button>
                  )}
                  <button
                    className="btn-secondary btn-sm"
                    onClick={handleDelete}
                    style={{
                      flex: 1,
                      padding: '7px 10px',
                      fontSize: 11,
                      borderRadius: 'var(--r-sm)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      color: '#fca5a5',
                      borderColor: 'rgba(239, 68, 68, 0.40)',
                      background: 'rgba(239, 68, 68, 0.14)',
                      cursor: 'pointer',
                    }}
                  >
                    <Trash2 size={12} />
                    <span>{scan.autoQuarantined ? 'Supprimer définitivement' : 'Supprimer'}</span>
                  </button>
                </div>
                <button
                  className="btn-ghost btn-sm"
                  onClick={() => setConfirmAllow(true)}
                  style={{ width: '100%', padding: '7px 10px', fontSize: 11, justifyContent: 'center' }}
                >
                  <ShieldOff size={12} />
                  <span>{scan.autoQuarantined ? 'Restaurer / Continuer quand même' : 'Installer / Continuer quand même'}</span>
                </button>
              </div>
            ) : (
              <div style={{ padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'rgba(var(--a1r), 0.07)', border: '1px solid rgba(var(--a1r), 0.25)', display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                <div style={{ fontSize: 11, color: 'var(--text)', lineHeight: 1.4 }}>
                  {scan.autoQuarantined
                    ? 'Voulez-vous restaurer ce fichier depuis la quarantaine et l’autoriser malgré l’alerte ?'
                    : 'Voulez-vous vraiment débloquer et autoriser ce fichier malgré l’alerte ?'}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    className="btn"
                    onClick={handleAllowAnyway}
                    style={{ flex: 1, padding: '6px 10px', fontSize: 11 }}
                  >
                    <span>{scan.autoQuarantined ? 'Confirmer : restaurer' : 'Confirmer et autoriser'}</span>
                  </button>
                  <button
                    className="btn btn-ghost"
                    onClick={() => setConfirmAllow(false)}
                    style={{ padding: '6px 10px', fontSize: 11 }}
                  >
                    <span>Annuler</span>
                  </button>
                </div>
              </div>
            )
          )}

          {scan.status === 'threat_remediated_by_defender' && !actionNotice && (
            <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
              <button
                className="btn btn-ghost"
                onClick={() => api?.openDefenderHistory?.()}
                style={{ flex: 1, padding: '6px 10px', fontSize: 11, justifyContent: 'center' }}
              >
                <FolderOpen size={12} />
                <span>Historique Windows Defender (Restaurer)</span>
              </button>
            </div>
          )}

          {/* Auto-close Progress Bar for Safe scans */}
          {scan.status === 'safe' && (
            <div style={{ height: 2, background: 'var(--line)', borderRadius: 2, overflow: 'hidden', marginTop: 2 }}>
              <div
                style={{
                  height: '100%',
                  width: `${autoCloseProgress}%`,
                  background: 'var(--ok)',
                  transition: 'width 0.05s linear',
                }}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
