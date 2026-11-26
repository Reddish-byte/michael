import { useState } from 'react';
import { Link } from 'react-router-dom';
import { GlassLink } from './Glass';
import { useAuth } from '../lib/auth';

const LINKS: [string, string][] = [['work', 'Work'], ['build', 'Capabilities'], ['trust', 'Engineering'], ['lab', 'Lab'], ['contact', 'Contact']];

/** Floating glass navigation. Becomes interactive when the intro finishes (`live`). */
export function SiteNav({ live, onNav }: { live: boolean; onNav: (id: string) => void }) {
  const [open, setOpen] = useState(false); const { user } = useAuth();
  const go = (id: string) => { setOpen(false); onNav(id); };
  return (
    <>
      <nav className={`nav glass glass--refract ${live ? 'is-live' : ''}`} aria-label="Primary" aria-hidden={!live} inert={!live}>
        <a className="nav__brand" href="#top" onClick={(e) => { e.preventDefault(); go('top'); }}><i /> Creston</a>
        <ul className="nav__links">{LINKS.map(([id, l]) => <li key={id}><a href={`#${id}`} onClick={(e) => { e.preventDefault(); go(id); }}>{l}</a></li>)}</ul>
        <div className="nav__right">
          <Link className="nav__signin" to={user ? (user.role === 'admin' ? '/admin' : '/app') : '/auth'}>{user ? 'Portal' : 'Sign in'}</Link>
          <GlassLink to="/start" variant="primary" size="sm" magnet>Start a project</GlassLink>
          <button className="nav__burger" aria-label="Menu" aria-expanded={open} onClick={() => setOpen(!open)}><span /><span /></button>
        </div>
      </nav>
      <div className={`sheet glass glass--lg glass--deep ${open ? 'is-open' : ''}`} aria-hidden={!open} inert={!open}>
        {LINKS.map(([id, l], i) => <a key={id} href={`#${id}`} style={{ transitionDelay: `${i * 50}ms` }} onClick={(e) => { e.preventDefault(); go(id); }}>{l}</a>)}
        <Link to={user ? (user.role === 'admin' ? '/admin' : '/app') : '/auth'} onClick={() => setOpen(false)}>{user ? 'Portal' : 'Client sign in'}</Link>
        <GlassLink to="/start" variant="primary" arrow>Start a project</GlassLink>
      </div>
    </>
  );
}
