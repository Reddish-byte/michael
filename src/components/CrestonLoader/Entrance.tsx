import { Component, createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import CrestonLoader from './CrestonLoader.jsx';
import { prefersReducedMotion } from '../../lib/env';

/**
 * The Creston entrance. On the first visit to the home page in a browser session the CrestonLoader plays
 * (dot → C), then hands off to the hero. Everywhere else, and on later visits in the same session, the site
 * shows immediately. Portal, admin and sign-in pages never wait for it.
 *
 * Ready = fonts loaded + window `load` + a minimum time (one full dot→C morph). It can never hang:
 * readiness is forced after SAFETY_MS, and the overlay is removed after HARD_CAP_MS even if the animation
 * itself never finishes (for example a background tab, where requestAnimationFrame is paused, or a crash).
 */
const SEEN_KEY = 'creston:entrance-seen';
const MIN_MS = 1600;
const MIN_MS_REDUCED = 400;
const SAFETY_MS = 6000;
const HARD_CAP_MS = 8000;

const EntranceContext = createContext(true);
/** True once the entrance is over (or was skipped). The hero waits for this before starting its own intro. */
export const useEntered = () => useContext(EntranceContext);

function seenThisSession() {
  try { return sessionStorage.getItem(SEEN_KEY) === '1'; } catch { return false; }
}
function markSeen() {
  try { sessionStorage.setItem(SEEN_KEY, '1'); } catch { /* private mode: the loader may show again, which is harmless */ }
}

/** If the loader itself throws, drop it and let the site through rather than leaving a black screen. */
class LoaderBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? null : this.props.children; }
}

export function Entrance({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const [showing, setShowing] = useState(() => pathname === '/' && !seenThisSession());
  const [ready, setReady] = useState(false);

  const finish = useCallback(() => { markSeen(); setShowing(false); }, []);

  useEffect(() => {
    if (!showing) return;
    let alive = true;
    const minimum = new Promise<void>((r) => setTimeout(r, prefersReducedMotion() ? MIN_MS_REDUCED : MIN_MS));
    const fonts = (document as any).fonts?.ready?.catch(() => undefined) ?? Promise.resolve();
    const loaded = document.readyState === 'complete' ? Promise.resolve() : new Promise<void>((r) => addEventListener('load', () => r(), { once: true }));
    Promise.all([minimum, fonts, loaded]).then(() => { if (alive) setReady(true); });
    const safety = setTimeout(() => setReady(true), SAFETY_MS);
    const cap = setTimeout(finish, HARD_CAP_MS);

    // Lock scrolling while the overlay is up.
    const root = document.documentElement; const prev = root.style.overflow; root.style.overflow = 'hidden';
    return () => { alive = false; clearTimeout(safety); clearTimeout(cap); root.style.overflow = prev; };
  }, [showing, finish]);

  return (
    <EntranceContext.Provider value={!showing}>
      {showing && (
        <LoaderBoundary onFail={finish}>
          <CrestonLoader done={ready} onFinished={finish} color="#fff3dc" background="#050506" size={88} label="Loading Creston" />
        </LoaderBoundary>
      )}
      {/* While the overlay is up the page underneath is inert (not focusable, hidden from assistive tech). */}
      <div className="entrance-content" inert={showing || undefined} aria-busy={showing || undefined}>{children}</div>
    </EntranceContext.Provider>
  );
}
