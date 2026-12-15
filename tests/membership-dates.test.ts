import { describe, expect, it } from 'vitest';
import { MEMBERSHIP_GRACE_MS, nextBillingDate, providerDateRelation, renewalPeriod } from '../shared/membership';

// Pure billing-date rules (UTC only). No database, no network.
const d = (s: string) => new Date(s);
const iso = (x: Date) => x.toISOString();
const H = 3_600_000;

describe('billing dates are counted from the anchor, clamped to each month and never drift', () => {
  it('31 January: 28 Feb (non-leap), 31 Mar, 30 Apr, 31 May', () => {
    const a = d('2027-01-31T09:15:00Z');
    let after = a; const got: string[] = [];
    for (let i = 0; i < 4; i++) { after = nextBillingDate(a, after); got.push(iso(after)); }
    expect(got).toEqual(['2027-02-28T09:15:00.000Z', '2027-03-31T09:15:00.000Z', '2027-04-30T09:15:00.000Z', '2027-05-31T09:15:00.000Z']);
  });
  it('leap year: 31 January 2028 → 29 February 2028; 29 February anchor → 29 Mar, 29 Apr', () => {
    expect(iso(nextBillingDate(d('2028-01-31T00:00:00Z'), d('2028-01-31T00:00:00Z')))).toBe('2028-02-29T00:00:00.000Z');
    const a = d('2028-02-29T12:00:00Z');
    expect(iso(nextBillingDate(a, a))).toBe('2028-03-29T12:00:00.000Z');
    expect(iso(nextBillingDate(a, d('2028-03-29T12:00:00Z')))).toBe('2028-04-29T12:00:00.000Z');
  });
  it('30- and 31-day months: 30 April → 30 May → 30 June; 31 August → 30 September → 31 October', () => {
    expect(iso(nextBillingDate(d('2027-04-30T00:00:00Z'), d('2027-04-30T00:00:00Z')))).toBe('2027-05-30T00:00:00.000Z');
    expect(iso(nextBillingDate(d('2027-04-30T00:00:00Z'), d('2027-05-30T00:00:00Z')))).toBe('2027-06-30T00:00:00.000Z');
    expect(iso(nextBillingDate(d('2027-08-31T00:00:00Z'), d('2027-08-31T00:00:00Z')))).toBe('2027-09-30T00:00:00.000Z');
    expect(iso(nextBillingDate(d('2027-08-31T00:00:00Z'), d('2027-09-30T00:00:00Z')))).toBe('2027-10-31T00:00:00.000Z');
  });
  it('year end: 31 December → 31 January next year', () => {
    expect(iso(nextBillingDate(d('2026-12-31T23:30:00Z'), d('2026-12-31T23:30:00Z')))).toBe('2027-01-31T23:30:00.000Z');
  });
  it('a period is never shorter than a week, even when the start is just before an anchor date', () => {
    const end = nextBillingDate(d('2027-01-15T00:00:00Z'), d('2027-02-14T00:00:00Z'));
    expect(iso(end)).toBe('2027-03-15T00:00:00.000Z');
  });
  it('is computed in UTC: a timestamp just after midnight UTC (still the previous day in Lagos-1h / Americas) keeps its UTC day', () => {
    expect(iso(nextBillingDate(d('2027-03-31T00:30:00Z'), d('2027-03-31T00:30:00Z')))).toBe('2027-04-30T00:30:00.000Z');
    expect(iso(nextBillingDate(d('2027-03-31T00:30:00+01:00'), d('2027-03-30T23:30:00Z')))).toBe('2027-04-30T23:30:00.000Z');
  });
});

describe('renewal periods and the 72-hour grace period', () => {
  const paid = d('2027-02-28T09:15:00Z'); const anchor = d('2027-01-31T09:15:00Z');
  it('on time or early: continues from paid_through to the next anchor date (no gap, no free time)', () => {
    for (const now of [d('2027-02-27T09:00:00Z'), d('2027-02-28T09:15:00Z')]) {
      expect(renewalPeriod({ paidThrough: paid, anchor, now })).toMatchObject({ start: paid, end: d('2027-03-31T09:15:00Z'), continuous: true });
    }
  });
  it('several hours late, and at 71h59m, is still continuous', () => {
    for (const h of [6, 71.98]) expect(renewalPeriod({ paidThrough: paid, anchor, now: new Date(paid.getTime() + h * H) })).toMatchObject({ start: paid, end: d('2027-03-31T09:15:00Z'), continuous: true });
  });
  it('exactly 72h late is the last moment of the grace period', () => {
    expect(renewalPeriod({ paidThrough: paid, anchor, now: new Date(paid.getTime() + MEMBERSHIP_GRACE_MS) }).continuous).toBe(true);
  });
  it('after the grace period, the new month starts at the payment and the anchor moves (no back-dated access)', () => {
    const now = new Date(paid.getTime() + MEMBERSHIP_GRACE_MS + 1000);
    const r = renewalPeriod({ paidThrough: paid, anchor, now });
    expect(r).toMatchObject({ start: now, anchor: now, continuous: false });
    expect(iso(r.end)).toBe('2027-04-03T09:15:01.000Z');
  });
  it('no previous period: starts now', () => {
    const now = d('2027-05-31T10:00:00Z');
    expect(renewalPeriod({ paidThrough: null, anchor: null, now })).toMatchObject({ start: now, end: d('2027-06-30T10:00:00Z'), continuous: false });
  });
});

describe("Paystack's next payment date", () => {
  const pt = d('2027-03-31T09:15:00Z'); const start = d('2027-02-28T09:15:00Z');
  it('within 72 hours of paid_through: follow Paystack', () => {
    expect(providerDateRelation(pt, start, d('2027-03-30T10:00:00Z'))).toBe('align');
    expect(providerDateRelation(pt, start, d('2027-04-03T09:15:00Z'))).toBe('align');
  });
  it('still pointing at the current period start: Paystack has not moved it on yet (ignored)', () => {
    expect(providerDateRelation(pt, start, d('2027-02-28T11:00:00Z'))).toBe('not_advanced');
  });
  it('anything else is a mismatch (flagged, never applied)', () => {
    expect(providerDateRelation(pt, start, d('2027-04-03T09:16:00Z'))).toBe('mismatch');
    expect(providerDateRelation(pt, start, d('2027-06-01T00:00:00Z'))).toBe('mismatch');
  });
  it('missing or identical dates change nothing', () => {
    expect(providerDateRelation(pt, start, null)).toBe('none');
    expect(providerDateRelation(null, start, pt)).toBe('none');
    expect(providerDateRelation(pt, start, new Date(pt))).toBe('same');
    expect(providerDateRelation(pt, start, new Date('garbage'))).toBe('none');
  });
});
