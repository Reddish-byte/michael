'use client';

/**
 * CrestonLoader
 * A thick white dot that breathes, then morphs into a "C" (Creston), then back.
 * When `done` becomes true it waits until the shape is a full "C", then fades out
 * and calls `onFinished`. No dependencies.
 *
 * <CrestonLoader done={isReady} onFinished={() => setShowLoader(false)} />
 */
import { useEffect, useRef, useState } from 'react';
import './CrestonLoader.css';

const CX = 50;
const CY = 50;
const GAP = (78 * Math.PI) / 180; // opening of the C, facing right
const DOT = { r: 0.001, w: 26, rot: -140 }; // collapsed arc + round caps = solid dot
const C_SHAPE = { r: 26, w: 12, rot: 0 };

// Timeline (seconds): breathe -> morph to C -> hold -> morph back
const BREATHE = 0.7;
const MORPH_IN = 0.8;
const HOLD = 0.7;
const MORPH_OUT = 0.7;
const CYCLE = BREATHE + MORPH_IN + HOLD + MORPH_OUT;
const EXIT_MS = 650;

const lerp = (a, b, k) => a + (b - a) * k;
const ease = x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

const arcPath = r => {
  const a0 = GAP / 2;
  const a1 = 2 * Math.PI - GAP / 2;
  const x0 = CX + r * Math.cos(a0);
  const y0 = CY + r * Math.sin(a0);
  const x1 = CX + r * Math.cos(a1);
  const y1 = CY + r * Math.sin(a1);
  return `M ${x0.toFixed(3)} ${y0.toFixed(3)} A ${r.toFixed(3)} ${r.toFixed(3)} 0 1 1 ${x1.toFixed(3)} ${y1.toFixed(3)}`;
};

export default function CrestonLoader({
  done = false,
  onFinished,
  color = '#ffffff',
  background = '#000000',
  size = 96,
  label = 'Loading Creston'
}) {
  const pathRef = useRef(null);
  const groupRef = useRef(null);
  const doneRef = useRef(done);
  const finishedRef = useRef(onFinished);
  const [leaving, setLeaving] = useState(false);
  doneRef.current = done;
  finishedRef.current = onFinished;

  useEffect(() => {
    const path = pathRef.current;
    const group = groupRef.current;
    if (!path || !group) return undefined;

    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let raf = 0;
    let start = 0;
    let exiting = false;
    let timer = 0;
    let poll = 0;

    const apply = (k, breathe = 0) => {
      path.setAttribute('d', arcPath(lerp(DOT.r, C_SHAPE.r, k)));
      path.setAttribute('stroke-width', String(lerp(DOT.w, C_SHAPE.w, k) + breathe));
      group.setAttribute('transform', `rotate(${lerp(DOT.rot, C_SHAPE.rot, k)} ${CX} ${CY})`);
    };

    const exit = () => {
      if (exiting) return;
      exiting = true;
      apply(1);
      setLeaving(true);
      timer = window.setTimeout(() => finishedRef.current?.(), EXIT_MS);
    };

    if (reduce) {
      apply(1);
      poll = window.setInterval(() => {
        if (doneRef.current) {
          window.clearInterval(poll);
          exit();
        }
      }, 100);
      return () => {
        window.clearInterval(poll);
        window.clearTimeout(timer);
      };
    }

    const tick = now => {
      if (exiting) return;
      if (!start) start = now;
      const t = ((now - start) / 1000) % CYCLE;
      let k = 0;
      let breathe = 0;
      if (t < BREATHE) {
        breathe = 4 * Math.sin((Math.PI * t) / BREATHE);
      } else if (t < BREATHE + MORPH_IN) {
        k = ease((t - BREATHE) / MORPH_IN);
      } else if (t < BREATHE + MORPH_IN + HOLD) {
        k = 1;
        if (doneRef.current) {
          exit();
          return;
        }
      } else {
        k = 1 - ease((t - BREATHE - MORPH_IN - HOLD) / MORPH_OUT);
      }
      apply(k, breathe);
      raf = requestAnimationFrame(tick);
    };

    apply(0);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, []);

  return (
    <div
      className={`creston-loader${leaving ? ' is-leaving' : ''}`}
      style={{ '--cl-bg': background, '--cl-size': `${size}px` }}
      role="status"
      aria-live="polite"
    >
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <g ref={groupRef}>
          <path ref={pathRef} fill="none" stroke={color} strokeLinecap="round" />
        </g>
      </svg>
      <span className="creston-loader-sr">{label}</span>
    </div>
  );
}
