import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { GlassButton } from '../../components/Glass';
import { Card, Empty, Spinner, StatusPill, errMsg, useLoad, useToast } from '../../components/ui';
import { api, fmtDate, naira } from '../../lib/api';
import { useAuth } from '../../lib/auth';

function Clauses({ rendered }: { rendered: { key: string; title: string; body: string }[] }) {
  return <div className="agreement" tabIndex={0} aria-label="Agreement text">{rendered.map((c) => <div className="clause" key={c.key}><h4>{c.title}</h4><p>{c.body}</p></div>)}</div>;
}

function QuoteCard({ q, enquiryStatus, reload }: { q: any; enquiryStatus: string; reload: () => void }) {
  const toast = useToast(); const { user } = useAuth(); const [agree, setAgree] = useState(false); const [name, setName] = useState(user?.name ?? ''); const [busy, setBusy] = useState('');
  const paid = (k: string) => q.payments.find((p: any) => p.kind === k && p.status === 'paid');
  const accept = async () => { setBusy('accept'); try { await api(`/quotations/${q.id}/accept`, { body: { typed_name: name, agree: true, content_hash: q.agreement.content_hash } }); toast('Accepted. Thank you.'); reload(); } catch (e) { toast(errMsg(e), true); reload(); } finally { setBusy(''); } };
  const pay = async (kind: string) => { setBusy(kind); try { const r = await api(`/quotations/${q.id}/pay`, { body: { kind } }); window.location.href = r.authorization_url; } catch (e) { toast(errMsg(e), true); setBusy(''); } };
  const accepted = q.status === 'accepted'; const isChange = q.kind === 'change';
  const depositDue = accepted && !isChange && !paid('deposit') && enquiryStatus === 'awaiting_payment';
  const balanceDue = accepted && !isChange && paid('deposit') && !paid('balance');
  const changeDue = accepted && isChange && !paid('change');
  return (
    <Card className="quote glass--lg">
      <div className="row row--between"><span className="eyebrow">{isChange ? 'Change quotation' : 'Quotation'} · v{q.version}</span><StatusPill s={q.status} /></div>
      <h2>{q.title}</h2><p className="muted">{q.description}</p>
      {q.scope?.length > 0 && <><h3>Scope</h3><ul className="clean">{q.scope.map((s: string) => <li key={s}>{s}</li>)}</ul></>}
      {q.deliverables?.length > 0 && <><h3>Deliverables</h3><ul className="clean">{q.deliverables.map((s: string) => <li key={s}>{s}</li>)}</ul></>}
      <h3>Investment</h3>
      <table className="tbl resp"><thead><tr><th>Item</th><th className="right">Qty</th><th className="right">Unit</th><th className="right">Total</th></tr></thead><tbody>{q.lines.map((l: any, i: number) => <tr key={i}><td data-l="Item">{l.label}</td><td data-l="Qty" className="right">{l.qty}</td><td data-l="Unit" className="right">{naira(l.unit_price_kobo)}</td><td data-l="Total" className="right">{naira(l.total_kobo)}</td></tr>)}</tbody></table>
      <div className="stack" style={{ alignItems: 'flex-end', gap: 4 }}><span className="muted small">Subtotal {naira(q.subtotal_kobo)}</span>{q.discount_kobo > 0 && <span className="small ok">Discount −{naira(q.discount_kobo)}</span>}<strong style={{ fontSize: 24 }}>Total {naira(q.total_kobo)}</strong></div>
      <div className="quote__total"><div className="card--flat"><span className="label">{isChange ? 'Payable on acceptance' : `Deposit · ${q.deposit_pct}%`}</span><div className="strong" style={{ fontSize: 22 }}>{naira(q.deposit_kobo)}</div>{paid('deposit') && <span className="tiny ok">Paid ✓</span>}</div>
        {!isChange && <div className="card--flat"><span className="label">Balance · {100 - q.deposit_pct}%</span><div className="strong" style={{ fontSize: 22 }}>{naira(q.balance_kobo)}</div>{paid('balance') ? <span className="tiny ok">Paid ✓</span> : <span className="tiny muted">As agreed</span>}</div>}
        <div className="card--flat"><span className="label">Timeline</span><div className="strong" style={{ fontSize: 22 }}>{q.timeline_weeks} week{q.timeline_weeks > 1 ? 's' : ''}</div><span className="tiny muted">from commencement</span></div></div>
      {q.milestones?.length > 0 && <><h3>Milestones</h3><ol className="clean">{q.milestones.map((m: any) => <li key={m.title}><b style={{ color: 'var(--text)' }}>{m.title}</b>{m.description ? ` — ${m.description}` : ''}{m.offset_weeks ? ` (week ${m.offset_weeks})` : ''}</li>)}</ol></>}
      {q.client_notes && <div className="banner banner--info small" style={{ whiteSpace: 'pre-wrap' }}>{q.client_notes}</div>}
      <h3>Agreement</h3>
      {q.agreement ? <Clauses rendered={q.agreement.rendered} /> : <p className="muted small">Agreement unavailable.</p>}
      {q.status === 'issued' && (<div className="stack card--flat" style={{ border: '1px solid var(--line-2)' }}>
        <label className="check"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /><span>I have read quotation v{q.version} and the agreement above, and I accept them.</span></label>
        <div className="field"><label htmlFor={`nm${q.id}`}>Type your full name to sign</label><input id={`nm${q.id}`} className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <GlassButton variant="primary" arrow disabled={!agree || name.trim().length < 3 || busy === 'accept'} onClick={accept}>{busy === 'accept' ? 'Recording…' : 'Accept & continue'}</GlassButton>
        <p className="tiny muted">Your acceptance is recorded with the date, time and the exact version you saw. It cannot be edited afterwards.</p></div>)}
      {accepted && q.acceptance && <div className="banner banner--info small">Accepted by <b>{q.acceptance.typed_name}</b> on {fmtDate(q.acceptance.accepted_at)} · quotation v{q.acceptance.quotation_version} · record {q.acceptance.content_hash.slice(0, 10)}…</div>}
      {(depositDue || balanceDue || changeDue) && (<div className="stack"><GlassButton variant="primary" arrow disabled={!!busy} onClick={() => pay(depositDue ? 'deposit' : balanceDue ? 'balance' : 'change')}>{busy ? 'Opening secure checkout…' : `Pay ${naira(depositDue ? q.deposit_kobo : balanceDue ? q.balance_kobo : q.total_kobo)} ${depositDue ? 'deposit' : balanceDue ? 'balance' : ''}`}</GlassButton><p className="tiny muted">You’ll be taken to our payment provider. Your payment is confirmed only when verified by our servers — work begins after verification.</p></div>)}
      {q.payments.filter((p: any) => p.status === 'paid').map((p: any) => <div key={p.id} className="small ok">✓ {p.kind} paid {fmtDate(p.paid_at)} · receipt {p.receipt_no}</div>)}
    </Card>
  );
}

export default function Quote() {
  const { id } = useParams(); const d = useLoad(() => api(`/enquiries/${id}/quotation`), [id]);
  if (d.loading) return <Spinner />; if (d.error) return <main className="page"><Empty>{d.error}</Empty></main>;
  const qs: any[] = d.data.quotations;
  return (<main className="page page--narrow"><Link to={`/app/enquiries/${id}`} className="link small">← Back to enquiry</Link><h1 className="plain">Your quotation</h1>
    {qs.length === 0 ? <Empty>No quotation has been issued yet.</Empty> : qs.map((q) => <QuoteCard key={q.id} q={q} enquiryStatus={d.data.enquiry_status} reload={d.reload} />)}</main>);
}
