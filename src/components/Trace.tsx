import { CSSProperties, useEffect, useId, useRef } from 'react';
import paths from '../generated/trace-paths.json';
import { samplePath, TraceRunner, TraceVariant } from '../lib/trace';
import { useIsMobile, useReducedMotion } from '../lib/env';

type Sets = typeof paths;
export type TraceId = keyof Sets;

type Props = {
  id: TraceId; text: string; as?: 'h1' | 'h2' | 'div'; variant?: TraceVariant; delay?: number;
  /** When false the trace waits (e.g. for a hero intro). Default: starts when scrolled into view. */
  armed?: boolean; loop?: boolean; className?: string; style?: CSSProperties; align?: 'left' | 'center';
};

/**
 * Display heading rendered as real glyph outlines (Manrope ExtraBold). A luminous point traces the actual letter
 * contours while letters ignite behind it. The real text is exposed to assistive tech via .sr-only.
 */
export function TraceHeading({ id, text, as: Tag = 'h2', variant = 'single', delay = 0, armed = true, loop, className = '', style, align = 'left' }: Props) {
  const mobile = useIsMobile(); const reduce = useReducedMotion();
  const set = paths[id][mobile ? 'm' : 'd']; const gid = useId().replace(/:/g, '');
  const root = useRef<HTMLElement | null>(null); const svg = useRef<SVGSVGElement>(null); const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = root.current, s = svg.current, cv = canvas.current; if (!el || !s || !cv) return;
    const lineEls = Array.from(s.querySelectorAll<SVGPathElement>('.trace__fill'));
    const setP = (i: number, v: number) => lineEls[i]?.style.setProperty('--p', `${v.toFixed(1)}%`);
    if (reduce) { lineEls.forEach((_, i) => setP(i, 125)); return; }
    lineEls.forEach((_, i) => setP(i, 0));
    let runner: TraceRunner | null = null; let started = false; let io: IntersectionObserver | null = null; let ro: ResizeObserver | null = null;
    // Sample each line separately so we know which samples belong to which line and where each line starts/ends in x.
    const per = set.ls.map((d: string, i: number) => samplePath(d, 2.2, `${id}:${mobile ? 'm' : 'd'}:${i}`));
    const lines = per.flat(); const ptLine: number[] = []; const ptX: number[] = []; const lineEnd: number[] = []; const minX: number[] = [], maxX: number[] = [];
    per.forEach((pl, li) => { let lo = Infinity, hi = -Infinity; for (const poly of pl) for (const p of poly) { ptLine.push(li); ptX.push(p.x); lo = Math.min(lo, p.x); hi = Math.max(hi, p.x); } minX.push(lo); maxX.push(hi); lineEnd.push(ptLine.length - 1); });
    const reveal = new Array(set.ls.length).fill(0); const heads = variant === 'dual' ? 2 : 1;
    const size = () => {
      const r = s.getBoundingClientRect(); const padX = r.width * 0.04, padY = r.height * 0.14;
      const cssW = r.width + padX * 2, cssH = r.height + padY * 2;
      cv.style.width = cssW + 'px'; cv.style.height = cssH + 'px'; cv.style.left = -padX + 'px'; cv.style.top = -padY + 'px';
      runner?.layout(r.width / set.w, padX, padY, cssW, cssH, Math.min(window.devicePixelRatio || 1, 2));
    };
    const N = ptX.length; const seg = N / heads;
    runner = new TraceRunner(cv, lines, {
      variant, loop,
      onHeads: (idx) => {
        idx.forEach((i, h) => {
          const from = Math.floor(h * seg), li = ptLine[i];
          // lines this head has fully passed
          for (let l = 0; l < li; l++) { const first = l === 0 ? 0 : lineEnd[l - 1] + 1; if (first >= from) reveal[l] = maxX[l]; }
          reveal[li] = Math.max(reveal[li], ptX[i]);
        });
        reveal.forEach((x, l) => setP(l, x <= 0 ? 0 : ((x - minX[l]) / (maxX[l] - minX[l] || 1)) * 100 + 16));
      },
      onDone: () => lineEls.forEach((_, i) => setP(i, 130)),
    });
    size();
    const go = () => { if (started || !armed) return; started = true; size(); runner!.start(delay); };
    io = new IntersectionObserver((e) => { if (e[0].isIntersecting) go(); }, { threshold: 0.35 });
    io.observe(el);
    ro = new ResizeObserver(() => { if (!started) size(); }); ro.observe(s);
    if (armed) { const r = el.getBoundingClientRect(); if (r.top < innerHeight * 0.8 && r.bottom > 0) go(); }
    return () => { io?.disconnect(); ro?.disconnect(); runner?.stop(); };
  }, [set, id, mobile, variant, delay, armed, reduce, loop]);

  return (
    <Tag ref={root as any} className={`trace ${className}`} style={{ ...style, textAlign: align }}>
      <span className="sr-only">{text}</span>
      <svg ref={svg} className="trace__svg" viewBox={`0 0 ${set.w} ${set.h}`} aria-hidden="true" focusable="false" style={{ aspectRatio: `${set.w} / ${set.h}` }}>
        <defs>
          <linearGradient id={`${gid}-g`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" /><stop offset="0.55" stopColor="#e9e4d8" /><stop offset="1" stopColor="#8d8a82" />
          </linearGradient>
        </defs>
        {set.ls.map((d: string, i: number) => <path key={i} d={d} fill={`url(#${gid}-g)`} className="trace__fill" style={{ ['--p' as any]: '0%' }} />)}
        <path d={set.ls.join(' ')} fill="none" stroke="rgba(255,243,220,.13)" strokeWidth="0.8" vectorEffect="non-scaling-stroke" className="trace__outline" />
      </svg>
      <canvas ref={canvas} className="trace__canvas" aria-hidden="true" />
    </Tag>
  );
}

/** Section-transition tracing: a light travels a curved hairline between sections. */
export function TraceDivider({ flip = false }: { flip?: boolean }) {
  const cv = useRef<HTMLCanvasElement>(null); const box = useRef<HTMLDivElement>(null); const reduce = useReducedMotion();
  useEffect(() => {
    const el = box.current, c = cv.current; if (!el || !c || reduce) return;
    const d = flip ? 'M0 60 C 250 0, 450 120, 700 60 S 1150 10, 1400 60' : 'M0 60 C 250 120, 450 0, 700 60 S 1150 110, 1400 60';
    const lines = samplePath(d, 3, flip ? 'div-f' : 'div-n');
    const runner = new TraceRunner(c, lines, { variant: 'dual', duration: 2.6 });
    const size = () => { const r = el.getBoundingClientRect(); runner.layout(r.width / 1400, 0, 0, r.width, r.height, Math.min(devicePixelRatio || 1, 2)); };
    size(); let ran = false;
    const io = new IntersectionObserver((e) => { if (e[0].isIntersecting && !ran) { ran = true; size(); runner.start(); } }, { threshold: 0.6 });
    io.observe(el); return () => { io.disconnect(); runner.stop(); };
  }, [flip, reduce]);
  return (
    <div ref={box} className="divider" aria-hidden="true">
      <svg viewBox="0 0 1400 120" preserveAspectRatio="none"><path d={flip ? 'M0 60 C 250 0, 450 120, 700 60 S 1150 10, 1400 60' : 'M0 60 C 250 120, 450 0, 700 60 S 1150 110, 1400 60'} fill="none" stroke="rgba(255,255,255,.1)" strokeWidth="1" vectorEffect="non-scaling-stroke" /></svg>
      <canvas ref={cv} />
    </div>
  );
}
