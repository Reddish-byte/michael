import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Environment, Lightformer, PerformanceMonitor, RoundedBox, useTexture } from '@react-three/drei';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { PROJECTS, Project } from '../data/projects';
import { initialQuality, prefersReducedMotion } from '../lib/env';

const W = 3.2, H = 2.0, D = 0.16;

/** Typographic stand-in used ONLY where no genuine screenshot exists. It says so on its face. */
function placeholderTexture(p: Project) {
  const c = document.createElement('canvas'); c.width = 1280; c.height = 800; const x = c.getContext('2d')!;
  const g = x.createLinearGradient(0, 0, 1280, 800); g.addColorStop(0, '#141417'); g.addColorStop(1, '#09090a'); x.fillStyle = g; x.fillRect(0, 0, 1280, 800);
  x.strokeStyle = 'rgba(255,255,255,.05)'; x.lineWidth = 1; for (let i = 0; i < 1280; i += 64) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 800); x.stroke(); } for (let i = 0; i < 800; i += 64) { x.beginPath(); x.moveTo(0, i); x.lineTo(1280, i); x.stroke(); }
  x.fillStyle = '#f4f2ec'; x.font = '800 92px Manrope, sans-serif'; x.textBaseline = 'alphabetic';
  const words = p.title.split(' '); const lines: string[] = []; let cur = '';
  for (const w of words) { if (x.measureText((cur + ' ' + w).trim()).width > 1000 && cur) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); } lines.push(cur);
  lines.slice(0, 3).forEach((l, i) => x.fillText(l, 80, 330 + i * 100 - (lines.length - 1) * 40));
  x.fillStyle = 'rgba(244,242,236,.5)'; x.font = '500 30px "Geist Mono", monospace'; x.fillText(p.kind.toUpperCase(), 80, 120);
  x.fillStyle = 'rgba(244,242,236,.32)'; x.font = '500 26px "Geist Mono", monospace';
  x.fillText(p.verified ? p.statusLabel.toUpperCase() : 'PREVIEW TO BE ADDED — NO SCREENSHOT AVAILABLE', 80, 720);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t;
}

function chipTexture(label: string, live: boolean) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 128; const x = c.getContext('2d')!;
  x.fillStyle = 'rgba(10,10,12,.78)'; x.beginPath(); x.roundRect(4, 4, 504, 120, 60); x.fill(); x.strokeStyle = 'rgba(255,255,255,.25)'; x.lineWidth = 3; x.stroke();
  x.fillStyle = live ? '#86e3ae' : '#dcc9a1'; x.beginPath(); x.arc(52, 64, 10, 0, 7); x.fill();
  x.fillStyle = '#f4f2ec'; x.font = '600 40px "Geist Mono", monospace'; x.textBaseline = 'middle'; x.fillText(label.slice(0, 22).toUpperCase(), 84, 66);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

function Slab({ p, index, active, onFocus, onOpen, reduce }: { p: Project; index: number; active: number; onFocus: (i: number) => void; onOpen: (i: number) => void; reduce: boolean }) {
  const group = useRef<THREE.Group>(null); const tilt = useRef<THREE.Group>(null); const light = useRef<THREE.PointLight>(null); const layer = useRef<THREE.Group>(null);
  const { viewport, pointer } = useThree();
  const [hover, setHover] = useState(false);
  const img = p.preview ? useTexture(p.preview) : null; // eslint-disable-line react-hooks/rules-of-hooks
  const tex = useMemo(() => { if (img) { img.colorSpace = THREE.SRGBColorSpace; img.anisotropy = 8; return img; } return placeholderTexture(p); }, [img, p]);
  const chip = useMemo(() => chipTexture(p.statusLabel, p.status === 'live' && p.verified), [p]);
  const off = index - active;

  useFrame((s, dt) => {
    const g = group.current, t = tilt.current; if (!g || !t) return;
    const k = 1 - Math.pow(0.0008, dt); const fit = Math.min(1.12, (viewport.width * 0.78) / W);
    const isActive = off === 0; const side = Math.sign(off) * Math.min(Math.abs(off), 2);
    const tx = off * (viewport.width < 6 ? 2.55 : 3.7) * fit; const tz = -Math.abs(off) * 1.1; const ry = -side * 0.62 * (Math.abs(off) > 1 ? 1.1 : 1);
    g.position.x += (tx - g.position.x) * k; g.position.z += (tz + (hover && isActive ? 0.35 : 0) - g.position.z) * k;
    g.rotation.y += (ry - g.rotation.y) * k; const sc = fit * (isActive ? 1 : 0.86); g.scale.setScalar(g.scale.x + (sc - g.scale.x) * k);
    const floatY = reduce ? 0 : Math.sin(s.clock.elapsedTime * 0.7 + index) * 0.05;
    g.position.y += (floatY - g.position.y) * k;
    // cursor-reactive tilt (desktop) on the active slab; neighbours rest
    const px = hover && isActive ? pointer.x : 0, py = hover && isActive ? pointer.y : 0;
    t.rotation.y += (px * 0.38 - t.rotation.y) * k; t.rotation.x += (-py * 0.28 - t.rotation.x) * k;
    if (layer.current) { layer.current.position.x += (px * 0.12 - layer.current.position.x) * k; layer.current.position.y += (py * 0.1 - layer.current.position.y) * k; layer.current.position.z = 0.1 + (hover && isActive ? 0.22 : 0.06); }
    if (light.current) { light.current.position.x += (pointer.x * 2.4 - light.current.position.x) * 0.2; light.current.position.y += (pointer.y * 1.6 - light.current.position.y) * 0.2; light.current.intensity += ((hover && isActive ? 14 : 2.5) - light.current.intensity) * k; }
  });

  return (
    <group ref={group}>
      <group ref={tilt}
        onPointerOver={(e) => { e.stopPropagation(); setHover(true); document.body.style.cursor = 'pointer'; }}
        onPointerOut={() => { setHover(false); document.body.style.cursor = ''; }}
        onClick={(e) => { e.stopPropagation(); off === 0 ? onOpen(index) : onFocus(index); }}>
        <RoundedBox args={[W, H, D]} radius={0.09} smoothness={6} castShadow>
          <meshPhysicalMaterial color="#0b0b0d" metalness={0.75} roughness={0.28} clearcoat={1} clearcoatRoughness={0.12} envMapIntensity={1.4} />
        </RoundedBox>
        <mesh position={[0, 0, D / 2 + 0.002]}>
          <planeGeometry args={[W - 0.2, H - 0.2]} /><meshBasicMaterial map={tex} toneMapped={false} />
        </mesh>
        {/* glass pane above the screen */}
        <mesh position={[0, 0, D / 2 + 0.014]}>
          <planeGeometry args={[W - 0.2, H - 0.2]} /><meshPhysicalMaterial transparent opacity={0.1} roughness={0.05} metalness={0} clearcoat={1} clearcoatRoughness={0.03} envMapIntensity={2.6} color="#ffffff" depthWrite={false} />
        </mesh>
        {/* floating layers move independently → real parallax when the slab tilts */}
        <group ref={layer} position={[0, 0, 0.1]}>
          <mesh position={[-W / 2 + 0.72, H / 2 - 0.3, 0.16]}><planeGeometry args={[1.28, 0.32]} /><meshBasicMaterial map={chip} transparent toneMapped={false} /></mesh>
        </group>
        <pointLight ref={light} position={[0, 0, 1.4]} color="#ffe9c4" intensity={2.5} distance={7} decay={2} />
      </group>
    </group>
  );
}

function Scene({ active, setActive, onOpen, reduce }: { active: number; setActive: (i: number) => void; onOpen: (i: number) => void; reduce: boolean }) {
  return (
    <>
      <ambientLight intensity={0.25} />
      <directionalLight position={[-4, 5, 5]} intensity={1.1} color="#fff1dc" />
      <Environment resolution={256} frames={1}>
        <Lightformer form="rect" intensity={3} position={[-5, 3, 4]} scale={[7, 2, 1]} color="#fff3dc" />
        <Lightformer form="rect" intensity={1.6} position={[5, -2, 3]} scale={[5, 1.5, 1]} color="#dcc9a1" />
        <Lightformer form="ring" intensity={1.4} position={[0, 4, -3]} scale={4} color="#ffffff" />
      </Environment>
      {PROJECTS.map((p, i) => <Slab key={p.id} p={p} index={i} active={active} onFocus={setActive} onOpen={onOpen} reduce={reduce} />)}
    </>
  );
}

export default function Showcase({ onOpen }: { onOpen: (i: number) => void }) {
  const [active, setActive] = useState(0); const [inView, setInView] = useState(false); const [dpr, setDpr] = useState(initialQuality() === 'high' ? 1.5 : 1);
  const wrap = useRef<HTMLDivElement>(null); const drag = useRef<{ x: number; id: number } | null>(null); const reduce = prefersReducedMotion();
  const [fontsReady, setFontsReady] = useState(false);
  const clamp = (i: number) => Math.max(0, Math.min(PROJECTS.length - 1, i));
  useEffect(() => { document.fonts?.load('800 90px Manrope').then(() => document.fonts.load('500 26px "Geist Mono"')).finally(() => setFontsReady(true)); }, []);
  useEffect(() => { const el = wrap.current; if (!el) return; const io = new IntersectionObserver((e) => setInView(e[0].isIntersecting), { rootMargin: '120px' }); io.observe(el); return () => io.disconnect(); }, []);
  const key = (e: React.KeyboardEvent) => { if (e.key === 'ArrowRight') { e.preventDefault(); setActive(clamp(active + 1)); } if (e.key === 'ArrowLeft') { e.preventDefault(); setActive(clamp(active - 1)); } if (e.key === 'Enter') onOpen(active); };

  return (
    <div className="showcase">
      <div ref={wrap} className="showcase__stage" tabIndex={0} role="group" aria-roledescription="carousel" aria-label="Selected projects. Use left and right arrows to browse, Enter to open." onKeyDown={key}
        data-cursor="view" data-cursor-label="Drag"
        onPointerDown={(e) => { drag.current = { x: e.clientX, id: e.pointerId }; }}
        onPointerUp={(e) => { const d = drag.current; drag.current = null; if (d && Math.abs(e.clientX - d.x) > 50) setActive(clamp(active + (e.clientX < d.x ? 1 : -1))); }}>
        {fontsReady && (
          <Canvas dpr={dpr} frameloop={inView ? 'always' : 'never'} camera={{ position: [0, 0, 7.2], fov: 34 }} gl={{ antialias: true, powerPreference: 'high-performance' }} style={{ touchAction: 'pan-y' }}>
            <PerformanceMonitor onDecline={() => setDpr(1)} />
            <Suspense fallback={null}><Scene active={active} setActive={setActive} onOpen={onOpen} reduce={reduce} /></Suspense>
          </Canvas>
        )}
      </div>
      <div className="showcase__meta">
        <div className="showcase__count mono">{String(active + 1).padStart(2, '0')} / {String(PROJECTS.length).padStart(2, '0')}</div>
        <div className="showcase__title" aria-live="polite">
          <h3>{PROJECTS[active].title}</h3>
          <p className="muted">{PROJECTS[active].kind} · {PROJECTS[active].statusLabel}</p>
        </div>
        <div className="showcase__ctrl">
          <button className="btn btn--sm" aria-label="Previous project" onClick={() => setActive(clamp(active - 1))} disabled={active === 0}>←</button>
          <button className="btn btn--sm btn--primary" onClick={() => onOpen(active)} data-cursor="action">Open project</button>
          <button className="btn btn--sm" aria-label="Next project" onClick={() => setActive(clamp(active + 1))} disabled={active === PROJECTS.length - 1}>→</button>
        </div>
      </div>
      <ul className="showcase__dots" aria-label="Choose project">
        {PROJECTS.map((p, i) => <li key={p.id}><button aria-label={`Show ${p.title}`} aria-current={i === active} onClick={() => setActive(i)} /></li>)}
      </ul>
    </div>
  );
}
