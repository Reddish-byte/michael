// Safe sandbox configuration check:  npm run paystack:check
// Reads .env (via --env-file), validates the Paystack settings and makes ONE harmless read-only call
// (verify of a made-up reference — moves no money). NEVER prints a key or secret.
const env = process.env;
const key = env.PAYSTACK_SECRET_KEY ?? ''; const wh = env.PAYSTACK_WEBHOOK_SECRET ?? '';
const mode = env.PAYMENT_MODE ?? 'paystack';
const base = env.PAYSTACK_BASE_URL && env.NODE_ENV !== 'production' ? env.PAYSTACK_BASE_URL.replace(/\/$/, '') : 'https://api.paystack.co';
const line = (ok, text) => console.log(`${ok === true ? '  ✓' : ok === false ? '  ✗' : '  •'} ${text}`);
let bad = 0; const fail = (t) => { bad++; line(false, t); };

console.log('\nCreston — Paystack sandbox configuration check\n');
line(null, `PAYMENT_MODE = ${mode}`);
if (mode === 'mock') { line(null, 'Mock mode: no Paystack calls are made. Switch PAYMENT_MODE=paystack to test the real sandbox.'); process.exit(0); }
if (!key) fail('PAYSTACK_SECRET_KEY is not set'); 
else if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(key)) fail('PAYSTACK_SECRET_KEY is not a valid Paystack secret key (expected sk_test_…)');
else if (key.startsWith('sk_live_') && env.ALLOW_LIVE_PAYMENTS !== 'true') fail('PAYSTACK_SECRET_KEY is a LIVE key (sk_live_…). This build is sandbox-only — use your sk_test_… key.');
else line(true, `PAYSTACK_SECRET_KEY looks like a ${key.startsWith('sk_test_') ? 'TEST' : 'LIVE'} key (${key.length} characters)`);
if (!wh) fail('PAYSTACK_WEBHOOK_SECRET is not set (webhooks will be rejected; the return-page verification still works)');
else line(wh.startsWith('whsec_'), `PAYSTACK_WEBHOOK_SECRET is set (${wh.startsWith('whsec_') ? 'whsec_… format' : 'does NOT start with whsec_ — check it is the webhook signing secret'})`);
line(env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE !== 'true', `Legacy signature acceptance: ${env.PAYSTACK_ACCEPT_LEGACY_SIGNATURE === 'true' ? 'ENABLED (should be off unless a real test shows only the legacy header arrives)' : 'off (recommended)'}`);
line(null, `APP_URL = ${env.APP_URL ?? 'http://localhost:5173 (default)'}  — Paystack redirects the customer back here`);

if (key && !bad) {
  try {
    const r = await fetch(`${base}/transaction/verify/creston-config-check-${Date.now()}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
    if (r.status === 404) line(true, 'Paystack accepted the key (an unknown reference correctly returned "not found")');
    else if (r.status === 401 || r.status === 403) fail(`Paystack rejected the key (HTTP ${r.status}). Copy the TEST secret key again from the dashboard.`);
    else line(false, `Unexpected answer from Paystack (HTTP ${r.status})`);
  } catch { fail('Could not reach Paystack (network/firewall?)'); }
}
console.log(bad ? `\n${bad} problem(s) found.\n` : '\nConfiguration looks good. Next: run the app and make a test payment (see docs/PAYSTACK_SANDBOX.md).\n');
process.exit(bad ? 1 : 0);
