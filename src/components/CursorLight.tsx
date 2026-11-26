import { useEffect, useRef } from 'react';
import { isCoarse, prefersReducedMotion } from '../lib/env';

/** Custom cursor with context-aware states (data-cursor="action|view|text") and a decaying light trail. Fine pointers only. */
export function CursorLight() {
  const dot = useRef<HTMLDivElement>(null); const ring = useRef<HTMLDivElement>(null); const label = useRef<HTMLSpanElement>(null); const cv = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (isCoarse() || prefersReducedMotion()) return;
    const d = dot.current!, r = ring.current!, c = cv.current!, ctx = c.getContext('2d')!; const dpr = Math.min(devicePixelRatio || 1, 2);
    let w = 0, h = 0, raf = 0, drewTrail = false; const pos = { x: -100, y: -100 }; const rp = { x: -100, y: -100 }; const trail: { x: number; y: number; t: number }[] = [];
    document.documentElement.classList.add('has-cursor');
    const resize = () => { w = innerWidth; h = innerHeight; c.width = w * dpr; c.height = h * dpr; c.style.width = w + 'px'; c.style.height = h + 'px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
    resize(); addEventListener('resize', resize);
    const move = (e: PointerEvent) => { pos.x = e.clientX; pos.y = e.clientY; trail.push({ x: e.clientX, y: e.clientY, t: performance.now() }); if (trail.length > 60) trail.shift(); };
    const over = (e: PointerEvent) => {
      const el = (e.target as HTMLElement)?.closest?.('[data-cursor]') as HTMLElement | null; const kind = el?.dataset.cursor ?? (( e.target as HTMLElement)?.closest?.('input,textarea') ? 'text' : '');
      r.dataset.state = kind; if (label.current) label.current.textContent = el?.dataset.cursorLabel ?? '';
    };
    addEventListener('pointermove', move, { passive: true }); addEventListener('pointerover', over, { passive: true });
    const loop = (now: number) => {
      rp.x += (pos.x - rp.x) * 0.18; rp.y += (pos.y - rp.y) * 0.18;
      d.style.transform = `translate(${pos.x}px, ${pos.y}px)`; r.style.transform = `translate(${rp.x}px, ${rp.y}px)`;
      while (trail.length && now - trail[0].t > 650) trail.shift();
      if (document.documentElement.classList.contains('perf-low')) { trail.length = 0; if (drewTrail) { ctx.clearRect(0, 0, w, h); drewTrail = false; } raf = requestAnimationFrame(loop); return; }
      if (!trail.length && !drewTrail) { raf = requestAnimationFrame(loop); return; }
      ctx.clearRect(0, 0, w, h); ctx.lineCap = 'round'; drewTrail = trail.length > 1;
      for (let i = 1; i < trail.length; i++) {
        const age = (now - trail[i].t) / 650; const a = Math.pow(1 - age, 2) * 0.55; if (a < 0.02) continue;
        ctx.strokeStyle = `rgba(255,236,200,${a})`; ctx.lineWidth = 1 + 2 * a; 
        ctx.beginPath(); ctx.moveTo(trail[i - 1].x, trail[i - 1].y); ctx.lineTo(trail[i].x, trail[i].y); ctx.stroke();
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); removeEventListener('resize', resize); removeEventListener('pointermove', move); removeEventListener('pointerover', over); document.documentElement.classList.remove('has-cursor'); };
  }, []);
  return (<>
    <canvas ref={cv} className="cursor-trail" aria-hidden="true" />
    <div ref={ring} className="cursor-ring" aria-hidden="true"><span ref={label} /></div>
    <div ref={dot} className="cursor-dot" aria-hidden="true" />
  </>);
}
