// Workload profile: what kinds of traffic the model calls are, how their tokens split, and what each kind needs.
//
// Each session gets one class:
//   critical   only from a class map (a business decision, not something the traces can show)
//   batch      single-call sessions without tools that arrive in bursts, or whose harness/agent is named like a job
//              (batch, eval, offline, nightly, bulk, etl); or from the class map
//   reasoning  reasoning tokens are ≥ 30% of output, or long answers to short prompts (output ≥ 2,000 and input:output ≤ 5)
//   agentic    tool calls, or three or more calls in the session
//   realtime   the rest: short interactive exchanges
// A class map ({ "critical": ["agent:payments-*"], "batch": ["harness:nightly-eval"] }) overrides the heuristics; a
// pattern is field:glob over harness, agent, session or model.
//
// Per class: calls and sessions, the input:output token ratio, how much input came from the prompt cache, fresh input
// per output token (what prefill does for each token decode makes), context and output percentiles, calls per session,
// the pauses between calls (and how many outlast the cache), the busiest minute, and what share of the context's growth
// is tool results. From those, the class's likely bottleneck (prefill, decode or the KV cache) and advice for it.
import { sessionsOf } from './record.mjs';

export const CLASSES = ['critical', 'realtime', 'agentic', 'reasoning', 'batch'];
const JOB = /batch|eval|offline|nightly|bulk|etl|backfill|cron/i;
const q = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]; };
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);
const glob = g => new RegExp('^' + String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');

// { class: [patterns] } → (session calls) → class | null
export function classMatcher(map) {
  if (!map) return () => null;
  const rules = [];
  for (const [cls, pats] of Object.entries(map)) {
    if (!CLASSES.includes(cls)) throw new Error(`class map: unknown class "${cls}" (one of ${CLASSES.join(', ')})`);
    for (const p of [].concat(pats)) {
      const m = String(p).match(/^(harness|agent|session|model):(.+)$/);
      if (!m) throw new Error(`class map: "${p}" should be field:pattern, field one of harness, agent, session, model`);
      rules.push({ cls, field: m[1], re: glob(m[2]) });
    }
  }
  // critical first: a session that matches two rules gets the stricter one
  rules.sort((a, b) => CLASSES.indexOf(a.cls) - CLASSES.indexOf(b.cls));
  return calls => { for (const r of rules) if (calls.some(c => r.re.test(String(c[r.field] ?? (r.field === 'agent' ? 'main' : ''))))) return r.cls; return null; };
}

// single-call, tool-free sessions of one harness arriving at least `min` within `windowS`: a job, not people
function bursts(sessions, { windowS = 60, min = 20 } = {}) {
  const singles = sessions.filter(s => s.calls.length === 1 && !s.calls[0].toolCalls.length), by = new Map(), out = new Set();
  for (const s of singles) { const k = s.calls[0].harness; if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
  for (const list of by.values()) {
    list.sort((a, b) => a.calls[0].t - b.calls[0].t);
    for (let i = 0, j = 0; i < list.length; i++) {
      while (list[i].calls[0].t - list[j].calls[0].t > windowS) j++;
      if (i - j + 1 >= min) for (let k = j; k <= i; k++) out.add(list[k]);
    }
  }
  return out;
}

export function classify(calls, { classMap = null } = {}) {
  const match = classMatcher(classMap);
  const sessions = [...sessionsOf(calls).values()].map(cs => ({ calls: cs }));
  const burst = bursts(sessions);
  for (const s of sessions) {
    const cs = s.calls, out = sum(cs, c => c.output), reasoning = sum(cs, c => c.reasoning), inp = sum(cs, c => c.input), tools = sum(cs, c => c.toolCalls.length);
    const named = cs.some(c => JOB.test(c.harness || '') || JOB.test(c.agent || ''));
    s.cls = match(cs)
      || (!tools && cs.length === 1 && (burst.has(s) || named) ? 'batch'
        : out && (reasoning / out >= 0.3 || (out / cs.length >= 2000 && inp / Math.max(1, out) <= 5)) ? 'reasoning'
          : tools || cs.length >= 3 ? 'agentic' : named ? 'batch' : 'realtime');
    s.by = match(cs) ? 'class map' : 'traces';
    for (const c of cs) c.cls = s.cls;
  }
  return sessions;
}

// what the class's calls ask of a server: the bottleneck it is most likely to hit
function bound(st) {
  if (st.cachedShare >= 0.7 && st.context.p90 >= 32000) return { bound: 'kv-cache', why: `${pct(st.cachedShare)} of input re-read from cache at p90 contexts of ${n(st.context.p90)} tokens: the KV cache (its size and where it lives) sets throughput` };
  // no output tokens recorded (a Mooncake trace without output_length, a log without usage): there is no ratio to
  // read. Before, null passed `null <= 1` as "decode" and the message crashed on null.toFixed.
  if (st.freshPerOutput == null) return { bound: 'unknown', why: `no output tokens recorded in ${st.calls} call${st.calls === 1 ? '' : 's'}: the prefill/decode balance can't be read (a prefill-only workload, such as embeddings, is prefill-bound)` };
  if (st.freshPerOutput >= 8) return { bound: 'prefill', why: `${st.freshPerOutput.toFixed(0)} fresh input tokens prefilled for every output token` };
  if (st.freshPerOutput <= 1) return { bound: 'decode', why: `${st.freshPerOutput.toFixed(2)} fresh input tokens per output token: decode time dominates` };
  return { bound: 'mixed', why: `${st.freshPerOutput.toFixed(1)} fresh input tokens per output token: both phases matter` };
}

function stats(sessions, ttlS) {
  const calls = sessions.flatMap(s => s.calls), input = sum(calls, c => c.input), output = sum(calls, c => c.output), cacheRead = sum(calls, c => c.cacheRead), cacheWrite = sum(calls, c => c.cacheWrite);
  const gaps = sessions.flatMap(s => s.calls.slice(1).map((c, i) => c.t - s.calls[i].t)).filter(g => Number.isFinite(g) && g >= 0);
  const minute = new Map(); for (const c of calls) if (Number.isFinite(c.t)) { const k = Math.floor(c.t / 60); minute.set(k, (minute.get(k) || 0) + 1); }
  const results = sum(calls, c => sum(c.toolCalls, t => t.resultTokens));
  // what the context grew by: the first prompt and every later increase (compaction resets it)
  const growth = sum(sessions, s => s.calls.reduce((g, c, i) => g + (i ? Math.max(0, c.input - s.calls[i - 1].input) : c.input), 0));
  const resultSizes = calls.flatMap(c => c.toolCalls.map(t => t.resultTokens).filter(x => x > 0));
  // prefilled: everything not read from the cache (cache writes are prefilled too)
  const fr = sum(calls, c => Math.max(0, (c.input || 0) - (c.cacheRead || 0))), reported = calls.filter(c => c.cacheRead != null).length;
  return {
    sessions: sessions.length, calls: calls.length, input, output, reasoning: sum(calls, c => c.reasoning), cacheRead, cacheWrite, fresh: fr,
    inOut: output ? input / output : null, cachedShare: input && reported ? cacheRead / input : null, cacheReported: calls.length ? reported / calls.length : 0,
    freshPerOutput: output ? fr / output : null, reasoningShare: output ? sum(calls, c => c.reasoning) / output : 0,
    context: { p50: q(calls.map(c => c.input), 0.5), p90: q(calls.map(c => c.input), 0.9), p99: q(calls.map(c => c.input), 0.99) },
    outputTokens: { p50: q(calls.map(c => c.output), 0.5), p90: q(calls.map(c => c.output), 0.9), p99: q(calls.map(c => c.output), 0.99) },
    callsPerSession: { p50: q(sessions.map(s => s.calls.length), 0.5), p90: q(sessions.map(s => s.calls.length), 0.9) },
    gapS: { p50: q(gaps, 0.5), p90: q(gaps, 0.9), overTtl: gaps.length ? gaps.filter(g => g > ttlS).length / gaps.length : 0 },
    peakPerMin: minute.size ? Math.max(...minute.values()) : 0, toolResultShare: growth ? Math.min(1, results / growth) : 0, toolResultP90: q(resultSizes, 0.9),
    subagents: new Set(calls.filter(c => c.agent && c.agent !== 'main').map(c => `${c.session}|${c.agent}`)).size,
  };
}

const pct = x => (x == null ? '–' : `${(100 * x).toFixed(x < 0.1 ? 1 : 0)}%`);
const n = v => (v == null ? '–' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v)));
export const ratio = (a, b) => (a == null || !b ? '–' : a / b >= 10 ? `${Math.round(a / b)}:1` : a / b >= 1 ? `${(a / b).toFixed(1)}:1` : `1:${(b / Math.max(a, 1e-9)).toFixed(1)}`);

// advice per class, from its numbers: { id, layer, text, why }
function advise(cls, st, b, ctx) {
  const A = [], add = (id, layer, text, why) => A.push({ id, layer, text, why });
  if (cls === 'realtime' || cls === 'critical') {
    add('ttft-slo', 'scheduling', 'Set TTFT and TPOT targets for this class and size for its busiest minute', `peak ${st.peakPerMin} calls a minute; p90 prompt ${n(st.context.p90)} tokens`);
    if (ctx.hasBatch) add('priority', 'scheduling', 'Give it priority over batch traffic (a priority class in the engine or the gateway)', 'batch traffic shares the fleet: without priority it queues ahead of people');
    if (st.context.p99 > 16000) add('chunked-prefill', 'serving', 'Chunk long prefills so they don\'t stall other requests\' tokens', `p99 prompt ${n(st.context.p99)} tokens`);
  }
  if (cls === 'critical') {
    add('reserve', 'capacity', 'Reserve capacity with a spare instance (N+1), sized by an outage drill, and never preempt it', 'a failure here costs more than idle GPUs');
    add('quality-gate', 'process', 'Gate every infra change on a quality test of real tasks, not latency alone', 'a faster but worse answer is a regression');
  }
  if (cls === 'agentic' || cls === 'critical') {
    if (st.cachedShare != null && st.cachedShare >= 0.5) add('cache-routing', 'serving', 'Route each session to the replica that holds its prefix (prefix-aware routing or session affinity)', `${pct(st.cachedShare)} of input is re-read from cache: a replica without it prefills it all again`);
    if (st.cachedShare != null && st.cachedShare < 0.5 && st.callsPerSession.p50 >= 3) add('cache-layout', 'prompt', 'Make the prompt prefix stable (static first, dynamic last) and mark it cacheable', `only ${pct(st.cachedShare)} of input came from cache in ${n(st.callsPerSession.p50)}-call sessions: run the prefix-cache doctor`);
    if (st.gapS.overTtl >= 0.05) add('cache-ttl', 'cache', 'Keep the cache across long pauses: a longer cache lifetime (e.g. 1-hour writes), or KV offload to host memory on self-hosted engines', `${pct(st.gapS.overTtl)} of pauses outlast a ${ctx.ttlS} s cache`);
    if (st.toolResultShare >= 0.3 && st.toolResultP90 >= 4000) add('tool-output', 'harness', 'Cap or summarize large tool results before they enter the context', `tool results are ${pct(st.toolResultShare)} of what the context grows by (p90 result ${n(st.toolResultP90)} tokens), and every later call re-sends them`);
    if (st.context.p90 >= 64000) add('compaction', 'context', 'Compact long sessions, at points where the cache is cold anyway (after a long pause)', `p90 context ${n(st.context.p90)} tokens`);
    if (st.subagents) add('subagents', 'agent', 'Give subagents a short, stable prefix of their own; don\'t cache a one-shot subagent\'s last turn', `${st.subagents} subagent runs`);
  }
  if (b.bound === 'prefill') add('more-prefill', 'serving', 'Give prefill more capacity than decode (disaggregated prefill/decode with more prefill GPUs, or a larger chunked-prefill budget)', b.why);
  if (b.bound === 'kv-cache') add('kv-capacity', 'serving', 'Add KV capacity: FP8 KV cache, KV offload to host memory, or GPUs with more HBM', b.why);
  if (cls === 'reasoning' || b.bound === 'decode') {
    add('spec-decode', 'model-options', 'Speculative decoding (MTP heads where the model has them, or a draft model)', `${b.why}; long outputs (p90 ${n(st.outputTokens.p90)})`);
    add('fp8-kv', 'model-options', 'FP8 KV cache: more sequences per GPU in decode', 'decode batches are bounded by KV memory');
    if (st.reasoningShare >= 0.3) add('reasoning-budget', 'model', 'Cap reasoning effort or output tokens where answers allow it (check with the quality gate)', `${pct(st.reasoningShare)} of output is reasoning`);
  }
  if (cls === 'batch') {
    add('batch-api', 'scheduling', 'Run it off-peak or through a batch endpoint (discounted where the provider offers one), at lower priority', `${st.calls} calls with no person waiting`);
    add('throughput', 'serving', 'Size for throughput, not latency: large batches, cheaper or spot GPUs, its own pool or time window', `peak ${st.peakPerMin} calls a minute`);
  }
  return A;
}

export function profile(calls, { classMap = null, cacheTtlS = 300 } = {}) {
  const sessions = classify(calls, { classMap }), total = stats(sessions, cacheTtlS), classes = [];
  const present = new Set(sessions.map(s => s.cls));
  for (const cls of CLASSES) {
    const ss = sessions.filter(s => s.cls === cls); if (!ss.length) continue;
    const st = stats(ss, cacheTtlS), b = bound(st);
    classes.push({ class: cls, by: ss.some(s => s.by === 'class map') ? 'class map' : 'traces', share: { calls: total.calls ? st.calls / total.calls : 0, input: total.input ? st.input / total.input : 0, output: total.output ? st.output / total.output : 0 },
      ...st, ...b, advice: advise(cls, st, b, { hasBatch: present.has('batch'), ttlS: cacheTtlS }) });
  }
  return { kind: 'harness-ledger.profile', cacheTtlS, total, classes };
}

export function profileText(P) {
  const L = [`Workload profile: ${P.total.calls} calls in ${P.total.sessions} sessions; input:output ${ratio(P.total.input, P.total.output)}, ${pct(P.total.cachedShare)} of input from cache`, ''];
  L.push('  class      calls  share   in:out   from cache  fresh/out  context p50/p90   output p90  bound');
  for (const c of P.classes) L.push(`  ${c.class.padEnd(9)} ${String(c.calls).padStart(6)}  ${pct(c.share.calls).padStart(5)}  ${ratio(c.input, c.output).padStart(7)}  ${pct(c.cachedShare).padStart(10)}  ${(c.freshPerOutput == null ? '–' : c.freshPerOutput.toFixed(1)).padStart(9)}  ${`${n(c.context.p50)}/${n(c.context.p90)}`.padStart(15)}  ${n(c.outputTokens.p90).padStart(10)}  ${c.bound}${c.by === 'class map' ? ' (class map)' : ''}`);
  for (const c of P.classes) {
    if (!c.advice.length) continue;
    L.push('', `${c.class}: ${c.why}`);
    for (const a of c.advice) L.push(`  · [${a.layer}] ${a.text}  (${a.why})`);
  }
  return L.join('\n') + '\n';
}
