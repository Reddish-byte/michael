import { describe, expect, it } from 'vitest';
import { drainBackground, pendingBackground, trackBackground } from '../server/lib/background';

// The background-work tracker that graceful shutdown uses (server/index.ts). Pure timing logic: runs on every platform, Windows included.
const later = <T>(ms: number, value?: T, fail = false) => new Promise<T>((res, rej) => setTimeout(() => (fail ? rej(new Error('task failed')) : res(value as T)), ms));

describe('background work tracking (used by graceful shutdown)', () => {
  it('with nothing pending, the wait returns at once', async () => {
    const t0 = Date.now(); expect(await drainBackground(5000)).toEqual({ finished: true, stillRunning: 0 }); expect(Date.now() - t0).toBeLessThan(50);
  });

  it('waits for EVERY pending task — not just the first — then reports finished', async () => {
    const done: number[] = [];
    for (const ms of [50, 300, 150]) trackBackground(later(ms).then(() => { done.push(ms); }));
    expect(pendingBackground()).toBe(3);
    const t0 = Date.now(); const r = await drainBackground(5000);
    expect(r).toEqual({ finished: true, stillRunning: 0 }); expect(done.sort((a, b) => a - b)).toEqual([50, 150, 300]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290); expect(pendingBackground()).toBe(0);
  });

  it('never waits past the time limit: a task that never finishes is reported as still running', async () => {
    trackBackground(new Promise(() => {})); // never settles
    trackBackground(later(20));
    const t0 = Date.now(); const r = await drainBackground(400); const ms = Date.now() - t0;
    expect(r).toEqual({ finished: false, stillRunning: 1 }); expect(ms).toBeGreaterThanOrEqual(390); expect(ms).toBeLessThan(700);
    expect(await drainBackground(0)).toEqual({ finished: false, stillRunning: 1 }); // a zero (or negative) budget does not wait at all
    expect(await drainBackground(-5)).toEqual({ finished: false, stillRunning: 1 });
  });

  it('a failed task counts as finished, never makes the wait reject, and the caller\'s own error handling still runs', async () => {
    const before = pendingBackground(); const handled: string[] = [];
    trackBackground(later(30, undefined, true).catch((e: Error) => { handled.push(e.message); }));
    trackBackground(later(30, undefined, true)); // even without a caller .catch, tracking does not cause an unhandled rejection
    const r = await drainBackground(200);
    expect(r.stillRunning).toBe(before); expect(handled).toEqual(['task failed']);
  });

  it('a task started while shutdown is already waiting is waited for too (within the same limit)', async () => {
    const base = pendingBackground(); let second = false;
    trackBackground(later(50).then(() => { trackBackground(later(150).then(() => { second = true; })); }));
    const r = await drainBackground(2000);
    expect(second).toBe(true); expect(r.stillRunning).toBe(base);
  });
});
