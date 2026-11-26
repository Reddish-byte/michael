import { ReactNode, useEffect, useRef, useState } from 'react';

/** Mounts children while the box is near the viewport and UNMOUNTS them when far away, so only one or two WebGL contexts are alive at once. */
export function LazyMount({ children, margin = '200px', className = '', style }: { children: ReactNode; margin?: string; className?: string; style?: React.CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null); const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const io = new IntersectionObserver(([e]) => setOn(e.isIntersecting), { rootMargin: margin });
    io.observe(el); return () => io.disconnect();
  }, [margin]);
  return <div ref={ref} className={className} style={style}>{on ? children : null}</div>;
}
