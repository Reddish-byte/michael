import { lazy, Suspense, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { CATEGORIES } from '../../../shared/questionnaire';
import { STATUSES, STATUS_LABEL } from '../../../shared/workflow';
import { TraceHeading } from '../../components/Trace';
import { GlassButton } from '../../components/Glass';
import { Card, Empty, Spinner, Stat, StatusPill, ToastProvider, errMsg, useLoad, useToast } from '../../components/ui';
import { api, fmtDate, fmtDateTime, naira } from '../../lib/api';
import { useAuth } from '../../lib/auth';

const Workspace = lazy(() => import('./Workspace'));
const Portal = lazy(() => import('../client/Portal'));
const Members = lazy(() => import('./Members'));

function Dashboard() {
  const d = useLoad(() => api('/admin/dashboard'), []); const feed = useLoad(() => api('/admin/enquiries'), []); const nav = useNavigate();
  if (d.loading) return <Spinner />; const c = d.data.counts;
  const tiles: [string, number | string][] = [['New enquiries', c.new], ['Under review', c.under_review], ['Awaiting clarification', c.clarification], ['Pending quotations', c.pending_quotations], ['Quotations out', c.issued], ['Awaiting payment', c.awaiting_payment], ['Accepted quotations', c.accepted_quotations], ['Deposits received', c.deposits_received], ['Active projects', c.active_projects], ['Unread messages', d.data.unread_messages]];
  return (
    <main className="page">
      <div className="pagehead"><p className="eyebrow">Studio</p><TraceHeading as="h1" id="command" text="Command centre." variant="dual" /></div>
      <div className="grid grid--4 grid--stat">{tiles.map(([l, n]) => <Stat key={l} l={l} n={n} />)}</div>
      <div className="grid grid--2"><Stat l="Revenue received" n={naira(d.data.revenue_kobo)} /><Stat l="Outstanding balances" n={naira(d.data.outstanding_kobo)} /></div>
      <section className="stack"><div className="row row--between"><h2>Latest enquiries</h2><Link to="/admin/enquiries" className="link small">See all →</Link></div>
        {feed.loading ? <Spinner /> : (feed.data ?? []).length === 0 ? <Empty>No enquiries yet.</Empty> : <Card><table className="tbl resp"><tbody>{feed.data.slice(0, 6).map((e: any) => <tr className="click" key={e.id} onClick={() => nav(`/admin/enquiries/${e.id}`)}><td data-l="Ref" className="mono tiny">{e.ref}</td><td data-l="Client">{e.name ?? e.email}</td><td data-l="Type">{CATEGORIES.find((x) => x.value === e.category)?.label}</td><td data-l="Status"><StatusPill s={e.status} /></td></tr>)}</tbody></table></Card>}</section>
    </main>
  );
}

function Enquiries() {
  const [q, setQ] = useState(''); const [status, setStatus] = useState(''); const [category, setCategory] = useState(''); const nav = useNavigate();
  const d = useLoad(() => api(`/admin/enquiries?${new URLSearchParams({ ...(q && { q }), ...(status && { status }), ...(category && { category }) })}`), [q, status, category]);
  return (
    <main className="page"><h1 className="plain">Enquiries</h1>
      <div className="row"><input className="input" style={{ flex: 1, minWidth: 220 }} placeholder="Search reference, client, business…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        <select className="select" style={{ width: 220 }} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"><option value="">All statuses</option>{STATUSES.filter((s) => s !== 'draft').map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select>
        <select className="select" style={{ width: 200 }} value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category"><option value="">All types</option>{CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select></div>
      {d.loading ? <Spinner /> : (d.data ?? []).length === 0 ? <Empty>No matching enquiries.</Empty> : <Card><table className="tbl resp"><thead><tr><th>Ref</th><th>Client</th><th>Type</th><th>Complexity</th><th>Quote</th><th>Status</th><th>Updated</th></tr></thead><tbody>{d.data.map((e: any) => <tr className="click" key={e.id} onClick={() => nav(`/admin/enquiries/${e.id}`)}><td data-l="Ref" className="mono tiny">{e.ref}</td><td data-l="Client"><div>{e.name ?? '—'}</div><div className="tiny muted">{e.business ?? e.email}</div></td><td data-l="Type">{CATEGORIES.find((x) => x.value === e.category)?.label}</td><td data-l="Complexity">{e.complexity ? `${e.complexity}/5` : '—'}</td><td data-l="Quote">{e.quote_total_kobo ? naira(e.quote_total_kobo) : '—'}</td><td data-l="Status"><StatusPill s={e.status} /></td><td data-l="Updated" className="tiny muted">{fmtDate(e.updated_at)}</td></tr>)}</tbody></table></Card>}
    </main>
  );
}

function Projects() {
  const d = useLoad(() => api('/projects'), []); const nav = useNavigate();
  return (<main className="page"><h1 className="plain">Projects</h1>{d.loading ? <Spinner /> : (d.data ?? []).length === 0 ? <Empty>No projects yet. They appear when a deposit is verified.</Empty> : <Card><table className="tbl resp"><thead><tr><th>Ref</th><th>Project</th><th>Client</th><th>Status</th><th>Messages</th></tr></thead><tbody>{d.data.map((p: any) => <tr className="click" key={p.id} onClick={() => nav(`/admin/projects/${p.id}`)}><td data-l="Ref" className="mono tiny">{p.ref}</td><td data-l="Project">{p.name}</td><td data-l="Client">{p.client_name ?? p.email}</td><td data-l="Status"><StatusPill s={p.status === 'awaiting_commencement' ? 'deposit_paid' : p.status} /></td><td data-l="Messages">{p.unread ? <span className="sp sp--warn">{p.unread} unread</span> : '—'}</td></tr>)}</tbody></table></Card>}</main>);
}

function Catalogue() {
  const d = useLoad(() => api('/admin/catalogue'), []); const toast = useToast(); const [edits, setEdits] = useState<Record<string, any>>({}); const [rules, setRules] = useState<any>(null);
  if (d.loading) return <Spinner />; const r = rules ?? d.data.rules;
  const save = async (it: any) => { const e = { ...it, ...edits[it.code] }; try { await api(`/admin/catalogue/${encodeURIComponent(it.code)}`, { method: 'PUT', body: { label: e.label, kind: e.kind, unit: e.unit, effort_days: Number(e.effort_days), active: e.active, unit_price_kobo: Math.round(Number(e.price ?? e.unit_price_kobo / 100) * 100), description: e.description ?? undefined } }); toast('Saved'); setEdits((p) => { const n = { ...p }; delete n[it.code]; return n; }); d.reload(); } catch (x) { toast(errMsg(x), true); } };
  return (
    <main className="page"><h1 className="plain">Pricing</h1>
      <div className="banner"><b>Seed placeholders.</b> Every price here was pre-filled as a starting point and is <b>not your real rates</b>. Review and set your own before issuing any quotation. All quotations are computed from these values on the server.</div>
      <Card><h3>Rules</h3><div className="grid grid--3"><div className="field"><label>Deposit % (locked)</label><input className="input" type="number" value={70} readOnly disabled title="The standard commencement deposit is locked at 70%." /></div><div className="field"><label>Pages included in base</label><input className="input" type="number" value={r.included_pages} onChange={(e) => setRules({ ...r, included_pages: Number(e.target.value) })} /></div><div className="field"><label>Hours per day</label><input className="input" type="number" value={r.hours_per_day} onChange={(e) => setRules({ ...r, hours_per_day: Number(e.target.value) })} /></div></div>
        <div className="grid grid--2"><div className="stack"><span className="label">Complexity adjustment % (level → % of subtotal)</span><div className="row">{[1, 2, 3, 4, 5].map((n) => <div className="field" key={n} style={{ width: 70 }}><label>L{n}</label><input className="input input--sm" type="number" value={r.complexity_adjustment_pct[n]} onChange={(e) => setRules({ ...r, complexity_adjustment_pct: { ...r.complexity_adjustment_pct, [n]: Number(e.target.value) } })} /></div>)}</div></div>
          <div className="stack"><span className="label">Effort multiplier (level → ×)</span><div className="row">{[1, 2, 3, 4, 5].map((n) => <div className="field" key={n} style={{ width: 70 }}><label>L{n}</label><input className="input input--sm" type="number" step="0.05" value={r.effort_multiplier[n]} onChange={(e) => setRules({ ...r, effort_multiplier: { ...r.effort_multiplier, [n]: Number(e.target.value) } })} /></div>)}</div></div></div>
        {rules && <GlassButton variant="primary" size="sm" onClick={async () => { try { await api('/admin/pricing-rules', { method: 'PUT', body: rules }); toast('Rules saved'); setRules(null); d.reload(); } catch (x) { toast(errMsg(x), true); } }}>Save rules</GlassButton>}</Card>
      <Card><div className="row row--between"><h3>Service catalogue</h3><GlassButton size="sm" onClick={() => { const code = prompt('New item code, e.g. feat.my_feature or svc.audit'); if (code) api(`/admin/catalogue/${encodeURIComponent(code)}`, { method: 'PUT', body: { label: 'New item', kind: 'service', unit_price_kobo: 0, unit: 'each', effort_days: 0, active: false } }).then(d.reload).catch((x) => toast(errMsg(x), true)); }}>＋ Add item</GlassButton></div>
        <table className="tbl resp"><thead><tr><th>Code</th><th>Label</th><th>Price ₦</th><th>Effort (d)</th><th>Active</th><th /></tr></thead><tbody>{d.data.items.map((it: any) => { const e = edits[it.code] ?? {}; const set = (k: string, v: any) => setEdits({ ...edits, [it.code]: { ...e, [k]: v } }); return (<tr key={it.code}><td data-l="Code" className="mono tiny">{it.code}<div className="muted">{it.kind}</div></td><td data-l="Label"><input className="input input--sm" value={e.label ?? it.label} onChange={(x) => set('label', x.target.value)} /></td><td data-l="Price ₦"><input className="input input--sm" style={{ width: 130 }} type="number" min="0" value={e.price ?? it.unit_price_kobo / 100} onChange={(x) => set('price', x.target.value)} /></td><td data-l="Effort"><input className="input input--sm" style={{ width: 80 }} type="number" min="0" step="0.5" value={e.effort_days ?? it.effort_days} onChange={(x) => set('effort_days', x.target.value)} /></td><td data-l="Active"><input type="checkbox" checked={e.active ?? it.active} onChange={(x) => set('active', x.target.checked)} aria-label="Active" /></td><td>{edits[it.code] && <GlassButton size="sm" variant="primary" onClick={() => save(it)}>Save</GlassButton>}</td></tr>); })}</tbody></table></Card>
    </main>
  );
}

function Agreements() {
  const d = useLoad(() => api('/admin/agreements'), []); const toast = useToast(); const [status, setStatus] = useState('not_reviewed'); const [draft, setDraft] = useState<any[] | null>(null);
  if (d.loading) return <Spinner />; const active = d.data.find((t: any) => t.active); const clauses = draft ?? active.clauses;
  return (<main className="page"><h1 className="plain">Agreement template</h1>
    {active.legal_review_status !== 'approved' && <div className="banner"><b>Not legally reviewed.</b> This is a plain-language starting draft. Clauses marked <span className="mono">[COUNSEL TO CONFIRM]</span> need a qualified Nigerian commercial lawyer. Replace the text below with the reviewed version, set the status to “approved”, and save as a new version.</div>}
    <Card><div className="row row--between"><h3>{active.title}</h3><span className="sp">v{active.version} · {active.legal_review_status.replace('_', ' ')}</span></div><p className="small muted">Placeholders such as <span className="mono">{'{{client_name}} {{total}} {{deposit}} {{scope}}'}</span> are filled from each quotation. Saving creates a new version; accepted agreements keep the version they were signed under.</p>
      {clauses.map((c: any, i: number) => <div className="field" key={c.key}><label>{c.title}</label><textarea className="textarea" rows={4} value={c.body} onChange={(e) => setDraft(clauses.map((x: any, j: number) => (j === i ? { ...x, body: e.target.value } : x)))} /></div>)}
      <div className="row"><select className="select" style={{ width: 220 }} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Review status"><option value="not_reviewed">Not reviewed</option><option value="in_review">In legal review</option><option value="approved">Approved by counsel</option></select>
        <GlassButton variant="primary" disabled={!draft && status === active.legal_review_status} onClick={async () => { try { await api('/admin/agreements', { body: { title: active.title, legal_review_status: status, clauses } }); toast('New version saved'); setDraft(null); d.reload(); } catch (e) { toast(errMsg(e), true); } }}>Save as new version</GlassButton></div></Card>
    <Card><h3>Version history</h3>{d.data.map((t: any) => <div key={t.id} className="row small"><span className="sp">v{t.version}</span><span>{t.legal_review_status.replace('_', ' ')}</span><span className="muted">{fmtDate(t.created_at)}{t.active ? ' · active' : ''}</span></div>)}</Card></main>);
}

function Analytics() {
  const d = useLoad(() => api('/admin/analytics'), []); if (d.loading) return <Spinner />; const a = d.data; const pct = (n: number | null) => (n == null ? '—' : `${Math.round(n * 100)}%`);
  const maxC = Math.max(1, ...a.categories.map((c: any) => c.n)); const maxB = Math.max(1, ...a.budgets.map((c: any) => c.n));
  return (<main className="page"><h1 className="plain">Business intelligence</h1><p className="muted small">Computed from real records only. With few projects, treat percentages as indicative.</p>
    <div className="grid grid--4 grid--stat"><Stat l="Enquiries" n={a.submitted} /><Stat l="Conversion" n={pct(a.conversion_rate)} /><Stat l="Quote acceptance" n={pct(a.acceptance_rate)} /><Stat l="Avg project value" n={naira(a.avg_project_value_kobo)} /></div>
    <div className="grid grid--2"><Stat l="Revenue" n={naira(a.revenue_kobo)} /><Stat l="Outstanding" n={naira(a.outstanding_kobo)} /></div>
    <div className="grid grid--2"><Card><h3>Popular categories</h3><div className="bars">{a.categories.length === 0 && <span className="muted small">No data yet.</span>}{a.categories.map((c: any) => <div className="bar" key={c.category}><span>{CATEGORIES.find((x) => x.value === c.category)?.label}</span><div className="bar__t"><i style={{ width: `${(c.n / maxC) * 100}%` }} /></div><b>{c.n}</b></div>)}</div></Card>
      <Card><h3>Budget distribution</h3><div className="bars">{a.budgets.length === 0 && <span className="muted small">No data yet.</span>}{a.budgets.map((c: any) => <div className="bar" key={c.band}><span>{c.band}</span><div className="bar__t"><i style={{ width: `${(c.n / maxB) * 100}%` }} /></div><b>{c.n}</b></div>)}</div></Card></div>
    <Card><h3>Estimated vs actual effort</h3>{a.effort.length === 0 ? <p className="muted small">Record actual effort on completed projects to calibrate future estimates.</p> : <table className="tbl resp"><thead><tr><th>Project</th><th>Estimated</th><th>Actual</th><th>Variance</th></tr></thead><tbody>{a.effort.map((e: any) => <tr key={e.ref}><td data-l="Project">{e.name}</td><td data-l="Estimated">{e.estimated_effort_days}d</td><td data-l="Actual">{e.actual_effort_days}d</td><td data-l="Variance">{e.estimated_effort_days ? `${Math.round(((e.actual_effort_days - e.estimated_effort_days) / e.estimated_effort_days) * 100)}%` : '—'}</td></tr>)}</tbody></table>}</Card>
    <Card><h3>Common scope changes</h3>{a.common_scope_changes.length === 0 ? <p className="muted small">None yet.</p> : <ul className="clean">{a.common_scope_changes.map((c: any) => <li key={c.feature}>{c.feature} — {c.n}×</li>)}</ul>}</Card></main>);
}

function Outbox() {
  const d = useLoad(() => api('/admin/outbox'), []); const toast = useToast(); if (d.loading) return <Spinner />;
  const label: Record<string, string> = { sent: 'delivered', queued: 'queued — not yet delivered', sending: 'sending…', failed: 'failed' };
  const retry = async (m: any) => {
    // An "ambiguous" failure means the provider may already have delivered it: retrying could send the client a duplicate, so ask first.
    if (m.ambiguous && !confirm('The email provider did not answer clearly, so this email may already have been delivered. Retrying could send a duplicate. Retry anyway?')) return;
    try { await api(`/admin/outbox/${m.id}/retry`, { body: { acknowledge_duplicate_risk: !!m.ambiguous } }); toast('Queued for another attempt'); d.reload(); } catch (e) { toast(errMsg(e)); }
  };
  return (<main className="page"><h1 className="plain">Outbox</h1><p className="muted small">Every email the platform sends. “Delivered” means the mail provider accepted it; queued mail is sent in the background and retried automatically. Sign-in emails are listed without their content.</p>{d.data.map((m: any) => <Card key={m.id}><div className="row row--between"><strong className="small">{m.subject}</strong><span className={`sp ${m.status === 'sent' ? 'sp--good' : 'sp--warn'}`}>{label[m.status] ?? m.status}</span></div><span className="tiny muted">to {m.to_email} · {fmtDateTime(m.created_at)}{m.attempts ? ` · ${m.attempts} attempt${m.attempts === 1 ? '' : 's'}` : ''}{m.last_error ? ` · ${m.last_error}` : ''}</span>{m.body ? <p className="pre">{m.body}</p> : null}{m.status === 'failed' && m.kind !== 'auth' && <GlassButton size="sm" onClick={() => retry(m)}>Retry</GlassButton>}</Card>)}{d.data.length === 0 && <Empty>No emails yet.</Empty>}</main>);
}

export default function AdminApp() {
  const { user, loading, logout } = useAuth(); const loc = useLocation(); const nav = useNavigate();
  if (loading) return <Spinner />;
  if (!user) return <Navigate to={`/auth?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (user.role !== 'admin') return <Navigate to="/app" replace />;
  return (
    <ToastProvider><div className="app adm">
      <aside className="adm__side" aria-label="Admin"><Link to="/" className="topbar__brand"><i />Creston</Link>
        <NavLink end to="/admin">◎ Dashboard</NavLink><NavLink to="/admin/enquiries">✉ Enquiries</NavLink><NavLink to="/admin/projects">▣ Projects</NavLink><NavLink to="/admin/members">◐ Members</NavLink><NavLink to="/admin/catalogue">₦ Pricing</NavLink><NavLink to="/admin/agreements">§ Agreement</NavLink><NavLink to="/admin/analytics">∿ Insights</NavLink><NavLink to="/admin/outbox">✎ Outbox</NavLink>
        <div className="spacer" style={{ flex: 1 }} /><button className="btn btn--sm" onClick={async () => { await logout(); nav('/'); }}>Sign out</button></aside>
      <div className="adm__main"><Suspense fallback={<Spinner />}><Routes>
        <Route index element={<Dashboard />} /><Route path="enquiries" element={<Enquiries />} /><Route path="enquiries/:id" element={<Workspace />} /><Route path="projects" element={<Projects />} /><Route path="projects/:id" element={<Portal />} />
        <Route path="catalogue" element={<Catalogue />} /><Route path="agreements" element={<Agreements />} /><Route path="analytics" element={<Analytics />} /><Route path="outbox" element={<Outbox />} /><Route path="members" element={<Members />} />
      </Routes></Suspense></div></div></ToastProvider>
  );
}
