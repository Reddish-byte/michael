// Preloaded (node --import) into the real server process by tests/lifecycle.test.ts ONLY. Nothing here leaves the machine:
//  - requests to the Gemini API get a LOCAL, valid generateContent answer after FAKE_GEMINI_DELAY_MS (simulates a slow AI call);
//  - requests to any other external host are refused; requests to this machine pass through.
const realFetch = globalThis.fetch;
const delay = Number(process.env.FAKE_GEMINI_DELAY_MS ?? 0);
const dims = ['frontend', 'backend', 'database', 'authentication', 'integrations', 'automation', 'security', 'infrastructure'];
const assessment = {
  summary: 'Stand-in AI summary for a bakery website.', technical_brief: { overview: 'Overview', functional_requirements: ['Home page'], deliverables: ['Website'] },
  risks: [], clarification_questions: [], opportunities: [{ title: 'Online ordering', rationale: 'later' }],
  complexity: dims.map((dimension) => ({ dimension, score: 2, reasoning: 'stand-in' })),
  architecture: { frontend: 'React', backend: 'Node', database: 'PostgreSQL', hosting: 'Managed', notes: 'n' },
};
const body = JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify(assessment) }] } }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }, modelVersion: 'stand-in', responseId: 'stand-in' });

globalThis.fetch = (input, init) => {
  const host = new URL(String(input?.url ?? input)).hostname;
  if (host === '127.0.0.1' || host === 'localhost') return realFetch(input, init);
  if (host !== 'generativelanguage.googleapis.com') return Promise.reject(new TypeError(`fetch failed: external host ${host} is blocked in this test`));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })), delay);
    init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason ?? new Error('aborted')); });
  });
};
