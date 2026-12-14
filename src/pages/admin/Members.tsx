import { useState } from 'react';
import { Card, Empty, Spinner, Stat, Tabs, useLoad } from '../../components/ui';
import { api, fmtDate, fmtDateTime, naira } from '../../lib/api';

const STATUS: Record<string, [string, string]> = {
  active: ['Active', 'sp--good'], non_renewing: ['Not renewing', 'sp--warn'], attention: ['Payment failed', 'sp--bad'],
  cancelled: ['Cancelled', ''], completed: ['Ended', ''], expired: ['Ended', ''], pending: ['Checkout open', ''],
};
const PAY: Record<string, [string, string]> = { paid: ['Paid', 'sp--good'], failed: ['Failed', 'sp--bad'], abandoned: ['Abandoned', ''], needs_review: ['Needs review', 'sp--warn'], pending: ['Pending', ''] };
const tierName = (t: string) => (t === 'arc' ? 'Arc' : t === 'crest' ? 'Crest' : t);
const Pill = ({ m, s }: { m: Record<string, [string, string]>; s: string }) => <span className={`sp ${m[s]?.[1] ?? ''}`}>{m[s]?.[0] ?? s}</span>;

/**
 * Membership subscriptions: who is a member, what they pay, failed renewals, cancellations, payments and token credits.
 * All amounts are recorded payments. Card numbers, Paystack email tokens and authorization codes never reach this page.
 */
export default function Members() {
  const d = useLoad(() => api('/admin/memberships/billing'), []); const [tab, setTab] = useState<'members' | 'failed' | 'cancelled' | 'payments' | 'tokens'>('members');
  if (d.loading) return <Spinner />;
  if (d.error || !d.data) return <main className="page"><Empty>{d.error ?? 'Not available'}</Empty></main>;
  const o = d.data; const b = o.billing;
  const subs = (rows: any[]) => rows.length === 0 ? <Empty>Nothing here.</Empty> : (
    <Card><table className="tbl resp"><thead><tr><th>Member</th><th>Plan</th><th>Status</th><th>Paid through</th><th>Next payment</th><th>Tokens</th></tr></thead><tbody>
      {rows.map((s: any) => <tr key={s.id}>
        <td data-l="Member"><div>{s.name ?? '—'}</div><div className="tiny muted">{s.email}</div></td>
        <td data-l="Plan">{tierName(s.tier)} · {naira(s.amount_kobo)}/mo{s.card_last4 ? <div className="tiny muted">{s.card_brand ?? 'card'} •••• {s.card_last4}{s.card_expiring_at ? ' · expiring' : ''}</div> : null}</td>
        <td data-l="Status"><Pill m={STATUS} s={s.status} />{s.last_failure_at && s.status === 'attention' ? <div className="tiny muted">since {fmtDate(s.last_failure_at)}{s.last_failure_reason ? ` · ${s.last_failure_reason}` : ''}</div> : null}{s.cancel_requested_at ? <div className="tiny muted">cancelled {fmtDate(s.cancel_requested_at)}</div> : null}{!s.linked && s.status !== 'pending' ? <div className="tiny muted">not yet linked to Paystack</div> : null}</td>
        <td data-l="Paid through">{s.paid_through ? fmtDate(s.paid_through) : '—'}</td>
        <td data-l="Next payment">{s.status === 'active' && s.next_payment_date ? fmtDate(s.next_payment_date) : '—'}</td>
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
        <Stat l="Collected, last 30 days" n={naira(o.collected_30d_kobo)} /><Stat l="Failed renewals" n={o.failed.length} />
      </div>
      <p className="tiny muted">Recurring revenue adds up the last amount each renewing member actually paid. Members who cancelled, or whose renewal failed, are not counted.</p>
      {b.plans?.length > 0 && <p className="tiny muted">Paystack plans: {b.plans.map((p: any) => `${tierName(p.tier)} ${naira(p.amount_kobo)} ${p.interval} (${p.plan_code})`).join(' · ')}</p>}
      <Tabs value={tab} onChange={setTab} tabs={[['members', `Members (${o.subscriptions.length})`], ['failed', `Failed renewals (${o.failed.length})`], ['cancelled', `Cancellations (${o.cancellations.length})`], ['payments', 'Payments'], ['tokens', 'Token credits']]} />
      {tab === 'members' && subs(o.subscriptions)}
      {tab === 'failed' && <>{o.failed.length > 0 && <p className="small muted">Paystack does not retry failed membership charges. Each of these members has been emailed and can update their card or start a new subscription from their portal. They receive no new tokens until a payment succeeds.</p>}{subs(o.failed)}</>}
      {tab === 'cancelled' && subs(o.cancellations)}
      {tab === 'payments' && (o.payments.length === 0 ? <Empty>No membership payments yet.</Empty> : <Card><table className="tbl resp"><thead><tr><th>When</th><th>Member</th><th>For</th><th>Amount</th><th>Status</th></tr></thead><tbody>
        {o.payments.map((p: any) => <tr key={p.id}><td data-l="When" className="tiny">{fmtDateTime(p.paid_at ?? p.created_at)}</td><td data-l="Member">{p.email}</td>
          <td data-l="For">{tierName(p.tier)} · {p.kind === 'initial' ? 'first month' : 'renewal'}{p.period_start && p.period_end ? <div className="tiny muted">{fmtDate(p.period_start)} – {fmtDate(p.period_end)}</div> : null}<div className="tiny muted mono">{p.receipt_no ?? p.reference}</div></td>
          <td data-l="Amount">{naira(p.amount_kobo)}</td><td data-l="Status"><Pill m={PAY} s={p.status} />{p.failure_reason ? <div className="tiny muted">{p.failure_reason}</div> : null}</td></tr>)}
      </tbody></table></Card>)}
      {tab === 'tokens' && (o.token_allocations.length === 0 ? <Empty>No tokens credited from membership payments yet.</Empty> : <Card><table className="tbl resp"><thead><tr><th>When</th><th>Member</th><th>Added</th><th>Balance after</th></tr></thead><tbody>
        {o.token_allocations.map((t: any, i: number) => <tr key={i}><td data-l="When" className="tiny">{fmtDateTime(t.created_at)}</td><td data-l="Member">{t.email}</td><td data-l="Added">+{t.delta}</td><td data-l="Balance after">{t.balance_after}</td></tr>)}
      </tbody></table></Card>)}
    </main>
  );
}
