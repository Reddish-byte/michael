import { useEffect, useId, useRef } from 'react';
import script from '../generated/script-name.json';
import { samplePath, TraceRunner } from '../lib/trace';
import { useReducedMotion } from '../lib/env';

/**
 * Handwritten name, drawn like the iPhone "hello": a light travels the pen path of each letter and the ink
 * flows in behind it. Real Great Vibes glyph outlines; the dot/trail engine is the same one used by every heading.
 */
export function ScriptName({ text = 'Michael', armed = true, delay = 0, className = '' }: { text?: string; armed?: boolean; delay?: number; className?: string }) {
  const reduce = useReducedMotion(); const gid = useId().replace(/:/g, '');
  const svg = useRef<SVGSVGElement>(null); const canvas = useRef<HTMLCanvasElement>(null); const root = useRef<HTMLSpanElement>(null);
  const { w, h, ox, oy, contours } = script as { w: number; h: number; ox: number; oy: number; contours: string[] };

  useEffect(() => {
    const s = svg.current, cv = canvas.current, el = root.current; if (!s || !cv || !el) return;
    const masks = Array.from(s.querySelectorAll<SVGPathElement>('.script__mask'));
    const lens = masks.map((m) => m.getTotalLength());
    const setFrac = (i: number, f: number) => { masks[i].style.strokeDasharray = `${lens[i]} ${lens[i]}`; masks[i].style.strokeDashoffset = String(lens[i] * (1 - f)); };
    if (reduce) { masks.forEach((_, i) => setFrac(i, 1)); s.querySelector('g[mask]')?.removeAttribute('mask'); return; }
    masks.forEach((_, i) => setFrac(i, 0));
    // sample every contour (shifted into the padded viewBox) so we know which samples belong to which stroke
    const per = contours.map((d, i) => samplePath(d, 2, `script:${i}`).map((pl) => pl.map((p) => ({ x: p.x + ox, y: p.y + oy }))));
    const lines = per.flat(); const starts: number[] = []; const counts: number[] = []; let n = 0;
    per.forEach((pl) => { starts.push(n); const c = pl.reduce((a, b) => a + b.length, 0); counts.push(c); n += c; });
    const runner = new TraceRunner(cv, lines, {
      variant: 'single', duration: 3.6, trailUnits: 0.05, afterglow: false,
      onHeads: ([idx]) => { if (idx >= lines.flat().length - 1) s.querySelector('g[mask]')?.removeAttribute('mask'); counts.forEach((c, j) => setFrac(j, Math.max(0, Math.min(1, (idx - starts[j]) / Math.max(1, c - 1))))); },
      onDone: () => { masks.forEach((_, i) => setFrac(i, 1)); s.querySelector('g[mask]')?.removeAttribute('mask'); },
    });
    const size = () => {
      const r = s.getBoundingClientRect(); const padX = r.width * 0.03, padY = r.height * 0.08;
      cv.style.width = r.width + padX * 2 + 'px'; cv.style.height = r.height + padY * 2 + 'px'; cv.style.left = -padX + 'px'; cv.style.top = -padY + 'px';
      runner.layout(r.width / w, padX, padY, r.width + padX * 2, r.height + padY * 2, Math.min(devicePixelRatio || 1, 2));
    };
    size(); let started = false;
    const go = () => { if (started || !armed) return; started = true; size(); runner.start(delay); };
    const io = new IntersectionObserver((e) => { if (e[0].isIntersecting) go(); }, { threshold: 0.3 }); io.observe(el);
    const ro = new ResizeObserver(() => { if (!started) size(); }); ro.observe(s);
    if (armed) go();
    return () => { io.disconnect(); ro.disconnect(); runner.stop(); };
  }, [armed, delay, reduce, contours, ox, oy, w]);

  return (
    <span ref={root} className={`script ${className}`}>
      <span className="sr-only">{text}</span>
      <svg ref={svg} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" focusable="false" className="script__svg" style={{ aspectRatio: `${w} / ${h}` }}>
        <defs>
          <linearGradient id={`${gid}g`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#ffffff" /><stop offset="0.5" stopColor="#f6ecd6" /><stop offset="1" stopColor="#cdb98f" /></linearGradient>
          <mask id={`${gid}m`} maskUnits="userSpaceOnUse" x="0" y="0" width={w} height={h}>
            <g transform={`translate(${ox} ${oy})`}>{contours.map((d, i) => <path key={i} className="script__mask" d={d} fill="none" stroke="#fff" strokeWidth="64" strokeLinecap="round" strokeLinejoin="round" />)}</g>
          </mask>
        </defs>
        <g transform={`translate(${ox} ${oy})`} mask={`url(#${gid}m)`}><path d={contours.join(' ')} fill={`url(#${gid}g)`} /></g>
      </svg>
      <canvas ref={canvas} className="script__canvas" aria-hidden="true" />
    </span>
  );
}
