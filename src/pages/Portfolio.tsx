import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Lenis from 'lenis';
import { Atmosphere } from '../components/Atmosphere';
import { Glass, GlassLink } from '../components/Glass';
import { TraceDivider, TraceHeading } from '../components/Trace';
import { ProjectModal } from '../components/ProjectModal';
import { SiteNav } from '../components/SiteNav';
import { initialQuality, isCoarse as isCoarseDevice, prefersReducedMotion, useIsMobile, watchPerformance } from '../lib/env';
import { ScriptName } from '../components/ScriptName';
import { LazyMount } from '../components/LazyMount';
import { PROJECTS } from '../data/projects';
import PatternWaves from '../components/reactbits/PatternWaves.jsx';
import CrystalizedBall from '../components/reactbits/CrystalizedBall.jsx';
import CircularCarousel from '../components/reactbits/CircularCarousel.jsx';
import FolderFloat from '../components/reactbits/FolderFloat.jsx';
import RippleDistortion from '../components/reactbits/RippleDistortion.jsx';

gsap.registerPlugin(ScrollTrigger);
const Showcase = lazy(() => import('../components/Showcase'));

const BUILD = [
  { art: 'frontend', n: '01', t: 'Frontend engineering', d: 'Interfaces that feel physical — typography, motion and 3D engineered to stay fast on a phone. React and TypeScript, built mobile-first.', tag: 'React · TypeScript · GSAP · Three.js' },
  { art: 'backend', n: '02', t: 'Backend engineering', d: 'APIs and business logic that enforce the rules on the server: validation, permissions, workflows and background work.', tag: 'Node · REST · Zod' },
  { art: 'database', n: '03', t: 'Database architecture', d: 'Relational models with real constraints, indexes and immutable records where the business needs a paper trail.', tag: 'PostgreSQL · Supabase-ready' },
  { art: 'security', n: '04', t: 'Cybersecurity', d: 'Role-based access, client data isolation, signed webhooks, rate limiting and audit trails — designed in, not bolted on.', tag: 'RBAC · HMAC · Audit' },
  { art: 'ai', n: '05', t: 'AI integrations', d: 'Server-side AI that returns validated, structured output and can recommend but never decide — with prompt-injection defences.', tag: 'Claude API · Schema validation' },
  { art: 'immersive', n: '06', t: 'Immersive 3D', d: 'Real-time WebGL scenes with adaptive quality, reduced-motion support and graceful fallbacks.', tag: 'R3F · Drei · WebGL' },
];

const TRUST = [
  ['Payments are never taken on trust', 'A browser redirect proves nothing. Payments settle only from a signed webhook or a server-to-server check, amount and currency verified, idempotent.'],
  ['Quotations can’t be quietly changed', 'Once issued, a quotation is frozen by the database itself. Changes become a new version. Acceptance records are append-only.'],
  ['Clients only ever see their own work', 'Every record is checked against its owner on the server. Another client’s project simply does not exist as far as you are concerned.'],
  ['AI advises. A human decides.', 'Assessments are schema-validated, kept apart from confirmed requirements, and can never carry a price, an approval or a status change.'],
  ['Everything leaves a trail', 'Status changes, approvals, payments and logins are written to an audit log that cannot be edited or deleted.'],
  ['Sign in without a password', 'Google, email link or one-time code — short-lived, rate-limited, single-use, with sessions you can revoke.'],
];

const ASSET_TYPES = ['Logos', 'Brand guidelines', 'Photos', 'Videos', 'Documents', 'Screenshots', 'Design references'];

const TECH = ['React', 'TypeScript', 'OGL (WebGL)', 'Matter.js', 'Three.js', 'React Three Fiber', 'Drei', 'GSAP', 'ScrollTrigger', 'Motion', 'Lenis', 'Node.js', 'Express', 'PostgreSQL', 'Zod', 'Paystack', 'Claude API'];

export default function Portfolio() {
  const mobile = useIsMobile(); const nav = useNavigate(); const [quality, setQuality] = useState(initialQuality()); const heroRef = useRef<HTMLElement>(null);
  const reelItems = PROJECTS.filter((p) => p.preview).map((p) => ({ src: p.preview!, alt: `Screenshot of ${p.title}`, title: p.title, subtitle: p.kind, id: p.id }));
  const [open, setOpen] = useState<number | null>(null);
  const [phase, setPhase] = useState(prefersReducedMotion() ? 5 : 0);
  const [labKey, setLabKey] = useState(0);
  const lenis = useRef<Lenis | null>(null);
  const buildWrap = useRef<HTMLDivElement>(null); const buildTrack = useRef<HTMLDivElement>(null);

  // Frame-rate guard: if the device struggles, drop to the light version (no extra WebGL, blur or trails).
  useEffect(() => watchPerformance(() => setQuality('low')), []);

  // Hero parallax: the picture drifts against the headline behind it (CSS variables only; no layout work).
  useEffect(() => {
    const el = heroRef.current; if (!el || prefersReducedMotion() || isCoarseDevice()) return; let raf = 0;
    const move = (e: PointerEvent) => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { el.style.setProperty('--px', String((e.clientX / innerWidth - 0.5).toFixed(3))); el.style.setProperty('--py', String((e.clientY / innerHeight - 0.5).toFixed(3))); }); };
    addEventListener('pointermove', move, { passive: true }); return () => { removeEventListener('pointermove', move); cancelAnimationFrame(raf); };
  }, []);

  // Cinematic opening: environment → light → type → supporting text → navigation.
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const t = [setTimeout(() => setPhase(1), 350), setTimeout(() => setPhase(2), 900), setTimeout(() => setPhase(3), 4300), setTimeout(() => setPhase(4), 5500), setTimeout(() => setPhase(5), 6200)];
    return () => t.forEach(clearTimeout);
  }, []);

  // Smooth scroll, synced with ScrollTrigger.
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const l = new Lenis({ lerp: 0.1, wheelMultiplier: 0.95 }); lenis.current = l;
    const tick = (time: number) => l.raf(time * 1000); gsap.ticker.add(tick); gsap.ticker.lagSmoothing(0); l.on('scroll', ScrollTrigger.update);
    const stop = () => l.stop(), go = () => l.start(); addEventListener('modal:open', stop); addEventListener('modal:close', go);
    return () => { gsap.ticker.remove(tick); l.destroy(); lenis.current = null; removeEventListener('modal:open', stop); removeEventListener('modal:close', go); };
  }, []);

  // Pinned horizontal "What I build" on desktop; native snap scroller on touch/mobile.
  useEffect(() => {
    if (prefersReducedMotion() || mobile) return;
    const wrap = buildWrap.current, track = buildTrack.current; if (!wrap || !track) return;
    const ctx = gsap.context(() => {
      const dist = () => Math.max(0, track.scrollWidth - wrap.clientWidth + 48);
      gsap.to(track, { x: () => -dist(), ease: 'none', scrollTrigger: { trigger: wrap, start: 'top top+=72', end: () => `+=${dist() + 200}`, scrub: 0.6, pin: true, anticipatePin: 1, invalidateOnRefresh: true } });
      gsap.utils.toArray<HTMLElement>('.build-card').forEach((c) => gsap.fromTo(c, { rotateY: 14, opacity: 0.4 }, { rotateY: 0, opacity: 1, scrollTrigger: { trigger: c, containerAnimation: undefined, start: 'left 95%', end: 'left 55%', scrub: true, horizontal: false }, ease: 'none' }));
    }, wrap);
    return () => ctx.revert();
  }, [mobile]);

  // Generic reveals
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.utils.toArray<HTMLElement>('[data-reveal]').forEach((el) => gsap.fromTo(el, { y: 36, opacity: 0 }, { y: 0, opacity: 1, duration: 0.9, ease: 'power3.out', scrollTrigger: { trigger: el, start: 'top 88%' } }));
      gsap.utils.toArray<HTMLElement>('[data-parallax]').forEach((el) => gsap.to(el, { y: () => -parseFloat(el.dataset.parallax || '40'), ease: 'none', scrollTrigger: { trigger: el, scrub: true, start: 'top bottom', end: 'bottom top' } }));
    });
    return () => ctx.revert();
  }, []);

  const scrollTo = useCallback((id: string) => { const el = document.getElementById(id); if (!el) return; lenis.current ? lenis.current.scrollTo(el, { offset: -60 }) : el.scrollIntoView({ behavior: 'smooth' }); }, []);

  return (
    <div className={`portfolio phase-${phase}`}>
      <Atmosphere />
      <SiteNav live={phase >= 4} onNav={scrollTo} />

      {/* ───────── Hero */}
      <header className="hero hero--visual" id="top" ref={heroRef}>
        <div className="hero__light" aria-hidden="true" />
        <div className="hero__stage">
          <TraceHeading as="h1" id="tagline" text="Building beyond the expected." variant="single" armed={phase >= 2} className="hero__giant" />
          <img className="hero__subject" src="/media/art/hero.webp" width="1300" height="1600" fetchPriority="high" decoding="async"
            alt="An obsidian screen filled with lines of code, circled by gold rings with blocks assembling around it — building digital products." />
        </div>
        <div className="hero__copy">
          <p className="eyebrow hero__eyebrow">Creston — digital studio</p>
          <p className="hero__sub">Websites, software, digital products and immersive experiences — designed and engineered end to end.</p>
          <div className="hero__cta">
            <GlassLink to="/start" variant="primary" arrow magnet>Start a project</GlassLink>
            <button className="btn" onClick={() => scrollTo('work')} data-cursor="action">See the work</button>
          </div>
        </div>
        <div className="hero__cue" aria-hidden="true"><span /></div>
      </header>

      {/* ───────── Frame strip: real frames from real projects */}
      <div className="strip" aria-label="Frames from recent projects">
        <div className="strip__track">
          {[...reelItems, ...reelItems].map((it, i) => (
            <button key={i} className="strip__item" tabIndex={i >= reelItems.length ? -1 : 0} aria-hidden={i >= reelItems.length} onClick={() => { const idx = PROJECTS.findIndex((p) => p.id === it.id); if (idx >= 0) setOpen(idx); }} data-cursor="view" data-cursor-label="Open">
              <img src={it.src} alt={i < reelItems.length ? it.alt : ''} loading="lazy" decoding="async" width="640" height="400" />
              <span className="mono">{it.title}</span>
            </button>
          ))}
        </div>
      </div>

      <TraceDivider />

      {/* ───────── About */}
      <section className="sec about" id="about">
        <div className="wrap">
          <p className="eyebrow" data-reveal>About</p>
          <TraceHeading id="about" text="Engineering that feels like design." variant="dual" className="sec__h" />
          <div className="about__grid">
            <div className="about__text">
              <p className="lead" data-reveal>I’m Michael. I design and engineer websites, software and digital products — from the first interaction to the database behind it.</p>
              <p className="muted" data-reveal>Every project is built as one coherent system: the experience, the logic and the security are designed together, so what looks extraordinary is also dependable. This site is the proof — the portfolio, the client onboarding, quotations, payments and project portal are all one platform I built.</p>
            </div>
            {quality === 'high' ? (
              <LazyMount className="about__ball" margin="150px">
                <CrystalizedBall preset="eclipse" color="#dcc9a1" size={0.82} particleCount={9000} hoverStrength={0.7} />
              </LazyMount>
            ) : <img className="about__ball about__img" src="/media/art/ai.webp" alt="A network of gold nodes around a dark glass core, symbolising intelligent systems." loading="lazy" decoding="async" width="1100" height="1100" />}
          </div>
        </div>
      </section>

      {/* ───────── What I build */}
      <section className="sec build" id="build">
        <div className="wrap"><p className="eyebrow" data-reveal>Capabilities</p><TraceHeading id="build" text="What I build" variant="single" className="sec__h" /></div>
        <div ref={buildWrap} className="build__wrap">
          <div ref={buildTrack} className="build__track">
            {BUILD.map((b) => (
              <Glass key={b.n} className="build-card glass--lg" as="article">
                <img className="build-card__art" src={`/media/art/${b.art}.webp`} alt="" loading="lazy" decoding="async" width="1100" height="1100" />
                <span className="build-card__n mono">{b.n}</span>
                <h3>{b.t}</h3><p className="muted">{b.d}</p><p className="mono build-card__tag">{b.tag}</p>
              </Glass>
            ))}
          </div>
        </div>
      </section>

      <TraceDivider flip />

      {/* ───────── Selected work */}
      <section className="sec work" id="work">
        <div className="wrap">
          <p className="eyebrow" data-reveal>Projects</p>
          <TraceHeading id="work" text="Selected work" variant="single" className="sec__h" />
          <p className="muted work__note" data-reveal>Only real projects, with their real status. Where a preview or detail can’t be verified, it says so.</p>
        </div>
        <Suspense fallback={<div className="showcase__loading mono muted">Loading scene…</div>}><Showcase onOpen={setOpen} /></Suspense>
      </section>

      {/* ───────── The reel (real stills from the projects) */}
      <section className="sec reel" id="reel">
        <div className="wrap">
          <p className="eyebrow" data-reveal>Reel</p>
          <TraceHeading id="reel" text="The reel" variant="single" className="sec__h" />
          <p className="muted work__note" data-reveal>Real frames from the sites above. Drag, flick or tap a frame to open the project.</p>
        </div>
        <LazyMount className="reel__stage" margin="250px">
          <CircularCarousel items={reelItems} preset="cylinder" intro="rise" cardWidth={mobile ? 220 : 400} aspectRatio={1.6} gap={mobile ? 18 : 28} speed={9} captions fadeColor="#050506" cornerRadius={14}
            onItemClick={(_: unknown, i: number) => { const idx = PROJECTS.findIndex((p) => p.id === reelItems[i]?.id); if (idx >= 0) setOpen(idx); }} />
        </LazyMount>
      </section>

      {/* ───────── Technical capabilities */}
      <section className="sec trust" id="trust">
        <div className="wrap">
          <p className="eyebrow" data-reveal>Engineering</p>
          <div className="trust__head">
            <TraceHeading id="trust" text="Built to be trusted." variant="dual" className="sec__h trust__title" />
            <img className="trust__art" src="/media/art/security.webp" alt="A gold padlock — security designed in from the start." loading="lazy" decoding="async" width="1100" height="1100" />
          </div>
          <div className="trust__grid">
            {TRUST.map(([t, d]) => (<Glass key={t} className="trust-card" as="article" data-reveal><h3>{t}</h3><p className="muted">{d}</p></Glass>))}
          </div>
        </div>
      </section>

      {/* ───────── Lab */}
      <section className="sec lab" id="lab">
        <div className="wrap">
          <p className="eyebrow" data-reveal>Experiments</p>
          <TraceHeading id="lab" text="The lab" variant="rapid" className="sec__h" />
          <p className="muted lab__note" data-reveal>The tracing light on every heading is a reusable system: real glyph outlines, a decaying trail, four temperaments. Move your pointer anywhere for the cursor trail.</p>
          <div className="lab__grid" key={labKey}>
            {([['word_trace', 'Trace', 'single', 'Single point'], ['word_light', 'Light', 'dual', 'Dual point'], ['word_depth', 'Depth', 'slow', 'Atmospheric'], ['word_flow', 'Flow', 'rapid', 'Rapid intro']] as const).map(([id, text, v, label]) => (
              <Glass key={id} className="lab-cell" as="figure"><TraceHeading as="div" id={id} text={text} variant={v} /><figcaption className="mono">{label}</figcaption></Glass>
            ))}
          </div>
          <button className="btn btn--sm lab__replay" onClick={() => setLabKey((k) => k + 1)} data-cursor="action">Replay</button>
          {quality !== 'low' && <LazyMount className="lab__ripple glass glass--lg" margin="150px">
            <RippleDistortion src="/media/poshgalleria-hero.jpg" brushSize={170} strength={0.18} swirl={1} rings={4} grayscale tint="#dcc9a1" tintAmount={0.35} glint={0.5} quality="low" />
            <span className="lab__ripple-cap mono">Ripple distortion — move across a real project frame</span>
          </LazyMount>}
        </div>
      </section>

      {/* ───────── Technology */}
      <section className="sec tech" id="tech">
        <div className="wrap">
          <TraceHeading id="tech" text="Technology" variant="single" className="sec__h" />
          <div className="chips chips--lg" data-reveal>{TECH.map((t) => <span className="chip" key={t}>{t}</span>)}</div>
        </div>
      </section>

      {/* ───────── Contact */}
      <section className="sec contact" id="contact">
        {quality === 'high' && <LazyMount className="contact__waves" margin="100px"><PatternWaves preset="silk" color="#e8dcc4" backgroundColor="transparent" fade="edges" fadeSize={0.7} opacity={0.35} spacing={12} speed={0.25} cursorSize={60} cursorStrength={0.5} /></LazyMount>}
        <div className="wrap contact__inner">
          <TraceHeading id="contact" text="Let’s build something." variant="dual" className="sec__h sec__h--xl" />
          <p className="lead" data-reveal>Create a private account in seconds, answer a few guided questions, and receive a considered quotation — not a template.</p>
          <div className="assets" data-reveal>
            <div className="assets__copy">
              <p className="eyebrow">Bring your assets</p>
              <h3>Add your logos, photos and clips as you go.</h3>
              <p className="muted">When you start a project there’s a dedicated step for uploading logos, brand guidelines, photography, video, documents, screenshots and design references — each with a category and a note. Files are checked, stored privately (only you and I can see them) and you can keep adding more from your project portal. Up to 25&nbsp;MB per file.</p>
              <p className="tiny muted">Hover or tap the folder, then pick an asset type to begin.</p>
            </div>
            <div className="assets__folder">
              <FolderFloat items={ASSET_TYPES} label="Your assets" sublabel="Upload any time" trigger="hover" physics={quality !== 'low'} drift={0.5} onSelect={() => nav('/start')}
                folderColor="#1d1d22" frontColor="#2b2b32" paperColor="#dcc9a1" itemColor="#f4f2ec" itemTextColor="#101012" labelColor="#f4f2ec" width={250} height={170} spread={170} lift={30} />
            </div>
          </div>
          <div className="hero__cta" data-reveal>
            <GlassLink to="/start" variant="primary" arrow magnet>Begin an enquiry</GlassLink>
            <Link className="btn" to="/auth" data-cursor="action">Client sign in</Link>
          </div>
        </div>
        <div className="wrap signoff" aria-hidden="true"><ScriptName text="Michael" /></div>
        <footer className="foot"><span>© {new Date().getFullYear()} Creston · Michael</span><span className="mono muted">Built on the platform you’re looking at.</span></footer>
      </section>

      <ProjectModal index={open} onClose={() => setOpen(null)} />
    </div>
  );
}
