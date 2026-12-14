import { useState } from 'react';
import { Link } from 'react-router-dom';
import { GlassButton } from '../../components/Glass';
import { TierMark } from '../../components/TierMark';
import { Card, errMsg, useLoad, useToast } from '../../components/ui';
import { api, fmtDate, fmtDateTime } from '../../lib/api';
import type { MyMembership } from '../../lib/membershipService';

const MARK_K: Record<string, number> = { dot: 0, arc: 0.5, crest: 1 };
const REASON: Record<string, string> = { monthly_refill: 'Monthly tokens', admin_grant: 'Added by Creston', admin_revoke: 'Removed by Creston', spend: 'Used on a change request', refund: 'Returned', subscription_payment: 'Paid membership month' };

/** Client overview: tier, balance, next refill, and the way to request a change. */
export function TokenBalanceCard({ m, onRequest }: { m: MyMembership; onRequest: () => void }) {
  return (
    <Card>
      <div className="row row--between"><h3>Membership · {m.tier_name}</h3><TierMark k={MARK_K[m.tier] ?? 0} activeK={MARK_K[m.tier] ?? 0} active={false} size={36} /></div>
      <div className="row" style={{ alignItems: 'baseline', gap: 10 }}><b style={{ fontSize: 34, fontFamily: 'var(--font-display)' }}>{m.token_balance}</b><span className="muted small">change token{m.token_balance === 1 ? '' : 's'} available</span></div>
      {m.billing?.subscription && ['active', 'non_renewing', 'attention'].includes(m.billing.subscription.status) && <p className="small muted">{m.billing.subscription.status === 'attention' ? 'Your last membership payment failed: no new tokens until it is paid.' : `${m.tokens_per_month} tokens arrive with each paid month (you can hold up to ${m.rollover_cap}).`}</p>}
      {m.next_refill_at && <p className="small muted">Next {m.tokens_per_month} token{m.tokens_per_month === 1 ? '' : 's'} on {fmtDate(m.next_refill_at)} (you can hold up to {m.rollover_cap}).</p>}
      {m.free_management_until && new Date(m.free_management_until) > new Date() && <p className="small muted">Free website management until {fmtDate(m.free_management_until)}.</p>}
      <div className="row">
        <GlassButton size="sm" variant="primary" onClick={onRequest}>Request a change</GlassButton>
        <Link className="btn btn--sm" to="/app/membership">{m.tier === 'dot' ? 'See membership' : 'Manage membership'}</Link>
      </div>
      {m.token_balance === 0 && <p className="tiny muted">No tokens right now: you can still request any change, and it will be reviewed and quoted as a one-off.</p>}
    </Card>
  );
}

/** The explicit choice on the change-request form. Nothing is deducted unless this is ticked. */
export function TokenChoice({ m, checked, onChange }: { m: MyMembership | null; checked: boolean; onChange: (v: boolean) => void }) {
  if (!m) return null;
  const none = m.token_balance < 1;
  return (
    <div className="token-choice">
      <label className="row small" style={{ gap: 10, cursor: none ? 'not-allowed' : 'pointer', opacity: none ? 0.6 : 1 }}>
        <input type="checkbox" checked={checked && !none} disabled={none} onChange={(e) => onChange(e.target.checked)} />
        <span>Use 1 change token for this request <span className="muted">({m.token_balance} available)</span></span>
      </label>
      <p className="tiny muted">{none
        ? 'You have no change tokens, so this request is reviewed as usual and any new work gets a change quotation.'
        : checked ? 'One token is taken when you send. If Creston finds this is new work rather than a change, you’ll get a quotation instead and the token comes back.' : 'Leave this unticked to send the request without using a token.'}</p>
    </div>
  );
}

/** Admin view on a client's project: tier, balance, ledger, and manual adjustments (always with a reason). */
export function AdminMembershipCard({ userId }: { userId: string }) {
  const toast = useToast();
  const m = useLoad(() => api(`/admin/memberships/${userId}`), [userId]);
  const [delta, setDelta] = useState(''); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  if (!m.data) return m.error ? <Card><p className="small muted">Membership: {m.error}</p></Card> : null;
  const x = m.data;
  const setTier = async (tier: string) => { setBusy(true); try { await api(`/admin/memberships/${userId}/tier`, { method: 'PUT', body: { tier } }); toast('Tier updated'); m.reload(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(false); } };
  const adjust = async () => { setBusy(true); try { await api(`/admin/memberships/${userId}/tokens`, { body: { delta: Number(delta), note } }); setDelta(''); setNote(''); toast('Tokens updated'); m.reload(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(false); } };
  return (
    <Card>
      <div className="row row--between"><h3>Client membership</h3><span className="small muted">{x.subscription?.locks_tier ? `Paid subscription · ${x.subscription.status.replace('_', ' ')}` : 'Not a paying member: the tier can be set here.'}</span></div>
      {x.subscription?.locks_tier && <p className="tiny muted">This client pays through Paystack, so the tier follows their subscription and can’t be changed here. See <Link className="link" to="/admin/members">Members</Link>.</p>}
      <div className="row">
        <div className="field" style={{ width: 170 }}><label htmlFor="adm-tier">Tier</label>
          <select id="adm-tier" className="select input--sm" value={x.tier} disabled={busy || !!x.subscription?.locks_tier} onChange={(e) => setTier(e.target.value)}><option value="dot">Dot</option><option value="arc">Arc</option><option value="crest">Crest</option></select></div>
        <div><span className="label">Balance</span><div><b style={{ fontSize: 24 }}>{x.token_balance}</b> <span className="small muted">tokens{x.next_refill_at ? ` · next refill ${fmtDate(x.next_refill_at)}` : ''}</span></div></div>
      </div>
      <div className="row">
        <div className="field" style={{ width: 110 }}><label htmlFor="adm-delta">Add / remove</label><input id="adm-delta" className="input input--sm" type="number" step="1" min={-50} max={50} value={delta} placeholder="+1 / -1" onChange={(e) => setDelta(e.target.value)} /></div>
        <div className="field" style={{ flex: 1, minWidth: 180 }}><label htmlFor="adm-note">Reason</label><input id="adm-note" className="input input--sm" value={note} maxLength={300} placeholder="e.g. Goodwill for the delay" onChange={(e) => setNote(e.target.value)} /></div>
        <GlassButton size="sm" disabled={busy || !delta || Number(delta) === 0 || note.trim().length < 3} onClick={adjust}>Apply</GlassButton>
      </div>
      {x.ledger.length > 0 && <details className="fold"><summary>Token history</summary>
        <table className="tbl resp small"><thead><tr><th>When</th><th>Change</th><th>Balance</th><th>Why</th></tr></thead><tbody>
          {x.ledger.map((l: any, i: number) => <tr key={i}><td data-l="When">{fmtDateTime(l.created_at)}</td><td data-l="Change">{l.delta > 0 ? `+${l.delta}` : l.delta}</td><td data-l="Balance">{l.balance_after}</td><td data-l="Why">{REASON[l.reason] ?? l.reason}{l.note ? ` · ${l.note}` : ''}{l.actor_email ? ` · ${l.actor_email}` : ''}</td></tr>)}
        </tbody></table></details>}
    </Card>
  );
}
