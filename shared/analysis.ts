import { Answers, Category } from './questionnaire';
import { Requirement, requirementKeys } from './requirements';

export const DIMENSIONS = ['frontend', 'backend', 'database', 'authentication', 'integrations', 'automation', 'security', 'infrastructure'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export type ComplexityScore = { dimension: Dimension; score: number; reasoning: string };
export type Risk = {
  kind: 'missing' | 'conflict' | 'timeline' | 'dependency' | 'responsibility' | 'security' | 'scope' | 'complexity' | 'budget' | 'assets';
  severity: 'low' | 'medium' | 'high';
  title: string;
  detail: string;
  recommendation: string;
};
export type ClarificationSeed = { key: string; question: string; reason: string };

const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n)));

/** Explainable 1–5 rules-based complexity. Complexity is NOT price. */
export function scoreComplexity(category: Category, answers: Answers, reqs: Requirement[]): ComplexityScore[] {
  const confirmed = requirementKeys(reqs, 'confirmed');
  const inferred = requirementKeys(reqs, 'inferred');
  const present = (k: string) => confirmed.has(k) || inferred.has(k);
  const val = (q: string) => answers[q]?.values?.[0];
  const pages = (answers.pages?.values?.length ?? 0) + (answers.pages?.other ? answers.pages.other.split(/[,;\n]/).filter((x) => x.trim()).length : 0);
  const out: ComplexityScore[] = [];
  const add = (dimension: Dimension, base: number, notes: string[]) => out.push({ dimension, score: clamp(base), reasoning: notes.join(' ') });

  // frontend
  {
    const baseMap: Record<Category, number> = { business_website: 2, portfolio: 2, ecommerce: 3, real_estate: 3, booking: 3, web_app: 3, custom_software: 3, other: 2 };
    let s = baseMap[category]; const n = [`Baseline for ${category.replace('_', ' ')}: ${s}.`];
    if (pages > 12) { s += 1; n.push(`${pages} pages requested.`); }
    if (present('immersive_3d') || answers.design_pref?.values?.includes('cinematic_3d')) { s += 1; n.push('Immersive 3D / cinematic motion requested.'); }
    if (present('virtual_tours') || present('map_search')) { s += 1; n.push('Rich media / map interaction.'); }
    add('frontend', s, n);
  }
  // backend
  {
    const baseMap: Record<Category, number> = { business_website: 1, portfolio: 1, ecommerce: 2, real_estate: 2, booking: 3, web_app: 3, custom_software: 4, other: 2 };
    let s = baseMap[category]; const n = [`Baseline: ${s}.`];
    for (const [k, why] of [['user_accounts', 'Accounts'], ['online_payments', 'Payments'], ['admin_dashboard', 'Admin dashboard'], ['workflows', 'Workflows'], ['realtime', 'Real-time'], ['multi_tenant', 'Multi-tenancy']] as const)
      if (present(k)) { s += 1; n.push(`${why} add server logic.`); }
    add('backend', s, n);
  }
  // database
  {
    const dbMap: Record<string, number> = { none: 1, simple: 2, structured: 3, heavy: 4 };
    const v = val('database'); let s = v ? dbMap[v] ?? 3 : 3; const n = [v ? `Client data scale: ${v}.` : 'Data scale unknown — assumed structured (3).'];
    for (const k of ['inventory', 'variants', 'multi_tenant', 'vendors', 'agent_accounts', 'data_migration']) if (present(k)) { s += 1; n.push(`${k.replace('_', ' ')} adds relational depth.`); break; }
    add('database', s, n);
  }
  // authentication
  {
    let s = 1; const n: string[] = [];
    if (present('user_accounts')) { s = 3; n.push('User accounts required.'); } else n.push('No accounts needed.');
    if (present('roles') || present('agent_accounts') || present('admin_dashboard')) { s = Math.max(s, 4); n.push('Role-based access.'); }
    if (present('multi_tenant') || present('mfa') || val('permissions') === 'granular') { s = 5; n.push('Multi-tenant / MFA / granular permissions.'); }
    add('authentication', s, n);
  }
  // integrations
  {
    const ids = [...confirmed].filter((k) => k.startsWith('int_') || k.startsWith('sw_') || k.startsWith('provider:') || k === 'ship_carrier_api');
    const c = ids.length + (present('online_payments') ? 1 : 0);
    const s = c === 0 ? 1 : c === 1 ? 2 : c <= 3 ? 3 : c <= 5 ? 4 : 5;
    add('integrations', s, [`${c} external integration point(s).`]);
  }
  // automation
  {
    const keys = ['workflows', 'reminders', 'notifications', 'subscriptions', 'saved_searches', 'crm_leads', 'cancellations'];
    const c = keys.filter(present).length; add('automation', c === 0 ? 1 : c + 1, [`${c} automated behaviour(s) implied.`]);
  }
  // security
  {
    let s = 1; const n: string[] = [];
    if (present('user_accounts')) { s += 1; n.push('Accounts expose personal data.'); }
    if (present('online_payments')) { s += 2; n.push('Payments require verified, tamper-proof handling.'); }
    if (present('audit_trail') || present('mfa') || present('data_protection')) { s += 1; n.push('Explicit compliance requirements.'); }
    if (present('multi_tenant') || val('permissions') === 'granular') { s += 1; n.push('Tenant / record isolation.'); }
    if (present('file_upload')) { s += 1; n.push('File upload attack surface.'); }
    add('security', s, n.length ? n : ['Static content; minimal attack surface.']);
  }
  // infrastructure
  {
    let s = 1; const n: string[] = [];
    if (present('realtime')) { s += 1; n.push('Real-time needs persistent connections.'); }
    if (val('database') === 'heavy') { s += 1; n.push('Heavy data.'); }
    if (present('multi_tenant')) { s += 1; n.push('Multi-tenant ops.'); }
    if (present('file_upload')) { s += 1; n.push('Object storage required.'); }
    if (present('immersive_3d')) { s += 0; n.push('3D assets need CDN-friendly delivery.'); }
    add('infrastructure', s, n.length ? n : ['Standard static + API hosting.']);
  }
  return out;
}

export function overallComplexity(scores: { score: number }[]): number {
  if (!scores.length) return 3;
  return clamp(scores.reduce((a, b) => a + b.score, 0) / scores.length + 0.25);
}

/** Rule-based risk + conflict detection. AI may add more; these always run. */
export function detectRisks(category: Category, answers: Answers, reqs: Requirement[], overall: number): Risk[] {
  const risks: Risk[] = [];
  const keys = (s: Parameters<typeof requirementKeys>[1]) => requirementKeys(reqs, s);
  const confirmed = keys('confirmed'), declined = keys('not_required'), missing = reqs.filter((r) => r.status === 'missing');
  const val = (q: string) => answers[q]?.values?.[0];

  if (val('timeline') === 'asap' && overall >= 4)
    risks.push({ kind: 'timeline', severity: 'high', title: 'Timeline likely unrealistic', detail: `Delivery under 3 weeks requested for a complexity ${overall}/5 project.`, recommendation: 'Propose a phased release or extend the timeline.' });
  if ((val('budget') === 'lt_500k' || val('budget') === '500k_1_5m') && overall >= 4)
    risks.push({ kind: 'budget', severity: 'high', title: 'Budget may not match scope', detail: 'Stated budget is low relative to the assessed complexity.', recommendation: 'Discuss a reduced first phase.' });
  if (category === 'ecommerce' && declined.has('online_payments'))
    risks.push({ kind: 'conflict', severity: 'high', title: 'E-commerce without online payments', detail: 'Category is e-commerce but online payments were declined.', recommendation: 'Confirm whether orders are placed by enquiry, bank transfer or on delivery.' });
  if (declined.has('user_accounts') && (confirmed.has('roles') || confirmed.has('agent_accounts') || confirmed.has('multi_tenant') || confirmed.has('vendors')))
    risks.push({ kind: 'conflict', severity: 'high', title: 'Accounts declined but role features requested', detail: 'Roles / agents / vendors need authenticated users.', recommendation: 'Clarify who signs in and why.' });
  if (val('database') === 'none' && (confirmed.has('inventory') || confirmed.has('user_accounts') || confirmed.has('online_payments')))
    risks.push({ kind: 'conflict', severity: 'medium', title: 'Minimal data stated but data-driven features requested', detail: 'Inventory, accounts or payments require persistent records.', recommendation: 'Revisit the data-scale answer.' });
  if (missing.length)
    risks.push({ kind: 'missing', severity: missing.length > 4 ? 'high' : 'medium', title: `${missing.length} requirement(s) unresolved`, detail: missing.slice(0, 6).map((m) => m.label).join('; '), recommendation: 'Send approved clarification questions before quoting.' });
  if ([...confirmed].some((k) => k.startsWith('int_') || k.startsWith('provider:') || k.startsWith('sw_') || k === 'ship_carrier_api'))
    risks.push({ kind: 'dependency', severity: 'medium', title: 'Third-party dependencies', detail: 'Delivery depends on external accounts, APIs or approvals (e.g. payment merchant approval, courier API keys).', recommendation: 'Ask the client to start account/KYC procedures immediately; agree who owns these accounts.' });
  if (['custom_software', 'web_app'].includes(category) && !confirmed.has('roles') && !answers.user_roles?.values?.length)
    risks.push({ kind: 'responsibility', severity: 'medium', title: 'User roles undefined', detail: 'Who may do what has not been specified.', recommendation: 'Run a short roles-and-permissions workshop.' });
  if (val('brand') === 'none' || answers.brand?.unsure)
    risks.push({ kind: 'assets', severity: 'low', title: 'Brand assets may be incomplete', detail: 'No finished logo / brand material yet.', recommendation: 'Agree whether brand design is in or out of scope; request assets early.' });
  if (confirmed.has('online_payments') || confirmed.has('user_accounts'))
    risks.push({ kind: 'security', severity: 'medium', title: 'Personal / financial data handling', detail: 'The system will hold personal and payment-related data.', recommendation: 'Plan for NDPA-aligned data handling, secure sessions and server-side payment verification.' });
  if (overall >= 4)
    risks.push({ kind: 'complexity', severity: 'medium', title: 'Complexity may be underestimated', detail: 'High-complexity projects usually surface hidden requirements after discovery.', recommendation: 'Allow a paid discovery phase or contingency.' });
  return risks;
}

/** Questions to ask when information is missing. Prioritised, capped so clients are not overwhelmed. */
export function clarificationSeeds(reqs: Requirement[], max = 6): ClarificationSeed[] {
  const seeds: ClarificationSeed[] = [];
  for (const r of reqs.filter((x) => x.status === 'missing')) {
    const key = r.key.replace(/^info:/, '');
    seeds.push({ key: r.key, question: `Could you tell me more about: ${r.label.replace(/\?$/, '')}?`, reason: r.detail ?? 'Missing information' });
    if (seeds.length >= max) break;
    void key;
  }
  return seeds;
}
