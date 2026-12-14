/**
 * Local-currency DISPLAY of membership prices (defined in USD). Nothing is charged from these numbers.
 * The visitor's currency is guessed from their time zone and language (no geo-IP service), can be overridden with the
 * switcher, and the choice is remembered. Rates come from our own /api/rates (the server caches the public source),
 * cached here for 12 hours; if they are unavailable the site falls back to the last cached rates, then to USD.
 */
export const CURRENCIES = ['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD'] as const;
export type Currency = (typeof CURRENCIES)[number];

const PICK_KEY = 'creston:currency';
const RATES_KEY = 'creston:rates';
const RATES_TTL_MS = 12 * 3_600_000;

const EURO_COUNTRIES = ['AT', 'BE', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK'];
const COUNTRY_CURRENCY: Record<string, Currency> = {
  NG: 'NGN', GB: 'GBP', GH: 'GHS', KE: 'KES', ZA: 'ZAR', CA: 'CAD', AU: 'AUD', US: 'USD',
  ...Object.fromEntries(EURO_COUNTRIES.map((c) => [c, 'EUR' as Currency])),
};
const ZONE_COUNTRY: Record<string, string> = {
  'Africa/Lagos': 'NG', 'Africa/Accra': 'GH', 'Africa/Nairobi': 'KE', 'Africa/Johannesburg': 'ZA', 'Europe/London': 'GB',
  'Europe/Dublin': 'IE', 'Europe/Paris': 'FR', 'Europe/Berlin': 'DE', 'Europe/Madrid': 'ES', 'Europe/Rome': 'IT', 'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE', 'Europe/Lisbon': 'PT', 'Europe/Vienna': 'AT', 'Europe/Helsinki': 'FI', 'Europe/Athens': 'GR',
  'America/Toronto': 'CA', 'America/Vancouver': 'CA', 'Australia/Sydney': 'AU', 'Australia/Melbourne': 'AU',
  'America/New_York': 'US', 'America/Chicago': 'US', 'America/Denver': 'US', 'America/Los_Angeles': 'US',
};

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode: nothing is remembered */ } };
const isCurrency = (v: unknown): v is Currency => typeof v === 'string' && (CURRENCIES as readonly string[]).includes(v);

export function detectCurrency(): Currency {
  const saved = read(PICK_KEY); if (isCurrency(saved)) return saved;
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const byZone = COUNTRY_CURRENCY[ZONE_COUNTRY[zone]]; if (byZone) return byZone;
  } catch { /* no Intl time zone */ }
  for (const lang of navigator.languages ?? [navigator.language]) {
    const region = lang?.split('-')[1]?.toUpperCase(); const c = region && COUNTRY_CURRENCY[region]; if (c) return c;
  }
  return 'USD';
}
export const saveCurrency = (c: Currency) => write(PICK_KEY, c);

export type Rates = Partial<Record<Currency, number>>;
export async function loadRates(): Promise<Rates | null> {
  let cached: { at: number; rates: Rates } | null = null;
  try { cached = JSON.parse(read(RATES_KEY) ?? 'null'); } catch { cached = null; }
  if (cached && Date.now() - cached.at < RATES_TTL_MS) return cached.rates;
  try {
    const res = await fetch('/api/rates', { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    const rates: Rates = {};
    for (const c of CURRENCIES) if (typeof body?.rates?.[c] === 'number' && body.rates[c] > 0) rates[c] = body.rates[c];
    write(RATES_KEY, JSON.stringify({ at: Date.now(), rates }));
    return rates;
  } catch {
    return cached?.rates ?? null; // stale beats nothing; null = show USD
  }
}

/** Rounds to clean numbers: naira to the nearest ₦500, other large-unit currencies to 10, everything else to 1. */
function clean(amount: number, currency: Currency) {
  const step = currency === 'NGN' ? 500 : amount >= 1000 ? 10 : 1;
  return Math.max(step, Math.round(amount / step) * step);
}

/** The display price. Falls back to USD whenever the chosen currency has no rate. */
export function formatPrice(usd: number, currency: Currency, rates: Rates | null): { text: string; currency: Currency } {
  if (usd <= 0) return { text: 'Free', currency };
  const rate = currency === 'USD' ? 1 : rates?.[currency];
  const cur: Currency = rate ? currency : 'USD';
  const amount = clean(usd * (rate ?? 1), cur);
  let text: string;
  try { text = new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(amount); }
  catch { text = `${cur} ${amount}`; }
  return { text, currency: cur };
}
