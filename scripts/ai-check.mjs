// Verify the Google Gemini integration with ONE real request against a SYNTHETIC enquiry.
//
//   npm run ai:check              → explains what it would do and exits (no request, no cost)
//   npm run ai:check -- --yes     → makes ONE real API request (may incur a small charge on your Google AI account if the project is on a paid plan)
//
// Safety:
//  • Needs GEMINI_API_KEY (from your .env or environment — never pasted anywhere else) and your explicit --yes.
//  • Uses a throw-away IN-MEMORY database; it never touches DATABASE_URL, real customers or real data.
//  • The enquiry is invented ("Example Bakery"); no customer information is sent.
//  • Never prints the key. Exit code 0 only if the request succeeded, the model's JSON passed the strict schema, and the usage ledger recorded it.
//
// Before running this, check the key's project in Google AI Studio: use a PAID-tier project (free-tier prompts may be used to improve Google's products — see docs/AI.md) and set a spend cap.

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const say = (s = '') => console.log(s);
const stop = (code, ...lines) => { for (const l of lines) say(l); process.exit(code); };

say('\nCreston — Gemini integration check\n');
if (!process.env.GEMINI_API_KEY) stop(1, '✗ GEMINI_API_KEY is not set. Put it in your local .env (never in chat or Git) and run again.', '  No request was made.');
if (['false', '0', 'no', 'off'].includes((process.env.AI_ENABLED ?? '').trim().toLowerCase())) stop(1, '✗ AI_ENABLED is switched off in your environment — there is nothing to verify. Remove it or set it to true.', '  No request was made.');
if (!yes) stop(1,
  '  This check makes ONE real request to the Google Gemini API using your key, on a synthetic enquiry (no customer data), and records it in a throw-away in-memory ledger.',
  '  (A transient failure may trigger one retry: at most TWO requests in total.)',
  `  Model: ${process.env.AI_MODEL || 'gemini-3.5-flash-lite'} · output (including any thinking) capped at 6000 tokens per request · it may incur a small charge if your Google project is on a paid plan.`,
  '  First confirm in Google AI Studio that the key belongs to a paid-tier project with a spend cap (free-tier prompts may be used to improve Google products).',
  '', '  To proceed, run again with:  npm run ai:check -- --yes', '  No request was made.');

// A verification harness must never run against real data: force the embedded in-memory database.
delete process.env.DATABASE_URL;
process.env.NODE_ENV = 'development';

const { config } = await import('../server/config.ts');
const { openDb } = await import('../server/lib/db.ts');
const { runAssessment, latestAssessment } = await import('../server/lib/assess.ts');
const { aiStatus } = await import('../server/lib/aiUsage.ts');
const { PROMPT_VERSION } = await import('../server/lib/ai.ts');

// Isolation is verified, not assumed. openDb() prefers DATABASE_URL over its `memory` option and would run migrations against whatever it points at,
// so refuse to go on unless no connection string is configured BEFORE opening anything, and unless the database we got is the embedded one AFTER.
if (process.env.DATABASE_URL || config.databaseUrl) stop(1, '✗ A DATABASE_URL is still configured. This check only ever uses a throw-away in-memory database, so it refuses to continue.', '  No database was opened and no request was made.');
const db = await openDb({ memory: true });
if (db.kind !== 'pglite') { await db.close?.(); stop(1, `✗ Expected the embedded in-memory database but got "${db.kind}". Refusing to continue.`, '  No request was made.'); }
let failed = false;
const check = (ok, good, bad) => { say(`${ok ? '  ✓' : '  ✗'} ${ok ? good : bad}`); if (!ok) failed = true; };
try {
  const u = await db.one(`insert into users (email) values ('synthetic-check@example.invalid') returning id`);
  const e = await db.one(`insert into enquiries (ref, user_id, category, status, custom_requirements) values ('CRS-AICHECK', $1, 'business_website', 'submitted', $2) returning id`,
    [u.id, 'SYNTHETIC TEST ENQUIRY (not a real customer). A five-page website for a fictional bakery called "Example Bakery": home, menu, about, gallery and contact, with a contact form. The owner will supply photos.']);
  say(`  Sending one request (model ${config.aiModel}, prompt ${PROMPT_VERSION})…`);
  const t0 = Date.now();
  const r = await runAssessment(db, e.id, null, { trigger: 'ai_check' });
  say(`  Finished in ${((Date.now() - t0) / 1000).toFixed(1)} s.\n`);

  check(r.source === 'ai' && r.ai.status === 'used', 'The model answered and its JSON passed the strict assessment schema (source = ai).', `No AI assessment was produced: ${r.ai.status}${r.ai.errorClass ? ` (${r.ai.errorClass})` : ''}. ${r.note ?? ''}`);
  const a = await latestAssessment(db, e.id);
  if (r.source === 'ai') {
    check(a.source === 'ai' && typeof a.summary === 'string' && a.summary.length > 0 && a.complexity.length > 0, 'The assessment was stored with a summary and complexity scores.', 'The stored assessment is incomplete.');
    say(`      summary: ${String(a.summary).slice(0, 140)}${a.summary.length > 140 ? '…' : ''}`);
  }
  const rows = await db.query(`select attempt, status, error_class, http_status, model, provider_model, input_tokens, output_tokens, counted_tokens, cached, duration_ms, request_id, prompt_version, assessment_id from ai_usage order by attempt`);
  check(rows.length >= 1, `The usage ledger recorded ${rows.length} attempt(s).`, 'The usage ledger recorded nothing.');
  for (const x of rows) say(`      attempt ${x.attempt}: ${x.status}${x.error_class ? ` (${x.error_class})` : ''} · HTTP ${x.http_status ?? '—'} · requested ${x.model} · served ${x.provider_model ?? '—'} · tokens in/out ${x.input_tokens ?? '—'}/${x.output_tokens ?? '—'}${x.cached ? ' (cached prompt)' : ''} · ${x.duration_ms ?? '—'} ms · request id ${x.request_id ?? '—'}`);
  const ok = rows.find((x) => x.status === 'ok');
  if (ok) {
    check(ok.input_tokens > 0 && ok.output_tokens > 0, 'Token usage was captured from the provider response.', 'Token usage was missing from the response.');
    check(ok.assessment_id === r.id && ok.prompt_version === PROMPT_VERSION, 'The ledger row is linked to the assessment and records the prompt version.', 'The ledger row is not linked correctly.');
  }
  const s = await aiStatus(db); say(`      counted against today's in-memory budget: ${s.tokensUsedToday.toLocaleString('en')} tokens (limit ${s.dailyTokenBudget.toLocaleString('en')})`);
} catch (e) {
  failed = true; say(`  ✗ The check could not complete: ${String(e?.message ?? e).slice(0, 200)}`);
} finally { await db.close(); }

say(failed
  ? '\n✗ Verification FAILED. The application still works (it falls back to the rules-based assessment), but real AI analysis is not verified. Check the lines above.'
  : '\n✓ Verified: one real request succeeded, was validated, and was recorded. (This proves the integration for the model and key used here; it does not test every failure mode.)');
process.exit(failed ? 2 : 0);
