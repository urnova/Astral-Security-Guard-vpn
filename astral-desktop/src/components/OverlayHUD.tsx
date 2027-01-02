import React, { useState, useEffect } from 'react';
import { X } from 'lucide-react';

const api = (window as any).vanguard;

interface Metrics {
  cpu: number;
  gpu?: number | null;
  ramPercent: number;
}

interface PresentMon {
  status: string;
  statusMessage?: string;
  fps: number | null;
  frametimeMs?: number | null;
  onePercentLowFps: number | null;
  gameProcessName?: string | null;
  isCapturing: boolean;
}

function getFpsColor(fps: number | null) {
  if (fps === null || fps === undefined) return 'rgba(255,255,255,0.45)';
  if (fps >= 60) return '#4ade80';
  if (fps >= 30) return '#facc15';
  return '#f87171';
}

function getUsageColor(v: number) {
  return v > 85 ? '#f87171' : v > 65 ? '#facc15' : '#e5e7eb';
}

function getPingColor(p: number) {
  if (!p) return 'rgba(255,255,255,0.45)';
  return p < 35 ? '#4ade80' : p < 75 ? '#facc15' : '#f87171';
}

const SEP_STYLE: React.CSSProperties = {
  width: 3,
  height: 3,
  borderRadius: '50%',
  background: 'rgba(255,255,255,0.18)',
  flexShrink: 0,
};

const LABEL_STYLE: React.CSSProperties = {
  fontSize: 9,
  fontWeight: 700,
  letterSpacing: '0.04em',
  color: 'rgba(255,255,255,0.45)',
};

const VALUE_STYLE: React.CSSProperties = {
  fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
  fontSize: 11.5,
  fontWeight: 700,
  fontVariantNumeric: 'tabular-nums',
};

export default function OverlayHUD() {
  const [metrics, setMetrics] = useState<Metrics>({ cpu: 0, gpu: null, ramPercent: 0 });
  const [ping, setPing] = useState<number>(0);
  const [showFps, setShowFps] = useState<boolean>(true);
  const [showCpu, setShowCpu] = useState<boolean>(true);
  const [hovered, setHovered] = useState<boolean>(false);
  const [presentmon, setPresentmon] = useState<PresentMon>({
    status: 'En attente',
    fps: null,
    onePercentLowFps: null,
    isCapturing: false,
  });

  useEffect(() => {
    document.documentElement.style.background = '#0b0e13';
    document.body.style.background = '#0b0e13';
    document.body.style.margin = '0';
    document.body.style.padding = '0';
    document.body.style.overflow = 'hidden';
    const root = document.getElementById('root');
    if (root) {
      root.style.background = '#0b0e13';
      root.style.margin = '0';
      root.style.padding = '0';
    }
  }, []);

  useEffect(() => {
    if (!api) return;

    const fetchMetrics = () => {
      api.getMetrics?.().then((res: any) => {
        if (res?.data) {
          const cpu = Math.round(res.data.cpuPercent || 0);
          const ram = typeof res.data.ramPercent === 'number'
            ? Math.round(res.data.ramPercent)
            : (res.data.ramTotal > 0 ? Math.round((res.data.ramUsed / res.data.ramTotal) * 100) : 0);
          const gpu = typeof res.data.gpuUtilization === 'number' ? Math.round(res.data.gpuUtilization) : null;
          setMetrics({ cpu, gpu, ramPercent: ram });
        }
      }).catch(() => {});
    };

    const fetchPing = () => {
      api.getPing?.().then((res: any) => {
        if (typeof res?.ping === 'number') setPing(res.ping);
        else if (typeof res === 'number') setPing(res);
      }).catch(() => {});
    };

    const fetchHudMetrics = () => {
      api.getHudMetrics?.().then((res: any) => {
        if (res?.metrics) setPresentmon(res.metrics);
      }).catch(() => {});
    };

    let isVisible = true;
    fetchMetrics();
    fetchPing();
    fetchHudMetrics();
    const pingInterval = setInterval(() => {
      if (isVisible) fetchPing();
    }, 15000);
    const cVis = api.on?.('overlay:state-changed', (d: any) => {
      if (typeof d?.visible === 'boolean') {
        isVisible = d.visible;
        if (isVisible) fetchPing();
      }
    });

    api.getPresentMonStatus?.().then((res: any) => {
      const st = res?.data ?? res;
      if (st && typeof st.status === 'string') {
        setPresentmon((prev) => ({
          ...prev,
          status: prev.fps !== null ? prev.status : st.status,
          statusMessage: prev.fps !== null ? prev.statusMessage : (st.statusMessage || prev.statusMessage),
        }));
      }
    }).catch(() => {});

    const c1 = api.on?.('overlay:metrics', (d: any) => {
      if (d) {
        setMetrics((prev) => ({
          cpu: typeof d.cpu === 'number' ? Math.round(d.cpu) : prev.cpu,
          gpu: typeof d.gpu === 'number' ? Math.round(d.gpu) : prev.gpu,
          ramPercent: typeof d.ramPercent === 'number' ? Math.round(d.ramPercent) : prev.ramPercent,
        }));
      }
    });

    const c2 = api.on?.('doctor:ping-update', (d: any) => {
      if (d?.ping) setPing(d.ping);
    });

    const c3 = api.on?.('overlay-presentmon', (d: any) => {
      if (d) setPresentmon(d);
    });

    api.getProfile?.().then((p: any) => {
      if (p) {
        if (p.theme) document.documentElement.setAttribute('data-theme', p.theme);
        if (typeof p.overlayFPS === 'boolean') setShowFps(p.overlayFPS);
        if (typeof p.overlayCPU === 'boolean') setShowCpu(p.overlayCPU);
      }
    }).catch(() => {});

    const c4 = api.on?.('overlay:options-changed', (d: any) => {
      if (typeof d?.overlayFPS === 'boolean') setShowFps(d.overlayFPS);
      if (typeof d?.overlayCPU === 'boolean') setShowCpu(d.overlayCPU);
    });

    const c5 = api.on?.('theme:changed', (d: any) => {
      const nextTheme = typeof d === 'string' ? d : d?.theme;
      if (nextTheme) document.documentElement.setAttribute('data-theme', nextTheme);
    });

    return () => {
      clearInterval(pingInterval);
      cVis?.();
      c1?.();
      c2?.();
      c3?.();
      c4?.();
      c5?.();
    };
  }, []);

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    api?.hudToggle?.();
  };

  const handleDragStart = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement)?.closest('button, [data-no-drag]')) return;
    api?.dragOverlay?.();
  };

  const hasFps = presentmon.fps !== null && presentmon.fps !== undefined;
  const isDenied = presentmon.status === 'Capture refusée';
  const dotColor = hasFps ? '#4ade80' : isDenied ? '#f59e0b' : 'rgba(255,255,255,0.30)';

  return (
    <div
      onMouseDown={handleDragStart}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: 'relative',
        width: '100vw',
        height: '100vh',
        margin: 0,
        padding: '0 10px 0 11px',
        boxSizing: 'border-box',
        background: '#0b0e13',
        border: '1px solid rgba(255,255,255,0.09)',
        borderLeft: '2px solid var(--a1, #8eaee8)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        userSelect: 'none',
        overflow: 'hidden',
        cursor: 'grab',
        fontFamily: 'Inter, "Segoe UI", system-ui, -apple-system, sans-serif',
      }}
    >
      {/* Status dot honnête */}
      <span
        title={isDenied ? 'Lancez Vanguard Core en administrateur pour activer les FPS' : (hasFps ? `${presentmon.gameProcessName || 'Jeu actif'} · 1% Low: ${presentmon.onePercentLowFps ?? '—'}` : (presentmon.statusMessage || 'En attente de trames 3D…'))}
        style={{
          width: 5,
          height: 5,
          borderRadius: '50%',
          background: dotColor,
          boxShadow: hasFps ? '0 0 6px rgba(74,222,128,0.6)' : 'none',
          flexShrink: 0,
        }}
      />

      {/* FPS */}
      {showFps && (
        <>
          <div
            data-no-drag={isDenied ? 'true' : undefined}
            onClick={isDenied ? (e) => { e.stopPropagation(); api?.relaunchElevated?.(); } : undefined}
            style={{
              display: 'flex',
              alignItems: 'baseline',
              gap: 3,
              flexShrink: 0,
              cursor: isDenied ? 'pointer' : 'inherit',
            }}
            title={
              hasFps
                ? `${presentmon.gameProcessName || 'Jeu'} · 1% Low: ${presentmon.onePercentLowFps ?? '—'} · Frametime: ${presentmon.frametimeMs ?? '—'} ms`
                : isDenied
                  ? 'Cliquez pour relancer Vanguard Core en Administrateur et activer les FPS'
                  : (presentmon.statusMessage || 'En attente de trames 3D…')
            }
          >
            <span style={LABEL_STYLE}>FPS</span>
            <span style={{ ...VALUE_STYLE, color: isDenied ? '#f59e0b' : getFpsColor(presentmon.fps), textDecoration: isDenied ? 'underline dotted rgba(245,158,11,0.5)' : 'none' }}>
              {hasFps ? presentmon.fps : isDenied ? 'Admin' : '—'}
            </span>
          </div>
          <span style={SEP_STYLE} />
        </>
      )}

      {/* CPU / GPU / RAM */}
      {showCpu && (
        <>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 3, flexShrink: 0 }}>
            <span style={LABEL_STYLE}>CPU</span>
            <span style={{ ...VALUE_STYLE, color: getUsageColor(metrics.cpu) }}>
              {metrics.cpu > 0 ? `${metrics.cpu}%` : '—'}
            </span>
          </div>
          <span style={SEP_STYLE} />
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 3, flexShrink: 0 }}>
            <span style={LABEL_STYLE}>GPU</span>
            <span style={{ ...VALUE_STYLE, color: metrics.gpu !== null && metrics.gpu !== undefined ? getUsageColor(metrics.gpu) : 'rgba(255,255,255,0.45)' }}>
              {metrics.gpu !== null && metrics.gpu !== undefined ? `${metrics.gpu}%` : '—'}
            </span>
          </div>
          <span style={SEP_STYLE} />
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 3, flexShrink: 0 }}>
            <span style={LABEL_STYLE}>RAM</span>
            <span style={{ ...VALUE_STYLE, color: 'var(--a1, #8eaee8)' }}>
              {metrics.ramPercent > 0 ? `${metrics.ramPercent}%` : '—'}
            </span>
          </div>
          <span style={SEP_STYLE} />
        </>
      )}

      {/* PING */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 3, flexShrink: 0 }}>
        <span style={LABEL_STYLE}>MS</span>
        <span style={{ ...VALUE_STYLE, color: getPingColor(ping) }}>
          {ping > 0 ? ping : '—'}
        </span>
      </div>

      {/* Close button invisible hors survol */}
      <button
        type="button"
        onClick={handleClose}
        title="Masquer l'overlay (Ctrl+Maj+O)"
        style={{
          background: 'transparent',
          border: 'none',
          color: 'rgba(255,255,255,0.75)',
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 1,
          marginLeft: 2,
          opacity: hovered ? 0.85 : 0,
          pointerEvents: hovered ? 'auto' : 'none',
          transition: 'opacity 0.14s ease, color 0.14s ease',
          flexShrink: 0,
        }}
        onMouseEnter={(e) => (e.currentTarget.style.color = '#f87171')}
        onMouseLeave={(e) => (e.currentTarget.style.color = 'rgba(255,255,255,0.75)')}
      >
        <X size={11} />
      </button>
    </div>
  );
}
