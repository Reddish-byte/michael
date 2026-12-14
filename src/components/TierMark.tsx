import { useEffect, useRef } from 'react';
import { CX, CY, markAt } from './CrestonLoader/mark';
import { prefersReducedMotion } from '../lib/env';

const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

/**
 * A membership icon drawn from the Creston mark. `k` is where it rests (Dot 0, Arc 0.5, Crest 1); while `active`
 * (card hovered or focused) it eases one step further along the morph. Reduced motion: it jumps, never animates.
 */
export function TierMark({ k, activeK, active, size = 56, color = '#fff3dc' }: { k: number; activeK: number; active: boolean; size?: number; color?: string }) {
  const path = useRef<SVGPathElement>(null); const group = useRef<SVGGElement>(null); const cur = useRef(k);
  useEffect(() => {
    const p = path.current, g = group.current; if (!p || !g) return;
    const draw = (v: number) => { const m = markAt(v); p.setAttribute('d', m.d); p.setAttribute('stroke-width', m.width.toFixed(2)); g.setAttribute('transform', `rotate(${m.rotate.toFixed(2)} ${CX} ${CY})`); cur.current = v; };
    const to = active ? activeK : k; const from = cur.current;
    if (prefersReducedMotion() || from === to) { draw(to); return; }
    let raf = 0; const t0 = performance.now(); const dur = 650;
    const tick = (t: number) => { const x = Math.min(1, (t - t0) / dur); draw(from + (to - from) * ease(x)); if (x < 1) raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick); return () => cancelAnimationFrame(raf);
  }, [k, activeK, active]);
  const m = markAt(k);
  return (
    <svg className="tier-mark" viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" focusable="false">
      <g ref={group} transform={`rotate(${m.rotate} ${CX} ${CY})`}><path ref={path} d={m.d} strokeWidth={m.width} fill="none" stroke={color} strokeLinecap="round" /></g>
    </svg>
  );
}
