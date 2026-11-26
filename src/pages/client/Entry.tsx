import { useNavigate } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { CATEGORIES } from '../../../shared/questionnaire';
import { TraceHeading } from '../../components/Trace';
import { useAuth } from '../../lib/auth';
import { api } from '../../lib/api';
import { useState } from 'react';
import { errMsg } from '../../components/ui';

export function CategoryPicker({ onPick, busy }: { onPick: (c: string) => void; busy?: string | null }) {
  return (
    <div className="cats" role="group" aria-label="Project type">
      {CATEGORIES.map((c) => (
        <button key={c.value} className="opt cat" disabled={!!busy} onClick={() => onPick(c.value)} data-cursor="action">
          <strong>{c.label}</strong><span>{busy === c.value ? 'Starting…' : c.blurb}</span>
        </button>
      ))}
    </div>
  );
}

export default function Entry() {
  const nav = useNavigate(); const { user } = useAuth(); const [busy, setBusy] = useState<string | null>(null); const [err, setErr] = useState('');
  const pick = async (category: string) => {
    if (!user) return nav(`/auth?next=${encodeURIComponent(`/app/new?category=${category}`)}`);
    setBusy(category); setErr('');
    try { const e = await api('/enquiries', { body: { category } }); nav(`/app/enquiries/${e.id}`); } catch (e) { setErr(errMsg(e)); setBusy(null); }
  };
  return (
    <div className="app">
      <header className="topbar"><Link to="/" className="topbar__brand"><i />Creston</Link>
        <div className="topbar__right">{user ? <Link className="btn btn--sm" to={user.role === 'admin' ? '/admin' : '/app'}>My portal</Link> : <Link className="btn btn--sm" to="/auth">Sign in</Link>}</div></header>
      <main className="page" style={{ paddingTop: 'clamp(30px,7vw,90px)' }}>
        <div className="pagehead">
          <p className="eyebrow">New enquiry</p>
          <TraceHeading as="h1" id="start" text="Start a project." variant="dual" />
        </div>
        <p className="lead" style={{ maxWidth: 680 }}>What are you looking to build? Choose the closest fit — everything after this is a short, guided conversation, and you can always describe things in your own words.</p>
        {err && <p className="err">{err}</p>}
        <CategoryPicker onPick={pick} busy={busy} />
        <p className="muted small">No long forms. Your answers save automatically and you can return any time. You’ll sign in with Google, an email link or a one-time code — no password.</p>
      </main>
    </div>
  );
}
