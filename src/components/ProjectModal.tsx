import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef } from 'react';
import { PROJECTS } from '../data/projects';
import { GlassAnchor } from './Glass';

export function ProjectModal({ index, onClose }: { index: number | null; onClose: () => void }) {
  const p = index == null ? null : PROJECTS[index]; const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!p) return; const prev = document.activeElement as HTMLElement | null; closeRef.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', esc);
    document.documentElement.classList.add('modal-open'); window.dispatchEvent(new Event('modal:open'));
    return () => { removeEventListener('keydown', esc); document.documentElement.classList.remove('modal-open'); window.dispatchEvent(new Event('modal:close')); prev?.focus?.(); };
  }, [p, onClose]);
  return (
    <AnimatePresence>
      {p && (
        <motion.div className="pm" role="dialog" aria-modal="true" aria-label={p.title} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.35 }} onClick={onClose}>
          <motion.div className="pm__sheet glass glass--lg glass--deep" initial={{ y: 80, scale: 0.94, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ y: 40, scale: 0.97, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 220, damping: 28 }} onClick={(e) => e.stopPropagation()}>
            <button ref={closeRef} className="pm__close btn btn--sm" onClick={onClose} aria-label="Close project">Close ✕</button>
            <div className="pm__media">
              {p.video ? <video src={p.video} poster={p.preview} autoPlay muted loop playsInline aria-label={`Recorded clip of ${p.title}`} /> : p.preview ? <img src={p.preview} alt={`Screenshot of ${p.title}`} /> : (
                <div className="pm__ph"><span className="eyebrow">{p.kind}</span><strong>{p.title}</strong><span className="mono muted">{p.verified ? p.statusLabel : 'Preview to be added'}</span></div>
              )}
            </div>
            <div className="pm__body">
              <div className="pm__top"><span className={`pill pill--${p.status}`}>{p.statusLabel}</span><span className="eyebrow">{p.kind}</span></div>
              <h3>{p.title}</h3>
              <p className="pm__sum">{p.summary}</p>
              <ul className="pm__points">{p.points.map((x) => <li key={x}>{x}</li>)}</ul>
              {p.stack.length > 0 && <div className="chips">{p.stack.map((s) => <span key={s} className="chip">{s}</span>)}</div>}
              <p className="pm__verify"><span className="eyebrow">Verification</span><br />{p.verification}</p>
              {p.url && <div className="pm__cta"><GlassAnchor variant="primary" arrow href={p.url} target="_blank" rel="noopener noreferrer">{p.verified ? 'Visit live site' : `Visit ${p.url.replace('https://', '')}`}</GlassAnchor></div>}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
