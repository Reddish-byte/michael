import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { GlassButton, GlassLink } from '../../components/Glass';
import { TierMark } from '../../components/TierMark';
import { Card, Empty, Spinner, errMsg, useLoad, useToast } from '../../components/ui';
import { fmtDate } from '../../lib/api';
import {
  cancelMembership, formatNaira, getMyMembership, getPlans, manageLink, type MemberBilling, type MyMembership, type Plans,
  resumeMembership, subscribe, type SubStatus, verifyMembership,
} from '../../lib/membershipService';

const MARK_K: Record<string, number> = { dot: 0, arc: 0.5, crest: 1 };
const STATUS: Record<SubStatus, [string, string]> = {
  active: ['Active · renews monthly', 'sp--good'],
  non_renewing: ['Cancelled · active until the end of the paid month', 'sp--warn'],
  attention: ['Payment needed', 'sp--bad'],
  cancelled: ['Cancelled', ''],
  completed: ['Ended', ''],
  expired: ['Ended', ''],
};
/** The badge shown for the plan: a paused (disputed) membership or one whose renewal is being turned off never reads "Active · renews monthly". */
const planBadge = (sub: NonNullable<MemberBilling['subscription']>): [string, string] =>
  sub.suspended ? ['Paused · payment dispute', 'sp--bad']
    : sub.renewal_stop === 'stopping' ? ['Renewal being turned off', 'sp--warn']
    : STATUS[sub.status];
const PAY_STATUS: Record<string, string> = { paid: 'Paid', failed: 'Failed', needs_review: 'Being checked by Creston' };

/** Cancel confirmation: the member must state it on purpose. Nothing is sent until they press the second button. */
function CancelDialog({ sub, onDone }: { sub: NonNullable<MemberBilling['subscription']>; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null); const toast = useToast(); const [busy, setBusy] = useState(false);
  const open = () => { const d = ref.current; if (d && !d.open) (typeof d.showModal === 'function' ? d.showModal() : d.setAttribute('open', '')); };
  const confirm = async () => {
    setBusy(true);
    try { const r = await cancelMembership(); toast(r.status === 'non_renewing' ? 'Renewal cancelled. Your membership stays active until the end of the paid month.' : 'Membership cancelled.'); ref.current?.close(); onDone(); }
    catch (e) { toast(errMsg(e), true); } finally { setBusy(false); }
  };
  const until = sub.paid_through && sub.benefits_active && sub.status !== 'attention' ? fmtDate(sub.paid_through) : null;
  return (<>
    <button className="btn btn--sm" onClick={open}>Cancel membership</button>
    <dialog ref={ref} className="waitlist glass glass--lg glass--deep" aria-labelledby="cancel-title" onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close(); }}>
      <div className="waitlist__body stack">
        <h3 id="cancel-title">Cancel your {sub.tier_name} membership?</h3>
        <p className="small">Paystack will stop charging your card. {until
          ? <>You keep {sub.tier_name}, your change tokens and its benefits until <b>{until}</b>. After that you move to Dot and keep any tokens you still have.</>
          : <>Your membership ends now and you move to Dot. You keep any change tokens you still have.</>}</p>
        <p className="tiny muted">No refund is made for the current month. You can join again later.</p>
        <div className="row">
          <GlassButton variant="primary" disabled={busy} onClick={confirm}>{busy ? 'Cancelling…' : 'Yes, cancel renewal'}</GlassButton>
          <button className="btn" type="button" onClick={() => ref.current?.close()} autoFocus>Keep my membership</button>
        </div>
      </div>
    </dialog>
  </>);
}

function Join({ plans, tier: wanted, restart }: { plans: Plans; tier?: string | null; restart?: boolean }) {
  const toast = useToast(); const [busy, setBusy] = useState('');
  const go = async (tier: 'arc' | 'crest') => {
    setBusy(tier);
    try { const r = await subscribe(tier, restart); location.assign(r.authorization_url); }
    catch (e) { toast(errMsg(e), true); setBusy(''); }
  };
  if (plans.failed) return <p className="small" role="alert">Membership plans couldn’t be loaded. Check your connection and reload the page.</p>;
  if (plans.billing !== 'subscription') return <p className="small muted">Memberships aren’t open for payment yet. <Link className="link" to="/#membership">Join the waitlist</Link>.</p>;
  if (!plans.available) return <p className="small muted">Membership checkout is unavailable right now. Please try again later.</p>;
  return (
    <div className="stack">
      {plans.test_mode && <div className="banner banner--info">Test mode: Paystack test cards only. No real money is taken.</div>}
      <div className="grid grid--2">{plans.plans.map((p) => (
        <Card key={p.tier} className={wanted === p.tier ? 'tier--featured' : ''}>
          <div className="row row--between"><h3>{p.tier === 'arc' ? 'Arc' : 'Crest'}</h3><TierMark k={MARK_K[p.tier]} activeK={MARK_K[p.tier]} active={false} size={32} /></div>
          <p><b style={{ fontSize: 26 }}>{formatNaira(p.amount_kobo)}</b> <span className="muted small">a month</span></p>
          <GlassButton variant={wanted === p.tier ? 'primary' : undefined} disabled={!!busy} onClick={() => go(p.tier)}>{busy === p.tier ? 'Opening Paystack…' : `Subscribe to ${p.tier === 'arc' ? 'Arc' : 'Crest'}`}</GlassButton>
        </Card>))}</div>
      <p className="tiny muted">You pay the first month now on Paystack’s secure page. Paystack then charges the same card each month until you cancel. Your membership starts only once Paystack confirms the payment. <Link className="link" to="/#membership">Compare the tiers</Link>.</p>
    </div>
  );
}

export function MembershipPage() {
  const [sp] = useSearchParams(); const toast = useToast();
  const m = useLoad<MyMembership>(() => getMyMembership(), []); const p = useLoad<Plans>(() => getPlans(true), []);
  const [busy, setBusy] = useState('');
  if (m.loading || p.loading) return <Spinner />;
  if (m.error || !m.data) return <main className="page"><Empty>{m.error ?? 'Not available'}</Empty></main>;
  const x = m.data; const b = x.billing; const sub = b?.subscription ?? null; const plans = p.data ?? { billing: 'waitlist', available: false, plans: [] };
  const run = async (k: string, fn: () => Promise<unknown>, ok: string) => { setBusy(k); try { await fn(); toast(ok); m.reload(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(''); } };
  const updateCard = async () => { setBusy('card'); try { const r = await manageLink(); location.assign(r.link); } catch (e) { toast(errMsg(e), true); setBusy(''); } };
  const live = sub && ['active', 'non_renewing', 'attention'].includes(sub.status);
  return (
    <main className="page page--narrow">
      <div className="pagehead"><p className="eyebrow">Membership</p><h1 className="plain">{x.tier_name}</h1></div>

      {sub?.suspended && <div className="banner" role="alert"><b>Your membership benefits are paused.</b> A payment on this membership is under dispute with your bank. Your plan and change tokens are paused until the dispute is resolved. Projects and change quotations work as usual.</div>}
      {sub?.status === 'attention' && <div className="banner" role="alert"><b>Your last renewal didn’t go through.</b> Paystack doesn’t retry failed membership payments, so no tokens are added until it is paid. Update your card below, or start a new subscription. {sub.in_grace && sub.grace_until ? `Your benefits continue during a short grace period until ${fmtDate(sub.grace_until)}.` : sub.benefits_active && sub.paid_through ? `What you’ve already paid for stays active until ${fmtDate(sub.paid_through)}.` : ''}</div>}
      {sub?.status === 'active' && sub.in_grace && sub.grace_until && <div className="banner banner--info">Your renewal payment is being processed by Paystack. Your membership stays active meanwhile (until {fmtDate(sub.grace_until)} at the latest).</div>}
      {sub?.renewal_stop === 'stopping' && <div className="banner banner--info"><b>Automatic renewal is being turned off.</b> After the refund or dispute on this membership, Creston has asked Paystack to stop future charges. We’ll email you as soon as Paystack confirms it.</div>}
      {sub?.renewal_stop === 'stopped' && <div className="banner banner--info">Automatic renewal is off: Paystack has confirmed your card won’t be charged for this membership again.{sub.benefits_active && sub.paid_through ? ` Your benefits continue until ${fmtDate(sub.paid_through)}.` : ''}</div>}
      {!!sub?.compensation_days && sub.compensation_days > 0 && sub.benefits_active && <div className="banner banner--info">Your paid time was extended by {sub.compensation_days} day{sub.compensation_days === 1 ? '' : 's'} to make up for when your benefits were paused during a dispute.</div>}
      {sub?.card_expiring && sub.status === 'active' && <div className="banner banner--info">The card on your membership expires before your next payment. Update it to avoid a failed renewal.</div>}

      <Card>
        <div className="row row--between"><h3>Your plan</h3><TierMark k={MARK_K[x.tier] ?? 0} activeK={MARK_K[x.tier] ?? 0} active={false} size={36} /></div>
        {sub && live ? (<>
          <div className="row"><span className={`sp ${planBadge(sub)[1]}`}>{planBadge(sub)[0]}</span></div>
          <dl className="kv">
            <dt>Plan</dt><dd>{sub.tier_name} · {formatNaira(sub.amount_kobo)} a month</dd>
            {sub.current_period_start && sub.paid_through && <><dt>Current period</dt><dd>{fmtDate(sub.current_period_start)} – {fmtDate(sub.paid_through)}</dd></>}
            <dt>Next payment</dt><dd>{sub.renewal_stop ? 'None: automatic renewal is being turned off' : sub.next_payment_date ? fmtDate(sub.next_payment_date) : sub.status === 'non_renewing' ? 'None: renewal is cancelled' : '—'}</dd>
            {sub.card && <><dt>Card</dt><dd>{sub.card.brand ? `${sub.card.brand[0].toUpperCase()}${sub.card.brand.slice(1)} ` : ''}•••• {sub.card.last4}{sub.card.exp_month && sub.card.exp_year ? ` · expires ${sub.card.exp_month}/${String(sub.card.exp_year).slice(-2)}` : ''}</dd></>}
            <dt>Change tokens</dt><dd><b>{x.token_balance}</b> available{x.tokens_per_month > 0 ? ` · ${x.tokens_per_month} added with each paid month (up to ${x.rollover_cap})` : sub.suspended ? ' · use is paused while the dispute is open' : !sub.benefits_active ? ' · no new tokens until a paid month is active' : ''}</dd>
          </dl>
          <div className="row">
            {sub.can_update_card && <GlassButton size="sm" variant={sub.status === 'attention' ? 'primary' : undefined} disabled={!!busy} onClick={updateCard}>{busy === 'card' ? 'Opening…' : 'Update card'}</GlassButton>}
            {sub.can_resume && <GlassButton size="sm" variant="primary" disabled={!!busy} onClick={() => run('resume', resumeMembership, 'Renewal is back on.')}>{busy === 'resume' ? 'Turning on…' : 'Turn renewal back on'}</GlassButton>}
            {sub.can_cancel && <CancelDialog sub={sub} onDone={m.reload} />}
          </div>
          {sub.can_update_card && <p className="tiny muted">Card changes happen on Paystack’s secure page; Creston never sees your card number.</p>}
        </>) : (<>
          <p className="small">{x.tier === 'dot' ? 'You’re on Dot, the free tier.' : `${x.tier_name} was set up for you by Creston.`} You have <b>{x.token_balance}</b> change token{x.token_balance === 1 ? '' : 's'}.</p>
          {sub && <p className="small muted">Your {sub.tier_name} membership ended{sub.ended_at ? ` on ${fmtDate(sub.ended_at)}` : ''}.</p>}
        </>)}
      </Card>

      {sub?.status === 'attention' && <Card><h3>Start a new subscription instead</h3><p className="small muted">This stops the failed one and opens a fresh checkout. You’ll pay for a new month straight away.</p><Join plans={plans} tier={sub.tier} restart /></Card>}
      {!live && (x.tier === 'dot' || x.billing_source !== 'admin') ? <Card><h3>Join Arc or Crest</h3>
        {b?.pending_checkout && <p className="small muted">You started a {b.pending_checkout.tier} checkout{' '}on {fmtDate(b.pending_checkout.started_at)}. If you paid, <Link className="link" to={`/app/membership/return?reference=${encodeURIComponent(b.pending_checkout.reference)}`}>check its status</Link>.</p>}
        <Join plans={plans} tier={sp.get('join')} /></Card> : null}

      <Card><h3>Payment history</h3>
        {(b?.payments ?? []).length === 0 ? <p className="muted small">No membership payments yet.</p> : (
          <table className="tbl resp"><thead><tr><th>Date</th><th>For</th><th>Amount</th><th>Status</th></tr></thead><tbody>
            {b!.payments.map((pay) => <tr key={pay.reference}><td data-l="Date">{fmtDate(pay.paid_at ?? pay.created_at)}</td>
              <td data-l="For">{pay.tier === 'arc' ? 'Arc' : 'Crest'} · {pay.kind === 'initial' ? 'first month' : 'renewal'}{pay.period_start && pay.period_end ? <div className="tiny muted">{fmtDate(pay.period_start)} – {fmtDate(pay.period_end)}</div> : null}{pay.receipt_no && <div className="tiny muted mono">{pay.receipt_no}</div>}</td>
              <td data-l="Amount">{formatNaira(pay.amount_kobo)}</td><td data-l="Status"><div className="cellstack">{PAY_STATUS[pay.status] ?? pay.status}{pay.refund_in_progress && !((pay.refunded_kobo ?? 0) >= pay.amount_kobo) ? <div className="tiny muted">Refund requested · not yet processed</div> : null}{pay.refunded_kobo ? <div className="tiny muted">{pay.refunded_kobo >= pay.amount_kobo ? 'Refunded' : `${formatNaira(pay.refunded_kobo)} refunded`}</div> : null}{pay.dispute_status === 'open' || pay.dispute_status === 'unresolved' ? <div className="tiny muted">Under dispute</div> : pay.dispute_status === 'lost' ? <div className="tiny muted">Charged back</div> : pay.dispute_status === 'won' ? <div className="tiny muted">Dispute closed · payment stands</div> : null}</div></td></tr>)}
          </tbody></table>)}
      </Card>
      <p className="tiny muted">Using tokens: when you request a change in a project, you can choose to use one. <Link className="link" to="/app">Back to your portal</Link>.</p>
    </main>
  );
}

/** Paystack sends the member back here. Only the server's verification with Paystack decides anything. */
export function MembershipReturn() {
  const [sp] = useSearchParams(); const nav = useNavigate(); const ref = sp.get('reference') ?? sp.get('trxref') ?? '';
  const [state, setState] = useState<{ result: string; tier_name?: string } | { error: string } | null>(null); const tries = useRef(0);
  useEffect(() => {
    let on = true; let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const r = await verifyMembership(ref); if (!on) return;
        setState({ result: r.result, tier_name: r.tier_name });
        // Paystack can take a moment to settle: keep checking briefly while it is still pending.
        if ((r.result === 'pending' || r.result === 'error') && ++tries.current < 8) timer = setTimeout(check, 2500);
      } catch (e) { if (on) setState({ error: errMsg(e) }); }
    };
    if (/^MEM-/.test(ref)) check(); else setState({ error: 'This link has no membership payment reference.' });
    return () => { on = false; clearTimeout(timer); };
  }, [ref]);
  const r = state && 'result' in state ? state.result : null;
  return (
    <main className="page page--narrow">
      <Card>
        {!state ? <><h2>Confirming your payment…</h2><p className="muted small">Checking with Paystack. This takes a few seconds.</p></>
          : 'error' in state ? <><h2>We couldn’t check this payment</h2><p className="small">{state.error}</p></>
          : r === 'paid' || r === 'already_paid' ? <><h2>Welcome to {state.tier_name}.</h2><p className="small">Paystack confirmed your payment. Your membership is active, your first month’s change tokens are in your account, and a receipt is on its way by email.</p></>
          : r === 'pending' || r === 'error' ? <><h2>Payment still processing</h2><p className="small">Paystack hasn’t confirmed it yet. You’ll get an email as soon as it does; nothing more is needed from you.</p></>
          : r === 'needs_review' ? <><h2>Creston is checking this payment</h2><p className="small">Something about this payment didn’t match what we expected, so it is being checked by hand before your membership starts. You’ll hear from Creston by email.</p></>
          : <><h2>The payment didn’t go through</h2><p className="small">Nothing was charged for this attempt and your membership hasn’t started. You can try again.</p></>}
        <div className="row">
          <GlassLink to="/app/membership" variant="primary" arrow>Your membership</GlassLink>
          <button className="link small" onClick={() => nav('/app')}>Portal home</button>
        </div>
      </Card>
    </main>
  );
}
