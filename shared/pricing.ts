import { Answers, Category } from './questionnaire';
import { Requirement } from './requirements';

export type CatalogueItem = {
  code: string;
  kind: 'base' | 'page' | 'feature' | 'integration' | 'service' | 'maintenance';
  label: string;
  description?: string;
  unit_price_kobo: number;
  unit: string;
  effort_days: number;
  active: boolean;
};

export type PricingRules = {
  deposit_pct: number; // e.g. 70
  included_pages: number;
  complexity_adjustment_pct: Record<string, number>; // "1".."5" → % of subtotal, shown as its own line
  effort_multiplier: Record<string, number>; // "1".."5"
  hours_per_day: number;
};

/** The standard commencement deposit. Locked: not editable through rules or quotation edits. */
export const STANDARD_DEPOSIT_PCT = 70;

export const DEFAULT_RULES: PricingRules = {
  deposit_pct: 70,
  included_pages: 5,
  complexity_adjustment_pct: { '1': 0, '2': 0, '3': 5, '4': 12, '5': 20 },
  effort_multiplier: { '1': 0.9, '2': 1, '3': 1.1, '4': 1.25, '5': 1.45 },
  hours_per_day: 7,
};

export type QuoteLine = {
  code: string | null;
  kind: string;
  label: string;
  qty: number;
  unit_price_kobo: number;
  total_kobo: number;
  effort_days: number;
  origin: 'catalogue' | 'rule' | 'custom';
};

export type QuoteDraft = {
  lines: QuoteLine[];
  subtotal_kobo: number;
  discount_kobo: number;
  total_kobo: number;
  deposit_pct: number;
  deposit_kobo: number;
  balance_kobo: number;
  effort_days: number;
  effort_hours: number;
  unpriced: { key: string; label: string }[];
  assumptions: string[];
};

/** Apply the 70/30 split in integer kobo. Deposit is rounded down; balance carries the remainder. */
export function splitPayment(totalKobo: number, depositPct: number) {
  const deposit = Math.floor((totalKobo * depositPct) / 100);
  return { deposit_kobo: deposit, balance_kobo: totalKobo - deposit };
}

export function countPages(answers: Answers): number {
  const a = answers.pages;
  if (!a) return 0;
  return (a.values?.length ?? 0) + (a.other ? a.other.split(/[,;\n]/).filter((x) => x.trim()).length : 0);
}

/**
 * Deterministic quote draft from CONFIRMED requirements only. Inferred requirements are listed as assumptions
 * and are never priced automatically. Features with no catalogue entry are reported as `unpriced` so the admin
 * adds a custom line — nothing is ever invented. Effort is computed independently of price.
 */
export function buildQuoteDraft(opts: {
  category: Category;
  answers: Answers;
  requirements: Requirement[];
  complexity: number;
  catalogue: CatalogueItem[];
  rules: PricingRules;
  discountKobo?: number;
}): QuoteDraft {
  const { category, answers, requirements, complexity, rules } = opts;
  const cat = new Map(opts.catalogue.filter((c) => c.active).map((c) => [c.code, c]));
  const lines: QuoteLine[] = [];
  const unpriced: { key: string; label: string }[] = [];
  const assumptions: string[] = [];

  const base = cat.get(`base.${category}`);
  if (base)
    lines.push({ code: base.code, kind: 'base', label: base.label, qty: 1, unit_price_kobo: base.unit_price_kobo, total_kobo: base.unit_price_kobo, effort_days: base.effort_days, origin: 'catalogue' });
  else unpriced.push({ key: `base.${category}`, label: `Base project (${category})` });

  const pages = countPages(answers);
  const extra = Math.max(0, pages - rules.included_pages);
  const pageItem = cat.get('page.extra');
  if (extra > 0 && pageItem)
    lines.push({ code: pageItem.code, kind: 'page', label: `Additional pages (${extra} beyond ${rules.included_pages} included)`, qty: extra, unit_price_kobo: pageItem.unit_price_kobo, total_kobo: extra * pageItem.unit_price_kobo, effort_days: extra * pageItem.effort_days, origin: 'catalogue' });

  for (const r of requirements) {
    if (r.status === 'inferred') { assumptions.push(`${r.label} (inferred — not priced until confirmed)`); continue; }
    if (r.status !== 'confirmed' || r.key.startsWith('page:') || r.key.startsWith('custom') || r.key.startsWith('provider:')) continue;
    const item = cat.get(`feat.${r.key}`) ?? cat.get(`int.${r.key}`);
    if (item) lines.push({ code: item.code, kind: item.kind, label: item.label, qty: 1, unit_price_kobo: item.unit_price_kobo, total_kobo: item.unit_price_kobo, effort_days: item.effort_days, origin: 'catalogue' });
    else unpriced.push({ key: r.key, label: r.label });
  }
  if (requirements.some((r) => r.key === 'custom_requirements' || r.key.startsWith('custom:')))
    assumptions.push('Client-written custom requirements need manual scoping and are not priced automatically.');

  let subtotal = lines.reduce((a, l) => a + l.total_kobo, 0);
  const pct = rules.complexity_adjustment_pct[String(complexity)] ?? 0;
  if (pct > 0 && subtotal > 0) {
    const adj = Math.round((subtotal * pct) / 100);
    lines.push({ code: null, kind: 'service', label: `Complexity adjustment (level ${complexity}, ${pct}%)`, qty: 1, unit_price_kobo: adj, total_kobo: adj, effort_days: 0, origin: 'rule' });
    subtotal += adj;
  }
  const discount = Math.min(opts.discountKobo ?? 0, subtotal);
  const total = subtotal - discount;
  const { deposit_kobo, balance_kobo } = splitPayment(total, STANDARD_DEPOSIT_PCT);
  const rawEffort = lines.reduce((a, l) => a + l.effort_days, 0);
  const effort_days = Math.round(rawEffort * (rules.effort_multiplier[String(complexity)] ?? 1) * 10) / 10;

  return { lines, subtotal_kobo: subtotal, discount_kobo: discount, total_kobo: total, deposit_pct: STANDARD_DEPOSIT_PCT, deposit_kobo, balance_kobo, effort_days, effort_hours: Math.round(effort_days * rules.hours_per_day), unpriced, assumptions };
}

/** Recompute totals from an (admin-edited) set of lines. Used when the admin adjusts a draft. */
export function totalsFromLines(lines: { qty: number; unit_price_kobo: number; effort_days?: number }[], discountKobo: number, depositPct: number) {
  const subtotal = lines.reduce((a, l) => a + Math.round(l.qty * l.unit_price_kobo), 0);
  const discount = Math.max(0, Math.min(discountKobo, subtotal));
  const total = subtotal - discount;
  return { subtotal_kobo: subtotal, discount_kobo: discount, total_kobo: total, deposit_pct: depositPct, ...splitPayment(total, depositPct) };
}

export const naira = (kobo: number) => '₦' + (kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
