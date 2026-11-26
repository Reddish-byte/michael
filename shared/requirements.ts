import { Answers, Category, QUESTIONS, isAnswered, visibleQuestions } from './questionnaire';

export type ReqStatus = 'confirmed' | 'inferred' | 'missing' | 'not_required';
export type Requirement = {
  key: string;
  label: string;
  status: ReqStatus;
  source: 'client_answer' | 'client_text' | 'rule' | 'unanswered';
  detail?: string;
  basis?: string[]; // keys/ids this was derived from
};

const splitOther = (s?: string) => (s ?? '').split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);

/**
 * Deterministic requirements intelligence. Confirmed = the client said so. Inferred = a rule says it is
 * technically implied (never auto-priced, never presented as client-requested). Missing = unanswered/unsure.
 * Not required = explicitly declined.
 */
export function deriveRequirements(category: Category, answers: Answers, custom: string): Requirement[] {
  const out = new Map<string, Requirement>();
  const put = (r: Requirement) => {
    const existing = out.get(r.key);
    // confirmed/not_required (client statements) always win over inferred/missing
    if (existing && (existing.status === 'confirmed' || existing.status === 'not_required') && r.status !== existing.status) return;
    out.set(r.key, r);
  };

  for (const q of visibleQuestions(category, answers)) {
    const a = answers[q.id];
    const answered = isAnswered(a);
    const labelOf = (v: string) => q.options?.find((o) => o.value === v)?.label ?? v;

    if (!answered || a?.unsure || (a?.skipped && !q.optional)) {
      if (!q.optional || a?.unsure) {
        put({
          key: q.feature ? q.feature.key : `info:${q.id}`,
          label: q.feature ? q.feature.label : q.prompt,
          status: 'missing',
          source: 'unanswered',
          detail: a?.unsure ? 'Client is not sure.' : a?.skipped ? 'Client skipped this.' : 'Not yet answered.',
          basis: [q.id],
        });
      }
      continue;
    }
    if (a?.skipped) continue;

    if (q.feature) {
      const v = a?.values?.[0];
      if (v === 'yes') put({ key: q.feature.key, label: q.feature.label, status: 'confirmed', source: 'client_answer', basis: [q.id] });
      if (v === 'no') put({ key: q.feature.key, label: q.feature.label, status: 'not_required', source: 'client_answer', basis: [q.id] });
    } else if (q.featureOptions) {
      for (const v of a?.values ?? [])
        put({ key: v, label: labelOf(v), status: 'confirmed', source: 'client_answer', basis: [q.id] });
    } else if (q.id === 'pages') {
      for (const v of a?.values ?? [])
        put({ key: `page:${v}`, label: `Page: ${labelOf(v)}`, status: 'confirmed', source: 'client_answer', basis: [q.id] });
    } else if (q.id === 'design_pref' && a?.values?.includes('cinematic_3d')) {
      put({ key: 'immersive_3d', label: 'Immersive 3D / motion', status: 'confirmed', source: 'client_answer', basis: [q.id] });
    } else if (q.id === 'payment_providers') {
      for (const v of a?.values ?? [])
        put({ key: `provider:${v}`, label: `Payment method: ${labelOf(v)}`, status: 'confirmed', source: 'client_answer', basis: [q.id] });
    }

    // Free-form answers are kept as confirmed-but-unstructured so nothing the client wrote is lost.
    const free = [...splitOther(a?.other), ...(q.type === 'text' ? [a?.text ?? ''] : [])].filter(Boolean);
    if (free.length) {
      if (q.id === 'pages') for (const f of splitOther(a?.other)) put({ key: `page:${f.toLowerCase()}`, label: `Page: ${f}`, status: 'confirmed', source: 'client_text', basis: [q.id] });
      else
        put({
          key: `custom:${q.id}`,
          label: `Client-specified (${q.prompt})`,
          status: 'confirmed',
          source: 'client_text',
          detail: free.join('; ').slice(0, 800),
          basis: [q.id],
        });
    }
  }

  if (custom.trim())
    put({ key: 'custom_requirements', label: 'Custom requirements (client written)', status: 'confirmed', source: 'client_text', detail: custom.trim().slice(0, 2000) });

  // ── Inference rules. Only fill gaps; never override client statements.
  const has = (k: string) => out.get(k)?.status === 'confirmed';
  const declined = (k: string) => out.get(k)?.status === 'not_required';
  const infer = (key: string, label: string, detail: string, basis: string[]) => {
    if (out.has(key)) return;
    put({ key, label, status: 'inferred', source: 'rule', detail, basis });
  };
  const needsAccounts = category === 'web_app' || category === 'custom_software' || has('agent_accounts') || has('roles') || has('multi_tenant') || has('vendors');

  if (needsAccounts && !declined('user_accounts')) infer('user_accounts', 'User accounts & authentication', 'Implied by the roles / product type selected.', ['category']);
  if (has('user_accounts') || out.get('user_accounts')?.status === 'inferred') infer('password_recovery', 'Account recovery & session security', 'Accounts require secure recovery and sessions.', ['user_accounts']);
  if (has('user_accounts') || has('reminders') || category === 'booking') infer('email_service', 'Transactional email service', 'Needed for verification, notifications or reminders.', ['user_accounts']);
  if (has('online_payments')) {
    infer('payment_verification', 'Server-side payment verification & webhooks', 'Payments must never be trusted from the browser.', ['online_payments']);
    infer('payment_reconciliation', 'Payment records & reconciliation', 'Needed to track paid / unpaid orders.', ['online_payments']);
  }
  if (category === 'ecommerce') {
    infer('product_catalogue', 'Product catalogue management', 'A store needs a way to maintain products.', ['category']);
    infer('cart_checkout', 'Cart & checkout flow', 'Core to e-commerce.', ['category']);
    infer('order_management', 'Order management', 'Orders must be tracked after payment.', ['category']);
  }
  if (category === 'real_estate') infer('listing_management', 'Listing management', 'Listings need to be created and maintained.', ['category']);
  if (has('agent_accounts')) infer('listing_ownership', 'Listing ownership & agent permissions', 'Agents should only edit their own listings.', ['agent_accounts']);
  if (category === 'booking') {
    infer('availability_engine', 'Availability engine', 'Bookings need availability rules.', ['category']);
    infer('double_booking_prevention', 'Double-booking prevention', 'Concurrent bookings must be handled safely.', ['category']);
  }
  if (has('admin_dashboard')) infer('admin_role', 'Admin role & protected admin area', 'A dashboard needs access control.', ['admin_dashboard']);
  if (has('workflows')) infer('workflow_engine', 'Workflow / approval state machine', 'Approvals imply defined states and transitions.', ['workflows']);
  if (has('file_upload')) infer('file_security', 'File validation & protected storage', 'Uploads need validation and access control.', ['file_upload']);
  if (has('crm_leads')) infer('lead_pipeline', 'Lead pipeline & statuses', 'Lead management implies pipeline states.', ['crm_leads']);

  return [...out.values()];
}

export function requirementKeys(reqs: Requirement[], status: ReqStatus): Set<string> {
  return new Set(reqs.filter((r) => r.status === status).map((r) => r.key));
}

export { QUESTIONS };
