import { ReactNode, useEffect, useRef, useState } from 'react';

/** Mounts children once the box gets near the viewport (keeps WebGL contexts and GPU work off-screen until needed). */
export function LazyMount({ children, margin = '300px', className = '', style }: { children: ReactNode; margin?: string; className?: string; style?: React.CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null); const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setOn(true); io.disconnect(); } }, { rootMargin: margin });
    io.observe(el); return () => io.disconnect();
  }, [margin]);
  return <div ref={ref} className={className} style={style}>{on ? children : null}</div>;
}
