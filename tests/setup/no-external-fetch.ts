import { afterAll } from 'vitest';
/**
 * Automated tests must never reach a real external service (Gemini, Paystack, Resend, R2 ...): every provider is a local stand-in.
 * This wraps the global fetch for every test file. A request to any host other than this machine is REFUSED (it fails like a network
 * error, so nothing leaves the machine) and the test file then FAILS in afterAll, naming the host, so the leak cannot pass unnoticed.
 * It covers fetch (how the Gemini, Paystack and Resend clients send). Clients built on node:http are not covered by this guard.
 */
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const realFetch = globalThis.fetch;
const blocked: string[] = [];
globalThis.fetch = ((input: any, init?: any) => {
  let host = '';
  try { host = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).hostname; } catch { /* not an absolute URL: let fetch report it */ }
  if (host && !LOCAL.has(host)) { blocked.push(host); return Promise.reject(new TypeError(`fetch failed: external host ${host} is blocked in tests`)); }
  return realFetch(input, init);
}) as typeof fetch;
afterAll(() => {
  if (blocked.length) throw new Error(`This test file tried to reach external host(s): ${[...new Set(blocked)].join(', ')}. Tests must use local stand-ins only.`);
});
