import { useState } from 'react';
import { Card, Empty, Spinner, Stat, Tabs, useLoad, useToast } from '../../components/ui';
import { api, fmtDate, fmtDateTime, naira } from '../../lib/api';

const STATUS: Record<string, [string, string]> = {
  active: ['Active', 'sp--good'], non_renewing: ['Not renewing', 'sp--warn'], attention: ['Payment failed', 'sp--bad'],
  cancelled: ['Cancelled', ''], completed: ['Ended', ''], expired: ['Ended', ''], pending: ['Checkout open', ''],
};
const PAY: Record<string, [string, string]> = { paid: ['Paid', 'sp--good'], failed: ['Failed', 'sp--bad'], abandoned: ['Abandoned', ''], needs_review: ['Needs review', 'sp--warn'], pending: ['Pending', ''] };
const ADJ: Record<string, [string, string]> = { pending: ['Refund pending', ''], processing: ['Refund processing', ''], processed: ['Refunded', 'sp--warn'], failed: ['Refund failed', ''],
  open: ['Dispute open', 'sp--bad'], won: ['Dispute won', 'sp--good'], lost: ['Chargeback lost', 'sp--bad'], unresolved: ['Dispute: record outcome', 'sp--bad'] };
/** One clear status per subscription: a disputed (paused) membership and a renewal being turned off are never shown as plain "Active". */
const subStatus = (s: any): [string, string] =>
  s.suspended ? ['Paused · dispute', 'sp--bad']
    : s.renewal_stop_requested_at && !s.renewal_stop_confirmed_at ? (s.renewal_stop_blocked ? ['Renewal stop blocked', 'sp--bad'] : ['Stopping renewal', 'sp--warn'])
    : s.renewal_stop_confirmed_at ? [s.status === 'non_renewing' ? 'Renewal stopped · paid time left' : 'Renewal stopped', ''] as [string, string]
    : STATUS[s.status] ?? [s.status, ''];
/** Ends a sentence that came from elsewhere (an error message) so the next one does not run into it. */
const sentence = (t: string | null | undefined) => { const v = (t ?? '').trim(); return v ? (/[.!?]$/.test(v) ? v : v + '.') : ''; };
const tierName = (t: string) => (t === 'arc' ? 'Arc' : t === 'crest' ? 'Crest' : t);
const Pill = ({ m, s }: { m: Record<string, [string, string]>; s: string }) => <span className={`sp ${m[s]?.[1] ?? ''}`}>{m[s]?.[0] ?? s}</span>;

/**
 * Membership subscriptions: who is a member, what they pay, failed renewals, cancellations, payments and token credits.
 * All amounts are recorded payments. Card numbers, Paystack email tokens and authorization codes never reach this page.
 */
export default function Members() {
  const d = useLoad(() => api('/admin/memberships/billing'), []); const [tab, setTab] = useState<'members' | 'failed' | 'cancelled' | 'payments' | 'tokens' | 'reversals'>('members');
  const toast = useToast(); const [busy, setBusy] = useState('');
  const post = async (key: string, path: string, body: object | undefined, ok: string) => {
    setBusy(key);
    try { await api(path, { method: 'POST', body }); toast(ok); d.reload(); }
    catch (e: any) { toast(e?.message ?? 'Failed', true); } finally { setBusy(''); }
  };
  const act = async (id: string, what: 'recheck' | 'review') => {
    let body: { note: string } | undefined;
    if (what === 'review') { const note = window.prompt('What was decided? (for example: tokens recovered from a later month, or shortfall waived)'); if (!note || note.trim().length < 3) return; body = { note: note.trim() }; }
    await post(id + what, `/admin/memberships/adjustments/${id}/${what}`, body, what === 'review' ? 'Marked as reviewed.' : 'Checked with Paystack.');
  };
  // The final outcome is recorded by an administrator from the Paystack dashboard; Creston never infers it.
  const outcome = async (id: string, o: 'won' | 'lost') => {
    const q = o === 'won'
      ? 'Record this dispute as WON? Only do this if the Paystack dashboard shows the chargeback closed in Creston’s favour. The member’s benefits are restored and the paused days given back. Add a note (e.g. what Paystack shows):'
      : 'Record this dispute as LOST? Only do this if the Paystack dashboard shows the money returned to the customer. The period is revoked, unused tokens reversed and renewals stopped. Add a note:';
    const note = window.prompt(q); if (!note || note.trim().length < 3) return;
    await post(id + o, `/admin/memberships/adjustments/${id}/outcome`, { outcome: o, note: note.trim() }, `Recorded as ${o}.`);
  };
  if (d.loading) return <Spinner />;
  if (d.error || !d.data) return <main className="page"><Empty>{d.error ?? 'Not available'}</Empty></main>;
  const o = d.data; const b = o.billing;
  const subs = (rows: any[]) => rows.length === 0 ? <Empty>Nothing here.</Empty> : (
    <Card><table className="tbl resp"><thead><tr><th>Member</th><th>Plan</th><th>Status</th><th>Paid through</th><th>Next payment</th><th>Tokens</th></tr></thead><tbody>
      {rows.map((s: any) => <tr key={s.id}>
        <td data-l="Member"><div>{s.name ?? '—'}</div><div className="tiny muted">{s.email}</div></td>
        <td data-l="Plan">{tierName(s.tier)} · {naira(s.amount_kobo)}/mo{s.card_last4 ? <div className="tiny muted">{s.card_brand ?? 'card'} •••• {s.card_last4}{s.card_expiring_at ? ' · expiring' : ''}</div> : null}</td>
        <td data-l="Status"><div className="cellstack"><span className={`sp ${subStatus(s)[1]}`}>{subStatus(s)[0]}</span>{s.last_failure_at && s.status === 'attention' ? <div className="tiny muted">since {fmtDate(s.last_failure_at)}{s.last_failure_reason ? ` · ${s.last_failure_reason}` : ''}</div> : null}{s.cancel_requested_at ? <div className="tiny muted">cancelled {fmtDate(s.cancel_requested_at)}</div> : null}{!s.linked && s.status !== 'pending' ? <div className="tiny muted">not yet linked to Paystack</div> : null}</div></td>
        <td data-l="Paid through">{s.paid_through ? fmtDate(s.paid_through) : '—'}</td>
        <td data-l="Next payment">{s.status === 'active' && s.next_payment_date && !s.renewal_stop_requested_at ? fmtDate(s.next_payment_date) : '—'}</td>
        <td data-l="Tokens">{s.token_balance ?? 0}</td>
      </tr>)}
    </tbody></table></Card>);
  return (
    <main className="page"><h1 className="plain">Members</h1>
      {b.mode !== 'subscription'
        ? <div className="banner"><b>Memberships are not billed.</b> MEMBERSHIP_BILLING is not set to “subscription”, so Arc and Crest are a waitlist and tiers are set by hand on each client.</div>
        : !b.available ? <div className="banner" role="alert"><b>Membership checkout is unavailable.</b> {b.problems.join(' ')}</div>
        : b.test_mode ? <div className="banner banner--info"><b>Test mode.</b> Paystack is using a test key: no real money moves.</div> : null}
      <div className="grid grid--4 grid--stat">
        <Stat l="Monthly recurring revenue" n={naira(o.mrr_kobo)} /><Stat l="Renewing members" n={o.renewing_members} />
        <Stat l="Collected, last 30 days (net)" n={naira(o.collected_30d_kobo)} /><Stat l="Failed renewals" n={o.failed.length} />
      </div>
      {(o.refunded_30d_kobo > 0 || o.charged_back_30d_kobo > 0) && <p className="tiny muted">Last 30 days: {naira(o.gross_30d_kobo)} charged · {naira(o.refunded_30d_kobo)} refunded · {naira(o.charged_back_30d_kobo)} charged back. “Collected” is what remains.</p>}
      {(o.open_disputes > 0 || o.needs_review > 0) && <div className="banner" role="alert"><b>Refunds and chargebacks need attention.</b> {o.open_disputes > 0 ? `${o.open_disputes} open dispute${o.open_disputes === 1 ? '' : 's'} (the member’s paid benefits are suspended). ` : ''}{o.needs_review > 0 ? `${o.needs_review} record${o.needs_review === 1 ? '' : 's'} to review.` : ''}</div>}
      {(() => { const lr = o.job?.last_run; const stale = !lr || Date.now() - new Date(lr.started_at).getTime() > 2 * 3_600_000;
        return b.mode === 'subscription' && (stale || lr?.error || !o.job?.last_cron_at) ? <div className="banner" role={stale || lr?.error ? 'alert' : undefined}>
          <b>Scheduled membership job:</b> {!lr ? 'it has never run.' : stale ? `last run ${fmtDateTime(lr.started_at)} — over 2 hours ago.` : lr.error ? `the last run reported errors: ${lr.error}` : `last run ${fmtDateTime(lr.started_at)}.`}
          {!o.job?.last_cron_at ? ' No call from the hosting cron job has been seen yet; set it up as described in docs/TRUEHOST_DEPLOYMENT.md so expired grace periods and renewal stops are processed even while nobody is using the site.' : ''}
          {' '}<button className="btn btn--sm" disabled={!!busy} onClick={() => post('job', '/admin/memberships/jobs/run', undefined, 'Membership job run.')}>{busy === 'job' ? 'Running…' : 'Run now'}</button></div> : null; })()}
      {(o.renewal_stops ?? []).filter((r: any) => !r.confirmed_at).map((r: any) => <div key={r.id} className="banner" role="alert">
        <b>Renewals not yet stopped at Paystack — {r.email}.</b> Requested {fmtDateTime(r.requested_at)} after a {r.reason === 'refund' ? 'full refund' : 'lost chargeback'}. {r.blocked ? 'Blocked — Creston will not retry automatically: ' : r.attempts ? `${r.attempts} failed attempt${r.attempts === 1 ? '' : 's'}, retrying automatically: ` : 'In progress. '}{sentence(r.last_error)} Until this clears the member may still be charged; check the subscription in the Paystack dashboard.
        {' '}<button className="btn btn--sm" disabled={!!busy} onClick={() => post('stop' + r.id, `/admin/memberships/subscriptions/${r.id}/stop-renewals`, undefined, 'Retried.')}>{busy === 'stop' + r.id ? 'Retrying…' : r.blocked ? 'Checked — retry' : 'Retry now'}</button></div>)}
      {(o.stuck_events ?? []).length > 0 && <div className="banner" role="alert"><b>{o.stuck_events.length} Paystack membership event{o.stuck_events.length === 1 ? ' is' : 's are'} not processed yet.</b> {o.stuck_events.slice(0, 3).map((e: any) => `${e.event} (${e.outcome === 'gave_up' ? 'gave up' : `${e.attempts} attempt${e.attempts === 1 ? '' : 's'}`}${e.last_error ? `: ${e.last_error.replace(/[.!?]+$/, '')}` : ''})`).join('; ')}. Creston retries automatically; an event that gave up can be replayed from Payments diagnostics.</div>}
      <p className="tiny muted">Recurring revenue adds up the last amount each renewing member actually paid, net of partial refunds. Members who cancelled, whose renewal failed, whose renewal Creston is stopping after a refund or chargeback, or whose last payment was refunded in full or charged back, are not counted.</p>
      {b.plans?.length > 0 && <p className="tiny muted">Paystack plans: {b.plans.map((p: any) => `${tierName(p.tier)} ${naira(p.amount_kobo)} ${p.interval} (${p.plan_code})`).join(' · ')}</p>}
      <Tabs value={tab} onChange={setTab} tabs={[['members', `Members (${o.subscriptions.length})`], ['failed', `Failed renewals (${o.failed.length})`], ['cancelled', `Cancellations (${o.cancellations.length}${o.renewal_stops_pending ? `, ${o.renewal_stops_pending} pending at Paystack` : ''})`], ['payments', 'Payments'], ['tokens', 'Token credits'], ['reversals', `Refunds & disputes (${o.adjustments?.length ?? 0})`]]} />
      {tab === 'members' && subs(o.subscriptions)}
      {tab === 'failed' && <>{o.failed.length > 0 && <p className="small muted">Paystack does not retry failed membership charges. Each of these members has been emailed and can update their card or start a new subscription from their portal. They receive no new tokens until a payment succeeds.</p>}{subs(o.failed)}</>}
      {tab === 'cancelled' && <>{o.renewal_stops_pending > 0 && <p className="small muted">“Stopping renewal” means Creston has asked Paystack to stop charging after a full refund or lost chargeback, but Paystack has not confirmed it yet. Those members may still be charged until it does.</p>}{subs(o.cancellations)}</>}
      {tab === 'payments' && (o.payments.length === 0 ? <Empty>No membership payments yet.</Empty> : <Card><table className="tbl resp"><thead><tr><th>When</th><th>Member</th><th>For</th><th>Amount</th><th>Status</th></tr></thead><tbody>
        {o.payments.map((p: any) => <tr key={p.id}><td data-l="When" className="tiny">{fmtDateTime(p.paid_at ?? p.created_at)}</td><td data-l="Member">{p.email}</td>
          <td data-l="For">{tierName(p.tier)} · {p.kind === 'initial' ? 'first month' : 'renewal'}{p.period_start && p.period_end ? <div className="tiny muted">{fmtDate(p.period_start)} – {fmtDate(p.period_end)}</div> : null}<div className="tiny muted mono">{p.receipt_no ?? p.reference}</div></td>
          <td data-l="Amount">{naira(p.amount_kobo)}</td><td data-l="Status"><Pill m={PAY} s={p.status} />{p.failure_reason ? <div className="tiny muted">{p.failure_reason}</div> : null}</td></tr>)}
      </tbody></table></Card>)}
      {tab === 'reversals' && ((o.adjustments ?? []).length === 0 ? <Empty>No refunds or chargebacks on membership payments.</Empty> : <>
        <p className="small muted">Read from Paystack. A full refund or a lost chargeback ends that payment’s period and reverses its tokens; tokens already spent are never taken below zero and are listed here as a shortfall. Partial refunds change nothing automatically. A dispute stays open — benefits suspended — until you record its outcome from the Paystack dashboard; Creston does not guess it from Paystack’s resolution field. Correct tokens on the client’s page if needed, then mark the record reviewed.</p>
        <Card><table className="tbl resp"><thead><tr><th>When</th><th>Member</th><th>Payment</th><th>Status</th><th>Tokens</th><th></th></tr></thead><tbody>
        {o.adjustments.map((a: any) => <tr key={a.id}><td data-l="When" className="tiny">{fmtDateTime(a.created_at)}</td><td data-l="Member">{a.email}</td>
          <td data-l="Payment"><div className="cellstack">{naira(a.amount_kobo)} of {naira(a.payment_kobo)}<div className="tiny muted mono">{a.receipt_no ?? a.reference}</div></div></td>
          <td data-l="Status"><div className="cellstack"><Pill m={ADJ} s={a.status} />{a.kind === 'dispute' && a.provider_status ? <div className="tiny muted">Paystack: {a.provider_status}</div> : null}{a.outcome_source === 'admin' && a.outcome_note ? <div className="tiny muted">Outcome recorded: {a.outcome_note}</div> : null}{a.status === 'won' && a.compensation_seconds > 0 ? <div className="tiny muted">{Math.round(a.compensation_seconds / 8640) / 10} days given back</div> : null}{a.needs_review ? <div className="tiny"><b>Needs review:</b> {a.review_reason}</div> : a.reviewed_at ? <div className="tiny muted">Reviewed {fmtDate(a.reviewed_at)}{a.review_note ? ` · ${a.review_note}` : ''}</div> : null}{a.reopened_count > 0 ? <div className="tiny">Reopened by the bank {a.reopened_count}×</div> : null}</div></td>
          <td data-l="Tokens"><div className="cellstack">{a.tokens_reversed ? `−${a.tokens_reversed}` : '—'}{a.token_shortfall ? <div className="tiny">{a.token_shortfall} already spent</div> : null}</div></td>
          <td><div className="row"><button className="btn btn--sm" disabled={!!busy} onClick={() => act(a.id, 'recheck')}>{busy === a.id + 'recheck' ? 'Checking…' : 'Check Paystack'}</button>{a.kind === 'dispute' && ['open', 'unresolved'].includes(a.status) ? <><button className="btn btn--sm" disabled={!!busy} onClick={() => outcome(a.id, 'won')}>Record won</button><button className="btn btn--sm" disabled={!!busy} onClick={() => outcome(a.id, 'lost')}>Record lost</button></>
            : a.needs_review && <button className="btn btn--sm" disabled={!!busy} onClick={() => act(a.id, 'review')}>Mark reviewed</button>}</div></td></tr>)}
        </tbody></table></Card></>)}
      {tab === 'tokens' && (o.token_allocations.length === 0 ? <Empty>No tokens credited from membership payments yet.</Empty> : <Card><table className="tbl resp"><thead><tr><th>When</th><th>Member</th><th>Added</th><th>Balance after</th></tr></thead><tbody>
        {o.token_allocations.map((t: any, i: number) => <tr key={i}><td data-l="When" className="tiny">{fmtDateTime(t.created_at)}</td><td data-l="Member">{t.email}</td><td data-l="Added">+{t.delta}</td><td data-l="Balance after">{t.balance_after}</td></tr>)}
      </tbody></table></Card>)}
    </main>
  );
}
