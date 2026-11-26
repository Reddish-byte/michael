import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { TraceHeading } from '../../components/Trace';
import { GlassButton } from '../../components/Glass';
import { Card, Spinner, errMsg, useLoad } from '../../components/ui';
import { api, fmtDate, naira } from '../../lib/api';
import { useAuth } from '../../lib/auth';

/** Landing page after the provider redirect. The redirect proves nothing — we ask the server to verify. */
export function PayReturn() {
  const [sp] = useSearchParams(); const ref = sp.get('reference') || sp.get('trxref') || ''; const nav = useNavigate();
  const [state, setState] = useState<'checking' | 'paid' | 'pending' | 'failed' | 'review' | 'error'>('checking'); const [msg, setMsg] = useState(''); const [enqId, setEnqId] = useState('');
  useEffect(() => {
    let tries = 0, stop = false;
    const run = async () => {
      try {
        const r = await api(`/payments/verify?reference=${encodeURIComponent(ref)}`);
        if (r.payment.status === 'failed' || r.payment.status === 'abandoned') { setState('failed'); setMsg(r.payment.failure_reason || ''); return; }
        if (r.payment.status === 'needs_review') { setState('review'); return; }
        if (r.payment.status === 'paid') { setState('paid'); setTimeout(() => nav(r.project_id && r.payment.kind === 'deposit' ? `/app/projects/${r.project_id}/welcome` : r.project_id ? `/app/projects/${r.project_id}` : '/app', { replace: true }), 900); return; }
      } catch (e) { setMsg(errMsg(e)); setState('error'); return; }
      if (++tries < 12 && !stop) setTimeout(run, 2500); else setState('pending');
    };
    if (ref) run(); else setState('error');
    return () => { stop = true; };
  }, [ref, nav]);
  return (<div className="cine"><div className="cine__light" /><div className="cine__in">
    {state === 'checking' && <><p className="eyebrow">Verifying payment</p><h1 className="plain">One moment…</h1><p className="muted">We’re confirming your payment securely with the provider.</p></>}
    {state === 'paid' && <><p className="eyebrow ok">Payment verified</p><h1 className="plain">Confirmed.</h1></>}
    {state === 'failed' && <><h1 className="plain">Payment not completed</h1><p className="muted">No money was taken for this attempt{msg ? ` (${msg})` : ''}. You can start the payment again from your quotation.</p><Link className="btn" to="/app">Back to portal</Link></>}
    {state === 'review' && <><h1 className="plain">We received your payment</h1><p className="muted">It needs a quick manual check by the studio before it can be applied. You don’t need to pay again — you’ll be contacted shortly.</p><Link className="btn" to="/app">Back to portal</Link></>}
    {state === 'pending' && <><h1 className="plain">Still waiting for confirmation</h1><p className="muted">We couldn’t get a confirmation yet (your bank, or our link to the payment provider, may be slow). Nothing has been marked as paid. You’ll be notified as soon as it is confirmed — please don’t pay again.</p><Link className="btn" to="/app">Back to portal</Link></>}
    {state === 'error' && <><h1 className="plain">We couldn’t check that payment</h1><p className="muted">{msg}</p><Link className="btn" to="/app">Back to portal</Link></>}
  </div></div>);
}

/** Development-only stand-in for the payment provider (PAYMENT_MODE=mock). Never available in production. */
export function MockPay() {
  const [sp] = useSearchParams(); const ref = sp.get('reference') ?? ''; const nav = useNavigate(); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  return (<div className="cine"><div className="cine__in" style={{ maxWidth: 520 }}>
    <div className="banner">TEST MODE — this page stands in for Paystack. No real money moves. It is disabled in production.</div>
    <h1 className="plain">Mock checkout</h1><p className="mono muted small">{ref}</p>{err && <p className="err">{err}</p>}
    <GlassButton variant="primary" disabled={busy} onClick={async () => { setBusy(true); try { await api('/payments/mock-confirm', { body: { reference: ref } }); nav(`/app/pay/return?reference=${ref}`); } catch (e) { setErr(errMsg(e)); setBusy(false); } }}>{busy ? 'Processing…' : 'Simulate successful payment'}</GlassButton>
    <Link className="link small" to="/app">Cancel</Link></div></div>);
}

export function ProjectWelcome() {
  const { id } = useParams(); const nav = useNavigate(); const { user } = useAuth(); const p = useLoad(() => api(`/projects/${id}`), [id]);
  if (p.loading) return <Spinner />; if (p.error || !p.data) return <div className="boot">{p.error}</div>;
  const d = p.data; const dep = d.payments.find((x: any) => x.kind === 'deposit' && x.status === 'paid');
  const enter = async () => { try { await api(`/projects/${id}/welcome-seen`, { method: 'POST' }); } catch { /* ignore */ } nav(`/app/projects/${id}`); };
  const first = (user?.name ?? d.client?.name ?? '').split(' ')[0];
  return (
    <div className="cine"><div className="cine__light" />
      <div className="cine__in">
        <p className="eyebrow cine__rise">Payment verified · {d.enquiry.ref}</p>
        <div className="cine__rise" style={{ width: '100%', animationDelay: '0.15s' }}><TraceHeading as="h1" id="begin" text="It begins now." variant="dual" align="center" style={{ maxWidth: 620, margin: '0 auto' }} /></div>
        <p className="lead cine__rise" style={{ animationDelay: '1.6s' }}>{first ? `${first}, your` : 'Your'} deposit is confirmed and <b>{d.project.name}</b> is officially underway.</p>
        <div className="grid grid--3 cine__rise" style={{ animationDelay: '2s', width: '100%', textAlign: 'left' }}>
          <Card><span className="label">Project</span><strong>{d.project.name}</strong><span className="mono tiny muted">{d.project.ref}</span></Card>
          <Card><span className="label">Deposit received</span><strong>{dep ? naira(dep.amount_kobo) : '—'}</strong><span className="tiny muted">{dep ? `${fmtDate(dep.paid_at)} · ${dep.receipt_no}` : ''}</span></Card>
          <Card><span className="label">Total · balance</span><strong>{naira(d.money.total_kobo)}</strong><span className="tiny muted">{naira(d.money.balance_kobo)} remaining</span></Card>
        </div>
        {d.project.description && <p className="muted cine__rise" style={{ animationDelay: '2.3s', maxWidth: 640 }}>{d.project.description}</p>}
        <ol className="steps cine__rise" style={{ animationDelay: '2.5s', padding: 0, margin: 0 }}>
          <li><b>01</b><div><strong>Kick-off</strong><p className="muted small">I’ll confirm the plan and your milestones in the project space.</p></div></li>
          <li><b>02</b><div><strong>Send your assets</strong><p className="muted small">Upload logos, content and references under Assets — the sooner, the smoother.</p></div></li>
          <li><b>03</b><div><strong>Follow progress</strong><p className="muted small">Milestones, messages and deliverables all live in one private place.</p></div></li>
        </ol>
        <div className="cine__rise" style={{ animationDelay: '3s' }}><GlassButton variant="primary" arrow onClick={enter}>Enter your project</GlassButton></div>
      </div>
    </div>
  );
}
