import { Fragment, lazy, Suspense, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Answers, CATEGORIES, QUESTIONS, visibleQuestions } from '../../../shared/questionnaire';
import { STATUS_LABEL, Status } from '../../../shared/workflow';
import { TraceHeading } from '../../components/Trace';
import { Glass, GlassButton, GlassLink } from '../../components/Glass';
import { Card, Empty, Spinner, StatusPill, ToastProvider, errMsg, useLoad, useToast } from '../../components/ui';
import { api, fmtDate, fmtDateTime } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { CategoryPicker } from './Entry';
import { AssetUploader } from './AssetUploader';
import { summarize } from './Wizard';

const Wizard = lazy(() => import('./Wizard'));
const Quote = lazy(() => import('./Quote'));
const Portal = lazy(() => import('./Portal'));
const { PayReturn, MockPay, ProjectWelcome } = {
  PayReturn: lazy(() => import('./Pay').then((m) => ({ default: m.PayReturn }))),
  MockPay: lazy(() => import('./Pay').then((m) => ({ default: m.MockPay }))),
  ProjectWelcome: lazy(() => import('./Pay').then((m) => ({ default: m.ProjectWelcome }))),
};
const MembershipPage = lazy(() => import('./MembershipPage').then((m) => ({ default: m.MembershipPage })));
const MembershipReturn = lazy(() => import('./MembershipPage').then((m) => ({ default: m.MembershipReturn })));

function Bell() {
  const [open, setOpen] = useState(false); const q = useLoad(() => api('/notifications'), []); const nav = useNavigate();
  useEffect(() => { const t = setInterval(q.reload, 30000); return () => clearInterval(t); }, [q.reload]);
  const toggle = async () => { const n = !open; setOpen(n); if (n && q.data?.unread) { await api('/notifications/read', { method: 'POST' }); setTimeout(q.reload, 1500); } };
  return (
    <div style={{ position: 'relative' }}>
      <button className="iconbtn" aria-label={`Notifications${q.data?.unread ? ` (${q.data.unread} unread)` : ''}`} aria-expanded={open} onClick={toggle}>🔔{!!q.data?.unread && <b>{q.data.unread}</b>}</button>
      {open && (<Glass className="glass--deep" style={{ position: 'absolute', right: 0, top: 50, width: 'min(360px, calc(100vw - 24px))', padding: 10, maxHeight: '60svh', overflowY: 'auto', zIndex: 60 }}>
        {(q.data?.items ?? []).length === 0 ? <p className="muted small" style={{ padding: 14 }}>Nothing yet.</p> : q.data.items.map((n: any) => (
          <button key={n.id} className="opt" style={{ width: '100%', marginBottom: 6, flexDirection: 'column', alignItems: 'flex-start', gap: 2, minHeight: 0, padding: '12px 14px', opacity: n.read_at ? 0.6 : 1 }} onClick={() => { setOpen(false); if (n.link) nav(n.link); }}>
            <span className="small strong">{n.title}</span>{n.body && <span className="tiny muted">{n.body}</span>}<span className="tiny muted">{fmtDateTime(n.created_at)}</span></button>))}
      </Glass>)}
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth(); const nav = useNavigate();
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/app" className="topbar__brand"><i />Creston</Link>
        <nav className="topbar__nav" aria-label="Portal"><NavLink end to="/app">Home</NavLink><NavLink to="/app/new">New enquiry</NavLink><NavLink to="/app/membership">Membership</NavLink><NavLink to="/app/account">Account</NavLink></nav>
        <div className="topbar__right"><Bell /><button className="btn btn--sm" onClick={async () => { await logout(); nav('/'); }}>Sign out</button></div>
      </header>
      {children}
      <nav className="tabbar glass glass--deep" aria-label="Portal">
        <NavLink end to="/app"><span>⌂</span>Home</NavLink><NavLink to="/app/new"><span>＋</span>New</NavLink><NavLink to="/app/account"><span>◉</span>{user?.name?.split(' ')[0] ?? 'Account'}</NavLink>
      </nav>
    </div>
  );
}

function PrivateWelcome() {
  const nav = useNavigate(); const { user, refresh } = useAuth(); const [sp] = useSearchParams(); const after = sp.get('next')?.startsWith('/app') ? sp.get('next')! : '/app/new';
  const go = async (to: string) => { try { await api('/me/welcome-seen', { method: 'POST' }); await refresh(); } catch { /* ignore */ } nav(to); };
  const steps: [string, string][] = [
    ['Tell me about it', 'Choose what you’re building and answer a few guided questions — in buttons or your own words. Your answers save as you go, and you can add logos, photos and references.'],
    ['I review it personally', 'Your enquiry is analysed and then read by me. If something is unclear I’ll send a few short questions to your portal — never a wall of them.'],
    ['You receive a quotation', 'A proposal written from your answers: scope, deliverables, itemised costs, milestones and the agreement — all in one place, in your portal.'],
    ['Accept, pay the deposit, we begin', 'A 70% deposit starts the work and 30% is due as agreed. Payment is verified securely before anything begins, and your private project space opens straight away.'],
  ];
  return (
    <div className="cine">
      <div className="cine__light" />
      <div className="cine__in">
        <p className="eyebrow cine__rise">Private client space</p>
        <div className="cine__rise" style={{ width: '100%', animationDelay: '0.2s' }}><TraceHeading as="h1" id="welcome" text="Welcome." variant="single" align="center" style={{ maxWidth: 560, margin: '0 auto' }} /></div>
        <p className="lead cine__rise" style={{ animationDelay: '1.4s' }}>{user?.name ? `${user.name.split(' ')[0]}, this` : 'This'} is your private space with Creston. Here’s how working together goes.</p>
        <ol className="steps" style={{ padding: 0, margin: 0 }}>{steps.map(([t, d], i) => (<li key={t} className="cine__rise" style={{ animationDelay: `${1.8 + i * 0.25}s` }}><b>0{i + 1}</b><div><strong>{t}</strong><p className="muted small">{d}</p></div></li>))}</ol>
        <div className="row cine__rise" style={{ animationDelay: '3s', justifyContent: 'center' }}><GlassButton variant="primary" arrow onClick={() => go(after)}>Begin an enquiry</GlassButton><button className="link" onClick={() => go('/app')}>Take me to my portal</button></div>
      </div>
    </div>
  );
}

function Dashboard() {
  const { user, profile } = useAuth(); const enq = useLoad(() => api('/enquiries'), []); const proj = useLoad(() => api('/projects'), []);
  return (
    <main className="page">
      <div className="pagehead"><p className="eyebrow">Your portal</p><h1 className="plain">Hello{user?.name ? `, ${user.name.split(' ')[0]}` : ''}.</h1></div>
      {(proj.data ?? []).length > 0 && (<section className="stack"><h2>Active projects</h2><div className="grid grid--2">{proj.data.map((p: any) => (<Link key={p.id} to={`/app/projects/${p.id}`} style={{ textDecoration: 'none' }}><Card><div className="row row--between"><span className="mono tiny muted">{p.ref}</span><StatusPill s={p.status === 'awaiting_commencement' ? 'deposit_paid' : p.status} /></div><h3>{p.name}</h3><span className="small muted">Open project space {p.unread > 0 && `· ${p.unread} new message${p.unread > 1 ? 's' : ''}`} →</span></Card></Link>))}</div></section>)}
      <section className="stack"><div className="row row--between"><h2>Enquiries</h2><GlassLink to="/app/new" size="sm" variant="primary">＋ New enquiry</GlassLink></div>
        {enq.loading ? <Spinner /> : (enq.data ?? []).length === 0 ? <Empty>No enquiries yet. Start one — it takes a few minutes.</Empty> : (
          <div className="grid grid--2">{enq.data.map((e: any) => (<Link key={e.id} to={`/app/enquiries/${e.id}`} style={{ textDecoration: 'none' }}><Card><div className="row row--between"><span className="mono tiny muted">{e.ref}</span><StatusPill s={e.status} /></div><h3>{e.title || CATEGORIES.find((c) => c.value === e.category)?.label}</h3><span className="small muted">{e.status === 'draft' ? 'Continue where you left off →' : `Updated ${fmtDate(e.updated_at)} →`}</span></Card></Link>))}</div>)}
      </section>
    </main>
  );
}

function NewEnquiry() {
  const nav = useNavigate(); const [sp] = useSearchParams(); const [busy, setBusy] = useState<string | null>(null); const toast = useToast();
  const start = async (category: string) => { setBusy(category); try { const e = await api('/enquiries', { body: { category } }); nav(`/app/enquiries/${e.id}`, { replace: true }); } catch (e) { toast(errMsg(e), true); setBusy(null); } };
  useEffect(() => { const c = sp.get('category'); if (c && CATEGORIES.some((x) => x.value === c)) start(c); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (<main className="page"><div className="pagehead"><p className="eyebrow">New enquiry</p><TraceHeading as="h1" id="start" text="Start a project." variant="dual" /></div><p className="lead">What are you looking to build?</p><CategoryPicker onPick={start} busy={busy} /></main>);
}

const STAGES: { label: string; statuses: Status[] }[] = [
  { label: 'Submitted', statuses: ['submitted'] }, { label: 'Under review', statuses: ['under_review', 'awaiting_clarification'] },
  { label: 'Quotation', statuses: ['quotation_in_preparation', 'quotation_issued', 'awaiting_acceptance'] }, { label: 'Deposit', statuses: ['awaiting_payment'] },
  { label: 'In progress', statuses: ['deposit_paid', 'in_progress', 'awaiting_client_feedback'] }, { label: 'Completed', statuses: ['completed'] },
];

function EnquiryStatus({ data, reload }: { data: any; reload: () => void }) {
  const { enquiry: e, answers, clarifications, project_id } = data; const toast = useToast(); const nav = useNavigate();
  const [drafts, setDrafts] = useState<Record<string, string>>({}); const [busy, setBusy] = useState('');
  useEffect(() => { const t = setInterval(reload, 20000); return () => clearInterval(t); }, [reload]);
  const stageIdx = e.status === 'cancelled' ? -1 : STAGES.findIndex((s) => s.statuses.includes(e.status));
  const open = clarifications.filter((c: any) => c.status === 'sent');
  const vis = visibleQuestions(e.category, answers as Answers);
  const answer = async (id: string) => { setBusy(id); try { await api(`/clarifications/${id}/answer`, { body: { answer: drafts[id] } }); toast('Thank you — sent.'); reload(); } catch (x) { toast(errMsg(x), true); } finally { setBusy(''); } };
  return (
    <main className="page">
      <div className="pagehead"><p className="eyebrow">{e.ref}</p><h1 className="plain">{e.title || CATEGORIES.find((c) => c.value === e.category)?.label}</h1><div className="row"><StatusPill s={e.status} />{e.status === 'cancelled' && e.cancel_reason && <span className="small muted">{e.cancel_reason}</span>}</div></div>
      {stageIdx >= 0 && <Card><div className="tl">{STAGES.map((s, i) => <div key={s.label} className={`tl__i ${i < stageIdx ? 'done' : i === stageIdx ? 'now' : ''}`}><span className="tl__d" /><div><strong className="small">{s.label}</strong>{i === stageIdx && <div className="small muted">{STATUS_LABEL[e.status as Status]}</div>}</div></div>)}</div></Card>}

      {e.status === 'submitted' && <div className="banner banner--info">Thanks — your enquiry is in. I’ll review it personally and come back with questions or a quotation. You’ll be notified here and by email.</div>}
      {open.length > 0 && (<Card><h2>A few quick questions</h2><p className="muted small">These help me prepare an accurate quotation. Short answers are perfect.</p>
        {open.map((c: any) => (<div key={c.id} className="field"><label htmlFor={c.id}>{c.question}</label><textarea id={c.id} className="textarea" rows={3} value={drafts[c.id] ?? ''} onChange={(x) => setDrafts({ ...drafts, [c.id]: x.target.value })} /><GlassButton size="sm" variant="primary" disabled={!drafts[c.id]?.trim() || busy === c.id} onClick={() => answer(c.id)}>{busy === c.id ? 'Sending…' : 'Send answer'}</GlassButton></div>))}</Card>)}
      {['quotation_issued', 'awaiting_acceptance', 'awaiting_payment'].includes(e.status) && (<Card><h2>Your quotation is ready</h2><p className="muted">Review the scope, costs and agreement{e.status === 'awaiting_payment' ? ' — you’ve accepted it; the deposit is the last step.' : '.'}</p><GlassLink to={`/app/enquiries/${e.id}/quotation`} variant="primary" arrow>{e.status === 'awaiting_payment' ? 'Continue to payment' : 'Review quotation'}</GlassLink></Card>)}
      {project_id && (<Card><h2>Your project space is open</h2><GlassButton variant="primary" arrow onClick={() => nav(`/app/projects/${project_id}`)}>Open project</GlassButton></Card>)}
      {clarifications.filter((c: any) => c.status === 'answered').length > 0 && (<Card><h3>Answered</h3>{clarifications.filter((c: any) => c.status === 'answered').map((c: any) => <div key={c.id} className="small"><span className="muted">{c.question}</span><br />{c.answer}</div>)}</Card>)}
      <Card><details className="fold"><summary>Your answers</summary><dl className="kv" style={{ marginTop: 10 }}>{vis.map((q) => <Fragment key={q.id}><dt>{q.prompt}</dt><dd>{summarize(q, answers[q.id])}</dd></Fragment>)}</dl>{e.custom_requirements && <><hr className="hr" /><p className="label">Custom requirements</p><p className="pre">{e.custom_requirements}</p></>}</details></Card>
      {!['completed', 'cancelled'].includes(e.status) && <Card><h3>Files</h3><AssetUploader enquiryId={e.id} /></Card>}
      {['submitted'].includes(e.status) && <button className="link small" style={{ alignSelf: 'flex-start' }} onClick={async () => { if (confirm('Cancel this enquiry?')) { await api(`/enquiries/${e.id}/cancel`, { method: 'POST' }); reload(); } }}>Cancel enquiry</button>}
    </main>
  );
}

function EnquiryPage() {
  const { id } = useParams(); const d = useLoad(() => api(`/enquiries/${id}`), [id]); const [submitted, setSubmitted] = useState(false);
  if (d.loading) return <Spinner />; if (d.error || !d.data) return <main className="page"><Empty>{d.error ?? 'Not found'}</Empty></main>;
  if (d.data.enquiry.status === 'draft' && !submitted) return <Suspense fallback={<Spinner />}><Wizard enquiry={d.data.enquiry} initial={d.data.answers} onSubmitted={() => { setSubmitted(true); d.reload(); }} /></Suspense>;
  return <Shell><EnquiryStatus data={d.data} reload={d.reload} /></Shell>;
}

function Account() {
  const { user, profile, refresh } = useAuth(); const toast = useToast(); const [name, setName] = useState(user?.name ?? ''); const [business, setBusiness] = useState(profile?.business ?? ''); const [phone, setPhone] = useState(profile?.phone ?? '');
  const pay = useLoad(() => api('/payments'), []);
  return (<main className="page page--narrow"><h1 className="plain">Account</h1>
    <Card><div className="field"><label>Email</label><input className="input" value={user?.email ?? ''} disabled /></div><div className="field"><label>Name</label><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></div><div className="field"><label>Business</label><input className="input" value={business} onChange={(e) => setBusiness(e.target.value)} /></div><div className="field"><label>Phone</label><input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
      <GlassButton variant="primary" onClick={async () => { try { await api('/me', { method: 'PATCH', body: { name, business, phone } }); await refresh(); toast('Saved'); } catch (e) { toast(errMsg(e), true); } }}>Save</GlassButton></Card>
    <Card><div className="row row--between"><h3>Membership</h3><Link className="link small" to="/app/membership">Manage membership →</Link></div><p className="muted small">Your plan, next payment, change tokens and membership receipts.</p></Card>
    <Card><h3>Payment history</h3>{(pay.data ?? []).length === 0 ? <p className="muted small">No payments yet.</p> : <table className="tbl resp"><thead><tr><th>Ref</th><th>Type</th><th>Amount</th><th>Status</th></tr></thead><tbody>{pay.data.map((p: any) => <tr key={p.id}><td data-l="Ref" className="mono tiny">{p.ref}</td><td data-l="Type">{p.kind}</td><td data-l="Amount">₦{(p.amount_kobo / 100).toLocaleString()}</td><td data-l="Status"><StatusPill s={p.status} /></td></tr>)}</tbody></table>}</Card>
    <Card><h3>Security</h3><p className="muted small">Signing out everywhere ends every active session on all your devices.</p><button className="btn btn--sm" onClick={async () => { await api('/auth/logout-all', { method: 'POST' }); location.href = '/'; }}>Sign out of all devices</button></Card>
  </main>);
}

export default function ClientApp() {
  const { user, profile, loading } = useAuth(); const loc = useLocation();
  if (loading) return <Spinner />;
  if (!user) return <Navigate to={`/auth?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (user.role === 'admin' && loc.pathname === '/app') return <Navigate to="/admin" replace />;
  // Private registration welcome: shown once, straight after sign-up, before anything else.
  if (user.role === 'client' && profile && !profile.welcome_seen_at && !loc.pathname.startsWith('/app/welcome') && !loc.pathname.startsWith('/app/pay') && !loc.pathname.startsWith('/app/membership/return'))
    return <Navigate to={`/app/welcome?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  void QUESTIONS;
  return (
    <ToastProvider><Suspense fallback={<Spinner />}>
      <Routes>
        <Route path="welcome" element={<PrivateWelcome />} />
        <Route path="enquiries/:id" element={<EnquiryPage />} />
        <Route path="projects/:id/welcome" element={<ProjectWelcome />} />
        <Route path="pay/return" element={<PayReturn />} /><Route path="pay/mock" element={<MockPay />} />
        <Route path="*" element={<Shell><Routes>
          <Route index element={<Dashboard />} /><Route path="new" element={<NewEnquiry />} /><Route path="account" element={<Account />} />
          <Route path="membership" element={<MembershipPage />} /><Route path="membership/return" element={<MembershipReturn />} />
          <Route path="enquiries/:id/quotation" element={<Quote />} /><Route path="projects/:id" element={<Portal />} />
        </Routes></Shell>} />
      </Routes>
    </Suspense></ToastProvider>
  );
}
