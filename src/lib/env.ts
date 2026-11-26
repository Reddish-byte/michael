import { useEffect, useState } from 'react';

export const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const isCoarse = () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

export function useMedia(query: string, initial = false) {
  const [m, setM] = useState(() => (typeof window === 'undefined' ? initial : window.matchMedia(query).matches));
  useEffect(() => {
    const mq = window.matchMedia(query); const on = () => setM(mq.matches); on();
    mq.addEventListener('change', on); return () => mq.removeEventListener('change', on);
  }, [query]);
  return m;
}
export const useReducedMotion = () => useMedia('(prefers-reduced-motion: reduce)');
export const useIsMobile = () => useMedia('(max-width: 720px)');

/** Adaptive quality tier for 3D / particles: derived from device hints, then lowered by measured frame time. */
export type Quality = 'low' | 'medium' | 'high';
export function initialQuality(): Quality {
  if (typeof navigator === 'undefined') return 'medium';
  const mem = (navigator as any).deviceMemory ?? 8; const cores = navigator.hardwareConcurrency ?? 8;
  if (prefersReducedMotion() || mem <= 2 || cores <= 2) return 'low';
  if (isCoarse() || mem <= 4 || cores <= 4) return 'medium';
  return 'high';
}
