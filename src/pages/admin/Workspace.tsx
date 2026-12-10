import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CATEGORIES, QUESTIONS, visibleQuestions } from '../../../shared/questionnaire';
import { DIMENSIONS } from '../../../shared/analysis';
import { STATUS_LABEL, Status, TRANSITIONS } from '../../../shared/workflow';
import { GlassButton } from '../../components/Glass';
import { Card, Dots5, Empty, Spinner, StatusPill, Tabs, errMsg, useLoad, useToast } from '../../components/ui';
import { api, bytes, fmtDate, fmtDateTime, naira } from '../../lib/api';
import { summarize } from '../client/Wizard';

type Tab = 'overview' | 'analysis' | 'clarify' | 'pricing' | 'quote' | 'money' | 'activity';
const ADMIN_TARGETS: Status[] = ['under_review', 'quotation_in_preparation', 'cancelled', 'in_progress', 'awaiting_client_feedback', 'completed'];
const ACTION_LABEL: Partial<Record<Status, string>> = { under_review: 'Start review', quotation_in_preparation: 'Prepare quotation', in_progress: 'Commence project', awaiting_client_feedback: 'Await client feedback', completed: 'Mark completed', cancelled: 'Reject / cancel' };
const SEV: Record<string, string> = { high: 'sp--bad', medium: 'sp--warn', low: 'sp--mute' };
const kobo = (n: number) => Math.round(n * 100);

function QuoteEditor({ q, enquiryId, reload }: { q: any; enquiryId: string; reload: () => void }) {
  const toast = useToast();
  const [f, setF] = useState(() => ({ title: q.title, description: q.description, scope: (q.scope ?? []).join('\n'), deliverables: (q.deliverables ?? []).join('\n'), weeks: q.timeline_weeks, discount: q.discount_kobo / 100, depositPct: q.deposit_pct, notes: q.notes ?? '', client_notes: q.client_notes ?? '', milestones: JSON.stringify(q.milestones ?? [], null, 1) }));
  const [lines, setLines] = useState<any[]>(() => q.lines.map((l: any) => ({ code: l.code, kind: l.kind, label: l.label, qty: l.qty, price: l.unit_price_kobo / 100, effort: l.effort_days, origin: l.origin })));
  const [ack, setAck] = useState(false); const [busy, setBusy] = useState('');
  const sub = lines.reduce((a, l) => a + Math.round(l.qty * kobo(l.price)), 0); const disc = Math.min(kobo(f.discount), sub); const total = sub - disc; const dep = Math.floor((total * f.depositPct) / 100);
  const [agr, setAgr] = useState<any>(null); useEffect(() => { api('/admin/agreements').then((a) => setAgr(a.find((t: any) => t.active))); }, []);
  const save = async () => {
    let milestones; try { milestones = JSON.parse(f.milestones); } catch { toast('Milestones JSON is invalid', true); return false; }
    try { await api(`/admin/quotations/${q.id}`, { method: 'PUT', body: { title: f.title, description: f.description, scope: f.scope.split('\n').map((s: string) => s.trim()).filter(Boolean), deliverables: f.deliverables.split('\n').map((s: string) => s.trim()).filter(Boolean), timeline_weeks: Number(f.weeks), discount_kobo: disc, notes: f.notes, client_notes: f.client_notes, milestones,
      lines: lines.map((l) => ({ code: l.code, kind: l.kind, label: l.label, qty: Number(l.qty), unit_price_kobo: kobo(l.price), effort_days: Number(l.effort) || 0, origin: l.origin })) } }); toast('Saved'); return true; } catch (e) { toast(errMsg(e), true); return false; }
  };
  const run = async (k: string, fn: () => Promise<void>) => { setBusy(k); try { await fn(); reload(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(''); } };
  const unreviewed = agr && agr.legal_review_status !== 'approved';
  return (
    <Card>
      <div className="row row--between"><h3>Draft quotation v{q.version}{q.kind === 'change' ? ' (change)' : ''}</h3><StatusPill s={q.status === 'draft' ? 'pending' : q.status} /></div>
      {q.notes?.includes('UNPRICED') && <div className="banner small">{q.notes.split('\n')[0]} — add custom lines with your own prices. Nothing is priced automatically.</div>}
      <div className="field"><label>Title</label><input className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
      <div className="field"><label>Project description</label><textarea className="textarea" rows={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
      <div className="grid grid--2"><div className="field"><label>Scope (one per line)</label><textarea className="textarea" rows={7} value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })} /></div><div className="field"><label>Deliverables (one per line)</label><textarea className="textarea" rows={7} value={f.deliverables} onChange={(e) => setF({ ...f, deliverables: e.target.value })} /></div></div>
      <h3>Line items</h3>
      <div className="stack">{lines.map((l, i) => (<div key={i} className="card--flat stack" style={{ gap: 8 }}><input className="input input--sm" value={l.label} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} aria-label="Label" />
        <div className="row"><div className="field" style={{ width: 90 }}><label>Qty</label><input className="input input--sm" type="number" min="0" step="any" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value as any } : x)))} /></div><div className="field" style={{ width: 160 }}><label>Unit price ₦</label><input className="input input--sm" type="number" min="0" step="any" value={l.price} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, price: e.target.value as any } : x)))} /></div><div className="field" style={{ width: 110 }}><label>Effort (days)</label><input className="input input--sm" type="number" min="0" step="0.5" value={l.effort} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, effort: e.target.value as any } : x)))} /></div><span className="muted small" style={{ marginLeft: 'auto' }}>{l.origin}</span><strong>{naira(Math.round(l.qty * kobo(l.price)))}</strong><button className="link tiny" onClick={() => setLines(lines.filter((_, j) => j !== i))}>remove</button></div></div>))}
        <button className="btn btn--sm" style={{ alignSelf: 'flex-start' }} onClick={() => setLines([...lines, { code: null, kind: 'service', label: 'Custom item', qty: 1, price: 0, effort: 0, origin: 'custom' }])}>＋ Custom line</button></div>
      <div className="grid grid--3"><div className="field"><label>Discount ₦</label><input className="input" type="number" min="0" value={f.discount} onChange={(e) => setF({ ...f, discount: e.target.value as any })} /></div><div className="field"><label>Deposit % (locked)</label><input className="input" type="number" value={f.depositPct} readOnly disabled title="The standard deposit is locked at 70%. Exceptions need an authorised, audited override." /></div><div className="field"><label>Timeline (weeks)</label><input className="input" type="number" min="1" value={f.weeks} onChange={(e) => setF({ ...f, weeks: e.target.value as any })} /></div></div>
      <div className="card--flat"><div className="row row--between"><span>Subtotal</span><span>{naira(sub)}</span></div><div className="row row--between"><span>Discount</span><span>−{naira(disc)}</span></div><div className="row row--between"><strong>Total</strong><strong>{naira(total)}</strong></div><div className="row row--between small muted"><span>Deposit {f.depositPct}%</span><span>{naira(dep)}</span></div><div className="row row--between small muted"><span>Balance</span><span>{naira(total - dep)}</span></div></div>
      <details className="fold"><summary>Milestones (JSON)</summary><textarea className="textarea mono" rows={8} value={f.milestones} onChange={(e) => setF({ ...f, milestones: e.target.value })} /></details>
      <div className="field"><label>Note shown to the client (optional — the client will read this)</label><textarea className="textarea" rows={2} value={f.client_notes} onChange={(e) => setF({ ...f, client_notes: e.target.value })} /></div>
      <div className="field"><label>Internal notes (never shown to the client)</label><textarea className="textarea" rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></div>
      {unreviewed && <div className="banner small"><b>Agreement not legally reviewed.</b> The active template (v{agr.version}) is a draft. Have a qualified Nigerian commercial lawyer review it, then mark it “approved” under Agreements. To issue anyway you must acknowledge the risk.<label className="check" style={{ marginTop: 10 }}><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /><span>I understand this agreement has not been legally reviewed.</span></label></div>}
      <div className="row"><GlassButton disabled={!!busy} onClick={() => run('save', async () => void (await save()))}>Save draft</GlassButton>
        {q.status === 'draft' && <GlassButton disabled={!!busy} onClick={() => run('approve', async () => { if (await save()) await api(`/admin/quotations/${q.id}/approve`, { method: 'POST' }); })}>Save & approve</GlassButton>}
        {q.status === 'approved' && <GlassButton variant="primary" disabled={!!busy || (unreviewed && !ack)} onClick={() => run('issue', async () => { await api(`/admin/quotations/${q.id}/issue`, { body: { ack_unreviewed: ack } }); toast('Issued to client'); })}>Issue to client</GlassButton>}</div>
      <p className="tiny muted">Approving freezes the quotation. Issuing snapshots the agreement. After that, changes require a new version.</p>
      <span hidden>{enquiryId}</span>
    </Card>
  );
}

export default function Workspace() {
  const { id } = useParams(); const nav = useNavigate(); const toast = useToast();
  const d = useLoad(() => api(`/admin/enquiries/${id}`), [id]); const [tab, setTab] = useState<Tab>('overview'); const [newQ, setNewQ] = useState(''); const [ov, setOv] = useState<Record<string, number>>({}); const [busy, setBusy] = useState('');
  useEffect(() => { const t = setInterval(d.reload, 25000); return () => clearInterval(t); }, [d.reload]);
  const w = d.data; const vis = useMemo(() => (w ? visibleQuestions(w.enquiry.category, w.answers) : []), [w]);
  if (d.loading) return <Spinner />; if (d.error || !w) return <main className="page"><Empty>{d.error ?? 'Not found'}</Empty></main>;
  const { enquiry: e, assessment: a } = w; const status = e.status as Status;
  const act = async (k: string, fn: () => Promise<any>, ok?: string) => { setBusy(k); try { await fn(); if (ok) toast(ok); await d.reload(); } catch (x) { toast(errMsg(x), true); } finally { setBusy(''); } };
  const setStatus = (to: Status) => { let reason: string | undefined; if (to === 'cancelled') { reason = prompt('Reason for rejecting / cancelling (shown to the client):') ?? undefined; if (!reason) return; } act('st', () => api(`/admin/enquiries/${id}/status`, { body: { to, reason } }), `Moved to ${STATUS_LABEL[to]}`); };
  const nextTargets = TRANSITIONS[status].filter((t) => ADMIN_TARGETS.includes(t));
  const tabs: [Tab, string][] = [['overview', 'Client & answers'], ['analysis', 'Analysis'], ['clarify', `Clarifications${w.clarifications.filter((c: any) => c.status === 'draft').length ? ` (${w.clarifications.filter((c: any) => c.status === 'draft').length})` : ''}`], ['pricing', 'Pricing'], ['quote', 'Quotation'], ['money', 'Payments & project'], ['activity', 'Activity']];
  const group = (s: string) => (a?.requirements ?? []).filter((r: any) => r.status === s);
  const draftQuote = w.quotations.find((q: any) => ['draft', 'approved'].includes(q.status));

  return (
    <main className="page">
      <Link to="/admin/enquiries" className="link small">← All enquiries</Link>
      <div className="pagehead"><div className="row"><span className="mono tiny muted">{e.ref}</span><StatusPill s={e.status} /><span className="sp">{CATEGORIES.find((c) => c.value === e.category)?.label}</span></div><h1 className="plain">{e.title || e.name || e.email}</h1><p className="muted small">{e.name} · {e.business ?? 'no business'} · {e.email}{e.phone ? ` · ${e.phone}` : ''}</p></div>
      <Card><div className="row">{nextTargets.map((t) => <GlassButton key={t} size="sm" variant={t === 'cancelled' ? undefined : 'primary'} className={t === 'cancelled' ? 'btn--danger' : ''} disabled={!!busy || (t === 'in_progress' && !w.can_commence && status !== 'awaiting_client_feedback')} onClick={() => setStatus(t)}>{ACTION_LABEL[t]}</GlassButton>)}
        {status === 'awaiting_payment' && <span className="small muted">Waiting for the client to pay the deposit — verified payments move this forward automatically.</span>}{status === 'deposit_paid' && !w.can_commence && <span className="small err">Cannot commence: agreement + verified deposit required.</span>}{nextTargets.length === 0 && !['awaiting_payment'].includes(status) && <span className="small muted">No manual actions at this stage.</span>}</div></Card>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />

      {tab === 'overview' && (<div className="stack stack--lg">
        <Card><h3>Client</h3><dl className="kv"><dt>Name</dt><dd>{e.name ?? '—'}</dd><dt>Business</dt><dd>{e.business ?? '—'}</dd><dt>Email</dt><dd>{e.email}</dd><dt>Phone</dt><dd>{e.phone ?? '—'}</dd><dt>Registered</dt><dd>{fmtDate(e.registered_at)}</dd><dt>Submitted</dt><dd>{fmtDateTime(e.submitted_at)}</dd></dl></Card>
        <Card><h3>Original answers</h3><dl className="kv">{vis.map((q) => <Fragment key={q.id}><dt>{q.prompt}</dt><dd>{summarize(q, w.answers[q.id])}</dd></Fragment>)}</dl>{e.custom_requirements && <><hr className="hr" /><p className="label">Custom requirements (client’s words)</p><p className="pre">{e.custom_requirements}</p></>}</Card>
        <Card><h3>Uploaded assets ({w.assets.length})</h3>{w.assets.length === 0 ? <p className="muted small">None.</p> : w.assets.map((x: any) => <div className="file" key={x.id}><div><div className="small">{x.original_name}</div><div className="tiny muted">{x.category.replace('_', ' ')} · {bytes(x.size)} · {x.scan_status === 'clean' ? 'scanned clean' : 'NOT malware-scanned'}{x.description ? ` · ${x.description}` : ''}</div></div><a className="btn btn--sm" href={`/api/assets/${x.id}/download`}>Download</a></div>)}</Card></div>)}

      {tab === 'analysis' && (<div className="stack stack--lg">
        <Card><div className="row row--between"><div className="row"><h3>Assessment</h3>{a && <><span className="sp">v{a.version}</span><span className={`sp ${a.source === 'ai' ? 'sp--good' : ''}`}>{a.source === 'ai' ? 'AI-assisted' : a.source === 'admin' ? 'Admin-edited' : 'Rules-based'}</span></>}</div>
          <div className="row"><GlassButton size="sm" disabled={!!busy} onClick={() => act('as', () => api(`/admin/enquiries/${id}/assess`, { body: {} }), 'Assessment re-run')}>{busy === 'as' ? 'Running…' : `Re-run${w.ai_configured ? ' (AI)' : ''}`}</GlassButton></div></div>
          {w.ai_status?.state !== 'ready' && <div className="banner banner--info small">{w.ai_status?.message ?? 'AI analysis is not available, so the deterministic rules engine produced this assessment.'}</div>}
          {!a ? <p className="muted">No assessment yet — it runs automatically on submission.</p> : <>
            {a.notes && <p className="small muted">{a.notes}</p>}<p>{a.summary}</p>
            <div className="row"><span className="label">Overall complexity</span><Dots5 n={a.overall_complexity} /><b>{a.overall_complexity}/5</b><span className="small muted">— not the same as price</span></div></>}</Card>
        {a && <>
          <Card><h3>Requirements</h3><p className="small muted">Confirmed = the client said so. Inferred = technically implied by a rule — never auto-priced. Missing = unanswered or unsure.</p>
            <div className="grid grid--2">{(['confirmed', 'inferred', 'missing', 'not_required'] as const).map((s) => (<div key={s} className="stack"><span className={`sp sp--${s}`} style={{ alignSelf: 'flex-start' }}>{s.replace('_', ' ')} ({group(s).length})</span><ul className="clean">{group(s).map((r: any) => <li key={r.key}>{r.label}{r.detail ? <span className="tiny"> — {r.detail}</span> : null}</li>)}{group(s).length === 0 && <li>—</li>}</ul></div>))}</div></Card>
          <Card><h3>Complexity (1–5)</h3>
            <div className="stack">{DIMENSIONS.map((dim) => { const s = a.complexity.find((c: any) => c.dimension === dim); if (!s) return null; return (<div key={dim} className="card--flat stack" style={{ gap: 6 }}><div className="row row--between"><strong style={{ textTransform: 'capitalize' }}>{dim}</strong><div className="row"><Dots5 n={ov[dim] ?? s.score} /><select className="select input--sm" style={{ width: 72 }} value={ov[dim] ?? s.score} onChange={(x) => setOv({ ...ov, [dim]: Number(x.target.value) })} aria-label={`${dim} score`}>{[1, 2, 3, 4, 5].map((n) => <option key={n}>{n}</option>)}</select></div></div><p className="small muted">{s.reasoning}{s.rules_score !== s.score ? ` (rules: ${s.rules_score})` : ''}</p></div>); })}</div>
            {Object.keys(ov).length > 0 && <GlassButton variant="primary" size="sm" disabled={!!busy} onClick={() => act('ed', async () => { await api(`/admin/enquiries/${id}/assessment/edit`, { body: { complexity: ov } }); setOv({}); }, 'Saved as a new assessment version')}>Save override as new version</GlassButton>}</Card>
          <Card><h3>Risks & conflicts</h3>{a.risks.length === 0 ? <p className="muted small">None detected.</p> : a.risks.map((r: any, i: number) => <div key={i} className="card--flat stack" style={{ gap: 4 }}><div className="row"><span className={`sp ${SEV[r.severity]}`}>{r.severity}</span><strong className="small">{r.title}</strong><span className="tiny muted">{r.kind}</span></div><p className="small muted">{r.detail}</p><p className="small">→ {r.recommendation}</p></div>)}</Card>
          <Card><h3>Opportunities <span className="muted small">— optional ideas, never part of scope</span></h3><ul className="clean">{a.recommendations.map((r: any) => <li key={r.title}><b style={{ color: 'var(--text)' }}>{r.title}</b> — {r.rationale}</li>)}</ul></Card>
          <Card><h3>Recommended architecture</h3><dl className="kv">{Object.entries(a.architecture ?? {}).filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt style={{ textTransform: 'capitalize' }}>{k}</dt><dd>{String(v)}</dd></Fragment>)}</dl></Card>
          <Card><h3>Technical brief</h3><p className="small muted">Internal developer-facing brief — the foundation for execution.</p>
            <p>{a.technical_brief.overview}</p>{Object.entries(a.technical_brief).filter(([k, v]) => k !== 'overview' && Array.isArray(v) && (v as any[]).length).map(([k, v]) => <details className="fold" key={k}><summary style={{ textTransform: 'capitalize' }}>{k.replace(/_/g, ' ')} ({(v as any[]).length})</summary><ul className="clean">{(v as string[]).map((x) => <li key={x}>{x}</li>)}</ul></details>)}
            <button className="btn btn--sm" style={{ alignSelf: 'flex-start' }} onClick={() => { const b = a.technical_brief; const txt = `# Technical brief — ${e.ref}\n\n${b.overview}\n\n` + Object.entries(b).filter(([k, v]) => k !== 'overview' && Array.isArray(v)).map(([k, v]) => `## ${k.replace(/_/g, ' ')}\n${(v as string[]).map((x) => `- ${x}`).join('\n')}`).join('\n\n'); navigator.clipboard?.writeText(txt); toast('Brief copied as Markdown'); }}>Copy as Markdown</button></Card>
          <Card><h3>Assessment history</h3><p className="small muted">Every run is preserved.</p>{w.assessment_history.map((h: any) => <div key={h.id} className="row small"><span className="sp">v{h.version}</span><span>{h.source}</span><span className="muted">complexity {h.overall_complexity}/5 · {fmtDateTime(h.created_at)}</span></div>)}</Card></>}
      </div>)}

      {tab === 'clarify' && (<div className="stack stack--lg">
        <Card><h3>Clarification questions</h3><p className="small muted">Drafts are suggested from missing information. Nothing reaches the client until you approve and send.</p>
          {w.clarifications.length === 0 && <p className="muted small">None suggested.</p>}
          {w.clarifications.map((c: any) => <ClarRow key={c.id} c={c} reload={d.reload} />)}
          <div className="row"><input className="input input--sm" style={{ flex: 1, minWidth: 220 }} placeholder="Add your own question…" value={newQ} onChange={(x) => setNewQ(x.target.value)} /><GlassButton size="sm" disabled={newQ.trim().length < 5} onClick={() => act('nq', async () => { await api(`/admin/enquiries/${id}/clarifications`, { body: { question: newQ } }); setNewQ(''); })}>Add (approved)</GlassButton></div>
          <GlassButton variant="primary" disabled={!w.clarifications.some((c: any) => c.status === 'approved') || !!busy} onClick={() => act('send', () => api(`/admin/enquiries/${id}/clarifications/send`, { method: 'POST' }), 'Sent to client')}>Send approved questions to client</GlassButton></Card></div>)}

      {tab === 'pricing' && (<div className="stack stack--lg">
        <Card><h3>Pricing preview</h3><p className="small muted">Computed by the validated pricing engine from <b>confirmed</b> requirements and your catalogue. AI never sets prices. Effort is estimated separately from price.</p>
          {!w.preview ? <p className="muted">Needs an assessment.</p> : <>
            <table className="tbl resp"><thead><tr><th>Item</th><th className="right">Qty</th><th className="right">Price</th><th className="right">Effort</th></tr></thead><tbody>{w.preview.lines.map((l: any, i: number) => <tr key={i}><td data-l="Item">{l.label}</td><td data-l="Qty" className="right">{l.qty}</td><td data-l="Price" className="right">{naira(l.total_kobo)}</td><td data-l="Effort" className="right">{l.effort_days}d</td></tr>)}</tbody></table>
            <div className="grid grid--4 grid--stat"><div className="card--flat"><span className="label">Subtotal</span><b>{naira(w.preview.subtotal_kobo)}</b></div><div className="card--flat"><span className="label">Deposit {w.preview.deposit_pct}%</span><b>{naira(w.preview.deposit_kobo)}</b></div><div className="card--flat"><span className="label">Balance</span><b>{naira(w.preview.balance_kobo)}</b></div><div className="card--flat"><span className="label">Effort estimate</span><b>{w.preview.effort_days}d</b><span className="tiny muted">{w.preview.effort_hours}h</span></div></div>
            {w.preview.unpriced.length > 0 && <div className="banner small"><b>No catalogue price for:</b> {w.preview.unpriced.map((u: any) => u.label).join('; ')}. Add them as custom lines in the quotation.</div>}
            {w.preview.assumptions.length > 0 && <><p className="label">Assumptions (not priced)</p><ul className="clean">{w.preview.assumptions.map((x: string) => <li key={x}>{x}</li>)}</ul></>}
            <div className="row"><GlassButton variant="primary" disabled={!!busy} onClick={() => act('dq', async () => { await api(`/admin/enquiries/${id}/quotations`, { body: {} }); setTab('quote'); }, 'Draft quotation created')}>Create draft quotation</GlassButton><Link className="link small" to="/admin/catalogue">Edit catalogue prices →</Link></div></>}</Card></div>)}

      {tab === 'quote' && (<div className="stack stack--lg">
        {w.quotations.length === 0 && <Empty>No quotation yet. Create one from the Pricing tab.</Empty>}
        {draftQuote && <QuoteEditor key={draftQuote.id + draftQuote.status} q={draftQuote} enquiryId={w.enquiry.id} reload={d.reload} />}
        {w.quotations.filter((q: any) => !['draft', 'approved'].includes(q.status)).map((q: any) => (<Card key={q.id}><div className="row row--between"><h3>Quotation v{q.version}{q.kind === 'change' ? ' · change' : ''}</h3><StatusPill s={q.status} /></div>
          <div className="row"><b>{naira(q.total_kobo)}</b><span className="muted small">deposit {naira(q.deposit_kobo)} · balance {naira(q.balance_kobo)} · {q.effort_days}d effort</span></div>
          <details className="fold"><summary>Line items</summary><ul className="clean">{q.lines.map((l: any) => <li key={l.id}>{l.label} — {l.qty} × {naira(l.unit_price_kobo)} = {naira(l.total_kobo)}</li>)}</ul></details>
          {q.agreement && <p className="tiny muted">Agreement v{q.agreement.template_version} · hash {q.agreement.content_hash.slice(0, 16)}… · issued {fmtDateTime(q.issued_at)}</p>}
          {q.acceptance ? <div className="banner banner--info small">Accepted by <b>{q.acceptance.typed_name}</b> · {fmtDateTime(q.acceptance.accepted_at)} · IP {q.acceptance.ip ?? '—'}</div> : null}
          <GlassButton size="sm" onClick={() => act('nv', async () => { await api(`/admin/quotations/${q.id}/new-version`, { method: 'POST' }); }, 'New draft version created')}>Create new version from this</GlassButton></Card>))}</div>)}

      {tab === 'money' && (<div className="stack stack--lg">
        <Card><h3>Payments</h3>{w.payments.length === 0 ? <p className="muted small">None yet.</p> : <table className="tbl resp"><thead><tr><th>Type</th><th>Amount</th><th>Status</th><th>Provider</th><th>Paid</th><th>Receipt</th></tr></thead><tbody>{w.payments.map((p: any) => <tr key={p.id}><td data-l="Type">{p.kind}</td><td data-l="Amount">{naira(p.amount_kobo)}</td><td data-l="Status"><StatusPill s={p.status} /></td><td data-l="Provider">{p.provider}</td><td data-l="Paid">{fmtDate(p.paid_at)}</td><td data-l="Receipt" className="mono tiny">{p.receipt_no ?? '—'}</td></tr>)}</tbody></table>}</Card>
        <Card><h3>Project</h3>{w.project ? <div className="row"><span>{w.project.name} · <span className="mono tiny">{w.project.ref}</span></span><GlassButton size="sm" variant="primary" onClick={() => nav(`/admin/projects/${w.project.id}`)}>Open project space</GlassButton></div> : <p className="muted small">Created automatically when the deposit is verified.</p>}</Card></div>)}

      {tab === 'activity' && <Card><h3>Audit trail</h3><p className="small muted">Append-only. Entries cannot be edited or deleted.</p>{w.audit.map((l: any) => <div key={l.id} className="row small" style={{ gap: 10 }}><span className="mono tiny muted nowrap">{fmtDateTime(l.created_at)}</span><span className="sp">{l.actor_role}</span><span>{l.action}</span><span className="tiny muted">{Object.keys(l.meta ?? {}).length ? JSON.stringify(l.meta) : ''}</span></div>)}</Card>}
      <span hidden>{QUESTIONS.length}</span>
    </main>
  );
}

function ClarRow({ c, reload }: { c: any; reload: () => void }) {
  const toast = useToast(); const [q, setQ] = useState(c.question); const editable = ['draft', 'approved', 'dismissed'].includes(c.status);
  const patch = async (b: any) => { try { await api(`/admin/clarifications/${c.id}`, { method: 'PATCH', body: b }); reload(); } catch (e) { toast(errMsg(e), true); } };
  return (<div className="card--flat stack" style={{ gap: 8 }}><div className="row row--between"><span className={`sp ${c.status === 'answered' ? 'sp--good' : c.status === 'sent' ? 'sp--warn' : c.status === 'dismissed' ? 'sp--mute' : ''}`}>{c.status}</span><span className="tiny muted">{c.reason}</span></div>
    {editable ? <textarea className="textarea" rows={2} style={{ minHeight: 64 }} value={q} onChange={(x) => setQ(x.target.value)} /> : <p>{c.question}</p>}
    {editable && <div className="row">{q !== c.question && <GlassButton size="sm" onClick={() => patch({ question: q })}>Save wording</GlassButton>}<GlassButton size="sm" variant={c.status === 'approved' ? undefined : 'primary'} onClick={() => patch({ status: c.status === 'approved' ? 'draft' : 'approved', question: q })}>{c.status === 'approved' ? 'Unapprove' : 'Approve'}</GlassButton>{c.status !== 'dismissed' && <GlassButton size="sm" onClick={() => patch({ status: 'dismissed' })}>Dismiss</GlassButton>}</div>}
    {(c.responses ?? []).map((r: any, i: number) => <div key={i} className="banner banner--info small"><b>Client:</b> {r.answer}<br /><span className="tiny">{fmtDateTime(r.at)}</span></div>)}</div>);
}
