// A synthetic, mixed workload for the profile, the prefix-cache doctor and the optimizer: two hours of a team's model
// traffic, as llm_call records (and, for the doctor, request bodies of a few agent sessions; and a self-hosted engine's
// Prometheus counters). Every text field is a placeholder: no real prompts or tool output.
//
//   support chat      people asking short questions: 1-2 calls, small prompts, short answers          → realtime
//   payments agent    a support agent with tools that the class map marks critical                     → critical
//   coding agent      long tool-using sessions: growing context, big tool results, pauses, a system
//                     prompt with a timestamp in it (so some calls miss the cache), compaction          → agentic
//   research          single long answers with most of the output spent reasoning                       → reasoning
//   nightly eval      hundreds of single calls in a burst                                               → batch
import { call } from './record.mjs';

const T0 = Date.parse('2026-11-24T16:00:00Z') / 1000;
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const between = (r, a, b) => Math.round(a + r() * (b - a));
// a call's duration: a fixed overhead, prefill of fresh tokens, a tenth of that for cached ones, decode, and noise
const first = (r, o) => 0.25 + 4e-5 * Math.max(0, o.input - (o.cacheRead || 0)) + 4e-6 * (o.cacheRead || 0) + 0.1 * r();
const timing = (r, o) => { const ttftS = first(r, o); return { ttftS, durS: ttftS + 0.012 * o.output * (0.9 + 0.2 * r()) }; };

export const DEMO_CLASS_MAP = { critical: ['harness:payments-agent'] };

export function mixedWorkload({ seed = 3 } = {}) {
  const r = rng(seed), calls = [];
  let id = 0;
  const push = o => calls.push(call({ id: `c${++id}`, ...o, ...timing(r, o) }));

  // support chat: 1-2 calls, a cached 1.2k system prompt on the second call
  for (let s = 0; s < 160; s++) {
    let t = T0 + r() * 7200; const n = r() < 0.4 ? 2 : 1, sys = 1200; let ctx = sys + between(r, 200, 3500);
    for (let k = 0; k < n; k++) {
      push({ t, harness: 'support-chat', session: `chat-${s}`, model: 'gpt-5-mini', input: ctx, cacheRead: k ? sys : 0, cacheWrite: 0, output: between(r, 120, 520), durS: 1 + r() * 3 });
      t += between(r, 20, 90); ctx += between(r, 300, 900);
    }
  }
  // payments agent: tools, 3-6 calls, a stable prefix (good caching)
  for (let s = 0; s < 24; s++) {
    let t = T0 + r() * 7200, ctx = 6000 + between(r, 0, 2000); const n = between(r, 3, 6);
    for (let k = 0; k < n; k++) {
      const res = between(r, 300, 1500);
      push({ t, harness: 'payments-agent', session: `pay-${s}`, model: 'claude-sonnet-4-5', input: ctx, cacheRead: k ? Math.round(ctx * 0.9) : 0, cacheWrite: k ? 0 : ctx, output: between(r, 80, 300), durS: 2 + r() * 4,
        toolCalls: k < n - 1 ? [{ name: ['lookup_order', 'refund_status', 'customer_profile'][k % 3], id: `p${s}_${k}`, argHash: `a${s}_${k}`, resultTokens: res }] : [] });
      t += between(r, 4, 15); ctx += res + 200;
    }
  }
  // coding agent: long sessions; the system prompt carries a timestamp, so a call that lands in a new minute re-sends
  // everything uncached; a few long pauses outlast the 5-minute cache; big tool results; compaction past 120k
  for (let s = 0; s < 36; s++) {
    let t = T0 + r() * 3600, ctx = 18000; const n = between(r, 15, 45);
    for (let k = 0; k < n; k++) {
      const pause = k && r() < 0.08 ? between(r, 400, 1800) : between(r, 3, 25);
      const prevT = t; t += k ? pause : 0;
      const newMinute = k && Math.floor(t / 60) !== Math.floor(prevT / 60) && r() < 0.35;
      const miss = k === 0 || pause > 300 || newMinute;
      const big = r() < 0.12, res = big ? between(r, 12000, 30000) : between(r, 300, 4000);
      const tool = big ? (r() < 0.5 ? 'Read' : 'Bash') : ['Read', 'Edit', 'Grep', 'Bash'][between(r, 0, 3)];
      push({ t, harness: 'coding-agent', session: `code-${s}`, agent: k % 9 === 8 ? 'explore' : 'main', model: 'claude-sonnet-4-5', input: ctx,
        cacheRead: miss ? 0 : Math.round((ctx - 600) * 0.99), cacheWrite: miss ? ctx : 600, output: between(r, 60, 900), reasoning: 0, durS: 3 + r() * 10,
        toolsOffered: ['Read', 'Edit', 'Grep', 'Bash', 'WebFetch', 'NotebookEdit', 'TodoWrite'], toolDefTokens: 4200,
        toolCalls: [{ name: tool, id: `t${s}_${k}`, argHash: `h${s}_${k % 7 === 6 ? 0 : k}`, resultTokens: res, error: tool === 'Bash' && r() < 0.06 ? 'exit 1' : undefined }] });
      ctx += res + 400; if (ctx > 120000) ctx = 22000; // compaction
    }
  }
  // research: one long answer, mostly reasoning
  for (let s = 0; s < 40; s++) {
    const out = between(r, 3000, 9000);
    push({ t: T0 + r() * 7200, harness: 'research', session: `res-${s}`, model: 'gpt-5', input: between(r, 1500, 4000), cacheRead: 0, cacheWrite: 0, output: out, reasoning: Math.round(out * 0.72), durS: 20 + r() * 60 });
  }
  // nightly eval: a burst of single calls
  for (let s = 0; s < 400; s++)
    push({ t: T0 + 5400 + r() * 600, harness: 'nightly-eval', session: `eval-${s}`, model: 'gpt-5-mini', input: between(r, 2000, 4000), cacheRead: 1800, cacheWrite: 0, output: between(r, 100, 400), durS: 1 + r() * 2 });
  return calls.sort((a, b) => a.t - b.t);
}

// Request bodies of three coding-agent sessions (OpenAI chat format), as a gateway that logs requests would write them:
// one line per call, { t, session, request }. The system prompt starts with a timestamp, and one session's tool
// definitions come in a different order on some calls: the two most common ways a prefix breaks.
export function demoRequests({ seed = 5 } = {}) {
  const r = rng(seed), lines = [];
  const TOOLS = ['Read', 'Edit', 'Grep', 'Bash'].map(name => ({ type: 'function', function: { name, description: `placeholder description for ${name} `.repeat(20), parameters: { type: 'object', properties: { path: { type: 'string' } } } } }));
  for (let s = 0; s < 3; s++) {
    let t = T0 + s * 900; const msgs = [];
    for (let k = 0; k < 10; k++) {
      t += between(r, 5, 40);
      const stamp = new Date(Math.floor(t / 60) * 60 * 1000).toISOString();
      const tools = s === 2 && k % 3 === 2 ? [TOOLS[1], TOOLS[0], TOOLS[2], TOOLS[3]] : TOOLS;
      msgs.push({ role: 'user', content: 'placeholder request text '.repeat(between(r, 10, 40)) });
      lines.push({ t, session: `req-${s}`, request: { model: 'claude-sonnet-4-5', messages: [{ role: 'system', content: `Current time: ${stamp}. ` + 'placeholder system instructions '.repeat(300) }, ...msgs.map(m => ({ ...m }))], tools } });
      msgs.push({ role: 'assistant', content: 'placeholder answer '.repeat(between(r, 5, 30)) });
    }
  }
  return lines;
}

// A self-hosted engine's counters (vLLM's Prometheus names): the server-side prefix-cache hit rate across replicas
export function demoEngineMetrics() {
  return ['# TYPE vllm:prefix_cache_queries_total counter',
    'vllm:prefix_cache_queries_total{model_name="deepseek-v3",pod="vllm-0"} 8.4e8', 'vllm:prefix_cache_queries_total{model_name="deepseek-v3",pod="vllm-1"} 8.1e8',
    '# TYPE vllm:prefix_cache_hits_total counter',
    'vllm:prefix_cache_hits_total{model_name="deepseek-v3",pod="vllm-0"} 4.2e8', 'vllm:prefix_cache_hits_total{model_name="deepseek-v3",pod="vllm-1"} 3.9e8', ''].join('\n');
}
