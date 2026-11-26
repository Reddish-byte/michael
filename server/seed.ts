import type { Db } from './lib/db';
import { DEFAULT_RULES } from '../shared/pricing';

// ⚠️ SEED PLACEHOLDERS. These are NOT your real rates. Replace every price in Admin → Pricing before issuing a quote.
const N = (naira: number) => naira * 100;
const base: [string, string, number, number][] = [
  ['business_website', 'Business website', 350_000, 8], ['portfolio', 'Portfolio website', 400_000, 9], ['ecommerce', 'E-commerce store', 900_000, 20],
  ['real_estate', 'Real-estate platform', 1_100_000, 24], ['booking', 'Booking system', 900_000, 20], ['web_app', 'Web application', 1_800_000, 35],
  ['custom_software', 'Custom software', 2_500_000, 50], ['other', 'Bespoke project (base)', 500_000, 10],
];
const feats: [string, string, string, number, number][] = [
  ['user_accounts', 'feature', 'User accounts & authentication', 250_000, 5], ['admin_dashboard', 'feature', 'Admin dashboard', 300_000, 6],
  ['online_payments', 'integration', 'Online payment integration', 200_000, 4], ['inventory', 'feature', 'Inventory & stock tracking', 180_000, 4],
  ['variants', 'feature', 'Product variants', 120_000, 3], ['ship_flat', 'feature', 'Flat-rate delivery', 60_000, 1], ['ship_zones', 'feature', 'Zone-based delivery rates', 120_000, 3],
  ['ship_pickup', 'feature', 'Store pickup', 40_000, 1], ['ship_international', 'feature', 'International shipping', 200_000, 4], ['ship_carrier_api', 'integration', 'Courier / logistics API', 220_000, 5],
  ['coupons', 'feature', 'Coupons & discounts', 90_000, 2], ['reviews', 'feature', 'Product reviews', 100_000, 2], ['wishlist', 'feature', 'Wishlists', 70_000, 1.5],
  ['subscriptions', 'feature', 'Subscriptions', 350_000, 7], ['multi_currency', 'feature', 'Multi-currency', 150_000, 3], ['vendors', 'feature', 'Multi-vendor marketplace', 800_000, 15],
  ['agent_accounts', 'feature', 'Agent accounts & listing ownership', 300_000, 6], ['listing_search', 'feature', 'Property search & filters', 180_000, 4], ['map_search', 'feature', 'Map-based search', 220_000, 4],
  ['virtual_tours', 'feature', 'Virtual tours / 3D', 400_000, 8], ['mortgage_calc', 'feature', 'Mortgage calculator', 60_000, 1], ['saved_searches', 'feature', 'Saved searches & alerts', 150_000, 3],
  ['enquiry_forms', 'feature', 'Property enquiry forms', 50_000, 1], ['crm_leads', 'feature', 'Lead management', 300_000, 6], ['property_mgmt', 'feature', 'Property management back-office', 700_000, 14],
  ['gallery', 'feature', 'Gallery / grid', 80_000, 2], ['case_studies', 'feature', 'Case study pages', 120_000, 3], ['immersive_3d', 'feature', 'Immersive 3D / motion', 600_000, 12],
  ['blog', 'feature', 'Blog / articles', 100_000, 2], ['cms', 'feature', 'Self-managed content (CMS)', 200_000, 4], ['calendar', 'feature', 'Availability calendar', 250_000, 5],
  ['staff', 'feature', 'Multiple staff / providers', 180_000, 4], ['service_pricing', 'feature', 'Services with pricing', 100_000, 2], ['deposits', 'feature', 'Booking deposits', 150_000, 3],
  ['reminders', 'feature', 'Email / SMS reminders', 120_000, 2.5], ['cancellations', 'feature', 'Cancellations & rescheduling', 100_000, 2], ['resources', 'feature', 'Rooms / resources', 150_000, 3],
  ['roles', 'feature', 'Roles & permissions', 250_000, 5], ['realtime', 'feature', 'Real-time updates', 350_000, 7], ['notifications', 'feature', 'Notifications', 120_000, 2.5],
  ['file_upload', 'feature', 'File uploads', 120_000, 2.5], ['reports', 'feature', 'Reports & exports', 250_000, 5], ['public_api', 'feature', 'Public API', 300_000, 6],
  ['multi_tenant', 'feature', 'Multi-tenancy', 900_000, 18], ['workflows', 'feature', 'Approval workflows', 500_000, 10], ['sw_erp', 'integration', 'ERP integration', 600_000, 12],
  ['sw_accounting', 'integration', 'Accounting integration', 350_000, 7], ['sw_hr', 'integration', 'HR / payroll integration', 450_000, 9], ['sw_existing_db', 'integration', 'Existing database integration', 300_000, 6],
  ['sw_hardware', 'integration', 'Hardware / device integration', 500_000, 10], ['audit_trail', 'feature', 'Audit trail', 200_000, 4], ['mfa', 'feature', 'Multi-factor authentication', 150_000, 3],
  ['data_protection', 'feature', 'Data-protection compliance work', 180_000, 3], ['data_migration', 'feature', 'Data migration', 300_000, 6],
  ['int_whatsapp', 'integration', 'WhatsApp integration', 80_000, 1.5], ['int_email', 'integration', 'Email-marketing integration', 70_000, 1.5], ['int_crm', 'integration', 'CRM integration', 150_000, 3],
  ['int_analytics', 'integration', 'Analytics setup', 40_000, 1], ['int_maps', 'integration', 'Maps integration', 60_000, 1], ['int_sms', 'integration', 'SMS integration', 90_000, 2], ['int_social', 'integration', 'Social feed integration', 60_000, 1],
];

export async function seed(db: Db) {
  const n = await db.one<{ c: number }>('select count(*)::int as c from service_catalogue');
  if (!n || n.c === 0) {
    await db.tx(async (q) => {
      const ins = (code: string, kind: string, label: string, price: number, unit: string, effort: number, desc: string) =>
        q.query('insert into service_catalogue (code, kind, label, description, unit_price_kobo, unit, effort_days) values ($1,$2,$3,$4,$5,$6,$7) on conflict (code) do nothing', [code, kind, label, desc, N(price), unit, effort]);
      const d = 'SEED PLACEHOLDER — replace with your real rate.';
      for (const [k, l, p, e] of base) await ins(`base.${k}`, 'base', l, p, 'project', e, d);
      await ins('page.extra', 'page', 'Additional page', 25_000, 'page', 0.5, d);
      for (const [k, kind, l, p, e] of feats) await ins(`feat.${k}`, kind, l, p, 'each', e, d);
      await ins('svc.discovery', 'service', 'Paid discovery workshop', 150_000, 'each', 3, d);
      await ins('svc.brand', 'service', 'Brand identity design', 400_000, 'each', 8, d);
      await ins('maint.monthly', 'maintenance', 'Monthly maintenance & support', 80_000, 'month', 2, d);
    });
  }
  for (const [k, v] of Object.entries(DEFAULT_RULES))
    await db.query('insert into pricing_rules (key, value, description) values ($1,$2::jsonb,$3) on conflict (key) do nothing', [k, JSON.stringify(v), 'Default']);

  const t = await db.one('select 1 from agreement_templates where key = $1', ['studio-services']);
  if (!t) await db.query('insert into agreement_templates (key, version, title, legal_review_status, clauses) values ($1,1,$2,$3,$4::jsonb)',
    ['studio-services', 'Digital Services Agreement', 'not_reviewed', JSON.stringify(AGREEMENT_CLAUSES)]);
}

/**
 * ⚠️ DRAFT — NOT LEGALLY REVIEWED. Plain-language starting point only. A qualified Nigerian commercial lawyer must
 * review and approve this before any real client accepts it. Items in [SQUARE BRACKETS] are for counsel to complete.
 * Placeholders in {{double braces}} are filled from the quotation.
 */
export const AGREEMENT_CLAUSES: { key: string; title: string; body: string }[] = [
  { key: 'parties', title: 'Parties and project', body: 'This agreement is between Creston (the "Studio") and {{client_name}}{{business_suffix}} (the "Client") for the project "{{project_name}}" (reference {{project_ref}}), based on quotation version {{quotation_version}}.' },
  { key: 'scope', title: '1. Scope', body: 'The Studio will deliver only the work described in the quotation scope:\n{{scope}}\nAnything not listed is outside scope and handled under "Scope changes".' },
  { key: 'deliverables', title: '2. Deliverables', body: 'The Studio will deliver:\n{{deliverables}}' },
  { key: 'payment', title: '3. Payment', body: 'The total fee is {{total}}. A deposit of {{deposit}} ({{deposit_pct}}%) is due on acceptance and must be verified before work begins. The balance of {{balance}} ({{balance_pct}}%) is due [ON COMPLETION / BEFORE LAUNCH — COUNSEL TO CONFIRM]. Payments are made through the payment provider shown at checkout and are confirmed only when verified by the Studio’s systems.' },
  { key: 'timelines', title: '4. Timelines', body: 'The estimated delivery time is {{timeline_weeks}} weeks from commencement. Commencement occurs only after this agreement is accepted and the deposit is verified.' },
  { key: 'client_responsibilities', title: '5. Client responsibilities', body: 'The Client will provide content, brand assets, access to required third-party accounts and timely feedback. The Client is responsible for the accuracy and legality of materials it supplies.' },
  { key: 'assets', title: '6. Client assets', body: 'The Client confirms it has the right to use all assets it uploads. The Studio will store them securely and use them only for this project.' },
  { key: 'revisions', title: '7. Revisions', body: 'Reasonable revisions to delivered work that stays within the agreed scope are included [NUMBER OF REVISION ROUNDS — COUNSEL / OWNER TO CONFIRM].' },
  { key: 'scope_changes', title: '8. Scope changes', body: 'Requests outside the agreed scope are assessed and quoted separately. No additional work begins until the Client accepts a written change quotation and any required payment is verified.' },
  { key: 'ip', title: '9. Intellectual property', body: 'On receipt of full payment, the Client owns the final deliverables created specifically for it, excluding third-party and open-source components (which remain under their licences) and the Studio’s pre-existing tools and know-how. The Studio may show the project in its portfolio unless the Client objects in writing. [COUNSEL TO CONFIRM]' },
  { key: 'cancellation', title: '10. Cancellation', body: 'Either party may cancel in writing. The Client remains liable for work completed and costs incurred up to the cancellation date. [NOTICE PERIOD — COUNSEL TO CONFIRM]' },
  { key: 'refunds', title: '11. Refunds', body: 'The deposit is non-refundable once work has commenced, except where the Studio fails to deliver as agreed. [COUNSEL TO CONFIRM]' },
  { key: 'delays', title: '12. Delays', body: 'Timelines extend by the period of any delay caused by the Client (late content, feedback or access) or by events outside the Studio’s reasonable control.' },
  { key: 'confidentiality', title: '13. Confidentiality', body: 'Each party will keep the other’s non-public information confidential and use it only for this project.' },
  { key: 'maintenance', title: '14. Maintenance', body: 'Hosting, maintenance and updates after launch are not included unless listed in the quotation.' },
  { key: 'support', title: '15. Support', body: 'Post-launch support is available as described in the quotation. [WARRANTY / BUG-FIX PERIOD — COUNSEL TO CONFIRM]' },
  { key: 'disputes', title: '16. Governing law and disputes', body: 'This agreement is governed by the laws of the Federal Republic of Nigeria. The parties will first try to resolve disputes in good faith, then by mediation, before any court proceedings. [VENUE / ARBITRATION — COUNSEL TO CONFIRM]' },
];
