import { useState, useEffect, useRef } from 'react';
import VanguardLogo from './common/VanguardLogo';

interface Props {
  onFinish?: () => void;
}

const STEPS = [
  'Initialisation du moteur Rust…',
  'Vérification de la sécurité Windows…',
  'Migration et contrôle des données…',
  'Systèmes prêts.',
];

export default function SplashScreen({ onFinish }: Props) {
  const [progress, setProgress] = useState(0);
  const [stepIdx, setStepIdx]   = useState(0);
  const [exiting, setExiting]   = useState(false);
  const canvasRef               = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const reduce = document.documentElement.classList.contains('reduce-motion');
    const total = reduce ? 450 : 1450;
    let rafId = 0;
    let startTs = performance.now();
    let finished = false;

    const frame = (now: number) => {
      const elapsed = now - startTs;
      const t = Math.min(1, elapsed / total);
      // Ease-out cubic pour une montée de barre fluide à 60 FPS
      const eased = 1 - Math.pow(1 - t, 3);
      const pct = Math.round(eased * 100);
      setProgress(pct);
      setStepIdx(Math.min(STEPS.length - 1, Math.floor(eased * STEPS.length)));

      if (t < 1) {
        rafId = requestAnimationFrame(frame);
      } else if (!finished) {
        finished = true;
        setTimeout(() => {
          setExiting(true);
          setTimeout(() => onFinish?.(), 340);
        }, 140);
      }
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [onFinish]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || document.documentElement.classList.contains('reduce-motion')) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    const stars = Array.from({ length: 44 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.45 + Math.random() * 1.15,
      p: Math.random() * Math.PI * 2,
      s: 0.9 + Math.random() * 1.4,
    }));

    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener('resize', resize);

    const tick = (t: number) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const s of stars) {
        const a = 0.08 + 0.24 * (0.5 + 0.5 * Math.sin(t * 0.0016 * s.s + s.p));
        ctx.fillStyle = `rgba(176, 208, 255, ${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.x * canvas.width, s.y * canvas.height, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
    };
  }, []);

  return (
    <div className={`splash${exiting ? ' exit' : ''}`}>
      <canvas ref={canvasRef} className="splash-canvas" />
      <div className="splash-grid" />
      <div className="splash-glow" />

      <div className="splash-center">
        <div className="splash-logo-wrap">
          <div className="splash-orbit" />
          <div className="splash-logo">
            <VanguardLogo size={46} glow />
          </div>
        </div>

        <div className="splash-name">Vanguard Core</div>
        <div className="splash-badge">RUST ENGINE · ASTRAL</div>

        <div className="splash-bar">
          <div className="splash-bar-fill" style={{ transform: `scaleX(${Math.max(0.02, progress / 100)})` }} />
        </div>

        <div className="splash-status">
          <span>{STEPS[stepIdx]}</span>
          <span className="mono">{progress}%</span>
        </div>
      </div>
    </div>
  );
}
