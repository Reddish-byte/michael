// Questionnaire definition — single source of truth shared by the API (validation, requirements
// engine) and the client (rendering). Every question supports custom answers.

export type Category =
  | 'business_website'
  | 'ecommerce'
  | 'real_estate'
  | 'portfolio'
  | 'booking'
  | 'web_app'
  | 'custom_software'
  | 'other';

export const CATEGORIES: { value: Category; label: string; blurb: string }[] = [
  { value: 'business_website', label: 'Business website', blurb: 'A premium presence for a company or service.' },
  { value: 'ecommerce', label: 'E-commerce', blurb: 'Sell products online with real checkout.' },
  { value: 'real_estate', label: 'Real estate', blurb: 'Listings, agents and property enquiries.' },
  { value: 'portfolio', label: 'Portfolio', blurb: 'Showcase work, a brand or a body of projects.' },
  { value: 'booking', label: 'Booking system', blurb: 'Appointments, reservations and scheduling.' },
  { value: 'web_app', label: 'Web application', blurb: 'A product, platform or portal with accounts.' },
  { value: 'custom_software', label: 'Custom software', blurb: 'Bespoke workflows, roles and integrations.' },
  { value: 'other', label: 'Something else', blurb: 'Tell me in your own words.' },
];

export type Opt = { value: string; label: string; hint?: string };

export type Question = {
  id: string;
  section: string;
  prompt: string;
  help?: string;
  type: 'single' | 'multi' | 'text';
  options?: Opt[];
  /** Offer an "Other" option with free text. */
  allowOther?: boolean;
  /** Offer "I'm not sure". */
  allowUnsure?: boolean;
  /** Allow skipping. Questions that are not optional and left unanswered become "missing" requirements. */
  optional?: boolean;
  /** Optional free-text note under any question. */
  allowNote?: boolean;
  /** Show only for these categories. Omit = all. */
  categories?: Category[];
  /** Show only when another question's answer includes one of these values. */
  dependsOn?: { question: string; includes: string[] };
  /** For yes/no questions: the capability this question confirms (yes) or rules out (no). */
  feature?: { key: string; label: string };
  /** Multi-select whose option values are feature keys. */
  featureOptions?: boolean;
};

const yn = (): Opt[] => [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
];

export const BUDGET_BANDS: Opt[] = [
  { value: 'lt_500k', label: 'Under ₦500k' },
  { value: '500k_1_5m', label: '₦500k – ₦1.5m' },
  { value: '1_5m_3m', label: '₦1.5m – ₦3m' },
  { value: '3m_7m', label: '₦3m – ₦7m' },
  { value: '7m_15m', label: '₦7m – ₦15m' },
  { value: 'gt_15m', label: '₦15m +' },
];

export const TIMELINES: Opt[] = [
  { value: 'asap', label: 'As soon as possible', hint: 'Under 3 weeks' },
  { value: '1m', label: 'Within a month' },
  { value: '2_3m', label: '2 – 3 months' },
  { value: '3_6m', label: '3 – 6 months' },
  { value: 'flexible', label: 'Flexible' },
];

const WEB: Category[] = ['business_website', 'ecommerce', 'real_estate', 'portfolio', 'booking'];

export const QUESTIONS: Question[] = [
  // ───────── Objectives
  {
    id: 'goals', section: 'Objectives', type: 'multi', allowOther: true, allowUnsure: true, allowNote: true,
    prompt: 'What should this project achieve for you?',
    options: [
      { value: 'more_customers', label: 'Win more customers or enquiries' },
      { value: 'sell_online', label: 'Sell online' },
      { value: 'automate_ops', label: 'Automate internal operations' },
      { value: 'present_brand', label: 'Present my brand at a higher level' },
      { value: 'launch_product', label: 'Launch a new product' },
      { value: 'replace_existing', label: 'Replace something that already exists' },
    ],
  },
  {
    id: 'existing_site', section: 'Objectives', type: 'single', optional: true, allowUnsure: false,
    prompt: 'Is there an existing website or system?', options: yn(),
  },
  {
    id: 'existing_url', section: 'Objectives', type: 'text', optional: true,
    prompt: 'Where can I see it?', help: 'A link, or describe what it is.',
    dependsOn: { question: 'existing_site', includes: ['yes'] },
  },

  // ───────── Category specific: websites
  {
    id: 'pages', section: 'Structure', type: 'multi', allowOther: true, allowUnsure: true, categories: WEB, featureOptions: false,
    prompt: 'Which pages do you expect?', help: 'Pick everything that applies. You can add your own.',
    options: [
      { value: 'home', label: 'Home' }, { value: 'about', label: 'About' }, { value: 'services', label: 'Services' },
      { value: 'portfolio', label: 'Work / gallery' }, { value: 'blog', label: 'Blog / news' }, { value: 'contact', label: 'Contact' },
      { value: 'faq', label: 'FAQ' }, { value: 'pricing', label: 'Pricing' }, { value: 'careers', label: 'Careers' },
      { value: 'legal', label: 'Legal / policies' },
    ],
  },

  // ───────── E-commerce
  {
    id: 'product_count', section: 'Store', type: 'single', allowUnsure: true, allowOther: true, categories: ['ecommerce'],
    prompt: 'Roughly how many products will you sell?',
    options: [
      { value: 'lt_50', label: 'Under 50' }, { value: '50_500', label: '50 – 500' },
      { value: '500_5000', label: '500 – 5,000' }, { value: 'gt_5000', label: '5,000+' },
    ],
  },
  {
    id: 'inventory', section: 'Store', type: 'single', allowUnsure: true, categories: ['ecommerce'], options: yn(),
    prompt: 'Do you need stock / inventory tracking?',
    feature: { key: 'inventory', label: 'Inventory & stock tracking' },
  },
  {
    id: 'variants', section: 'Store', type: 'single', allowUnsure: true, categories: ['ecommerce'], options: yn(),
    prompt: 'Do products come in variants (sizes, colours, etc.)?',
    feature: { key: 'variants', label: 'Product variants' },
  },
  {
    id: 'shipping', section: 'Store', type: 'multi', allowOther: true, allowUnsure: true, categories: ['ecommerce'], featureOptions: true,
    prompt: 'How will orders reach customers?',
    options: [
      { value: 'ship_flat', label: 'Flat-rate delivery' }, { value: 'ship_zones', label: 'Delivery zones / state-based rates' },
      { value: 'ship_pickup', label: 'Store pickup' }, { value: 'ship_international', label: 'International shipping' },
      { value: 'ship_carrier_api', label: 'Courier / logistics API' },
    ],
  },
  {
    id: 'ecom_extras', section: 'Store', type: 'multi', allowOther: true, optional: true, categories: ['ecommerce'], featureOptions: true,
    prompt: 'Any of these store features?',
    options: [
      { value: 'coupons', label: 'Coupons & discounts' }, { value: 'reviews', label: 'Product reviews' },
      { value: 'wishlist', label: 'Wishlists' }, { value: 'subscriptions', label: 'Subscriptions' },
      { value: 'multi_currency', label: 'Multiple currencies' }, { value: 'vendors', label: 'Multiple vendors / marketplace' },
    ],
  },

  // ───────── Real estate
  {
    id: 'listing_count', section: 'Listings', type: 'single', allowUnsure: true, allowOther: true, categories: ['real_estate'],
    prompt: 'How many property listings at launch?',
    options: [{ value: 'lt_25', label: 'Under 25' }, { value: '25_200', label: '25 – 200' }, { value: 'gt_200', label: '200+' }],
  },
  {
    id: 'agents', section: 'Listings', type: 'single', allowUnsure: true, categories: ['real_estate'], options: yn(),
    prompt: 'Will multiple agents manage listings?',
    feature: { key: 'agent_accounts', label: 'Agent accounts & listing ownership' },
  },
  {
    id: 're_features', section: 'Listings', type: 'multi', allowOther: true, allowUnsure: true, categories: ['real_estate'], featureOptions: true,
    prompt: 'Which property features do you need?',
    options: [
      { value: 'listing_search', label: 'Search & filters' }, { value: 'map_search', label: 'Map-based search' },
      { value: 'virtual_tours', label: 'Virtual tours / 3D' }, { value: 'mortgage_calc', label: 'Mortgage calculator' },
      { value: 'saved_searches', label: 'Saved searches & alerts' }, { value: 'enquiry_forms', label: 'Property enquiry forms' },
      { value: 'crm_leads', label: 'Lead management' }, { value: 'property_mgmt', label: 'Property management back-office' },
    ],
  },

  // ───────── Portfolio
  {
    id: 'portfolio_features', section: 'Showcase', type: 'multi', allowOther: true, allowUnsure: true, categories: ['portfolio'], featureOptions: true,
    prompt: 'How should the work be presented?',
    options: [
      { value: 'gallery', label: 'Gallery / grid' }, { value: 'case_studies', label: 'Detailed case studies' },
      { value: 'immersive_3d', label: 'Immersive 3D / motion' }, { value: 'blog', label: 'Writing / blog' },
      { value: 'cms', label: 'Self-managed content' },
    ],
  },

  // ───────── Booking
  {
    id: 'booking_features', section: 'Booking', type: 'multi', allowOther: true, allowUnsure: true, categories: ['booking'], featureOptions: true,
    prompt: 'What must the booking system handle?',
    options: [
      { value: 'calendar', label: 'Availability calendar' }, { value: 'staff', label: 'Multiple staff / providers' },
      { value: 'service_pricing', label: 'Services with pricing' }, { value: 'deposits', label: 'Deposits at booking' },
      { value: 'reminders', label: 'Email / SMS reminders' }, { value: 'cancellations', label: 'Cancellations & rescheduling' },
      { value: 'resources', label: 'Rooms / resources' },
    ],
  },

  // ───────── Web app
  {
    id: 'app_type', section: 'Product', type: 'single', allowOther: true, allowUnsure: true, categories: ['web_app'],
    prompt: 'What kind of product is it?',
    options: [
      { value: 'saas', label: 'SaaS product' }, { value: 'marketplace', label: 'Marketplace' }, { value: 'portal', label: 'Client / member portal' },
      { value: 'dashboard', label: 'Dashboard / analytics' }, { value: 'internal_tool', label: 'Internal tool' },
    ],
  },
  {
    id: 'app_features', section: 'Product', type: 'multi', allowOther: true, allowUnsure: true, categories: ['web_app'], featureOptions: true,
    prompt: 'Which capabilities are needed?',
    options: [
      { value: 'roles', label: 'User roles & permissions' }, { value: 'realtime', label: 'Real-time updates' },
      { value: 'notifications', label: 'Notifications' }, { value: 'file_upload', label: 'File uploads' },
      { value: 'reports', label: 'Reports & exports' }, { value: 'public_api', label: 'Public API' },
      { value: 'multi_tenant', label: 'Multiple organisations (multi-tenant)' }, { value: 'workflows', label: 'Approval workflows' },
    ],
  },

  // ───────── Custom software
  {
    id: 'workflows', section: 'Workflows', type: 'text', categories: ['custom_software'], allowUnsure: true,
    prompt: 'Describe the process this software should run.', help: 'Who does what, in what order? Rough notes are fine.',
  },
  {
    id: 'user_roles', section: 'Workflows', type: 'multi', allowOther: true, allowUnsure: true, categories: ['custom_software'],
    prompt: 'Who will use it?',
    options: [
      { value: 'admin', label: 'Administrators' }, { value: 'manager', label: 'Managers' }, { value: 'staff', label: 'Staff' },
      { value: 'customer', label: 'Customers' }, { value: 'vendor', label: 'Vendors' }, { value: 'auditor', label: 'Auditors' },
    ],
  },
  {
    id: 'permissions', section: 'Workflows', type: 'single', allowOther: true, allowUnsure: true, categories: ['custom_software'],
    prompt: 'How detailed are permissions?',
    options: [
      { value: 'simple', label: 'Everyone sees the same' }, { value: 'role_based', label: 'By role' },
      { value: 'granular', label: 'Granular, per record / department' },
    ],
  },
  {
    id: 'sw_integrations', section: 'Workflows', type: 'multi', allowOther: true, allowUnsure: true, categories: ['custom_software'], featureOptions: true,
    prompt: 'What must it connect to?',
    options: [
      { value: 'sw_erp', label: 'ERP' }, { value: 'sw_accounting', label: 'Accounting software' }, { value: 'sw_hr', label: 'HR / payroll' },
      { value: 'sw_existing_db', label: 'An existing database' }, { value: 'sw_hardware', label: 'Hardware / devices' },
    ],
  },
  {
    id: 'data_migration', section: 'Workflows', type: 'single', allowUnsure: true, categories: ['custom_software', 'web_app'], options: yn(),
    prompt: 'Is existing data being migrated in?',
    feature: { key: 'data_migration', label: 'Data migration' },
  },
  {
    id: 'compliance', section: 'Workflows', type: 'multi', allowOther: true, allowUnsure: true, optional: true, categories: ['custom_software', 'web_app'], featureOptions: true,
    prompt: 'Any compliance or security requirements?',
    options: [
      { value: 'audit_trail', label: 'Audit trail' }, { value: 'mfa', label: 'Multi-factor authentication' },
      { value: 'data_protection', label: 'Data-protection compliance (NDPA)' },
    ],
  },

  // ───────── Other
  {
    id: 'other_describe', section: 'Objectives', type: 'text', categories: ['other'],
    prompt: 'Describe what you have in mind.', help: 'No wrong answers. I will ask follow-ups where needed.',
  },

  // ───────── Common capability questions
  {
    id: 'accounts', section: 'Capabilities', type: 'single', allowUnsure: true, options: yn(),
    prompt: 'Will visitors need to create accounts?',
    feature: { key: 'user_accounts', label: 'User accounts & authentication' },
  },
  {
    id: 'admin_dash', section: 'Capabilities', type: 'single', allowUnsure: true, options: yn(),
    prompt: 'Do you need an admin dashboard to manage content or data yourself?',
    feature: { key: 'admin_dashboard', label: 'Admin dashboard' },
  },
  {
    id: 'payments', section: 'Capabilities', type: 'single', allowUnsure: true, options: yn(),
    prompt: 'Will the site take online payments?',
    feature: { key: 'online_payments', label: 'Online payments' },
  },
  {
    id: 'payment_providers', section: 'Capabilities', type: 'multi', allowOther: true, allowUnsure: true,
    dependsOn: { question: 'payments', includes: ['yes'] },
    prompt: 'Which payment methods?',
    options: [
      { value: 'paystack', label: 'Paystack' }, { value: 'flutterwave', label: 'Flutterwave' }, { value: 'stripe', label: 'Stripe' },
      { value: 'bank_transfer', label: 'Bank transfer' }, { value: 'pay_on_delivery', label: 'Pay on delivery' },
    ],
  },
  {
    id: 'database', section: 'Capabilities', type: 'single', allowUnsure: true, allowOther: true,
    prompt: 'How much data will the system manage?',
    options: [
      { value: 'none', label: 'Almost none — content only' }, { value: 'simple', label: 'Simple records (forms, enquiries)' },
      { value: 'structured', label: 'Structured, relational data' }, { value: 'heavy', label: 'Large or complex data' },
    ],
  },
  {
    id: 'integrations', section: 'Capabilities', type: 'multi', allowOther: true, optional: true, featureOptions: true,
    prompt: 'Third-party services to connect?',
    options: [
      { value: 'int_whatsapp', label: 'WhatsApp' }, { value: 'int_email', label: 'Email marketing' }, { value: 'int_crm', label: 'CRM' },
      { value: 'int_analytics', label: 'Analytics' }, { value: 'int_maps', label: 'Maps' }, { value: 'int_sms', label: 'SMS' },
      { value: 'int_social', label: 'Social media feeds' },
    ],
  },

  // ───────── Identity
  {
    id: 'brand', section: 'Brand & design', type: 'single', allowUnsure: true, allowOther: true,
    prompt: 'What brand material exists today?',
    options: [
      { value: 'full', label: 'Full brand guidelines' }, { value: 'logo', label: 'Logo and colours' }, { value: 'none', label: 'Nothing yet' },
    ],
  },
  {
    id: 'design_pref', section: 'Brand & design', type: 'multi', allowOther: true, allowUnsure: true, allowNote: true,
    prompt: 'Which directions feel right?',
    options: [
      { value: 'minimal', label: 'Minimal & refined' }, { value: 'dark_bold', label: 'Dark & bold' }, { value: 'luxury', label: 'Luxury' },
      { value: 'corporate', label: 'Corporate & trustworthy' }, { value: 'playful', label: 'Playful' }, { value: 'cinematic_3d', label: 'Cinematic / 3D' },
    ],
  },

  // ───────── Commercial
  {
    id: 'budget', section: 'Budget & timeline', type: 'single', allowUnsure: true, options: BUDGET_BANDS, allowNote: true,
    prompt: 'What budget are you working with?', help: 'A range helps me recommend the right scope. It is never a commitment.',
  },
  {
    id: 'timeline', section: 'Budget & timeline', type: 'single', allowUnsure: true, options: TIMELINES, allowOther: true,
    prompt: 'When do you need it?',
  },
];

export type Answer = {
  values?: string[];
  text?: string;
  other?: string;
  unsure?: boolean;
  skipped?: boolean;
  note?: string;
};

export type Answers = Record<string, Answer>;

export function isAnswered(a?: Answer): boolean {
  if (!a) return false;
  return !!(a.unsure || a.skipped || (a.values && a.values.length) || (a.text && a.text.trim()) || (a.other && a.other.trim()));
}

/** Questions visible for a category given the current answers (conditional logic). */
export function visibleQuestions(category: Category, answers: Answers): Question[] {
  return QUESTIONS.filter((q) => {
    if (q.categories && !q.categories.includes(category)) return false;
    if (q.dependsOn) {
      const a = answers[q.dependsOn.question];
      const picked = a?.values ?? [];
      if (!picked.some((v) => q.dependsOn!.includes.includes(v))) return false;
    }
    return true;
  });
}

export function validateAnswer(q: Question, a: Answer): string | null {
  if (a.values) {
    const allowed = new Set((q.options ?? []).map((o) => o.value));
    if (q.type === 'single' && a.values.length > 1) return 'Only one option allowed';
    for (const v of a.values) if (!allowed.has(v)) return `Unknown option "${v}"`;
  }
  if (a.other && !q.allowOther && q.type !== 'text') return 'This question does not accept a custom option';
  if ((a.text?.length ?? 0) > 4000 || (a.other?.length ?? 0) > 2000 || (a.note?.length ?? 0) > 2000) return 'Answer too long';
  if (a.unsure && !q.allowUnsure && q.type !== 'text') return 'Not-sure is not available here';
  return null;
}
