import { useState, useEffect } from 'react';
import VanguardLogo from './common/VanguardLogo';

interface Props {
  onFinish?: () => void;
}

export default function SplashScreen({ onFinish }: Props) {
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    const reduce = document.documentElement.classList.contains('reduce-motion');
    const holdMs = reduce ? 260 : 760;
    const t1 = window.setTimeout(() => setExiting(true), holdMs);
    const t2 = window.setTimeout(() => onFinish?.(), holdMs + 220);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [onFinish]);

  return (
    <div className={`splash${exiting ? ' exit' : ''}`} role="status" aria-label="Chargement de Vanguard Core">
      <div className="splash-center">
        <div className="splash-logo">
          <VanguardLogo size={54} glow={false} />
        </div>
        <div className="splash-name">Vanguard Core</div>
        <div className="splash-bar" aria-hidden="true">
          <div className="splash-bar-fill" />
        </div>
      </div>
    </div>
  );
}
