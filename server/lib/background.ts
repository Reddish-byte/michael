/**
 * Background work started by a request but not awaited by it (today: the automatic assessment after an enquiry is submitted or its
 * clarifications are answered). Tracking it lets a graceful shutdown wait for that work BEFORE the database is closed, so an assessment
 * in progress is stored instead of failing with "database closed". The wait is always bounded: shutdown can never hang on it.
 */
const pending = new Set<Promise<void>>();

/** Track a background promise until it settles. Its outcome is not changed: the caller keeps handling its own errors (pass the full .catch chain). */
export function trackBackground(work: Promise<unknown>): void {
  const settled: Promise<void> = work.then(() => {}, () => {}).finally(() => { pending.delete(settled); });
  pending.add(settled);
}

export const pendingBackground = (): number => pending.size;

/**
 * Wait until every tracked task has settled, or until `timeoutMs` has passed — whichever comes first. Tasks started while waiting are
 * waited for too (within the same deadline). Never rejects. Returns whether everything finished and how many tasks are still running.
 */
export async function drainBackground(timeoutMs: number): Promise<{ finished: boolean; stillRunning: number }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (pending.size) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), left); });
    const r = await Promise.race([Promise.all([...pending]).then(() => 'done' as const), timedOut]);
    clearTimeout(timer);
    if (r === 'timeout') break;
  }
  return { finished: pending.size === 0, stillRunning: pending.size };
}
