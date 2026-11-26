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
  if (isCoarse() || mem <= 8 || cores <= 8) return 'medium';
  return 'high';
}

/**
 * Frame-rate guard. Samples real frame times shortly after load (and again later); if the device is struggling it flips
 * <html class="perf-low"> and calls onLow so heavy effects (WebGL extras, blur, trails) are switched off.
 */
export function watchPerformance(onLow: () => void): () => void {
  let raf = 0, stop = false, last = 0; const samples: number[] = []; let round = 0;
  const begin = (delay: number) => setTimeout(() => { samples.length = 0; last = 0; raf = requestAnimationFrame(tick); }, delay);
  const tick = (t: number) => {
    if (stop) return;
    if (last) samples.push(t - last); last = t;
    if (samples.length < 70) { raf = requestAnimationFrame(tick); return; }
    const sorted = [...samples].sort((a, b) => a - b); const median = sorted[Math.floor(sorted.length / 2)];
    const slow = median > 28 || samples.filter((x) => x > 50).length > samples.length * 0.2; // < ~35 fps
    if (slow) { document.documentElement.classList.add('perf-low'); onLow(); stop = true; return; }
    if (++round < 2) timer = begin(5000);
  };
  let timer = begin(2500);
  return () => { stop = true; cancelAnimationFrame(raf); clearTimeout(timer); };
}
