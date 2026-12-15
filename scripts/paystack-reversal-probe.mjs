// Read-only check of Paystack TEST MODE refund and dispute data against what Creston expects.
//
//   node --env-file-if-exists=.env scripts/paystack-reversal-probe.mjs            → lists recent refunds and disputes (shape only)
//   node --env-file-if-exists=.env scripts/paystack-reversal-probe.mjs <reference> → also looks up refunds for that transaction reference
//
// Safety:
//  • Uses PAYSTACK_SECRET_KEY from your environment and REFUSES to run with a live key (sk_live_…). Test mode only.
//  • Only GET requests: it never creates a refund, never resolves a dispute and never touches a subscription.
//  • Never prints the key. Prints field NAMES and types, statuses and amounts; emails, names, card data and tokens are redacted.
//  • Touches no database.
//
// What it answers: whether GET /refund?reference=… and GET /dispute and GET /dispute/:id return the fields Creston reads
// (server/lib/paystack.ts listRefunds / fetchDispute), and which dispute "status" and "resolution" values Paystack actually uses.

const key = process.env.PAYSTACK_SECRET_KEY ?? '';
const base = 'https://api.paystack.co';
const say = (s = '') => console.log(s);
if (!key) { say('✗ PAYSTACK_SECRET_KEY is not set (put a TEST key in your local .env). Nothing was requested.'); process.exit(1); }
if (!key.startsWith('sk_test_')) { say('✗ This probe only runs with a Paystack TEST key (sk_test_…). Nothing was requested.'); process.exit(1); }

const SENSITIVE = /email|phone|name|first_name|last_name|authorization|bin|last4|signature|token|account|ip_address|metadata|customer_code|bank/i;
function shape(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : [];
  if (typeof v === 'object') {
    if (depth > 3) return '{…}';
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SENSITIVE.test(k) ? `<${x === null ? 'null' : typeof x}, redacted>` : shape(x, depth + 1)]));
  }
  return typeof v;
}
async function get(path) {
  const r = await fetch(base + path, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.status) throw new Error(`${path.split('?')[0]} → HTTP ${r.status}${j?.message ? `: ${String(j.message).slice(0, 120)}` : ''}`);
  return j.data;
}
const ref = process.argv[2];
let ok = true;
try {
  const refunds = await get(`/refund?perPage=5${ref ? `&reference=${encodeURIComponent(ref)}` : ''}`);
  say(`Refunds${ref ? ` for ${ref}` : ' (latest 5)'}: ${Array.isArray(refunds) ? refunds.length : 'not a list'}`);
  if (Array.isArray(refunds)) for (const r of refunds) say(`  id=${r.id} status=${r.status} amount=${r.amount} (${typeof r.amount}) currency=${r.currency} transaction=${typeof r.transaction === 'object' ? `{id:${r.transaction?.id}, reference:${r.transaction?.reference}}` : r.transaction}`);
  if (Array.isArray(refunds) && refunds[0]) say('  shape: ' + JSON.stringify(shape(refunds[0])));
  if (ref && Array.isArray(refunds) && refunds.some((r) => (typeof r.transaction === 'object' ? r.transaction?.reference : r.transaction_reference) && (typeof r.transaction === 'object' ? r.transaction?.reference : r.transaction_reference) !== ref))
    { ok = false; say('  ⚠ Paystack returned refunds for OTHER transactions — the "reference" filter is not applied; Creston filters by reference itself, but check this.'); }
} catch (e) { ok = false; say(`✗ refunds: ${e.message}`); }
try {
  const disputes = await get('/dispute?perPage=5');
  say(`\nDisputes (latest 5): ${Array.isArray(disputes) ? disputes.length : 'not a list'}`);
  if (Array.isArray(disputes)) for (const d of disputes) {
    say(`  id=${d.id} status=${d.status} resolution=${d.resolution ?? 'null'} refund_amount=${d.refund_amount ?? 'null'} transaction=${typeof d.transaction === 'object' ? `{id:${d.transaction?.id}, reference:${d.transaction?.reference}, status:${d.transaction?.status}}` : d.transaction}`);
  }
  if (Array.isArray(disputes) && disputes[0]) {
    const one = await get(`/dispute/${encodeURIComponent(disputes[0].id)}`);
    say('  GET /dispute/:id shape: ' + JSON.stringify(shape(one)));
  }
} catch (e) { ok = false; say(`✗ disputes: ${e.message}`); }
say(ok ? '\nDone. Compare the fields above with listRefunds/fetchDispute in server/lib/paystack.ts.' : '\nFinished with problems (see above).');
process.exit(ok ? 0 : 1);
