// Tracing-dot engine. Takes polylines (sampled from real SVG glyph contours), walks one or more luminous points
// along them and renders a length-based trail that decays naturally. Rendering is canvas 2D (cheap, mobile-safe).

export type Pt = { x: number; y: number };
export type Polyline = Pt[];
export type TraceVariant = 'single' | 'dual' | 'slow' | 'rapid';

export type TraceOptions = {
  variant: TraceVariant;
  /** viewBox size of the geometry; canvas coordinates are scaled by `scale` */
  trailUnits?: number;
  duration?: number; // seconds for a full pass
  loop?: boolean;
  loopDelay?: number;
  afterglow?: boolean;
  onProgress?: (t: number) => void;
  /** Called each frame with the current sample index of every head (for geometry-accurate reveals). */
  onHeads?: (indices: number[]) => void;
  onDone?: () => void;
};

const PRESETS: Record<TraceVariant, { duration: number; trail: number; heads: number; loop: boolean; glow: boolean; width: number }> = {
  single: { duration: 3.4, trail: 0.16, heads: 1, loop: false, glow: true, width: 2.2 },
  dual: { duration: 2.8, trail: 0.12, heads: 2, loop: false, glow: true, width: 2 },
  slow: { duration: 9, trail: 0.3, heads: 1, loop: true, glow: true, width: 1.6 },
  rapid: { duration: 1.5, trail: 0.1, heads: 1, loop: false, glow: false, width: 2.2 },
};

/** Sample an SVG path `d` into polylines (one per subpath) using the browser's own path geometry. */
const cache = new Map<string, Polyline[]>();
export function samplePath(d: string, step = 2.2, key?: string): Polyline[] {
  if (key && cache.has(key)) return cache.get(key)!;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  svg.appendChild(path); svg.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden'; document.body.appendChild(svg);
  const out: Polyline[] = [];
  for (const sub of d.split(/(?=M)/).map((s) => s.trim()).filter(Boolean)) {
    path.setAttribute('d', sub);
    const len = path.getTotalLength(); if (!len) continue;
    const n = Math.max(2, Math.ceil(len / step)); const pl: Polyline = [];
    for (let i = 0; i <= n; i++) { const p = path.getPointAtLength((len * i) / n); pl.push({ x: p.x, y: p.y }); }
    out.push(pl);
  }
  svg.remove();
  if (key) cache.set(key, out);
  return out;
}

type Flat = { pts: Pt[]; start: boolean[] };
function flatten(lines: Polyline[]): Flat {
  const pts: Pt[] = []; const start: boolean[] = [];
  for (const l of lines) l.forEach((p, i) => { pts.push(p); start.push(i === 0); });
  return { pts, start };
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeSine = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2;

export class TraceRunner {
  private raf = 0; private t0 = 0; private running = false; private done = false;
  private flat: Flat; private ctx: CanvasRenderingContext2D;
  private opts: TraceOptions; private preset: (typeof PRESETS)['single'];
  private scale = 1; private ox = 0; private oy = 0; private dpr = 1; private cw = 0; private ch = 0;
  private fadeStart = 0;

  constructor(private canvas: HTMLCanvasElement, lines: Polyline[], opts: TraceOptions) {
    this.flat = flatten(lines); this.opts = opts; this.preset = PRESETS[opts.variant];
    this.ctx = canvas.getContext('2d')!;
  }

  /** Map geometry units to canvas CSS pixels. */
  layout(scale: number, ox: number, oy: number, cssW: number, cssH: number, dpr: number) {
    this.scale = scale; this.ox = ox; this.oy = oy; this.dpr = dpr; this.cw = cssW; this.ch = cssH;
    this.canvas.width = Math.round(cssW * dpr); this.canvas.height = Math.round(cssH * dpr);
  }

  start(delaySec = 0) {
    this.stop(); this.done = false; this.running = true; this.fadeStart = 0;
    this.t0 = performance.now() + delaySec * 1000;
    const tick = (now: number) => { if (!this.running) return; this.frame(now); this.raf = requestAnimationFrame(tick); };
    this.raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; cancelAnimationFrame(this.raf); this.clear(); }
  clear() { this.ctx.setTransform(1, 0, 0, 1, 0, 0); this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }

  private frame(now: number) {
    const o = this.opts, P = this.preset;
    const dur = (o.duration ?? P.duration) * 1000;
    const c = this.ctx; c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); c.clearRect(0, 0, this.cw, this.ch);
    if (now < this.t0) return;
    const { pts, start } = this.flat; const N = pts.length; if (N < 2) return;
    const trailN = Math.max(8, Math.round(N * (o.trailUnits ?? P.trail)));
    const elapsed = now - this.t0;
    // run past the end by one trail-length so the tail catches up and the light decays out
    const total = dur * (1 + (o.trailUnits ?? P.trail) * 1.1);
    const lin = Math.min(1, elapsed / dur);
    const eased = (o.variant === 'slow' ? easeSine : easeInOut)(lin);
    const extra = Math.max(0, (elapsed - dur) / (total - dur || 1)); // 0..1 after pass completes
    o.onProgress?.(eased);

    const heads = P.heads; const seg = N / heads;
    if (o.onHeads) o.onHeads(Array.from({ length: heads }, (_, h) => Math.min(N - 1, Math.floor(h * seg + (seg - 1) * eased))));
    const k = this.scale, ox = this.ox, oy = this.oy;
    const X = (p: Pt) => ox + p.x * k, Y = (p: Pt) => oy + p.y * k;
    const w = P.width;

    // afterglow outline of everything already traced, fading once the pass completes
    if (o.afterglow ?? true) {
      const fade = lin < 1 ? 1 : Math.max(0, 1 - (elapsed - dur) / 1600);
      if (fade > 0) {
        c.globalAlpha = 0.2 * fade; c.strokeStyle = '#fff3dc'; c.lineWidth = 0.9; c.lineJoin = 'round'; c.beginPath();
        for (let h = 0; h < heads; h++) {
          const from = Math.floor(h * seg), to = Math.min(N - 1, Math.floor(from + seg * eased));
          for (let i = from; i <= to; i++) { if (start[i] || i === from) c.moveTo(X(pts[i]), Y(pts[i])); else c.lineTo(X(pts[i]), Y(pts[i])); }
        }
        c.stroke(); c.globalAlpha = 1;
      }
    }

    c.lineCap = 'round'; c.lineJoin = 'round';
    for (let h = 0; h < heads; h++) {
      const from = h * seg, to = (h + 1) * seg - 1;
      const head = from + (to - from) * eased + (lin >= 1 ? (to - from) * 0 : 0);
      const tail = lin >= 1 ? head - trailN * (1 - extra) : head - trailN;
      const t0 = Math.max(from, tail);
      const iHead = Math.min(to, Math.floor(head));
      // trail: tapered, luminous, decaying
      let prev: Pt | null = null;
      for (let i = Math.max(Math.floor(t0), Math.floor(from)); i <= iHead; i++) {
        const p = pts[i];
        if (start[i] || !prev) { prev = p; continue; }
        const age = (head - i) / Math.max(1, head - t0); // 0 at head → 1 at tail
        const a = Math.pow(1 - Math.min(1, age), 2.1);
        if (a < 0.02) { prev = p; continue; }
        c.globalAlpha = a * 0.95; c.strokeStyle = `rgb(255,${Math.round(236 + 12 * a)},${Math.round(200 + 40 * a)})`;
        c.lineWidth = w * (0.25 + 0.85 * a);
        if (P.glow) { c.shadowColor = 'rgba(255,225,170,0.85)'; c.shadowBlur = 10 * a; }
        c.beginPath(); c.moveTo(X(prev), Y(prev)); c.lineTo(X(p), Y(p)); c.stroke();
        prev = p;
      }
      c.shadowBlur = 0; c.globalAlpha = 1;
      // the point: a small concentrated source of light
      if (lin < 1 && iHead >= 0) {
        const p = pts[Math.max(0, Math.min(N - 1, iHead))]; const x = X(p), y = Y(p);
        c.globalCompositeOperation = 'lighter';
        const g = c.createRadialGradient(x, y, 0, x, y, 22);
        g.addColorStop(0, 'rgba(255,248,232,0.95)'); g.addColorStop(0.16, 'rgba(255,226,170,0.45)'); g.addColorStop(1, 'rgba(255,200,120,0)');
        c.fillStyle = g; c.beginPath(); c.arc(x, y, 22, 0, Math.PI * 2); c.fill();
        c.globalCompositeOperation = 'source-over'; c.fillStyle = '#fffaf0'; c.beginPath(); c.arc(x, y, 2.3, 0, Math.PI * 2); c.fill();
      }
    }

    if (elapsed >= total + 1600) {
      if (o.loop ?? P.loop) { this.t0 = now + (o.loopDelay ?? 2200); this.fadeStart = 0; }
      else if (!this.done) { this.done = true; this.running = false; this.clear(); o.onDone?.(); }
    }
  }
}
