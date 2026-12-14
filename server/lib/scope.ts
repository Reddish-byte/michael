import { QUESTIONS } from '../../shared/questionnaire';
import type { CatalogueItem } from '../../shared/pricing';

const SYN: Record<string, string[]> = {
  user_accounts: ['login', 'log in', 'sign up', 'signup', 'user account', 'register', 'member area'],
  online_payments: ['payment', 'pay online', 'checkout', 'paystack', 'flutterwave'],
  admin_dashboard: ['dashboard', 'admin panel'],
  blog: ['blog', 'articles'], reviews: ['review', 'rating'], wishlist: ['wishlist'], coupons: ['coupon', 'promo code', 'discount code'],
  calendar: ['calendar', 'availability'], reminders: ['reminder', 'sms reminder'], int_whatsapp: ['whatsapp'], int_analytics: ['analytics'],
  map_search: ['map search', 'map view'], int_maps: ['google map', 'maps'], virtual_tours: ['virtual tour', '3d tour'], immersive_3d: ['3d', 'webgl'],
  multi_currency: ['currency', 'dollars'], vendors: ['vendor', 'marketplace'], subscriptions: ['subscription', 'recurring'], reports: ['report', 'export to excel', 'csv export'],
  public_api: [' api '], file_upload: ['upload'], realtime: ['live chat', 'real-time', 'realtime'], notifications: ['notification'], cms: ['cms', 'edit content myself'],
  roles: ['roles', 'permission'], mfa: ['two-factor', '2fa', 'mfa'], crm_leads: ['crm', 'lead management'], gallery: ['gallery'], inventory: ['inventory', 'stock'],
  saved_searches: ['saved search'], mortgage_calc: ['mortgage'], int_sms: ['sms'], int_email: ['newsletter', 'mailchimp', 'email marketing'],
};
const REMOVE = /\b(remove|delete|drop|no longer need|don'?t need|take out|get rid of|cancel)\b/i;
const COSMETIC = /\b(colou?r|font|typo|spelling|text|wording|copy|image|photo|logo size|spacing|padding|margin|align|rename|tweak|button|heading)\b/i;
const NEWPAGE = /\b(add|new|another|extra)\b[^.]{0,30}\bpages?\b/i;

export type ScopeAnalysis = {
  classification: 'within_scope' | 'scope_change' | 'unclear';
  new_features: { key: string; label: string; price_kobo: number | null; effort_days: number | null }[];
  modified: { key: string; label: string }[];
  removed: { key: string; label: string }[];
  extra_pages: number;
  estimated_additional_kobo: number;
  estimated_additional_effort_days: number;
  notes: string[];
  method: 'keyword-rules';
};

/** Transparent keyword-rule comparison of a revision request against the approved scope. Always reviewed by the admin. */
export function analyseScopeChange(text: string, confirmedKeys: Set<string>, catalogue: CatalogueItem[]): ScopeAnalysis {
  const t = ` ${text.toLowerCase()} `;
  const cat = new Map(catalogue.filter((c) => c.active).map((c) => [c.code, c]));
  const labelOf = (k: string) => QUESTIONS.flatMap((q) => q.options ?? []).find((o) => o.value === k)?.label ?? QUESTIONS.find((q) => q.feature?.key === k)?.feature?.label ?? k;
  const res: ScopeAnalysis = { classification: 'unclear', new_features: [], modified: [], removed: [], extra_pages: 0, estimated_additional_kobo: 0, estimated_additional_effort_days: 0, notes: [], method: 'keyword-rules' };
  const removing = REMOVE.test(text);

  for (const [key, words] of Object.entries(SYN)) {
    if (!words.some((w) => t.includes(w))) continue;
    if (confirmedKeys.has(key)) { (removing ? res.removed : res.modified).push({ key, label: labelOf(key) }); continue; }
    if (removing) continue; // asking to remove something that was never in scope — nothing to do
    const item = cat.get(`feat.${key}`);
    res.new_features.push({ key, label: labelOf(key), price_kobo: item ? item.unit_price_kobo : null, effort_days: item ? item.effort_days : null });
    if (item) { res.estimated_additional_kobo += item.unit_price_kobo; res.estimated_additional_effort_days += item.effort_days; }
  }
  if (NEWPAGE.test(text)) {
    const page = cat.get('page.extra'); const m = text.match(/\b(\d+)\s+(?:new\s+|extra\s+|more\s+)?pages?\b/i);
    res.extra_pages = m ? Math.min(Number(m[1]), 30) : 1;
    if (page) { res.estimated_additional_kobo += res.extra_pages * page.unit_price_kobo; res.estimated_additional_effort_days += res.extra_pages * page.effort_days; }
  }
  const unpriced = res.new_features.filter((f) => f.price_kobo == null).length;
  if (unpriced) res.notes.push(`${unpriced} requested feature(s) have no catalogue price — add a custom line.`);
  if (res.new_features.length || res.extra_pages) res.classification = 'scope_change';
  else if (res.removed.length) { res.classification = 'scope_change'; res.notes.push('Removing scope may reduce the total; the admin decides any adjustment.'); }
  else if (res.modified.length || COSMETIC.test(text)) res.classification = 'within_scope';
  if (res.classification === 'unclear') res.notes.push('Could not map this request to a known feature. Needs a human read.');
  res.estimated_additional_effort_days = Math.round(res.estimated_additional_effort_days * 10) / 10;
  return res;
}

/**
 * What a CUSTOMER may see of a revision request's analysis — an explicit allow-list, applied on the server.
 * The full analysis (catalogue keys, price and effort estimates, internal notes, the detection method) is administrator-only: it reveals
 * how the studio prices work before any quotation exists. Only the human-readable labels of what the customer themselves asked for,
 * and the page count, are returned. Anything not named here is dropped, including any field added to the analysis in the future.
 */
export function customerRevisionAnalysis(a: any) {
  const labels = (xs: unknown) => (Array.isArray(xs) ? xs.map((x: any) => ({ label: typeof x?.label === 'string' ? x.label.slice(0, 200) : '' })).filter((x) => x.label) : []);
  return { new_features: labels(a?.new_features), modified: labels(a?.modified), removed: labels(a?.removed), extra_pages: Number.isInteger(a?.extra_pages) && a.extra_pages > 0 ? Math.min(a.extra_pages, 1000) : 0 };
}
export function customerRevision(rv: any) {
  return { id: rv.id, description: rv.description, classification: rv.classification, status: rv.status, change_quotation_id: rv.change_quotation_id ?? null, change_token: rv.change_token ?? null, created_at: rv.created_at, analysis: customerRevisionAnalysis(rv.analysis) };
}
