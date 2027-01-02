import { useState, useEffect, useCallback, useId } from 'react';
import {
  Shield, ShieldCheck, Cpu, HardDrive, Wifi, Search, Zap,
  Lock, ArrowUpRight, Clock, CheckCircle2, AlertTriangle,
  Sparkles, RefreshCw, Activity, HelpCircle
} from 'lucide-react';
import { useSystem } from '../../context/SystemContext';

const api = (window as any).vanguard;

interface SparklineProps { data: number[]; color?: string; }
function Sparkline({ data, color = 'var(--a1)' }: SparklineProps) {
  const uid = useId().replace(/:/g, '');
  if (!data.length) return null;
  const h = 46, w = 200;
  const max = Math.max(...data, 1);
  const pts = data.map((v, i) => [
    Math.round((i / Math.max(data.length - 1, 1)) * w),
    Math.round(h - (v / max) * (h - 4) - 2)
  ]);
  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]} ${p[1]}`).join(' ');
  const area = `${line} L${pts[pts.length - 1][0]} ${h} L0 ${h} Z`;
  const gradId = `sg-${uid}`;
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity=".5" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path className="a" d={area} fill={`url(#${gradId})`} />
      <path className="l" d={line} stroke={color} />
    </svg>
  );
}

export type BriefSourceType = 'generated' | 'deterministic' | 'cached' | 'unavailable';

export interface ObservationDimension {
  status: 'ok' | 'warning' | 'alert' | 'unknown';
  label: string;
  detail: string;
}

export interface BriefObservations {
  protection: ObservationDimension;
  storage: ObservationDimension;
  workload: ObservationDimension;
  network: ObservationDimension;
  performance?: ObservationDimension;
  maintenance?: ObservationDimension;
  vault?: ObservationDimension;
}

export interface ContextualAction {
  id: string;
  label: string;
  tabTarget: string;
}

export interface DailyBrief {
  source: BriefSourceType;
  providerName?: string;
  modelName?: string;
  headline: string;
  summary: string;
  observations: BriefObservations;
  suggestedActions: ContextualAction[];
  generatedAt: number;
  cachedUntil?: number;
  errorMessage?: string;
  rateLimitRemaining?: number;
  quotaRetryAfterSec?: number;
}

interface Props {
  gamingActive: boolean;
  currentGame: string | null;
  onTabChange: (id: string) => void;
  firstName: string;
}

export default function Dashboard({ gamingActive, currentGame, onTabChange, firstName }: Props) {
  const { metrics, securityStatus } = useSystem();
  const [cpuHist, setCpuHist] = useState<number[]>([]);
  const [ramHist, setRamHist] = useState<number[]>([]);
  const [pingHist, setPingHist] = useState<number[]>([]);
  const [ping, setPing] = useState<number>(0);
  const [events, setEvents] = useState<{ title: string; desc: string; tag: string; when: string }[]>([]);
  const [brief, setBrief] = useState<DailyBrief | null>(null);
  const [loadingBrief, setLoadingBrief] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number>(0);
  const [cooldownRemaining, setCooldownRemaining] = useState<number>(0);
  const [vpnConnected, setVpnConnected] = useState(false);
  const [vpnNode, setVpnNode] = useState('');

  // VPN status listener
  useEffect(() => {
    if (!api) return;
    api.vpnGetStatus?.().then((s: any) => {
      if (s?.status?.connected || s?.connected || s?.state === 'connected') {
        setVpnConnected(true);
        setVpnNode(s.serverName || s.status?.serverName || s.activeServer?.country || '');
      } else {
        setVpnConnected(false);
        setVpnNode('');
      }
    }).catch(() => { });

    const handleVpnUpdate = (d: any) => {
      const st = d?.status || d;
      const isConn = Boolean(st?.connected || st?.state === 'connected' || d?.type === 'connected');
      setVpnConnected(isConn);
      const node = st?.serverName || st?.activeServer?.country || d?.serverName || d?.server || '';
      if (isConn && node) {
        setVpnNode(node);
      } else if (!isConn) {
        setVpnNode('');
      }
    };

    const c1 = api.on?.('vpn:state-changed', handleVpnUpdate);
    const c2 = api.on?.('vpn-event', handleVpnUpdate);
    return () => { c1?.(); c2?.(); };
  }, []);

  // Sparklines
  useEffect(() => {
    if (!metrics) return;
    const ramPct = (metrics.ramPercent !== undefined && metrics.ramPercent > 0)
      ? metrics.ramPercent
      : (metrics.ramTotal > 0 ? Math.round((metrics.ramUsed / metrics.ramTotal) * 100) : 0);
    setCpuHist(h => [...h.slice(-19), Math.round(metrics.cpuPercent || 0)]);
    setRamHist(h => [...h.slice(-19), Math.round(ramPct || 0)]);
  }, [metrics]);

  // Ping sparkline update
  useEffect(() => {
    if (ping > 0) {
      setPingHist(h => [...h.slice(-19), ping]);
    }
  }, [ping]);

  // Load Daily AI Brief (sans polling génératif permanent)
  const refreshBrief = useCallback(async (force: boolean = false) => {
    if (!api) return;
    setLoadingBrief(true);
    try {
      const res = await api.getDailyBrief?.(force);
      if (res?.success && res.brief) {
        setBrief(res.brief);
        setLastRefreshedAt(Date.now());
      }
    } catch (err: any) {
      console.warn('[Dashboard] Échec chargement brief :', err?.message);
    } finally {
      setLoadingBrief(false);
    }
  }, []);

  // Cooldown timer pour le bouton de rafraîchissement manuel (60s)
  useEffect(() => {
    if (lastRefreshedAt === 0) return;
    const interval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - lastRefreshedAt) / 1000);
      const remaining = Math.max(0, 60 - elapsed);
      setCooldownRemaining(remaining);
      if (remaining === 0) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [lastRefreshedAt]);

  useEffect(() => {
    // Chargement initial unique au montage (utilise le cache si disponible)
    refreshBrief(false);

    // Chargement initial + écoute événementielle (évite un polling réseau agressif en arrière-plan)
    const checkPing = () => {
      if (document.visibilityState !== 'visible') return;
      api?.getPing?.().then((res: any) => {
        if (res?.ping && res.ping > 0) setPing(res.ping);
      }).catch(() => { });
    };
    checkPing();
    const pingTimer = setInterval(checkPing, 30000);

    const cleanupPing = api?.on?.('doctor:ping-update', (d: any) => {
      if (d?.ping && d.ping > 0) setPing(d.ping);
    });

    // Chargement des événements récents réels : analyses, maintenance, Vault, mises à jour
    const loadRecentEvents = async () => {
      try {
        const allEvents: { title: string; desc: string; tag: string; when: string; ts: number }[] = [];

        // 1. Historique des analyses (scanner)
        try {
          const scRes = await api?.getScannerHistory?.();
          const items = scRes?.history || [];
          if (Array.isArray(items)) {
            items.slice(0, 8).forEach((it: any) => {
              const isSafe = it.status === 'safe' || it.status === 'threat_remediated_by_defender' || it.verdict === 'clean';
              const parsedTs = typeof it.timestamp === 'number' ? it.timestamp : (Date.parse(it.timestamp || '') || 0);
              allEvents.push({
                title: it.fileName || 'Analyse de fichier',
                desc: isSafe
                  ? (it.status === 'threat_remediated_by_defender' ? 'Menace neutralisée par Defender' : 'Fichier analysé — sain')
                  : `Menace détectée (${it.threatName || 'Suspect'})`,
                tag: isSafe ? 'Sain' : 'Alerte',
                when: parsedTs ? new Date(parsedTs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : 'Récemment',
                ts: parsedTs,
              });
            });
          }
        } catch { }

        // 2. Historique des notifications (maintenance, vault, updater, vpn)
        try {
          const notifRes = await api?.notifications?.getHistory?.();
          const notifs: any[] = Array.isArray(notifRes) ? notifRes : (notifRes?.history || []);
          const relevantCats = new Set(['maintenance', 'vault', 'updater', 'vpn', 'security']);
          notifs.filter(n => relevantCats.has(n.category)).slice(0, 10).forEach((n: any) => {
            const tagMap: Record<string, string> = {
              maintenance: 'Maintenance',
              vault: 'Vault',
              updater: 'Mise à jour',
              vpn: 'VPN',
              security: 'Sécurité',
            };
            allEvents.push({
              title: n.title || n.category,
              desc: n.message || '',
              tag: tagMap[n.category] || n.category,
              when: n.timestamp ? new Date(n.timestamp).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : 'Récemment',
              ts: n.timestamp || 0,
            });
          });
        } catch { }

        // Tri anti-chronologique et dédup sur titre+tag
        allEvents.sort((a, b) => b.ts - a.ts);
        const seen = new Set<string>();
        const deduped = allEvents.filter(e => {
          const key = `${e.title}::${e.tag}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        setEvents(deduped.slice(0, 6).map(({ title, desc, tag, when }) => ({ title, desc, tag, when })));
      } catch {
        setEvents([]);
      }
    };
    loadRecentEvents();
    const cleanupNotifs = api?.on?.('notifications:updated', () => { loadRecentEvents(); });
    const cleanupConsent = api?.on?.('daily-brief:consent-changed', () => {
      refreshBrief(false);
    });

    return () => {
      clearInterval(pingTimer);
      cleanupPing?.();
      cleanupNotifs?.();
      cleanupConsent?.();
    };
  }, [refreshBrief]);

  // Compute live metrics
  const cpu = Math.round(metrics?.cpuPercent ?? 0);
  const ram = (metrics?.ramPercent !== undefined && metrics.ramPercent > 0)
    ? Math.round(metrics.ramPercent)
    : (metrics?.ramTotal && metrics.ramTotal > 0 ? Math.round((metrics.ramUsed / metrics.ramTotal) * 100) : 0);

  const diskTotalGB = (metrics.diskUsedGB || 0) + (metrics.diskFreeGB || 0);
  const diskPct = diskTotalGB > 0 ? Math.round((metrics.diskUsedGB / diskTotalGB) * 100) : 0;
  const diskFoot = diskTotalGB > 0
    ? `${metrics.diskFreeGB} Go libres / ${diskTotalGB} Go`
    : 'Disque système C:';

  const pingVal: number | string = ping > 0 ? ping : '—';

  const METRICS = [
    { icon: <Cpu size={14} />, label: 'Processeur', val: cpu, unit: '%', foot: `${metrics?.cpuCores || 8} cœurs logiques`, hist: cpuHist },
    { icon: <Zap size={14} />, label: 'Mémoire vive', val: ram, unit: '%', foot: metrics?.ramTotal ? `${metrics.ramTotal.toFixed(1)} Go au total` : 'Capacité indisponible', hist: ramHist },
    { icon: <HardDrive size={14} />, label: 'Disque C:', val: diskPct, unit: '%', foot: diskFoot, hist: [], isDisk: true },
    { icon: <Wifi size={14} />, label: 'Latence réseau', val: pingVal, unit: ping > 0 ? ' ms' : '', foot: 'Connexion active (1.1.1.1)', hist: pingHist },
  ];

  const QUICK = [
    { icon: <Shield size={18} />, label: 'Sécurité & Analyses', desc: 'Defender, YARA et exclusions', tab: 'security' },
    { icon: <Zap size={18} />, label: 'Maintenance Système', desc: 'Nettoyage et démarrage', tab: 'performance' },
    { icon: <Cpu size={18} />, label: 'Performance & Matériel', desc: 'Surveillance et processeur', tab: 'gaming' },
    { icon: <Lock size={18} />, label: 'Astral VPN', desc: 'Tunnels et relais vérifiés', tab: 'vpn' },
  ];

  // Analyse des observations factuelles
  const obs = brief?.observations;
  const hasAlert = obs && (
    obs.protection?.status === 'alert' ||
    obs.storage?.status === 'alert' ||
    obs.workload?.status === 'alert'
  );
  const hasWarning = obs && (
    obs.protection?.status === 'warning' ||
    obs.storage?.status === 'warning' ||
    obs.workload?.status === 'warning'
  );
  const allOk = obs && (
    obs.protection?.status === 'ok' &&
    obs.storage?.status === 'ok' &&
    obs.workload?.status === 'ok'
  );

  const getSourceBadge = () => {
    switch (brief?.source) {
      case 'generated':
        return (
          <span className="chip" style={{ fontSize: 11, background: 'rgba(104,184,148,0.12)', color: 'var(--ok)', border: '1px solid rgba(104,184,148,0.28)', fontWeight: 600 }}>
            <Sparkles size={11} />
            Synthèse personnalisée
          </span>
        );
      case 'cached':
        return (
          <span className="chip acc" style={{ fontSize: 11, fontWeight: 600 }}>
            <Clock size={11} />
            À jour
          </span>
        );
      case 'unavailable':
        return (
          <span className="chip warn" style={{ fontSize: 11, fontWeight: 600 }}>
            <AlertTriangle size={11} />
            Hors ligne
          </span>
        );
      case 'deterministic':
      default:
        return (
          <span className="chip acc" style={{ fontSize: 11, fontWeight: 600 }}>
            <Activity size={11} />
            Bilan local
          </span>
        );
    }
  };

  const getGlobalAssessmentBadge = () => {
    if (hasAlert) {
      return (
        <span className="chip" style={{ fontSize: 11.5, background: 'rgba(239,68,68,0.2)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.4)', fontWeight: 700 }}>
          <AlertTriangle size={13} style={{ marginRight: 4 }} />
          Problème confirmé
        </span>
      );
    }
    if (hasWarning) {
      return (
        <span className="chip" style={{ fontSize: 11.5, background: 'rgba(245,158,11,0.18)', color: '#f59e0b', border: '1px solid rgba(245,158,11,0.35)', fontWeight: 700 }}>
          <AlertTriangle size={13} style={{ marginRight: 4 }} />
          Attention recommandée
        </span>
      );
    }
    if (allOk) {
      return (
        <span className="chip" style={{ fontSize: 11.5, background: 'rgba(104,184,148,0.12)', color: 'var(--ok)', border: '1px solid rgba(104,184,148,0.3)', fontWeight: 600 }}>
          <CheckCircle2 size={13} style={{ marginRight: 4 }} />
          Aucune anomalie détectée
        </span>
      );
    }
    return (
      <span className="chip" style={{ fontSize: 11.5, background: 'rgba(255,255,255,0.06)', color: 'var(--dim)', border: '1px solid var(--line)' }}>
        <HelpCircle size={13} style={{ marginRight: 4 }} />
        Vérification incomplète
      </span>
    );
  };

  const renderDimensionIcon = (status?: string) => {
    switch (status) {
      case 'alert':
        return <AlertTriangle size={14} style={{ color: '#ef4444', flexShrink: 0 }} />;
      case 'warning':
        return <AlertTriangle size={14} style={{ color: '#f59e0b', flexShrink: 0 }} />;
      case 'ok':
        return <CheckCircle2 size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} />;
      default:
        return <HelpCircle size={14} style={{ color: 'var(--dim)', flexShrink: 0 }} />;
    }
  };

  const formatGeneratedDate = (ts?: number) => {
    if (!ts) return 'À l\'instant';
    const d = new Date(ts);
    return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="page-scroll">
      <div className="page">
        {/* Header : Salutation sans phrase générique dessous */}
        <div className="page-header" style={{ marginBottom: 20 }}>
          <div>
            <h1>{firstName ? `Bonjour, ${firstName}` : "Vue d'ensemble"}</h1>
          </div>
          {vpnConnected && (
            <span
              className="chip"
              onClick={() => onTabChange('vpn')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                background: 'rgba(74,222,128,0.12)',
                border: '1px solid rgba(74,222,128,0.3)',
                color: 'var(--ok)',
                cursor: 'pointer',
                fontWeight: 600,
              }}
            >
              <Lock size={12} />
              VPN Astral Connecté {vpnNode ? `· ${vpnNode}` : ''}
            </span>
          )}
        </div>

        {/* Master Card : Brief Quotidien Unifié au Premier Plan */}
        <div
          className="card card-p-lg"
          style={{
            marginBottom: 20,
            background: 'var(--surface)',
            border: hasAlert
              ? '1px solid rgba(223, 133, 133, 0.45)'
              : hasWarning
                ? '1px solid rgba(214, 173, 104, 0.40)'
                : '1px solid var(--line)',
            borderLeft: hasAlert
              ? '3px solid var(--bad)'
              : hasWarning
                ? '3px solid var(--warn)'
                : '3px solid var(--a1)',
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          {/* En-tête du Brief */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div className={`ico ${hasAlert ? 'bad' : hasWarning ? 'warn' : 'acc'}`}>
                {hasAlert ? <AlertTriangle size={16} /> : <ShieldCheck size={16} />}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)' }}>
                  État de votre ordinateur
                </span>
                <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                  {brief?.source === 'generated' ? 'Synthèse en ligne' : brief?.source === 'unavailable' ? 'Mode hors ligne' : 'Analyse locale'}
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {getGlobalAssessmentBadge()}
            </div>
          </div>

          {/* Titre & résumé clair */}
          <div>
            <h3 style={{ fontSize: 16, fontWeight: 700, color: hasAlert ? 'var(--bad)' : hasWarning ? 'var(--warn)' : 'var(--text)', marginBottom: 6, letterSpacing: '-0.01em' }}>
              {brief?.headline || 'Vérification de votre ordinateur en cours…'}
            </h3>
            <p style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55, marginBottom: brief?.errorMessage ? 8 : 14, maxWidth: 880 }}>
              {brief?.summary || 'Collecte des informations de sécurité, disque, performance, réseau et maintenance…'}
            </p>
            {brief?.errorMessage && (
              <div style={{ fontSize: 11, color: 'var(--warn)', marginBottom: 12 }}>
                Note : {brief.errorMessage}
              </div>
            )}

            {/* 6 Tuiles de rapport multi-modules en direct (cliquables) */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 10,
                marginBottom: 14,
              }}
            >
              {[
                { label: 'Sécurité', tab: 'security', status: obs?.protection?.status, val: obs?.protection?.detail || 'Protection Windows active' },
                { label: 'Disque C:', tab: 'performance', status: obs?.storage?.status, val: diskTotalGB > 0 ? `${metrics.diskFreeGB || 0} Go libres sur ${diskTotalGB} Go` : (obs?.storage?.detail || 'Lecture disque…') },
                { label: 'Performance & Boost', tab: 'gaming', status: gamingActive ? 'ok' : (ram >= 90 ? 'warning' : 'ok'), val: gamingActive ? `Boost actif${currentGame ? ` (${currentGame})` : ''} · RAM ${ram}% · CPU ${cpu}%` : `RAM ${ram}% · CPU ${cpu}%` },
                { label: 'Réseau & VPN', tab: 'vpn', status: obs?.network?.status, val: vpnConnected ? `VPN Astral (${vpnNode || 'Connecté'})${ping > 0 ? ` · ${ping} ms` : ''}` : (obs?.network?.detail || (ping > 0 ? `Connexion directe · ${ping} ms` : 'Connexion active')) },
                { label: 'Maintenance', tab: 'performance', status: obs?.maintenance?.status || 'ok', val: obs?.maintenance?.detail || 'Nettoyage & disques prêts' },
                { label: 'Coffre-fort', tab: 'vault', status: obs?.vault?.status || 'ok', val: obs?.vault?.detail || 'Coffre local chiffré' },
              ].map((item) => (
                <div
                  key={item.label}
                  onClick={() => onTabChange(item.tab)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && onTabChange(item.tab)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '10px 12px',
                    borderRadius: 'var(--r-sm)',
                    background: 'var(--bg)',
                    border: '1px solid var(--line)',
                    cursor: 'pointer',
                  }}
                >
                  {renderDimensionIcon(item.status)}
                  <div style={{ minWidth: 0 }}>
                    <span style={{ color: 'var(--dim)', display: 'block', fontSize: 10.5, fontWeight: 500 }}>{item.label}</span>
                    <b style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text)' }}>{item.val}</b>
                  </div>
                </div>
              ))}
            </div>

            {/* Actions */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                  Mis à jour à {formatGeneratedDate(brief?.generatedAt)}
                </span>
                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => refreshBrief(true)}
                  disabled={loadingBrief || cooldownRemaining > 0}
                  title={cooldownRemaining > 0 ? `Patientez ${cooldownRemaining}s` : 'Actualiser'}
                >
                  <RefreshCw size={11} className={loadingBrief ? 'spin' : ''} />
                  <span>{cooldownRemaining > 0 ? `${cooldownRemaining}s` : 'Actualiser'}</span>
                </button>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {brief?.suggestedActions && brief.suggestedActions.map((act) => (
                  <button
                    key={act.id}
                    className={`btn btn-sm ${act.id.includes('remediate') ? 'btn-danger' : 'btn-primary'}`}
                    onClick={() => onTabChange(act.tabTarget)}
                  >
                    {act.label}
                  </button>
                ))}
                {(!brief?.suggestedActions || brief.suggestedActions.length === 0) && (
                  <>
                    <button className="btn btn-primary btn-sm" onClick={() => onTabChange('security')}>
                      <Search size={13} />
                      Analyser le PC
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => onTabChange('performance')}>
                      Optimiser & nettoyer
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Metric Cards : 4 Cartes en direct avec Sparklines */}
        <div className="section-heading" style={{ marginTop: 8, marginBottom: 12 }}>
          <h2>Métriques système en direct</h2>
          <span>Temps réel</span>
        </div>
        <div className="grid g4">
          {METRICS.map(({ icon, label, val, unit, foot, hist }) => (
            <div key={label} className="card card-p">
              <div className="lbl">{icon}{label}</div>
              <div className="big">
                {val}<span className="mut" style={{ fontSize: 14, fontWeight: 400 }}>{unit}</span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 6 }}>{foot}</div>
              {hist.length > 1 && <Sparkline data={hist} />}
            </div>
          ))}
        </div>

        {/* Quick Access Tiles */}
        <div className="section-heading" style={{ marginTop: 24, marginBottom: 12 }}>
          <h2>Accès rapide aux modules</h2>
        </div>
        <div className="grid g4">
          {QUICK.map(({ icon, label, desc, tab }) => (
            <div
              key={tab}
              className="card card-hov tile"
              onClick={() => onTabChange(tab)}
              role="button"
              tabIndex={0}
              onKeyDown={e => e.key === 'Enter' && onTabChange(tab)}
              style={{ cursor: 'pointer' }}
            >
              <span className="ico">{icon}</span>
              <div>
                <b>{label}</b>
                <div className="mut sm" style={{ marginTop: 3 }}>{desc}</div>
              </div>
              <span className="arrow"><ArrowUpRight size={15} /></span>
            </div>
          ))}
        </div>

        {/* Événements Récents Réels (Zero simulation) */}
        <div className="section-heading" style={{ marginTop: 24, marginBottom: 12 }}>
          <h2>Événements récents vérifiés</h2>
          <span>{events.length > 0 ? `${events.length} enregistrement(s)` : 'Historique'}</span>
        </div>
        <div className="card" style={{ padding: '12px 18px' }}>
          {events.length > 0 ? (
            <div className="list">
              {events.map((e, i) => (
                <div className="row" key={i}>
                  <span className="ico"><Activity size={15} style={{ color: 'var(--a1)' }} /></span>
                  <div className="rt">
                    <b>{e.title}</b>
                    <small>{e.desc} · {e.when}</small>
                  </div>
                  <span className="chip">{e.tag}</span>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ padding: '16px 8px', textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
              Aucun événement récent enregistré. Les analyses de fichiers et opérations de sécurité apparaîtront ici.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
