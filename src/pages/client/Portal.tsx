import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { STATUS_LABEL, Status } from '../../../shared/workflow';
import { GlassButton } from '../../components/Glass';
import { Card, Empty, Spinner, StatusPill, Tabs, errMsg, useLoad, useToast } from '../../components/ui';
import { api, bytes, fmtDate, fmtDateTime, naira } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { AssetUploader } from './AssetUploader';
import { AdminMembershipCard, TokenBalanceCard, TokenChoice } from './MembershipPanels';
import { getMyMembership, type MyMembership } from '../../lib/membershipService';

type Tab = 'overview' | 'milestones' | 'messages' | 'assets' | 'payments' | 'agreements' | 'revisions';
const MS: [string, string][] = [['pending', 'Pending'], ['in_progress', 'In progress'], ['review', 'In review'], ['completed', 'Completed']];

function Messages({ id }: { id: string }) {
  const { user } = useAuth(); const toast = useToast(); const m = useLoad(() => api(`/projects/${id}/messages`), [id]); const [body, setBody] = useState(''); const [busy, setBusy] = useState(false); const end = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null); const [att, setAtt] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => { const t = setInterval(m.reload, 8000); return () => clearInterval(t); }, [m.reload]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [m.data?.length]);
  const send = async () => { setBusy(true); try { await api(`/projects/${id}/messages`, { body: { body, attachment_id: att?.id } }); setBody(''); setAtt(null); await m.reload(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(false); } };
  const attach = async (f: File) => { const fd = new FormData(); fd.append('file', f); fd.append('kind', 'message'); try { const a = await api(`/projects/${id}/assets`, { form: fd }); setAtt({ id: a.id, name: a.original_name }); } catch (e) { toast(errMsg(e), true); } };
  return (
    <Card>
      <div className="msgs" aria-live="polite">{(m.data ?? []).length === 0 && <p className="muted small">No messages yet. Say hello 👋</p>}
        {(m.data ?? []).map((x: any) => (<div key={x.id} className={`msg ${x.sender_id === user?.id ? 'me' : ''}`}>{x.body}{x.attachment_id && <><br /><a className="link small" href={`/api/assets/${x.attachment_id}/download`}>📎 {x.attachment_name}</a></>}<small>{x.sender_role === 'admin' ? 'Creston' : x.sender_name || 'Client'} · {fmtDateTime(x.created_at)}</small></div>))}<div ref={end} /></div>
      {att && <div className="tiny muted">Attached: {att.name} <button className="link" onClick={() => setAtt(null)}>remove</button></div>}
      <div className="composer"><button className="iconbtn" aria-label="Attach file" onClick={() => fileRef.current?.click()}>📎</button><input ref={fileRef} type="file" hidden onChange={(e) => e.target.files?.[0] && attach(e.target.files[0])} />
        <textarea className="textarea" placeholder="Write a message…" value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && body.trim()) send(); }} aria-label="Message" />
        <GlassButton variant="primary" size="sm" disabled={!body.trim() || busy} onClick={send}>Send</GlassButton></div>
    </Card>
  );
}

export default function Portal() {
  const { id } = useParams(); const { user } = useAuth(); const admin = user?.role === 'admin'; const toast = useToast(); const nav = useNavigate();
  const d = useLoad(() => api(`/projects/${id}`), [id]); const [tab, setTab] = useState<Tab>('overview'); const [rv, setRv] = useState(''); const [busy, setBusy] = useState(false);
  const [effort, setEffort] = useState('');
  // The client's own membership (tier + change tokens). Admins see the client's membership card instead.
  const mem = useLoad<MyMembership | null>(() => (admin ? Promise.resolve(null) : getMyMembership().catch(() => null)), [admin]); const [useTok, setUseTok] = useState(false);
  if (d.loading) return <Spinner />; if (d.error || !d.data) return <main className="page"><Empty>{d.error ?? 'Not found'}</Empty></main>;
  const { project, enquiry, milestones, quotations, payments, assets, revisions, agreements, money, client } = d.data;
  const done = milestones.filter((m: any) => m.status === 'completed').length; const pct = milestones.length ? Math.round((done / milestones.length) * 100) : 0;
  const ms = async (mid: string, patch: any) => { try { await api(`/projects/milestones/${mid}`, { method: 'PATCH', body: patch }); d.reload(); } catch (e) { toast(errMsg(e), true); } };
  const setStatus = async (to: Status) => { try { await api(`/admin/enquiries/${project.enquiry_id}/status`, { body: { to } }); toast(`Marked ${STATUS_LABEL[to]}`); d.reload(); } catch (e) { toast(errMsg(e), true); } };
  const pay = async (q: any, kind: string) => { try { const r = await api(`/quotations/${q.id}/pay`, { body: { kind } }); window.location.href = r.authorization_url; } catch (e) { toast(errMsg(e), true); } };
  const origin = quotations.find((q: any) => q.kind === 'original');
  const balanceDue = origin && payments.some((p: any) => p.kind === 'deposit' && p.status === 'paid') && !payments.some((p: any) => p.kind === 'balance' && p.status === 'paid');
  const tabs: [Tab, string][] = [['overview', 'Overview'], ['milestones', 'Milestones'], ['messages', 'Messages'], ['assets', 'Assets'], ['payments', 'Payments'], ['agreements', 'Agreements'], ['revisions', 'Revisions']];

  return (
    <main className="page">
      {admin && <Link to={`/admin/enquiries/${project.enquiry_id}`} className="link small">← Enquiry workspace</Link>}
      <div className="pagehead"><div className="row"><span className="eyebrow">{project.ref}</span><StatusPill s={project.status === 'awaiting_commencement' ? 'deposit_paid' : project.status} /></div><h1 className="plain">{project.name}</h1>{admin && <p className="muted small">Client: {client?.name ?? client?.email} · {client?.email}</p>}</div>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />

      {tab === 'overview' && (<div className="stack stack--lg">
        <Card><h3>About this project</h3><p className="muted">{project.description}</p><div className="row"><div style={{ flex: 1, minWidth: 200 }}><div className="row row--between small"><span className="muted">Progress</span><span>{done}/{milestones.length} milestones</span></div><div className="wiz__bar" style={{ borderRadius: 3, marginTop: 6 }}><i style={{ width: `${pct}%` }} /></div></div></div>
          {project.status === 'awaiting_commencement' && <div className="banner banner--info small">Your deposit is verified. I’ll confirm the kick-off shortly — send over any assets in the meantime.</div>}</Card>
        <div className="grid grid--3"><Card><span className="label">Total</span><b style={{ fontSize: 24 }}>{naira(money.total_kobo)}</b></Card><Card><span className="label">Paid</span><b style={{ fontSize: 24 }} className="ok">{naira(money.paid_kobo)}</b></Card><Card><span className="label">Balance</span><b style={{ fontSize: 24 }}>{naira(money.balance_kobo)}</b>{!admin && balanceDue && <GlassButton size="sm" variant="primary" onClick={() => pay(origin, 'balance')}>Pay balance</GlassButton>}</Card></div>
        {!admin && mem.data && <TokenBalanceCard m={mem.data} onRequest={() => setTab('revisions')} />}
        {admin && <AdminMembershipCard userId={project.user_id} />}
        {quotations.filter((q: any) => q.kind === 'original').map((q: any) => <Card key={q.id}><h3>Agreed scope</h3><ul className="clean">{q.scope.map((s: string) => <li key={s}>{s}</li>)}</ul></Card>)}
        {admin && (<Card><h3>Studio controls</h3><div className="row">{project.status === 'awaiting_commencement' && <GlassButton size="sm" variant="primary" onClick={() => setStatus('in_progress')}>Commence project</GlassButton>}{project.status === 'in_progress' && <><GlassButton size="sm" onClick={() => setStatus('awaiting_client_feedback')}>Awaiting client feedback</GlassButton><GlassButton size="sm" variant="primary" onClick={() => setStatus('completed')}>Mark completed</GlassButton></>}{project.status === 'awaiting_client_feedback' && <GlassButton size="sm" onClick={() => setStatus('in_progress')}>Back in progress</GlassButton>}</div>
          <div className="row"><div className="field" style={{ width: 220 }}><label>Actual effort (days)</label><input className="input input--sm" type="number" step="0.5" value={effort} placeholder={project.actual_effort_days ?? 'e.g. 24'} onChange={(e) => setEffort(e.target.value)} /></div><GlassButton size="sm" disabled={!effort} onClick={async () => { await api(`/projects/${id}`, { method: 'PATCH', body: { actual_effort_days: Number(effort) } }); toast('Saved'); d.reload(); }}>Save</GlassButton><span className="small muted">Estimated: {project.estimated_effort_days ?? '—'} days</span></div></Card>)}
      </div>)}

      {tab === 'milestones' && (<div className="stack">{milestones.length === 0 && <Empty>No milestones yet.</Empty>}{milestones.map((m: any, i: number) => (
        <Card key={m.id}><div className="row row--between"><div className="row"><span className="mono tiny muted">0{i + 1}</span><h3>{m.title}</h3></div><StatusPill s={m.status === 'completed' ? 'completed' : m.status === 'in_progress' ? 'in_progress' : m.status === 'review' ? 'awaiting_client_feedback' : 'pending'} /></div>
          {m.description && <p className="muted small">{m.description}</p>}<p className="small muted">{m.due_date ? `Target ${fmtDate(m.due_date)}` : 'Date set at kick-off'}{m.completed_at ? ` · completed ${fmtDate(m.completed_at)}` : ''}</p>{m.progress_note && <p className="small">📝 {m.progress_note}</p>}
          {admin && <div className="row"><select className="select input--sm" style={{ width: 170 }} value={m.status} onChange={(e) => ms(m.id, { status: e.target.value })} aria-label="Milestone status">{MS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select><input className="input input--sm" style={{ flex: 1, minWidth: 180 }} placeholder="Progress note — press Enter" onKeyDown={(e) => { if (e.key === 'Enter') { ms(m.id, { progress_note: (e.target as HTMLInputElement).value }); (e.target as HTMLInputElement).value = ''; } }} /></div>}</Card>))}
        {admin && <Card><h3>Add milestone</h3><form className="row" onSubmit={async (e) => { e.preventDefault(); const f = new FormData(e.currentTarget); await api(`/projects/${id}/milestones`, { body: { title: f.get('t'), due_date: f.get('d') || undefined } }); (e.target as HTMLFormElement).reset(); d.reload(); }}><input name="t" required className="input input--sm" placeholder="Title" style={{ flex: 1, minWidth: 180 }} /><input name="d" type="date" className="input input--sm" style={{ width: 170 }} /><GlassButton size="sm" type="submit">Add</GlassButton></form></Card>}</div>)}

      {tab === 'messages' && <Messages id={id!} />}

      {tab === 'assets' && (<div className="stack stack--lg">
        <Card><h3>Deliverables</h3>{assets.filter((a: any) => a.kind === 'deliverable').length === 0 ? <p className="muted small">Nothing delivered yet.</p> : assets.filter((a: any) => a.kind === 'deliverable').map((a: any) => <div className="file" key={a.id}><div><div className="small">{a.original_name}</div><div className="tiny muted">{bytes(a.size)} · {fmtDate(a.created_at)}</div></div><a className="btn btn--sm" href={`/api/assets/${a.id}/download`}>Download</a></div>)}
          {admin && <><hr className="hr" /><p className="label">Upload a deliverable</p><AssetUploader projectId={id} kind="deliverable" onDone={d.reload} /></>}</Card>
        <Card><h3>{admin ? 'Client files' : 'Your files'}</h3>{assets.filter((a: any) => a.kind === 'client').map((a: any) => <div className="file" key={a.id}><div><div className="small">{a.original_name}</div><div className="tiny muted">{a.category.replace('_', ' ')} · {bytes(a.size)} · {a.scan_status === 'clean' ? 'scanned clean' : 'not yet scanned'}{a.description ? ` · ${a.description}` : ''}</div></div><a className="btn btn--sm" href={`/api/assets/${a.id}/download`}>Download</a></div>)}
          {!admin && <><hr className="hr" /><p className="label">Add more</p><AssetUploader projectId={id} kind="client" onDone={d.reload} /></>}</Card></div>)}

      {tab === 'payments' && (<Card><h3>Payments</h3><table className="tbl resp"><thead><tr><th>Type</th><th>Amount</th><th>Status</th><th>Date</th><th>Receipt</th></tr></thead><tbody>{payments.map((p: any) => <tr key={p.id}><td data-l="Type">{p.kind}</td><td data-l="Amount">{naira(p.amount_kobo)}</td><td data-l="Status"><StatusPill s={p.status} /></td><td data-l="Date">{fmtDate(p.paid_at)}</td><td data-l="Receipt">{p.status === 'paid' ? <a className="link" href={`/api/payments/${p.id}/receipt`} target="_blank" rel="noreferrer">{p.receipt_no}</a> : '—'}</td></tr>)}</tbody></table>
        <div className="row row--between"><span className="muted">Total {naira(money.total_kobo)} · Paid {naira(money.paid_kobo)}</span><strong>Balance {naira(money.balance_kobo)}</strong></div>{!admin && balanceDue && <GlassButton variant="primary" onClick={() => pay(origin, 'balance')}>Pay balance {naira(origin.balance_kobo)}</GlassButton>}</Card>)}

      {tab === 'agreements' && (<div className="stack">{agreements.map((a: any) => (<Card key={a.quotation_id}><div className="row row--between"><h3>{a.kind === 'change' ? 'Change quotation' : 'Quotation'} v{a.version}</h3>{a.acceptance && <span className="sp sp--good">Accepted {fmtDate(a.acceptance.accepted_at)}</span>}</div>
        {a.acceptance && <p className="small muted">Signed by {a.acceptance.typed_name} · agreement v{a.agreement?.template_version} · record {a.agreement?.content_hash.slice(0, 12)}…</p>}
        <details className="fold"><summary>Read agreement</summary><div className="agreement" style={{ marginTop: 10 }}>{a.agreement?.rendered.map((c: any) => <div className="clause" key={c.key}><h4>{c.title}</h4><p>{c.body}</p></div>)}</div></details></Card>))}{agreements.length === 0 && <Empty>No accepted agreements.</Empty>}</div>)}

      {tab === 'revisions' && (<div className="stack stack--lg">
        {!admin && <Card><h3>Request a change</h3><p className="muted small">Describe what you’d like changed or added. I’ll tell you whether it’s within the agreed scope — if it’s new work, you’ll receive a change quotation first.</p><textarea className="textarea" rows={4} value={rv} onChange={(e) => setRv(e.target.value)} placeholder="e.g. Please add WhatsApp chat to the contact page…" aria-label="Revision request" />
          <TokenChoice m={mem.data} checked={useTok} onChange={setUseTok} />
          <GlassButton variant="primary" disabled={rv.trim().length < 10 || busy} onClick={async () => { setBusy(true); try { const tok = useTok && (mem.data?.token_balance ?? 0) > 0; await api(`/projects/${id}/revisions`, { body: { description: rv, ...(tok ? { use_token: true } : {}) } }); setRv(''); setUseTok(false); toast(tok ? 'Sent · 1 change token used' : 'Sent'); d.reload(); mem.reload(); } catch (e) { toast(errMsg(e), true); mem.reload(); } finally { setBusy(false); } }}>Send request</GlassButton></Card>}
        {revisions.length === 0 && <Empty>No revision requests yet.</Empty>}
        {revisions.map((r: any) => (<Card key={r.id}><div className="row row--between"><span className="small muted">{fmtDateTime(r.created_at)}</span><div className="row"><span className={`sp ${r.classification === 'within_scope' ? 'sp--good' : r.classification === 'scope_change' ? 'sp--warn' : ''}`}>{r.classification.replace('_', ' ')}</span>{r.change_token && <span className="sp">{r.change_token === 'spent' ? '1 token used' : 'token returned'}</span>}<StatusPill s={r.status} /></div></div><p>{r.description}</p>
          {(admin || r.classification !== 'unclassified') && r.analysis?.new_features?.length > 0 && <div className="banner banner--info small"><b>Detected new work:</b> {r.analysis.new_features.map((f: any) => f.label).join(', ')}{r.analysis.extra_pages ? `, ${r.analysis.extra_pages} extra page(s)` : ''}. {admin ? `Estimated ${naira(r.analysis.estimated_additional_kobo)} / ${r.analysis.estimated_additional_effort_days} days (keyword rules — review before quoting).` : 'A change quotation may follow.'}</div>}
          {admin && r.analysis?.notes?.length > 0 && <p className="tiny muted">{r.analysis.notes.join(' ')}</p>}
          {admin && r.status === 'open' && <div className="row"><GlassButton size="sm" onClick={async () => { await api(`/projects/revisions/${r.id}`, { method: 'PATCH', body: { status: 'accepted', classification: 'within_scope' } }); d.reload(); }}>Accept as in scope</GlassButton><GlassButton size="sm" variant="primary" onClick={async () => { try { await api(`/projects/revisions/${r.id}/change-quote`, { method: 'POST' }); toast('Draft change quotation created'); nav(`/admin/enquiries/${project.enquiry_id}`); } catch (e) { toast(errMsg(e), true); } }}>Draft change quotation</GlassButton><GlassButton size="sm" onClick={async () => { await api(`/projects/revisions/${r.id}`, { method: 'PATCH', body: { status: 'declined' } }); d.reload(); }}>Decline</GlassButton></div>}
          {admin && r.status === 'accepted' && <GlassButton size="sm" onClick={async () => { await api(`/projects/revisions/${r.id}`, { method: 'PATCH', body: { status: 'done' } }); d.reload(); }}>Mark done</GlassButton>}</Card>))}</div>)}
      <span hidden>{enquiry?.ref}</span>
    </main>
  );
}
