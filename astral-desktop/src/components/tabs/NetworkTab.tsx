import { useState, useEffect, useMemo } from 'react';
import {
  Wifi,
  Play,
  Square,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Activity,
  Zap,
  Globe,
  RotateCcw,
  ArrowDown,
  ArrowUp,
  X,
} from 'lucide-react';

const api = (window as any).vanguard;

const DNS_PRESETS = [
  { id: 'auto', name: 'Automatique (Box FAI)', label: 'Réglage par défaut de votre box internet' },
  { id: 'cloudflare', name: 'Cloudflare (1.1.1.1)', label: 'Très rapide · orienté confidentialité' },
  { id: 'google', name: 'Google (8.8.8.8)', label: 'Fiable · très haute disponibilité' },
  { id: 'quad9', name: 'Quad9 (9.9.9.9)', label: 'Filtre automatique des sites malveillants' },
  { id: 'opendns', name: 'OpenDNS (208.67.222.222)', label: 'Navigation stable et sécurisée' },
];

interface SpeedHistoryPoint {
  time: string;
  down: number;
  up: number;
  grade?: string;
}

export default function NetworkTab({ gamingActive: _gamingActive }: { gamingActive?: boolean }) {
  const [testing, setTesting] = useState(false);
  const [speedResult, setSpeedResult] = useState<any | null>(null);
  const [liveDownMbps, setLiveDownMbps] = useState<number | null>(null);
  const [liveUpMbps, setLiveUpMbps] = useState<number | null>(null);
  const [livePhase, setLivePhase] = useState('');
  const [livePhaseType, setLivePhaseType] = useState<'ping' | 'download' | 'download-complete' | 'upload' | ''>('');

  const [netInfo, setNetInfo] = useState<any>(null);
  const [stackOptimized, setStackOptimized] = useState(false);
  const [stackDetails, setStackDetails] = useState<any>(null);
  const [selectedDns, setSelectedDns] = useState('auto');
  const [dnsBenchmarks, setDnsBenchmarks] = useState<Record<string, { latencyMs: number | null; status: string }>>({});
  const [benchmarkingDns, setBenchmarkingDns] = useState(false);

  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [actionLog, setActionLog] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [conflictNotice, setConflictNotice] = useState<{ message: string } | null>(null);
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);

  const [history, setHistory] = useState<SpeedHistoryPoint[]>(() => {
    try {
      const saved = localStorage.getItem('astral_speedtest_history');
      if (saved) return JSON.parse(saved);
    } catch {}
    return [];
  });

  const loadDiagnostics = () => {
    api?.getNetworkDiagnostics?.()
      .then((d: any) => {
        if (!d) return;
        setNetInfo(d);
        if (d.dnsId) {
          setSelectedDns(d.dnsId);
        } else if (d.dns?.includes('8.8.8.8') || d.dnsServer?.includes('8.8.8.8')) setSelectedDns('google');
        else if (d.dns?.includes('1.1.1.1') || d.dnsServer?.includes('1.1.1.1')) setSelectedDns('cloudflare');
        else if (d.dns?.includes('9.9.9.9') || d.dnsServer?.includes('9.9.9.9')) setSelectedDns('quad9');
        else if (d.dns?.includes('208.67') || d.dnsServer?.includes('208.67')) setSelectedDns('opendns');
        else setSelectedDns('auto');
      })
      .catch(() => {});
  };

  const loadStackStatus = () => {
    api?.getTcpStackStatus?.()
      .then((res: any) => {
        if (res?.success) {
          setStackOptimized(Boolean(res.isOptimized));
          if (res.stack) setStackDetails(res.stack);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (!api) return;
    loadDiagnostics();
    loadStackStatus();

    api?.getProfile?.()
      .then((prof: any) => {
        if (prof?.lastSpeedResult) setSpeedResult(prof.lastSpeedResult);
      })
      .catch(() => {});

    const unsub = api.on?.('network-event', (d: any) => {
      if (d?.type === 'speedtest-progress') {
        if (d.phase === 'download' && typeof d.currentMbps === 'number') {
          setLiveDownMbps(d.currentMbps);
        } else if (d.phase === 'download-complete') {
          const val = d.finalDownMbps ?? d.downloadMbps ?? d.currentMbps;
          if (typeof val === 'number') setLiveDownMbps(val);
        } else if (d.phase === 'upload') {
          if (typeof d.finalDownMbps === 'number') setLiveDownMbps(d.finalDownMbps);
          if (typeof d.currentMbps === 'number') setLiveUpMbps(d.currentMbps);
        }

        if (d.phase) {
          setLivePhaseType(d.phase);
          const labels: Record<string, string> = {
            ping: 'Mesure de la réactivité de la ligne…',
            download: 'Test de vitesse en téléchargement…',
            'download-complete': 'Téléchargement mesuré · test d’envoi…',
            upload: 'Test de vitesse en envoi…',
          };
          setLivePhase(labels[d.phase] || 'Test en cours…');
        }
      } else if (d?.type === 'speedtest-complete' && d.result) {
        const r = d.result;
        setTesting(false);
        setSpeedResult(r);
        setLiveDownMbps(r.downloadMbps);
        setLiveUpMbps(r.uploadMbps);
        setLivePhase('');
        setLivePhaseType('');

        if (r.downloadMbps !== null && r.uploadMbps !== null) {
          const pt: SpeedHistoryPoint = {
            time: r.timestamp || new Date().toLocaleTimeString('fr-FR'),
            down: r.downloadMbps,
            up: r.uploadMbps,
            grade: r.report?.overallGrade || '—',
          };
          setHistory((prev) => {
            const updated = [...prev.filter((p) => p.time !== pt.time).slice(-9), pt];
            try {
              localStorage.setItem('astral_speedtest_history', JSON.stringify(updated));
            } catch {}
            return updated;
          });
        }
      } else if (d?.type === 'speedtest-cancelled') {
        setTesting(false);
        setLivePhase('');
        setLivePhaseType('');
        setNotice('Test de débit arrêté.');
        setTimeout(() => setNotice(''), 3500);
      } else if (d?.type === 'speedtest-error') {
        setTesting(false);
        setLivePhase('');
        setLivePhaseType('');
        setError(d.error || 'Le test de débit n’a pas pu aboutir.');
      }
    });

    return () => unsub?.();
  }, []);

  const runSpeedTest = async () => {
    if (testing) return;
    setTesting(true);
    setError('');
    setNotice('');
    setLiveDownMbps(null);
    setLiveUpMbps(null);
    setLivePhase('Démarrage du test de connexion…');

    try {
      const res = await api?.runSpeedTest?.();
      if (res?.success && res.result) {
        setSpeedResult(res.result);
      } else if (res?.cancelled) {
        setNotice('Test annulé.');
      } else if (res?.error) {
        setError(res.error);
      }
    } catch (e: any) {
      setError(e?.message || 'Impossible de tester la connexion.');
    } finally {
      setTesting(false);
      setLivePhase('');
      setLivePhaseType('');
    }
  };

  const cancelSpeedTest = async () => {
    try {
      await api?.cancelSpeedtest?.();
      setLivePhase('Arrêt en cours…');
    } catch {}
  };

  const applyDns = async (id: string, name: string) => {
    setSelectedDns(id);
    setError('');
    try {
      const res = await api?.setDns?.(id);
      if (res?.success) {
        setNotice(`Serveur DNS mis à jour : ${name}.`);
        setTimeout(() => setNotice(''), 4000);
        loadDiagnostics();
        api?.saveUserProfile?.({ network: { selectedDns: id } }).catch(() => {});
      } else {
        setError(res?.error || 'Impossible de modifier le DNS.');
      }
    } catch (e: any) {
      setError(e?.message || 'Erreur lors du changement de DNS.');
    }
  };

  const handleBenchmarkDns = async () => {
    if (benchmarkingDns) return;
    setBenchmarkingDns(true);
    try {
      const res = await api?.dnsBenchmark?.();
      if (res?.success && Array.isArray(res.results)) {
        const map: Record<string, { latencyMs: number | null; status: string }> = {};
        for (const item of res.results) {
          map[item.id] = { latencyMs: item.resolutionMs ?? item.latencyMs ?? null, status: item.status };
        }
        setDnsBenchmarks(map);
      }
    } catch {}
    finally {
      setBenchmarkingDns(false);
    }
  };

  const handleFlushDns = async () => {
    setActionInProgress('flushDns');
    setActionLog(null);
    try {
      const res = await api?.flushDnsCache?.();
      if (res?.success) {
        setActionLog({ text: 'Cache de navigation (DNS) vidé avec succès.', tone: 'ok' });
        loadStackStatus();
      } else {
        setActionLog({ text: res?.error || 'Impossible de vider le cache DNS.', tone: 'warn' });
      }
    } catch (e: any) {
      setActionLog({ text: `Erreur : ${e.message}`, tone: 'warn' });
    } finally {
      setActionInProgress(null);
    }
  };

  const handleOptimizeTcp = async () => {
    setActionInProgress('optimizeTcp');
    setActionLog(null);
    try {
      const res = await api?.optimizeNetwork?.();
      if (res?.success) {
        setActionLog({ text: res.message || 'Réglages réseau optimisés pour plus de réactivité.', tone: 'ok' });
        loadStackStatus();
      } else {
        setActionLog({ text: res?.error || 'Impossible d’appliquer l’optimisation réseau.', tone: 'warn' });
      }
    } catch (e: any) {
      setActionLog({ text: `Erreur : ${e.message}`, tone: 'warn' });
    } finally {
      setActionInProgress(null);
    }
  };

  const handleRestoreDefaults = async (force = false) => {
    setActionInProgress('restore');
    setActionLog(null);
    setConflictNotice(null);
    try {
      const resTcp = await api?.restoreTcpStack?.(force ? { force: true } : undefined);
      const resDns = await api?.restorePreviousDns?.(force ? { force: true } : undefined);
      if (resTcp?.conflict || resDns?.conflict) {
        setConflictNotice({
          message:
            resTcp?.message ||
            resDns?.message ||
            'Des réglages réseau ont été modifiés manuellement en dehors de Vanguard.',
        });
        setActionLog({ text: 'Restauration suspendue pour protéger vos réglages récents.', tone: 'warn' });
        return;
      }
      if (resTcp?.success && resDns?.success) {
        setActionLog({ text: 'Paramètres réseau d’origine rétablis.', tone: 'ok' });
        loadStackStatus();
        loadDiagnostics();
      } else {
        setActionLog({ text: resTcp?.error || resDns?.error || 'Impossible de restaurer les réglages.', tone: 'warn' });
      }
    } catch (e: any) {
      setActionLog({ text: `Erreur : ${e.message}`, tone: 'warn' });
    } finally {
      setActionInProgress(null);
    }
  };

  const currentGaugeValue = useMemo(() => {
    if (livePhaseType === 'download') return liveDownMbps ?? 0;
    if (livePhaseType === 'upload') return liveUpMbps ?? 0;
    return speedResult?.downloadMbps ?? 0;
  }, [livePhaseType, liveDownMbps, liveUpMbps, speedResult]);

  const maxGaugeScale = useMemo(() => {
    if (currentGaugeValue > 2500) return 10000;
    if (currentGaugeValue > 1000) return 2500;
    if (currentGaugeValue > 500) return 1000;
    if (currentGaugeValue > 100) return 500;
    return 100;
  }, [currentGaugeValue]);

  const gaugeRadius = 120;
  const gaugeCirc = Math.PI * gaugeRadius;
  const gaugePct = Math.min(100, (currentGaugeValue / maxGaugeScale) * 100);
  const gaugeOffset = gaugeCirc - gaugeCirc * (gaugePct / 100);

  const downVal = liveDownMbps ?? speedResult?.downloadMbps;
  const upVal = liveUpMbps ?? speedResult?.uploadMbps;
  const overallGrade = speedResult?.report?.overallGrade;
  const dnsLabel = netInfo?.dns || DNS_PRESETS.find((d) => d.id === selectedDns)?.name || 'Automatique (Box FAI)';

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 40 }}>
        {/* En-tête */}
        <div className="page-header" style={{ marginBottom: 18 }}>
          <div>
            <h1>Réseau & Connexion</h1>
            <p className="sub">Mesurez votre débit réel, choisissez un serveur DNS plus rapide et améliorez la réactivité réseau.</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className={`chip ${netInfo?.connected !== false ? 'ok' : 'bad'}`}>
              {netInfo?.type || 'Connexion'} {netInfo?.connected === false ? 'hors ligne' : 'active'}
            </span>
          </div>
        </div>

        {/* Notifications */}
        {notice && (
          <div
            style={{
              marginBottom: 16,
              padding: '10px 14px',
              background: 'rgba(104,184,148,0.1)',
              border: '1px solid rgba(104,184,148,0.32)',
              borderRadius: 'var(--r-sm)',
              fontSize: 12.5,
              color: 'var(--ok)',
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              fontWeight: 600,
            }}
          >
            <CheckCircle2 size={15} /> {notice}
          </div>
        )}

        {error && (
          <div className="state-error" style={{ marginBottom: 16 }}>
            <AlertTriangle size={15} />
            <span style={{ flex: 1 }}>{error}</span>
            <button onClick={() => setError('')} style={{ background: 'none', border: 'none', color: 'var(--bad)', cursor: 'pointer' }}>
              <X size={14} />
            </button>
          </div>
        )}

        {/* Barre synthèse 4 cartes */}
        <div className="grid g4" style={{ gap: 12, marginBottom: 18 }}>
          <div className="card" style={{ padding: '14px 16px' }}>
            <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase' }}>Interface active</span>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--fg-1)', marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {netInfo?.interfaceName || netInfo?.adapterName || 'Détection…'}
            </div>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              IP locale : {netInfo?.ip || netInfo?.localIp || '—'}
            </span>
          </div>

          <div className="card" style={{ padding: '14px 16px' }}>
            <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase' }}>Latence moyenne</span>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--a1)', marginTop: 4 }}>
              {speedResult?.pingMs ? `${speedResult.pingMs} ms` : netInfo?.probes?.cloudflareMs ? `${netInfo.probes.cloudflareMs} ms` : '—'}
            </div>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {speedResult?.jitterMs ? `Variation : ${speedResult.jitterMs} ms` : netInfo?.isp && netInfo.isp !== 'Non résolu' ? netInfo.isp : 'Vers Internet'}
            </span>
          </div>

          <div className="card" style={{ padding: '14px 16px' }}>
            <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase' }}>Serveur DNS actif</span>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--fg-1)', marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {dnsLabel}
            </div>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {netInfo?.dnsServer ? netInfo.dnsServer : 'Résolution des noms de domaine'}
            </span>
          </div>

          <div className="card" style={{ padding: '14px 16px' }}>
            <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase' }}>Optimisation TCP/IP</span>
            <div style={{ fontSize: 14, fontWeight: 700, color: stackOptimized ? 'var(--ok)' : 'var(--fg-1)', marginTop: 4 }}>
              {stackOptimized ? 'Optimisée' : 'Standard Windows'}
            </div>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {typeof stackDetails?.dnsCacheEntries === 'number'
                ? `${stackDetails.dnsCacheEntries} entrées en cache DNS`
                : 'Réglages réseau du système'}
            </span>
          </div>
        </div>

        {/* Bloc Principal : Test de débit + Outils d'optimisation */}
        <div className="grid g12" style={{ gap: 16, marginBottom: 18 }}>
          {/* Gauche : Test de Débit */}
          <div className="card card-p-lg card-hero" style={{ padding: 24, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <Wifi size={15} style={{ color: 'var(--a1)' }} />
                  <span>Test de vitesse de connexion</span>
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  Mesure exacte de votre débit réel{!testing && speedResult?.server ? ` · ${speedResult.server}` : ''}
                </span>
              </div>
              {!testing && overallGrade && (
                <span className="chip ok">Note : {overallGrade}</span>
              )}
            </div>

            <div className="gauge" style={{ maxWidth: 250, margin: '4px auto' }}>
              <svg viewBox="0 0 300 170">
                <path className="bgp" d="M30 150 A120 120 0 0 1 270 150" strokeWidth="15" />
                <path
                  className="fgp"
                  d="M30 150 A120 120 0 0 1 270 150"
                  strokeWidth="15"
                  style={{
                    strokeDashoffset: gaugeOffset,
                    stroke: livePhaseType === 'upload' ? 'var(--a2)' : 'var(--a1)',
                    transition: 'stroke-dashoffset 0.25s ease',
                  }}
                />
              </svg>
              <div className="val" style={{ bottom: 10 }}>
                <div className="big" style={{ fontSize: 38, fontWeight: 800, color: 'var(--a1)' }}>
                  {currentGaugeValue > 0 ? currentGaugeValue : testing ? '…' : '—'}
                </div>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', letterSpacing: '0.04em' }}>
                  {livePhaseType === 'upload' ? 'ENVOI (MBPS)' : 'RÉCEPTION (MBPS)'}
                </div>
              </div>
            </div>

            {testing && (
              <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--a1)', fontWeight: 600 }}>
                {livePhase || 'Mesure en cours…'}
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  <ArrowDown size={13} style={{ color: 'var(--a1)', flexShrink: 0 }} /> Réception
                </span>
                <b style={{ fontSize: 13.5, color: 'var(--fg-1)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{downVal !== null && downVal !== undefined ? `${downVal} Mbps` : '—'}</b>
              </div>
              <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  <ArrowUp size={13} style={{ color: 'var(--a2)', flexShrink: 0 }} /> Envoi
                </span>
                <b style={{ fontSize: 13.5, color: 'var(--fg-1)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{upVal !== null && upVal !== undefined ? `${upVal} Mbps` : '—'}</b>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              {!testing ? (
                <button type="button" className="btn btn-primary" onClick={runSpeedTest} style={{ flex: 1, justifyContent: 'center' }}>
                  <Play size={14} fill="currentColor" />
                  <span>Lancer le test de débit</span>
                </button>
              ) : (
                <button type="button" className="btn btn-danger" onClick={cancelSpeedTest} style={{ flex: 1, justifyContent: 'center' }}>
                  <Square size={14} fill="currentColor" />
                  <span>Arrêter le test</span>
                </button>
              )}
            </div>
          </div>

          {/* Droite : Optimisation & Sondes */}
          <div className="card card-p-lg" style={{ padding: 22, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 16 }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <Zap size={15} style={{ color: 'var(--a1)' }} />
                  <span>Optimisation & dépannage réseau</span>
                </div>
                <button type="button" className="btn btn-ghost btn-xs" onClick={loadDiagnostics}>
                  <RefreshCw size={12} /> Actualiser
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
                <div style={{ padding: '12px 14px', borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'rgba(255,255,255,0.02)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <b style={{ fontSize: 13, color: 'var(--fg-1)' }}>Optimiser la pile TCP/IP</b>
                      <span className={`chip ${stackOptimized ? 'ok' : 'idle'}`} style={{ fontSize: 10 }}>
                        {stackOptimized ? 'Optimisée' : 'Standard'}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>Active RSS + autotuning normal pour stabiliser la latence en jeu.</div>
                  </div>
                  <button type="button" className="btn btn-primary btn-xs" onClick={handleOptimizeTcp} disabled={actionInProgress !== null}>
                    {actionInProgress === 'optimizeTcp' ? 'Application…' : stackOptimized ? 'Réappliquer' : 'Optimiser'}
                  </button>
                </div>

                <div style={{ padding: '12px 14px', borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'rgba(255,255,255,0.02)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <b style={{ fontSize: 13, color: 'var(--fg-1)' }}>Vider le cache DNS</b>
                      {typeof stackDetails?.dnsCacheEntries === 'number' && (
                        <span className="chip acc" style={{ fontSize: 10 }}>{stackDetails.dnsCacheEntries} entrées</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>Corrige les pages qui ne chargent pas ou les noms de domaine obsolètes.</div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-xs" onClick={handleFlushDns} disabled={actionInProgress !== null}>
                    {actionInProgress === 'flushDns' ? 'Purge…' : 'Purger'}
                  </button>
                </div>

                <div style={{ padding: '12px 14px', borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'rgba(255,255,255,0.02)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <div>
                    <b style={{ fontSize: 13, color: 'var(--fg-1)' }}>Rétablir les réglages Windows d’origine</b>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>Restaure la configuration TCP/IP et les DNS enregistrés avant Vanguard.</div>
                  </div>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRestoreDefaults(false)} disabled={actionInProgress !== null}>
                    <RotateCcw size={12} /> {actionInProgress === 'restore' ? 'En cours…' : 'Rétablir'}
                  </button>
                </div>
              </div>

              {actionLog && (
                <div
                  style={{
                    marginBottom: 12,
                    padding: '8px 12px',
                    borderRadius: 6,
                    fontSize: 12,
                    background: actionLog.tone === 'ok' ? 'rgba(104,184,148,0.1)' : 'rgba(214,173,104,0.1)',
                    border: `1px solid ${actionLog.tone === 'ok' ? 'rgba(104,184,148,0.35)' : 'rgba(214,173,104,0.35)'}`,
                    color: actionLog.tone === 'ok' ? 'var(--ok)' : 'var(--warn)',
                  }}
                >
                  {actionLog.text}
                </div>
              )}

              {conflictNotice && (
                <div style={{ marginBottom: 12, padding: 10, borderRadius: 8, background: 'rgba(214,173,104,0.1)', border: '1px solid rgba(214,173,104,0.35)', fontSize: 11.5 }}>
                  <div style={{ fontWeight: 700, color: 'var(--warn)', marginBottom: 4 }}>Modification externe détectée</div>
                  <p style={{ margin: '0 0 8px', color: 'var(--fg-2)' }}>{conflictNotice.message}</p>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button className="btn btn-ghost btn-xs" onClick={() => setConflictNotice(null)}>Annuler</button>
                    <button className="btn btn-primary btn-xs" onClick={() => handleRestoreDefaults(true)}>Forcer la restauration</button>
                  </div>
                </div>
              )}
            </div>

            {/* Ping par destination */}
            <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 8 }}>
                TEMPS DE RÉPONSE DIRECTS
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                <div style={{ padding: 8, borderRadius: 6, border: '1px solid var(--line)', textAlign: 'center' }} title={netInfo?.probes?.gateway?.detail || ''}>
                  <small style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block' }}>
                    Box / Routeur {netInfo?.gateway && netInfo.gateway !== '—' ? `(${netInfo.gateway})` : ''}
                  </small>
                  <b style={{ fontSize: 12.5, color: netInfo?.probes?.gateway?.status === 'ok' ? 'var(--ok)' : 'var(--muted)' }}>
                    {netInfo?.probes?.gateway?.latencyMs != null
                      ? `${netInfo.probes.gateway.latencyMs} ms`
                      : netInfo?.gateway && netInfo.gateway !== '—'
                      ? 'Ping filtré'
                      : '—'}
                  </b>
                </div>
                <div style={{ padding: 8, borderRadius: 6, border: '1px solid var(--line)', textAlign: 'center' }}>
                  <small style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block' }}>Cloudflare</small>
                  <b style={{ fontSize: 12.5, color: 'var(--a1)' }}>
                    {netInfo?.probes?.cloudflareMs != null ? `${netInfo.probes.cloudflareMs} ms` : '—'}
                  </b>
                </div>
                <div style={{ padding: 8, borderRadius: 6, border: '1px solid var(--line)', textAlign: 'center' }}>
                  <small style={{ fontSize: 10.5, color: 'var(--muted)', display: 'block' }}>Google</small>
                  <b style={{ fontSize: 12.5, color: 'var(--a2)' }}>
                    {netInfo?.probes?.googleMs != null ? `${netInfo.probes.googleMs} ms` : '—'}
                  </b>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section basse : DNS + Historique */}
        <div className="grid g2" style={{ gap: 16 }}>
          {/* Serveurs DNS */}
          <div className="card card-p-lg" style={{ padding: 22 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 10 }}>
              <div>
                <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                  <Globe size={15} style={{ color: 'var(--a1)' }} />
                  <span>Serveurs DNS rapides</span>
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Un DNS plus rapide accélère l’ouverture de vos pages web</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={handleBenchmarkDns} disabled={benchmarkingDns}>
                {benchmarkingDns ? 'Test en cours…' : 'Comparer la vitesse'}
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {DNS_PRESETS.map((d) => {
                const active = selectedDns === d.id;
                const bench = dnsBenchmarks[d.id];
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => applyDns(d.id, d.name)}
                    style={{
                      width: '100%',
                      textAlign: 'left',
                      padding: '12px 14px',
                      borderRadius: 'var(--r-sm)',
                      border: active ? '1px solid var(--a1)' : '1px solid var(--line)',
                      borderLeft: active ? '3px solid var(--a1)' : '1px solid var(--line)',
                      background: active ? 'rgba(var(--a1r), 0.1)' : 'rgba(255,255,255,0.02)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                      <span
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: '50%',
                          border: active ? '5px solid var(--a1)' : '2px solid var(--muted)',
                          background: active ? 'var(--surface)' : 'transparent',
                          flexShrink: 0,
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <b style={{ fontSize: 13, color: active ? 'var(--fg-1)' : 'var(--fg-2)' }}>{d.name}</b>
                          {active && <span className="chip ok" style={{ fontSize: 10 }}>Actif</span>}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{d.label}</div>
                      </div>
                    </div>

                    {bench && (
                      <span
                        className={`chip ${bench.status === 'unreachable' ? 'bad' : bench.latencyMs && bench.latencyMs < 25 ? 'ok' : ''}`}
                        style={{ flexShrink: 0 }}
                      >
                        {bench.latencyMs != null ? `${bench.latencyMs} ms` : 'Indisponible'}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Historique des débits */}
          <div className="card card-p-lg" style={{ padding: 22, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <div className="lbl" style={{ margin: 0, fontSize: 13 }}>
                <Activity size={15} style={{ color: 'var(--a1)' }} />
                <span>Historique des tests</span>
              </div>
              {history.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setHistory([]);
                    try {
                      localStorage.removeItem('astral_speedtest_history');
                    } catch {}
                  }}
                >
                  Effacer
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <div className="state-empty" style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <Activity size={24} style={{ opacity: 0.4, margin: '0 auto 6px' }} />
                <b>Aucune mesure enregistrée</b>
                <p>Lancez un test de débit pour suivre l’évolution de votre connexion.</p>
              </div>
            ) : (
              <div style={{ width: '100%', height: 180 }}>
                <svg viewBox="0 0 500 160" width="100%" height="170" style={{ overflow: 'visible' }}>
                  <defs>
                    <linearGradient id="chartGradDown" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--a1)" stopOpacity="0.28" />
                      <stop offset="100%" stopColor="var(--a1)" stopOpacity="0.0" />
                    </linearGradient>
                  </defs>
                  {(() => {
                    const maxDown = Math.max(100, ...history.map((p) => p.down));
                    const pts = history.map((p, idx) => {
                      const x = history.length === 1 ? 250 : (idx / (history.length - 1)) * 430 + 35;
                      const y = 135 - (Math.min(maxDown, p.down) / maxDown) * 105;
                      return { x, y, ...p };
                    });
                    const lineD = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
                    const areaD = `${lineD} L ${pts[pts.length - 1].x} 135 L ${pts[0].x} 135 Z`;
                    return (
                      <>
                        {history.length > 1 && <path d={areaD} fill="url(#chartGradDown)" />}
                        {history.length > 1 && <path d={lineD} fill="none" stroke="var(--a1)" strokeWidth="2.5" />}
                        {pts.map((pt, i) => (
                          <g key={i}>
                            <circle cx={pt.x} cy={pt.y} r="4.5" fill="var(--a1)" stroke="var(--bg)" strokeWidth="2" />
                            <text x={pt.x} y={pt.y - 9} fill="var(--fg-1)" fontSize="9.5" fontWeight="700" textAnchor="middle">
                              {pt.down}
                            </text>
                            <text x={pt.x} y={152} fill="var(--muted)" fontSize="8.5" textAnchor="middle">
                              {pt.time}
                            </text>
                          </g>
                        ))}
                      </>
                    );
                  })()}
                </svg>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
