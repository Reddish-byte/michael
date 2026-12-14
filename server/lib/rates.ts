import { z } from 'zod';

/**
 * USD exchange rates for DISPLAYING membership prices in a visitor's currency. Nothing is charged from these.
 * The server fetches one public source at most once every 12 hours (single-flight, 5 s timeout) and keeps the
 * result in memory, so visitors' browsers never contact a third party and the Content-Security-Policy stays closed.
 * If the source fails, the last good rates are served (marked stale); with none at all the API answers 503 and the
 * site shows prices in USD.
 */
export const RATES_SOURCE_URL = 'https://open.er-api.com/v6/latest/USD';
export const SUPPORTED_CURRENCIES = ['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD', 'XOF', 'EGP', 'RWF', 'UGX', 'TZS', 'AED', 'INR'] as const;
const FRESH_MS = 12 * 3_600_000;
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
const TIMEOUT_MS = 5_000;

const Source = z.object({
  result: z.literal('success'),
  base_code: z.literal('USD'),
  time_last_update_unix: z.number().optional(),
  rates: z.record(z.string(), z.number()),
});

type Snapshot = { rates: Record<string, number>; fetchedAt: number; sourceUpdatedAt: number | null };
let cache: Snapshot | null = null;
let lastFailureAt = 0;
let inflight: Promise<Snapshot | null> | null = null;
let fetcher: typeof fetch = (...a) => fetch(...a);

/** Tests only: replace the network call and clear the cache. */
export function __setRatesFetcherForTests(f: typeof fetch | null) { fetcher = f ?? ((...a) => fetch(...a)); cache = null; lastFailureAt = 0; inflight = null; }

async function fetchSnapshot(): Promise<Snapshot | null> {
  try {
    const res = await fetcher(RATES_SOURCE_URL, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const body = Source.parse(await res.json());
    const rates: Record<string, number> = {};
    for (const c of SUPPORTED_CURRENCIES) {
      const v = c === 'USD' ? 1 : body.rates[c];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e6) rates[c] = v;
    }
    if (!rates.USD || Object.keys(rates).length < 2) throw new Error('no usable rates');
    lastFailureAt = 0;
    return { rates, fetchedAt: Date.now(), sourceUpdatedAt: body.time_last_update_unix ? body.time_last_update_unix * 1000 : null };
  } catch (e: any) {
    lastFailureAt = Date.now();
    console.warn('[rates] exchange-rate refresh failed; serving', cache ? 'the last good rates' : 'no rates (USD only)', '-', String(e?.message ?? e).slice(0, 120));
    return null;
  }
}

export async function getRates(): Promise<(Snapshot & { stale: boolean }) | null> {
  const now = Date.now();
  if (cache && now - cache.fetchedAt < FRESH_MS) return { ...cache, stale: false };
  if (lastFailureAt && now - lastFailureAt < RETRY_AFTER_FAILURE_MS) return cache ? { ...cache, stale: true } : null;
  inflight ??= fetchSnapshot().then((s) => { if (s) cache = s; return s; }).finally(() => { inflight = null; });
  const fresh = await inflight;
  if (fresh) return { ...fresh, stale: false };
  return cache ? { ...cache, stale: true } : null;
}
