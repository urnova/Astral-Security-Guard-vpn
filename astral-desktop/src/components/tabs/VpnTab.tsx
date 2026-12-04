import { useState, useEffect, useMemo } from 'react';
import {
  Power, RefreshCw, ChevronDown, Lock,
  AlertTriangle, CheckCircle2, ArrowDown, ArrowUp, X, Check, Download, Upload, Search
} from 'lucide-react';

const api = (window as any).vanguard;

interface VpnNode {
  id?: string;
  name: string;
  speed: string;
  speedMbps: number;
  protocolBadge: string;
  ip: string;
  ping: number;
  sessions: number;
}

interface Country {
  cc: string;
  name: string;
  latency: number;
  nodes: VpnNode[];
}

type SortCriteria = 'ping' | 'speed' | 'sessions' | 'name';

function CountryRow({
  country,
  isOpen,
  onToggle,
  selectedNode,
  onSelectNode,
  connected,
}: {
  country: Country;
  isOpen: boolean;
  onToggle: () => void;
  selectedNode: string;
  onSelectNode: (node: VpnNode) => void;
  connected: boolean;
}) {
  return (
    <div style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
      <div
        onClick={onToggle}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '12px 16px',
          cursor: 'pointer',
          background: isOpen ? 'rgba(var(--a1r),0.06)' : 'transparent',
          transition: 'background 0.15s ease',
        }}
      >
        <span
          style={{
            fontSize: 11.5,
            fontWeight: 700,
            minWidth: 32,
            height: 24,
            borderRadius: 6,
            background: 'rgba(var(--a1r),0.12)',
            border: '1px solid rgba(var(--a1r),0.22)',
            color: 'var(--a1)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {country.cc}
        </span>

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <b style={{ fontSize: 13, color: 'var(--fg-1)' }}>{country.name}</b>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {country.nodes.length} serveur{country.nodes.length > 1 ? 's' : ''}
            </span>
          </div>
        </div>

        <span
          className={`chip${country.latency > 120 ? ' warn' : ''}`}
          style={{ fontSize: 11 }}
        >
          {country.latency > 0 && country.latency < 999 ? `${country.latency} ms` : '—'}
        </span>

        <span
          style={{
            transform: isOpen ? 'rotate(180deg)' : 'none',
            transition: 'transform 0.2s ease',
            color: 'var(--muted)',
            display: 'inline-flex',
          }}
        >
          <ChevronDown size={15} />
        </span>
      </div>

      {isOpen && (
        <div style={{ padding: '6px 14px 12px', background: 'rgba(0,0,0,0.2)' }}>
          {country.nodes.map((node) => {
            const isSelected = selectedNode === node.name;
            return (
              <div
                key={node.name}
                onClick={() => onSelectNode(node)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 14px',
                  margin: '4px 0',
                  borderRadius: 'var(--r-sm)',
                  cursor: 'pointer',
                  border: isSelected ? '1px solid var(--a1)' : '1px solid var(--line)',
                  background: isSelected ? 'rgba(var(--a1r),0.12)' : 'rgba(255,255,255,0.02)',
                  transition: 'all 0.15s ease',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <div
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      background:
                        isSelected && connected ? 'var(--ok)' : isSelected ? 'var(--a1)' : 'rgba(255,255,255,0.2)',
                    }}
                  />
                  <div>
                    <b style={{ fontSize: 12.5, color: isSelected ? 'var(--fg-1)' : 'var(--fg-2)' }}>{node.name}</b>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 3 }}>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>{node.speed}</span>
                      {node.sessions > 0 && (
                        <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                          · {node.sessions} actif{node.sessions > 1 ? 's' : ''}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  {node.ping > 0 && (
                    <span style={{ fontSize: 11, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                      {node.ping} ms
                    </span>
                  )}
                  {isSelected && (
                    <span
                      style={{
                        fontSize: 10.5,
                        fontWeight: 700,
                        color: connected ? 'var(--ok)' : 'var(--a1)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <Check size={13} />
                      {connected ? 'CONNECTÉ' : 'CHOISI'}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function VpnTab() {
  const [connected, setConnected] = useState(false);
  const [vpnState, setVpnState] = useState<string>('disconnected');
  const [statusMessage, setStatusMessage] = useState('');
  const [countries, setCountries] = useState<Country[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedNode, setSelectedNode] = useState('');
  const [selectedNodeData, setSelectedNodeData] = useState<VpnNode | null>(null);
  const [realPublicIp, setRealPublicIp] = useState('');
  const [publicIpVerified, setPublicIpVerified] = useState(false);
  const [dnsVerified, setDnsVerified] = useState(false);
  const [elapsed, setElapsed] = useState('00:00');
  const [downBytes, setDownBytes] = useState<number | null>(null);
  const [upBytes, setUpBytes] = useState<number | null>(null);
  const [bytesAvailable, setBytesAvailable] = useState(false);
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortCriteria>('ping');
  const [error, setError] = useState('');
  const [engineReady, setEngineReady] = useState<boolean | null>(null);
  const [installingEngine, setInstallingEngine] = useState(false);
  const [installProgress, setInstallProgress] = useState<{ percent: number; message: string }>({
    percent: 0,
    message: '',
  });
  const [openCountry, setOpenCountry] = useState<string | null>(null);
  const [routingMode, setRoutingMode] = useState<string>('none');
  const [ipv6Qualification, setIpv6Qualification] = useState<any>({
    state: 'unsupported_by_engine',
    riskWarning: false,
    leakConfirmed: false,
  });

  // Profil .ovpn personnalisé
  const [showImportSection, setShowImportSection] = useState(false);
  const [importedOvpn, setImportedOvpn] = useState('');
  const [importedUsername, setImportedUsername] = useState('');
  const [importedPassword, setImportedPassword] = useState('');
  const [importedLabel, setImportedLabel] = useState('');
  const [importedServerId, setImportedServerId] = useState<string | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);

  const refreshEngineState = async () => {
    try {
      if (api?.vpnGetInstallerInfo) {
        const info = await api.vpnGetInstallerInfo();
        if (info?.success && typeof info.installed === 'boolean') {
          setEngineReady(info.installed);
          return info.installed;
        }
      }
      if (api?.vpnGetEngineStatus) {
        const eng = await api.vpnGetEngineStatus();
        if (eng && typeof eng.installed === 'boolean') {
          setEngineReady(eng.installed);
          return eng.installed;
        }
      }
    } catch {}
    return false;
  };

  const fetchCatalog = async (forceRefresh = false) => {
    if (!api?.vpnFetchServers) return;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await api.vpnFetchServers(forceRefresh);
      if (res?.success && Array.isArray(res.servers) && res.servers.length > 0) {
        const map = new Map<string, Country>();
        for (const s of res.servers) {
          const cc = (s.countryCode || 'UN').toUpperCase();
          const name = s.country || cc;
          if (!map.has(cc)) {
            map.set(cc, {
              cc,
              name,
              latency: s.ping || 999,
              nodes: [],
            });
          }
          const c = map.get(cc)!;
          if (s.ping && s.ping < c.latency) {
            c.latency = s.ping;
          }
          c.nodes.push({
            id: s.id,
            name: `${name} · ${s.ip}`,
            speed: s.speedMbps > 0 ? `${s.speedMbps} Mbps` : 'Débit variable',
            speedMbps: s.speedMbps || 0,
            protocolBadge: 'Chiffré',
            ip: s.ip,
            ping: s.ping || 0,
            sessions: s.sessions || 0,
          });
        }
        const list = Array.from(map.values());
        setCountries(list);

        if (list.length > 0 && list[0].nodes.length > 0) {
          setSelectedNode((prev) => prev || list[0].nodes[0].name);
          setSelectedNodeData((prev) => prev || list[0].nodes[0]);
          setOpenCountry((prev) => prev || list[0].cc);
        }
      } else {
        setCountries([]);
        setCatalogError(res?.message || 'Liste des serveurs temporairement indisponible.');
      }
    } catch (err: any) {
      setCountries([]);
      setCatalogError(err?.message || 'Impossible de charger les serveurs VPN.');
    } finally {
      setCatalogLoading(false);
    }
  };

  useEffect(() => {
    fetchCatalog(false);
    refreshEngineState();

    if (api?.vpnGetStatus) {
      api.vpnGetStatus().then((s: any) => {
        if (s?.status) {
          const st = s.status;
          if (st.state) {
            setVpnState(st.state);
            setConnected(st.state === 'connected');
          }
          if (st.statusMessage) setStatusMessage(st.statusMessage);
          if (st.publicIp) setRealPublicIp(st.publicIp);
          if (typeof st.publicIpVerified === 'boolean') setPublicIpVerified(st.publicIpVerified);
          if (typeof st.dnsVerified === 'boolean') setDnsVerified(st.dnsVerified);
          if (typeof st.bytesAvailable === 'boolean') setBytesAvailable(st.bytesAvailable);
          if (typeof st.bytesReceived === 'number') setDownBytes(st.bytesReceived);
          if (typeof st.bytesSent === 'number') setUpBytes(st.bytesSent);
          if (st.verificationDetails?.routingMode) setRoutingMode(st.verificationDetails.routingMode);
          if (st.verificationDetails?.ipv6Qualification) setIpv6Qualification(st.verificationDetails.ipv6Qualification);
          if (st.activeServer) {
            setSelectedNode(`${st.activeServer.country} · ${st.activeServer.ip}`);
          }
        }
      }).catch(() => {});
    }

    const unsubState = api?.on?.('vpn-event', (d: any) => {
      if (d?.type === 'state-change' && d.status) {
        const st = d.status;
        setVpnState(st.state || 'disconnected');
        setConnected(st.state === 'connected');
        if (st.state === 'connected') setError('');
        if (st.statusMessage) setStatusMessage(st.statusMessage);
        if (st.activeServer?.ip) {
          const activeName = `${st.activeServer.country} · ${st.activeServer.ip}`;
          setSelectedNode(activeName);
          setSelectedNodeData((prev) =>
            prev?.ip === st.activeServer.ip
              ? prev
              : {
                  id: st.activeServer.id,
                  name: activeName,
                  speed: st.activeServer.speedMbps > 0 ? `${st.activeServer.speedMbps} Mbps` : 'Débit variable',
                  speedMbps: st.activeServer.speedMbps || 0,
                  protocolBadge: 'Chiffré',
                  ip: st.activeServer.ip,
                  ping: st.activeServer.pingMs || 0,
                  sessions: st.activeServer.sessions || 0,
                }
          );
        }
        if (st.publicIp) setRealPublicIp(st.publicIp);
        if (typeof st.publicIpVerified === 'boolean') setPublicIpVerified(st.publicIpVerified);
        if (typeof st.dnsVerified === 'boolean') setDnsVerified(st.dnsVerified);
        if (typeof st.bytesAvailable === 'boolean') setBytesAvailable(st.bytesAvailable);
        if (typeof st.bytesReceived === 'number') setDownBytes(st.bytesReceived);
        if (typeof st.bytesSent === 'number') setUpBytes(st.bytesSent);
        if (st.verificationDetails?.routingMode) setRoutingMode(st.verificationDetails.routingMode);
        if (st.verificationDetails?.ipv6Qualification) setIpv6Qualification(st.verificationDetails.ipv6Qualification);
        if (typeof st.durationSeconds === 'number') {
          const m = Math.floor(st.durationSeconds / 60);
          const s = st.durationSeconds % 60;
          setElapsed(`${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`);
        }
      } else if (d?.type === 'disconnected') {
        setConnected(false);
        setVpnState('disconnected');
        setStatusMessage('Déconnecté.');
        setRealPublicIp('');
        setPublicIpVerified(false);
        setDnsVerified(false);
        setRoutingMode('none');
        setDownBytes(null);
        setUpBytes(null);
        setBytesAvailable(false);
        setElapsed('00:00');
      }
    });

    const unsubInstall = api?.on?.('vpn:installer-progress', (p: any) => {
      if (p) {
        setInstallProgress({
          percent: Math.max(0, Math.min(100, Number(p.percent || 0))),
          message: p.message || 'Installation en cours...',
        });
      }
    });

    return () => {
      unsubState?.();
      unsubInstall?.();
    };
  }, []);

  useEffect(() => {
    let timer: any = null;
    if (connected) {
      timer = setInterval(async () => {
        try {
          const s = await api?.vpnGetStatus?.();
          if (s?.status) {
            const st = s.status;
            if (st.state) {
              setVpnState(st.state);
              setConnected(st.state === 'connected');
            }
            if (st.publicIp) setRealPublicIp(st.publicIp);
            if (typeof st.bytesAvailable === 'boolean') setBytesAvailable(st.bytesAvailable);
            if (typeof st.bytesReceived === 'number') setDownBytes(st.bytesReceived);
            if (typeof st.bytesSent === 'number') setUpBytes(st.bytesSent);
            if (typeof st.durationSeconds === 'number') {
              const m = Math.floor(st.durationSeconds / 60);
              const s = st.durationSeconds % 60;
              setElapsed(`${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`);
            }
          }
        } catch {}
      }, 2000);
    } else {
      setElapsed('00:00');
      setDownBytes(null);
      setUpBytes(null);
      setBytesAvailable(false);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [connected]);

  const handleInstallEngine = async () => {
    if (!api?.vpnInstallEngine || installingEngine) return;
    setError('');
    setInstallingEngine(true);
    setInstallProgress({ percent: 4, message: 'Préparation du moteur VPN dans Vanguard...' });
    try {
      const res = await api.vpnInstallEngine();
      if (res?.success) {
        setInstallProgress({ percent: 100, message: 'Moteur VPN prêt.' });
        setEngineReady(true);
        await refreshEngineState();
      } else {
        setError(res?.message || 'Impossible d’installer le moteur VPN.');
      }
    } catch (err: any) {
      setError(err?.message || 'Erreur lors de l’installation du moteur VPN.');
    } finally {
      setInstallingEngine(false);
    }
  };

  const handleToggleConnect = async () => {
    if (vpnState === 'disconnecting') {
      return;
    }
    setError('');

    const canCancel = ['preparing', 'connecting', 'authenticating', 'assigning_ip', 'verifying_tunnel', 'reconnecting'].includes(vpnState);
    if (connected || canCancel) {
      setVpnState('disconnecting');
      try {
        await api?.vpnDisconnect?.();
        setConnected(false);
        setVpnState('disconnected');
        setStatusMessage('Déconnecté.');
        setRealPublicIp('');
      } catch (err: any) {
        setError(err.message || 'Erreur lors de la déconnexion.');
        setVpnState('disconnected');
      }
      return;
    }

    if (engineReady === false) {
      setError('Installez d’abord le moteur VPN en cliquant sur « Installer le moteur VPN ».');
      return;
    }

    if (!selectedNodeData) {
      setError('Choisissez un pays ou un serveur dans la liste à droite.');
      return;
    }

    setVpnState('preparing');
    try {
      const coex = await api?.vpnGetCoexistenceStatus?.();
      if (coex?.status === 'conflict_confirmed') {
        setVpnState('disconnected');
        setError(`${coex.vpnName || 'Un autre VPN'} est déjà actif sur ce PC. Déconnectez-le avant d’activer le VPN Vanguard.`);
        return;
      }

      const targetId = selectedNodeData.id || selectedNodeData.ip;
      const res = await api?.vpnConnect?.(targetId);
      if (res?.success) {
        setConnected(true);
        setVpnState('connected');
      } else {
        setConnected(false);
        setError(res?.message || 'Impossible d’établir la connexion VPN.');
        setVpnState('error');
      }
    } catch (err: any) {
      setError(err?.message || 'Impossible d’établir la connexion VPN.');
      setVpnState('error');
    }
  };

  const handleSelectNode = async (node: VpnNode) => {
    setSelectedNode(node.name);
    setSelectedNodeData(node);

    if (connected) {
      setVpnState('disconnecting');
      setError('');
      try {
        await api?.vpnDisconnect?.();
        await new Promise((r) => setTimeout(r, 600));
        setVpnState('preparing');
        const targetId = node.id || node.ip;
        const res = await api?.vpnConnect?.(targetId);
        if (res?.success) {
          setConnected(true);
          setVpnState('connected');
        } else {
          setError(res?.message || `Impossible de basculer vers ${node.name}.`);
          setConnected(false);
          setVpnState('error');
        }
      } catch (err: any) {
        setError(err?.message || `Impossible de basculer vers ${node.name}.`);
        setConnected(false);
        setVpnState('error');
      }
    }
  };

  const sortedCountries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = countries
      .map((c) => {
        const matched = c.nodes.filter(
          (n) =>
            !q ||
            n.name.toLowerCase().includes(q) ||
            n.ip.includes(q) ||
            c.name.toLowerCase().includes(q) ||
            c.cc.toLowerCase().includes(q)
        );
        return { ...c, nodes: matched };
      })
      .filter((c) => c.nodes.length > 0);

    return filtered.sort((a, b) => {
      if (sortMode === 'ping') return a.latency - b.latency;
      if (sortMode === 'name') return a.name.localeCompare(b.name);
      if (sortMode === 'speed') {
        const maxA = Math.max(...a.nodes.map((n) => n.speedMbps), 0);
        const maxB = Math.max(...b.nodes.map((n) => n.speedMbps), 0);
        return maxB - maxA;
      }
      if (sortMode === 'sessions') {
        const sumA = a.nodes.reduce((acc, n) => acc + n.sessions, 0);
        const sumB = b.nodes.reduce((acc, n) => acc + n.sessions, 0);
        return sumA - sumB;
      }
      return 0;
    });
  }, [countries, query, sortMode]);

  const fmtBytes = (b: number | null) => {
    if (b === null || b === undefined) return '—';
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} Ko`;
    return `${(b / (1024 * 1024)).toFixed(1)} Mo`;
  };

  const getButtonState = () => {
    switch (vpnState) {
      case 'connected':
        return { label: 'DÉCONNECTER', color: 'var(--ok)', bg: 'rgba(104,184,148,0.16)', border: 'var(--ok)' };
      case 'preparing':
      case 'connecting':
      case 'authenticating':
      case 'assigning_ip':
      case 'verifying_tunnel':
      case 'reconnecting':
        return { label: 'CONNEXION…', color: 'var(--a1)', bg: 'rgba(var(--a1r),0.18)', border: 'var(--a1)' };
      case 'disconnecting':
        return { label: 'ARRÊT…', color: 'var(--muted)', bg: 'rgba(255,255,255,0.06)', border: 'var(--line)' };
      case 'error':
        return { label: 'RÉESSAYER', color: 'var(--bad)', bg: 'rgba(223,133,133,0.16)', border: 'var(--bad)' };
      default:
        return { label: 'CONNECTER', color: 'var(--fg-1)', bg: 'rgba(var(--a1r),0.1)', border: 'var(--a1)' };
    }
  };

  const btnConfig = getButtonState();
  const isTransitioning = [
    'preparing',
    'connecting',
    'authenticating',
    'assigning_ip',
    'verifying_tunnel',
    'disconnecting',
  ].includes(vpnState);

  return (
    <div className="page-scroll">
      <div className="page">
        {/* En-tête */}
        <div className="page-header">
          <div>
            <h1>VPN & Confidentialité</h1>
            <p className="sub">Chiffrez votre connexion Internet et choisissez votre localisation en un clic.</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className={`chip ${connected ? 'ok' : ''}`}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: connected ? 'var(--ok)' : 'var(--muted)',
                }}
              />
              {connected ? 'VPN ACTIVÉ' : 'VPN DÉSACTIVÉ'}
            </span>
          </div>
        </div>

        {/* Installation simple en un clic dans les fichiers Vanguard */}
        {engineReady === false && (
          <div
            className="card"
            style={{
              marginBottom: 18,
              padding: '18px 20px',
              borderColor: 'rgba(var(--a1r), 0.35)',
              background: 'linear-gradient(135deg, rgba(var(--a1r), 0.1) 0%, var(--surface) 70%)',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div
                  style={{
                    width: 42,
                    height: 42,
                    borderRadius: 10,
                    background: 'rgba(var(--a1r), 0.16)',
                    border: '1px solid rgba(var(--a1r), 0.32)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--a1)',
                    flexShrink: 0,
                  }}
                >
                  <Lock size={20} />
                </div>
                <div>
                  <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--fg-1)' }}>
                    Moteur VPN prêt à être installé dans Vanguard
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                    L’installation est autonome, enregistrée uniquement dans Vanguard et retirée avec l’application.
                  </div>
                </div>
              </div>

              <button
                className="btn btn-primary"
                onClick={handleInstallEngine}
                disabled={installingEngine}
                style={{ minWidth: 200, justifyContent: 'center' }}
              >
                <Download size={15} />
                {installingEngine ? 'Installation en cours…' : 'Installer le moteur VPN'}
              </button>
            </div>

            {installingEngine && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--fg-2)' }}>
                  <span>{installProgress.message}</span>
                  <span style={{ fontWeight: 700, color: 'var(--a1)' }}>{installProgress.percent}%</span>
                </div>
                <div
                  style={{
                    height: 8,
                    borderRadius: 999,
                    background: 'rgba(255,255,255,0.08)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${installProgress.percent}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'linear-gradient(90deg, var(--a1), var(--a2))',
                      transition: 'width 0.25s ease',
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Erreur */}
        {error && (
          <div className="state-error" style={{ marginBottom: 16 }}>
            <AlertTriangle size={15} />
            <span style={{ flex: 1 }}>{error}</span>
            <button
              onClick={() => setError('')}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--bad)' }}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Espace VPN principal */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(290px, 340px) minmax(0, 1fr)',
            gap: 18,
            alignItems: 'stretch',
          }}
        >
          {/* Colonne gauche : Connexion & état */}
          <div
            className="card card-p-lg"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '26px 22px',
              background: connected
                ? 'radial-gradient(circle at 50% 24%, rgba(104,184,148,0.12) 0%, var(--surface) 65%)'
                : 'var(--surface)',
              borderColor: connected ? 'rgba(104,184,148,0.35)' : undefined,
            }}
          >
            <div style={{ textAlign: 'center', width: '100%' }}>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.06em', color: 'var(--muted)', textTransform: 'uppercase' }}>
                Serveur sélectionné
              </div>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg-1)', marginTop: 4 }}>
                {selectedNode || 'Aucun serveur choisi'}
              </div>
              {statusMessage && (
                <div style={{ fontSize: 11.5, color: connected ? 'var(--ok)' : 'var(--muted)', marginTop: 4 }}>
                  {statusMessage}
                </div>
              )}
            </div>

            {/* Gros bouton de connexion */}
            <button
              onClick={handleToggleConnect}
              disabled={vpnState === 'disconnecting' || engineReady === false}
              title={isTransitioning && vpnState !== 'disconnecting' ? 'Cliquer pour annuler la tentative en cours' : undefined}
              style={{
                width: 148,
                height: 148,
                margin: '22px 0',
                borderRadius: '50%',
                border: `2px solid ${btnConfig.border}`,
                background: btnConfig.bg,
                color: btnConfig.color,
                cursor: vpnState === 'disconnecting' || engineReady === false ? 'not-allowed' : 'pointer',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                opacity: engineReady === false ? 0.45 : 1,
                boxShadow: connected ? '0 0 28px rgba(104,184,148,0.2)' : '0 8px 24px rgba(0,0,0,0.35)',
                transition: 'all 0.2s ease',
              }}
            >
              <Power size={34} />
              <span style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: '0.06em' }}>{btnConfig.label}</span>
            </button>

            {/* Infos de session */}
            <div
              style={{
                width: '100%',
                background: 'rgba(0,0,0,0.22)',
                border: '1px solid var(--line)',
                borderRadius: 'var(--r-md)',
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)', display: 'block' }}>
                    ADRESSE IP PUBLIQUE
                  </span>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: connected ? 'var(--fg-1)' : 'var(--muted)', fontFamily: 'ui-monospace, monospace' }}>
                    {connected && realPublicIp ? realPublicIp : 'Non masquée'}
                  </span>
                  {connected && publicIpVerified && (
                    <span style={{ fontSize: 10, color: 'var(--ok)', display: 'inline-flex', alignItems: 'center', gap: 3, marginTop: 2 }}>
                      <CheckCircle2 size={10} /> Vérifiée
                    </span>
                  )}
                </div>

                <div>
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)', display: 'block' }}>
                    DURÉE
                  </span>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--fg-1)', fontFamily: 'ui-monospace, monospace' }}>
                    {connected ? elapsed : '00:00'}
                  </span>
                </div>

                <div>
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)', display: 'block' }}>
                    PROTECTION DNS
                  </span>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: connected && dnsVerified ? 'var(--ok)' : 'var(--muted)' }}>
                    {connected ? (dnsVerified ? 'Protégée' : 'Vérification…') : '—'}
                  </span>
                </div>

                <div>
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)', display: 'block' }}>
                    ROUTAGE
                  </span>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: connected ? 'var(--fg-1)' : 'var(--muted)' }}>
                    {connected ? (routingMode !== 'none' ? 'Tunnel actif' : 'Partiel') : '—'}
                  </span>
                </div>
              </div>

              {connected && bytesAvailable && (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    borderTop: '1px solid var(--line)',
                    paddingTop: 8,
                    fontSize: 11.5,
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--ok)' }}>
                    <ArrowDown size={13} /> {fmtBytes(downBytes)} reçus
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--a1)' }}>
                    <ArrowUp size={13} /> {fmtBytes(upBytes)} envoyés
                  </span>
                </div>
              )}

              {connected && ipv6Qualification?.riskWarning && (
                <div style={{ fontSize: 11, color: 'var(--warn)', borderTop: '1px solid var(--line)', paddingTop: 8 }}>
                  Attention : trafic IPv6 détecté hors tunnel.
                </div>
              )}
            </div>
          </div>

          {/* Colonne droite : Liste des pays / serveurs */}
          <div className="card card-p-lg" style={{ display: 'flex', flexDirection: 'column', padding: 20 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
                marginBottom: 14,
              }}
            >
              <div>
                <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--fg-1)', margin: 0 }}>Serveurs disponibles</h2>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {countries.length > 0
                    ? `${countries.length} pays disponibles`
                    : 'Chargement des localisations…'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ position: 'relative' }}>
                  <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
                  <input
                    className="input"
                    type="text"
                    placeholder="Rechercher un pays…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    style={{ paddingLeft: 30, width: 185, height: 32, fontSize: 12 }}
                  />
                </div>

                <div style={{ display: 'flex', gap: 4 }}>
                  {(
                    [
                      ['ping', 'Rapide'],
                      ['speed', 'Débit'],
                      ['name', 'A-Z'],
                    ] as [SortCriteria, string][]
                  ).map(([mode, lbl]) => (
                    <button
                      key={mode}
                      onClick={() => setSortMode(mode)}
                      className={`btn btn-xs ${sortMode === mode ? 'btn-primary' : 'btn-ghost'}`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                <button
                  onClick={() => fetchCatalog(true)}
                  disabled={catalogLoading}
                  className="btn btn-ghost btn-xs"
                  title="Actualiser la liste"
                >
                  <RefreshCw size={13} className={catalogLoading ? 'animate-spin' : ''} />
                </button>
              </div>
            </div>

            <div
              style={{
                flex: 1,
                minHeight: 340,
                maxHeight: 460,
                overflowY: 'auto',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgba(0,0,0,0.16)',
              }}
            >
              {catalogLoading && countries.length === 0 ? (
                <div style={{ padding: 36, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  Chargement des serveurs VPN…
                </div>
              ) : catalogError ? (
                <div style={{ padding: 36, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
                  <AlertTriangle size={22} style={{ color: 'var(--warn)' }} />
                  <span style={{ fontSize: 13, color: 'var(--fg-2)' }}>{catalogError}</span>
                  <button className="btn btn-primary btn-sm" onClick={() => fetchCatalog(true)}>
                    Réessayer
                  </button>
                </div>
              ) : sortedCountries.length === 0 ? (
                <div style={{ padding: 36, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  Aucun pays ne correspond à « {query} ».
                </div>
              ) : (
                sortedCountries.map((country) => (
                  <CountryRow
                    key={country.cc}
                    country={country}
                    isOpen={openCountry === country.cc}
                    onToggle={() => setOpenCountry((prev) => (prev === country.cc ? null : country.cc))}
                    selectedNode={selectedNode}
                    onSelectNode={handleSelectNode}
                    connected={connected}
                  />
                ))
              )}
            </div>
          </div>
        </div>

        {/* Profil VPN personnalisé (.ovpn) */}
        <div style={{ marginTop: 18 }}>
          <div className="card" style={{ overflow: 'hidden' }}>
            <button
              onClick={() => setShowImportSection((p) => !p)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px 16px',
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--fg-1)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <Upload size={14} style={{ color: 'var(--a1)' }} />
                Utiliser un fichier de configuration VPN personnel (.ovpn)
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--muted)', fontWeight: 500 }}>
                {showImportSection ? 'Masquer' : 'Ouvrir'}
              </span>
            </button>

            {showImportSection && (
              <div
                style={{
                  padding: '14px 16px 18px',
                  borderTop: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>
                  Importez un fichier <code>.ovpn</code> fourni par votre entreprise ou fournisseur VPN. Vos identifiants restent en mémoire uniquement pendant la session.
                </p>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>
                      Nom du profil (optionnel)
                    </label>
                    <input
                      className="input"
                      type="text"
                      placeholder="Ex. Bureau ou serveur privé"
                      value={importedLabel}
                      onChange={(e) => setImportedLabel(e.target.value)}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>
                      Identifiant
                    </label>
                    <input
                      className="input"
                      type="text"
                      placeholder="Nom d'utilisateur"
                      value={importedUsername}
                      onChange={(e) => setImportedUsername(e.target.value)}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>
                      Mot de passe
                    </label>
                    <input
                      className="input"
                      type="password"
                      placeholder="Mot de passe VPN"
                      value={importedPassword}
                      onChange={(e) => setImportedPassword(e.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <label style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 6 }}>
                    Fichier .ovpn
                  </label>
                  <input
                    type="file"
                    accept=".ovpn,.conf,text/plain"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      if (file.size > 256 * 1024) {
                        setImportError('Fichier trop volumineux (256 Ko max).');
                        return;
                      }
                      setImportError(null);
                      setImportedOvpn(await file.text());
                      if (!importedLabel.trim()) setImportedLabel(file.name.replace(/\.(ovpn|conf)$/i, ''));
                    }}
                    style={{ fontSize: 12, color: 'var(--fg-2)' }}
                  />
                </div>

                <textarea
                  rows={4}
                  placeholder="Ou collez ici le contenu du fichier .ovpn…"
                  value={importedOvpn}
                  onChange={(e) => setImportedOvpn(e.target.value)}
                  className="input"
                  style={{ fontFamily: 'ui-monospace, monospace', fontSize: 11, resize: 'vertical' }}
                />

                {importError && <div className="state-error">{importError}</div>}
                {importSuccess && (
                  <div style={{ fontSize: 12, color: 'var(--ok)', padding: '8px 10px', borderRadius: 8, background: 'rgba(104,184,148,0.1)', border: '1px solid rgba(104,184,148,0.28)' }}>
                    {importSuccess}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={importLoading || !importedOvpn.trim() || !importedUsername.trim() || !importedPassword.trim()}
                    onClick={async () => {
                      setImportLoading(true);
                      setImportError(null);
                      setImportSuccess(null);
                      try {
                        const res = await api?.vpnConnectImportedProfile?.({
                          ovpnContent: importedOvpn.trim(),
                          username: importedUsername.trim(),
                          password: importedPassword,
                          label: importedLabel.trim() || undefined,
                        });
                        if (res?.success) {
                          setImportedServerId(res.serverId);
                          setImportSuccess(`Profil prêt : ${res.label}. Cliquez sur « Se connecter ».`);
                          setSelectedNode(res.label);
                          setSelectedNodeData({
                            id: res.serverId,
                            name: res.label,
                            speed: '—',
                            speedMbps: 0,
                            protocolBadge: String(res.protocol || 'ovpn').toUpperCase(),
                            ip: res.remoteHost || '',
                            ping: 0,
                            sessions: 0,
                          });
                          fetchCatalog(false);
                        } else {
                          setImportError(res?.message || 'Ce profil ne peut pas être utilisé.');
                        }
                      } catch (e: any) {
                        setImportError(e?.message || 'Erreur inattendue.');
                      } finally {
                        setImportLoading(false);
                      }
                    }}
                  >
                    {importLoading ? 'Vérification…' : 'Préparer ce profil'}
                  </button>

                  {importedServerId && (
                    <button
                      className="btn btn-success btn-sm"
                      disabled={connected || (vpnState !== 'disconnected' && vpnState !== 'error')}
                      onClick={handleToggleConnect}
                    >
                      {vpnState === 'preparing' ? 'Connexion…' : connected ? 'Connecté' : 'Se connecter'}
                    </button>
                  )}

                  {importedServerId && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={async () => {
                        await api?.vpnClearImportedProfile?.();
                        setImportedServerId(null);
                        setImportSuccess(null);
                        setImportedOvpn('');
                        setImportedUsername('');
                        setImportedPassword('');
                        setImportedLabel('');
                        setImportError(null);
                      }}
                    >
                      Effacer
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
