import { useEffect, useRef } from 'react';
import { initialQuality, prefersReducedMotion } from '../lib/env';

/** Fixed obsidian environment: soft light pool that follows the pointer + drifting dust with depth parallax. */
export function Atmosphere({ particles = true }: { particles?: boolean }) {
  const cv = useRef<HTMLCanvasElement>(null); const pool = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const c = cv.current, p = pool.current; if (!c || !p) return;
    const reduce = prefersReducedMotion(); const q = initialQuality();
    const count = !particles || reduce ? 0 : q === 'high' ? 90 : q === 'medium' ? 48 : 22;
    const ctx = c.getContext('2d')!; let w = 0, h = 0, raf = 0; const dpr = Math.min(devicePixelRatio || 1, 2);
    const mouse = { x: 0.5, y: 0.35, tx: 0.5, ty: 0.35 };
    const dust = Array.from({ length: count }, () => ({ x: Math.random(), y: Math.random(), z: Math.random(), s: 0.4 + Math.random() * 1.4, v: 0.00005 + Math.random() * 0.00018, ph: Math.random() * 6.28 }));
    const resize = () => { w = innerWidth; h = innerHeight; c.width = w * dpr; c.height = h * dpr; c.style.width = w + 'px'; c.style.height = h + 'px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
    const move = (e: PointerEvent) => { mouse.tx = e.clientX / innerWidth; mouse.ty = e.clientY / innerHeight; };
    const tilt = (e: DeviceOrientationEvent) => { if (e.gamma != null && e.beta != null) { mouse.tx = 0.5 + Math.max(-30, Math.min(30, e.gamma)) / 90; mouse.ty = 0.4 + Math.max(-30, Math.min(30, (e.beta ?? 45) - 45)) / 120; } };
    resize(); addEventListener('resize', resize); addEventListener('pointermove', move, { passive: true }); addEventListener('deviceorientation', tilt);
    let last = performance.now();
    const loop = (t: number) => {
      const dt = Math.min(48, t - last); last = t;
      mouse.x += (mouse.tx - mouse.x) * 0.05; mouse.y += (mouse.ty - mouse.y) * 0.05;
      p.style.setProperty('--lx', `${mouse.x * 100}%`); p.style.setProperty('--ly', `${mouse.y * 100}%`);
      ctx.clearRect(0, 0, w, h);
      for (const d of dust) {
        d.y -= d.v * dt * (0.4 + d.z); if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
        const px = d.x * w + (mouse.x - 0.5) * 60 * d.z, py = d.y * h + (mouse.y - 0.5) * 40 * d.z;
        const tw = 0.5 + 0.5 * Math.sin(t * 0.0008 + d.ph); const a = (0.08 + 0.35 * d.z) * (0.4 + 0.6 * tw);
        ctx.globalAlpha = a; ctx.fillStyle = '#fff3dc'; ctx.beginPath(); ctx.arc(px, py, d.s * (0.5 + d.z), 0, 6.283); ctx.fill();
      }
      ctx.globalAlpha = 1; raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    const vis = () => { if (document.hidden) cancelAnimationFrame(raf); else { last = performance.now(); raf = requestAnimationFrame(loop); } };
    document.addEventListener('visibilitychange', vis);
    return () => { cancelAnimationFrame(raf); removeEventListener('resize', resize); removeEventListener('pointermove', move); removeEventListener('deviceorientation', tilt); document.removeEventListener('visibilitychange', vis); };
  }, [particles]);
  return (
    <div ref={pool} className="atmos" aria-hidden="true">
      <div className="atmos__base" /><div className="atmos__pool" /><div className="atmos__vignette" /><canvas ref={cv} />
    </div>
  );
}
