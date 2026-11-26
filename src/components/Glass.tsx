import { ElementType, HTMLAttributes, MouseEvent, PointerEvent, ReactNode, forwardRef, useEffect, useRef } from 'react';
import { Link, LinkProps } from 'react-router-dom';
import { isCoarse, prefersReducedMotion } from '../lib/env';

/** Writes pointer position into --mx/--my so the glass specular + rim follow the light. */
export function useLight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const onMove = (e: PointerEvent<T>) => {
    const el = ref.current; if (!el) return; const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${((e.clientX - r.left) / r.width) * 100}%`); el.style.setProperty('--my', `${((e.clientY - r.top) / r.height) * 100}%`);
  };
  return { ref, onPointerMove: onMove };
}

export function Glass({ as: Tag = 'div', className = '', children, ...rest }: { as?: ElementType; className?: string; children?: ReactNode } & HTMLAttributes<HTMLElement>) {
  const light = useLight<HTMLElement>();
  return <Tag {...rest} ref={light.ref} onPointerMove={light.onPointerMove} className={`glass ${className}`}>{children}</Tag>;
}

/** Magnetic pull toward the pointer (desktop only) + moving specular. */
export function useMagnet(enabled = false, strength = 0.28) {
  const ref = useRef<any>(null);
  useEffect(() => {
    const el = ref.current as HTMLElement | null; if (!enabled || !el || isCoarse() || prefersReducedMotion()) return;
    let raf = 0;
    const move = (e: globalThis.PointerEvent) => {
      const r = el.getBoundingClientRect(); const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
      const near = Math.hypot(dx, dy) < Math.max(r.width, r.height) * 0.9;
      cancelAnimationFrame(raf); raf = requestAnimationFrame(() => {
        el.style.transform = near ? `translate(${dx * strength}px, ${dy * strength}px)` : '';
        el.style.setProperty('--mx', `${((e.clientX - r.left) / r.width) * 100}%`);
      });
    };
    const leave = () => { el.style.transform = ''; };
    window.addEventListener('pointermove', move, { passive: true }); el.addEventListener('pointerleave', leave);
    return () => { window.removeEventListener('pointermove', move); el.removeEventListener('pointerleave', leave); cancelAnimationFrame(raf); };
  }, [enabled, strength]);
  return ref;
}

type BtnProps = { variant?: 'glass' | 'primary'; size?: 'md' | 'sm'; arrow?: boolean; magnet?: boolean; className?: string; children?: ReactNode };
const cls = (b: BtnProps) => `btn ${b.variant === 'primary' ? 'btn--primary' : ''} ${b.size === 'sm' ? 'btn--sm' : ''} cursor-hover ${b.className ?? ''}`;

export const GlassButton = forwardRef<HTMLButtonElement, BtnProps & React.ButtonHTMLAttributes<HTMLButtonElement>>(function GlassButton({ variant, size, arrow, magnet, className, children, ...rest }, _r) {
  const ref = useMagnet(magnet);
  return <button ref={ref} {...rest} className={cls({ variant, size, className })} data-cursor="action">{children}{arrow && <span className="arrow" aria-hidden>→</span>}</button>;
});

export function GlassLink({ variant, size, arrow, magnet, className, children, ...rest }: BtnProps & LinkProps) {
  const ref = useMagnet(magnet);
  return <Link ref={ref} {...rest} className={cls({ variant, size, className })} data-cursor="action">{children}{arrow && <span className="arrow" aria-hidden>→</span>}</Link>;
}

export function GlassAnchor({ variant, size, arrow, magnet, className, children, ...rest }: BtnProps & React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  const ref = useMagnet(magnet);
  return <a ref={ref} {...rest} className={cls({ variant, size, className })} data-cursor="action">{children}{arrow && <span className="arrow" aria-hidden>→</span>}</a>;
}

export function onClickPrevent(fn: () => void) { return (e: MouseEvent) => { e.preventDefault(); fn(); }; }

/** One shared SVG filter used for refraction-style distortion on supported browsers. */
export function GlassDefs() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <filter id="glass-refract" x="-5%" y="-5%" width="110%" height="110%" colorInterpolationFilters="sRGB">
        <feTurbulence type="fractalNoise" baseFrequency="0.012 0.02" numOctaves="2" seed="4" result="n" />
        <feGaussianBlur in="n" stdDeviation="2" result="nb" />
        <feDisplacementMap in="SourceGraphic" in2="nb" scale="14" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
  );
}
