// The optimizer: ask for a metric (TTFT, TPOT, end-to-end latency, cost, GPUs, throughput) and get every change across
// the stack that moves it, each priced by the same models the other tools use, then the best combination, and a dry run
// of any set of changes before anything ships.
//
// Layers and levers (each applies only where the traces show it can matter):
//   prompt      prompt-layout     every cache miss the waste checks attribute to a broken prefix becomes a hit
//   cache       cache-lifetime    misses after a pause past the cache lifetime become hits (1-hour writes on APIs,
//                                 KV offload or retention on self-hosted engines)
//   harness     tool-output-cap   oversized tool results trimmed before they enter the context, and every later call
//                                 re-sends less
//               unused-tools      tool definitions loaded on demand instead of sent with every call
//   context     compact-cold      compaction after pauses past the cache lifetime, when the next call is cold anyway
//   agent       step-cap          stop sessions after N calls (only with outcomes: it costs successes, counted exactly)
//   model       output-budget     reasoning effort or output caps on the reasoning class (costs quality: gate it)
//               model-alt         another model from the catalog (--alt-models; quality: gate it)
//   model options (self-hosted)  fp8-weights / fp4-weights, fp8-kv, spec-decode (speculative decoding: MTP or a draft)
//   serving     prefix-routing    requests routed to the replica holding their prefix (when the engine's own hit rate
//                                 trails what the traces could reuse); disaggregate (prefill/decode split)
//   GPU         gpu-<id>          the same number of GPUs of another type; add-replica   one more instance
//   scheduling  priority          interactive classes ahead of batch (non-preemptive priority queueing)
//               batch-offpeak     batch traffic moved out of the peak (and a batch discount where the provider has one)
//
// Workload levers transform the recorded calls themselves (trace-level), so cost, token mix, cache hit rate and the
// peak the fleet must serve all come from the changed trace. Serving levers change the Inference Sizer's inputs. Every
// scenario is then measured the same way:
//   hosted API   cost from the calls' prices; latency from a fit of each call's duration to its fresh input, cached input
//                and output tokens (when the trace has durations and the fit explains them)
//   self-hosted  the sizer's operating point at the fleet's size and the busiest minute's arrival rate: TTFT, TPOT and
//                end-to-end latency, how close to saturation, the GPUs needed to meet the targets (compute and the KV
//                working set, from FleetScope's agentic sizing), and cost from the GPU-hour price
// Everything is a model: the dry run says what to expect, and the shadow test and quality gate check it before rollout.
import { createRequire } from 'node:module';
import { sessionsOf, fresh } from './record.mjs';
import { costWith } from './prices.mjs';
import { rowsOf, sizerSettings, busiestDay, period, exactCaps } from './economics.mjs';
import { classify } from './profile.mjs';

const require = createRequire(import.meta.url);
const A = require('../../fleetscope/src/agentic.js'), M = require('../../inference-sizer/src/model.js'), CAT = require('../../inference-sizer/src/catalog.js');
const HOURS = 730;
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);

export const GOALS = {
  ttft: { label: 'TTFT', unit: 'ms', lower: true }, tpot: { label: 'TPOT', unit: 'ms', lower: true }, e2e: { label: 'end-to-end latency', unit: 'ms', lower: true },
  cost: { label: 'cost per month', unit: '$', lower: true }, gpus: { label: 'GPUs to meet the targets', unit: '', lower: true }, throughput: { label: 'peak requests/s the fleet can serve', unit: 'req/s', lower: false },
};
export const DEFAULTS = { cacheTtlS: 300, toolKeep: 1500, bigResult: 8000, compactKeep: 0.2, compactMin: 8000, outputCut: 0.3, specAccept: 0.7, specTokens: 3, batchDiscount: 0, onehourWritePremium: 0.75 };

// ---------- the API latency model: duration ≈ a + b·fresh + c·cached + d·output, fitted on the calls ----------
function solve(X, y) { // least squares by normal equations (few features)
  const k = X[0].length, A2 = Array.from({ length: k }, () => new Float64Array(k + 1));
  for (let i = 0; i < X.length; i++) for (let a = 0; a < k; a++) { for (let b = 0; b < k; b++) A2[a][b] += X[i][a] * X[i][b]; A2[a][k] += X[i][a] * y[i]; }
  for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A2[r][c]) > Math.abs(A2[p][c])) p = r; [A2[c], A2[p]] = [A2[p], A2[c]]; if (Math.abs(A2[c][c]) < 1e-12) return null;
    for (let r = 0; r < k; r++) if (r !== c) { const f = A2[r][c] / A2[c][c]; for (let j = c; j <= k; j++) A2[r][j] -= f * A2[c][j]; } }
  return A2.map((row, i) => row[k] / row[i]);
}
// Prefilled tokens are everything not read from the cache (cache writes are prefilled too). When the trace records time
// to first token (ttftS), TTFT is fitted on it directly; otherwise on the whole duration, whose input part is the TTFT.
export const prefilled = c => Math.max(0, (c.input || 0) - (c.cacheRead || 0));
export function fitLatency(calls) {
  const direct = calls.filter(c => c.ttftS > 0 && !c.error && Number.isFinite(c.ttftS)).length >= 30;
  const y0 = c => (direct ? c.ttftS : c.durS);
  const rows = calls.filter(c => y0(c) > 0 && !c.error && Number.isFinite(y0(c)));
  if (rows.length < 30) return { ok: false, why: `${rows.length} calls with durations (need 30)` };
  let feats = direct ? ['fresh', 'cached'] : ['fresh', 'cached', 'output'], tied = false;
  const val = (c, f) => (f === 'fresh' ? prefilled(c) + (tied ? 0.1 * (c.cacheRead || 0) : 0) : f === 'cached' ? c.cacheRead || 0 : c.output || 0) / 1000;
  for (let tries = 0; tries < 3; tries++) {
    const X = rows.map(c => [1, ...feats.map(f => val(c, f))]), y = rows.map(y0), b = solve(X, y);
    if (!b) return { ok: false, why: 'durations don\'t vary with tokens' };
    const neg = feats.filter((f, i) => b[i + 1] < 0);
    if (neg.length) { feats = feats.filter(f => !neg.includes(f)); continue; }
    // a cached token can't take longer than a fresh one: if the fit says so, the two are confounded (long sessions are
    // both cached and slow); fall back to cached tokens at a tenth of a fresh one's time
    const fi = feats.indexOf('fresh'), ci = feats.indexOf('cached');
    if (fi >= 0 && ci >= 0 && b[ci + 1] > b[fi + 1]) { feats = feats.filter(f => f !== 'cached'); tied = true; continue; }
    const mean = y.reduce((a, v) => a + v, 0) / y.length, pred = X.map(x => x.reduce((a, v, i) => a + v * b[i], 0));
    const ss = y.reduce((a, v, i) => a + (v - pred[i]) ** 2, 0), st = y.reduce((a, v) => a + (v - mean) ** 2, 0), r2 = st ? 1 - ss / st : 0;
    const coef = Object.fromEntries([['base', b[0]], ...feats.map((f, i) => [f, b[i + 1] / 1000])]); // seconds per token
    if (tied && coef.fresh != null) coef.cached = coef.fresh * 0.1;
    if (direct) { // the output rate from durations, when they are there too
      const d = calls.filter(c => c.durS > c.ttftS && c.output > 0 && !c.error);
      coef.output = d.length >= 30 ? d.reduce((a, c) => a + (c.durS - c.ttftS), 0) / d.reduce((a, c) => a + c.output, 0) : null;
    }
    return { ok: r2 >= 0.3, r2, n: rows.length, coef, tied, source: direct ? 'ttft' : 'duration', why: r2 >= 0.3 ? null : `durations are explained poorly by token counts (R² ${r2.toFixed(2)})` };
  }
  return { ok: false, why: 'no stable fit' };
}

// ---------- the self-hosted operating point at a fleet size ----------
const memo = new Map();
function planOf(s) {
  const k = JSON.stringify([s.modelId, s.gpuId, s.wprec, s.kvprec, s.avgIn, s.peakIn, s.avgOut, s.peakOut, s.prefixHit, s.ttft, s.tpot, s.dau, s.mode, s.ctx]);
  if (!memo.has(k)) { if (memo.size > 2000) memo.clear(); memo.set(k, M.plan(s, { noSens: true })); }
  return memo.get(k);
}
// cfg: the deployment's layout (TP/EP per instance). A fleet keeps its layout when the workload changes; only a change of
// model, GPU or precision picks a new one.
export function layoutFor(s) {
  const md = M.derive(s), r = planOf(s);
  return (r.agg.best && r.agg.best.c) || M.configs(s, md).find(cf => M.memInfo(s, md, cf).fitsW) || null;
}
export function atFleet(s, gpus, lam, cfg = null) {
  const md = M.derive(s), c = cfg || layoutFor(s);
  if (!c) return { fits: false };
  const N = Math.max(1, Math.floor(gpus / c.g)), li = lam / N, mi = M.memInfo(s, md, c), cap = Math.max(1, Math.floor(M.decodeCap(s, md, c, mi)));
  const thr = B => { const o = M.operatingPoint(s, md, c, B); return { o, lam: B / (s.avgOut * o.tpot + o.ttft) }; };
  // an instance serves at most what prefill can take (the sizer's maxRate), whatever the iteration at full KV says
  const top = thr(cap), most = Math.min(top.lam, top.o.maxRate || Infinity);
  if (!(most >= li)) return { fits: true, saturated: true, util: li / most, N, g: c.g, gpus: N * c.g, maxRps: most * N };
  let lo = 1, hi = cap; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (thr(mid).lam >= li) hi = mid; else lo = mid; }
  const B = thr(lo).lam >= li ? lo : hi, { o } = thr(B), ps = M.prefillStats(s, md, c);
  const rho = Math.min(0.85, o.prefillShare), wait = rho * (Math.min(s.avgIn, s.ctx) / ps.cap) / (2 * (1 - rho));
  return { fits: true, saturated: false, ttft: o.ttft, tpot: o.tpot, e2e: o.ttft + s.avgOut * o.tpot, B, N, g: c.g, gpus: N * c.g, util: li / most, maxRps: most * N, prefillShare: o.prefillShare, wait, step: o.step, label: M.decodeLabel(c) };
}
// speculative decoding: k drafted tokens verified in one step; E accepted per step at acceptance α. A memory-bound step
// barely grows with k+1 tokens; a compute-bound one grows with them. The draft itself costs a little (MTP heads: a layer).
export function specFactor(st, { accept = 0.7, tokens = 3 } = {}) {
  const E = (1 - accept ** (tokens + 1)) / (1 - accept), base = Math.max(st.tm, st.tc) + st.comm + st.ovh;
  const t = Math.max(st.tm * 1.05, st.tc * (tokens + 1)) + st.comm + st.ovh + 0.05 * Math.max(st.tm, st.tc);
  return { E, factor: t / E / base };
}

// ---------- scenarios ----------
const clone = calls => calls.map(c => ({ ...c }));
function priceOf(c) { return c.price || null; }
export function measure(calls, S, ctx) {
  const P = period(calls, ctx.days), mon = x => x / P.days * 30.4;
  const callCost = c => { const p = priceOf(c); return (p ? costWith(c, p) : c.cost || 0) * (c.discount ? 1 - c.discount : 1) + (c.extraCost || 0); };
  const inp = sum(calls, c => c.input), cached = sum(calls, c => c.cacheRead);
  const m = { calls: calls.length, freshPerCall: sum(calls, fresh) / Math.max(1, calls.length), inputPerCall: inp / Math.max(1, calls.length), outputPerCall: sum(calls, c => c.output) / Math.max(1, calls.length), cacheHit: inp ? cached / inp : 0 };
  if (S.mode === 'api') {
    m.cost = mon(sum(calls, callCost));
    if (ctx.latency && ctx.latency.ok) {
      const L = ctx.latency.coef, live = calls, n = Math.max(1, live.length); // no shared fleet: moving batch doesn't change API latency
      const first = c => L.base + (L.fresh || 0) * prefilled(c) + (L.cached || 0) * (c.cacheRead || 0);
      m.ttft = 1000 * sum(live, first) / n; m.e2e = 1000 * sum(live, c => first(c) + (L.output || 0) * (c.output || 0)) / n; m.tpot = L.output ? 1000 * L.output : null;
    }
    return m;
  }
  // self-hosted: the busiest day's peak minute, from the changed calls (off-peak batch excluded from the peak)
  // token mix from every call; arrival rate from the calls still in the peak (moving batch changes when, not what)
  const s0 = Object.assign({}, ctx.settings(S)), all = rowsOf(calls), day = busiestDay(all), st0 = A.workloadStats(day, { cacheTtlS: ctx.cacheTtlS });
  if (!st0) return m;
  let st = st0;
  if (calls.some(c => c.offpeak)) { const live = busiestDay(rowsOf(calls.filter(c => !c.offpeak))), sl = live.length ? A.workloadStats(live, { cacheTtlS: ctx.cacheTtlS }) : null; st = Object.assign({}, st0, { rps: sl ? sl.rps : { mean: 0, p50: 0, p95: 0, max: 0 } }); }
  const hit = S.hitOverride != null ? S.hitOverride : S.hitScale != null ? st.cacheHit * S.hitScale : st.cacheHit;
  const stats = Object.assign({}, st, { cacheHit: hit });
  const s = Object.assign({}, s0, { avgIn: Math.round(st.isl.mean), peakIn: Math.round(st.isl.p99), avgOut: Math.round(st.osl.mean), peakOut: Math.round(st.osl.p99), ctx: Math.max(s0.ctx || 0, Math.round(st.isl.p99 + st.osl.p99)),
    prefixHit: Math.round(100 * hit), concSource: 'dau', dau: Math.max(1, st.rps.p95 * 86400), rpu: 1, peakFactor: 1, mode: S.disagg ? 'disagg' : s0.mode });
  const need = A.sizeFor(stats, s, M, { kvOffload: !!S.kvOffload });
  m.gpus = need.gpus; m.bound = need.bound; m.cacheHit = hit; // the engine's hit rate is what the fleet serves
  const gpus = S.gpus || ctx.fleetGpus || need.gpus;
  const hw = [s.modelId, s.gpuId, s.wprec, s.kvprec].join('|');
  if (!ctx.layouts.has(hw)) ctx.layouts.set(hw, layoutFor(s));
  const op = gpus ? atFleet(s, gpus + (S.addGpus || 0), st.rps.p95, ctx.layouts.get(hw)) : { fits: false };
  m.fleetGpus = op.gpus ?? gpus; m.rps = st.rps.p95; m.instanceGpus = op.g || null;
  if (op.fits && !op.saturated) {
    let tpot = op.tpot, ttft = op.ttft;
    if (S.spec) { const sf = specFactor(op.step, S.spec); tpot *= sf.factor; m.specAccepted = sf.E; }
    // interactive classes first: their queue wait shrinks with only their own load ahead of them
    if (S.priority && ctx.interactiveShare > 0 && ctx.interactiveShare < 1) { const rho = Math.min(0.85, op.prefillShare), rh = rho * ctx.interactiveShare; ttft = ttft - op.wait + op.wait * (1 - rho) / (1 - rh); m.ttftScope = 'interactive classes'; }
    m.ttft = 1000 * ttft; m.tpot = 1000 * tpot; m.e2e = 1000 * (ttft + s.avgOut * tpot); m.util = op.util; m.throughput = op.maxRps; m.layout = op.label;
  } else if (op.saturated) { m.saturated = true; m.util = op.util; m.throughput = op.maxRps; }
  const rate = S.gpuRate ?? ctx.gpuRate ?? (ctx.gpuPrice(S.gpu) || null);
  // cost: the GPUs this workload needs at the targets (a change that needs fewer GPUs lets the fleet shrink), or the
  // fleet plus what a change adds; latency is measured at the fleet as it is
  const billed = S.addGpus ? m.fleetGpus : need.gpus;
  m.cost = rate != null && billed ? billed * rate * HOURS : null;
  m.layout = m.layout || null;
  return m;
}

// ---------- levers ----------
const per = (findings, causes) => { const m = new Map(); for (const f of findings) if (causes.includes(f.cause)) { const a = m.get(f.at) || []; a.push(f); m.set(f.at, a); } return m; };
function chainsOf(calls) { return [...sessionsOf(calls).values()]; }
export function LEVERS(ctx) {
  const L = [], add = l => L.push(l), api = ctx.mode === 'api';
  const missBy = per(ctx.findings, ['cache-miss']), expBy = per(ctx.findings, ['cache-expired']);
  add({ id: 'prompt-layout', layer: 'prompt', title: 'Keep the prompt prefix byte-identical within a session (static first, dynamic last)', risk: 'none', effort: 'code',
    applies: () => (missBy.size ? true : 'no cache misses from a broken prefix in these calls'),
    calls: cs => { for (const c of cs) { const fs = missBy.get(c.id); if (!fs) continue; const t = sum(fs, f => f.tokens); c.cacheRead = (c.cacheRead || 0) + t; c.cacheWrite = Math.max(0, (c.cacheWrite || 0) - t); } },
    how: { harness: 'move timestamps, ids and per-call values to the end of the latest message; send tools in a fixed order; serialize JSON with sorted keys' }, verify: 'prefix-cache doctor on new request logs: no system-dynamic or tools-reordered breaks' });
  add({ id: 'cache-lifetime', layer: 'cache', title: api ? 'Keep the cache through long pauses: 1-hour cache writes' : 'Keep paused sessions\' KV: offload it to host memory instead of evicting it', risk: 'none', effort: api ? 'config' : 'infra',
    applies: () => (expBy.size ? true : `no pauses past the ${ctx.cacheTtlS} s cache lifetime cost a miss`),
    calls: cs => { for (const c of cs) { const fs = expBy.get(c.id); if (!fs) continue; const t = sum(fs, f => f.tokens); c.cacheRead = (c.cacheRead || 0) + t; c.cacheWrite = Math.max(0, (c.cacheWrite || 0) - t); if (api && c.price) c.extraCost = (c.extraCost || 0) + t * c.price.in * ctx.o.onehourWritePremium; } },
    serving: S => { if (!api) S.kvOffload = true; },
    how: api ? { harness: 'write the cache with a 1-hour lifetime on the prefix that outlives pauses (where the API offers it)' } : { vllm: 'a KV connector that offloads to host memory (e.g. LMCache)', sglang: 'hierarchical cache (host memory tier)' },
    verify: api ? 'harness-ledger: cache-expired findings drop' : 'fleetops shadow: TTFT of returning sessions' });
  const bigs = ctx.calls.some(c => c.toolCalls.some(t => t.resultTokens > ctx.o.bigResult));
  add({ id: 'tool-output-cap', layer: 'harness', title: `Cap tool results at ~${ctx.o.toolKeep.toLocaleString('en-US')} tokens (summarize or paginate the rest)`, risk: 'quality', effort: 'code',
    applies: () => (bigs ? true : `no tool result over ${ctx.o.bigResult.toLocaleString('en-US')} tokens`),
    calls: cs => {
      for (const chain of chainsOf(cs)) {
        let cut = 0, pending = 0; // cut: trimmed tokens now part of the cached context; pending: last call's trimmed results
        for (let i = 0; i < chain.length; i++) {
          const c = chain[i];
          if (i && c.input < chain[i - 1].input * 0.5) { cut = 0; pending = 0; } // compaction: nothing carried any more
          c.input = Math.max(1, c.input - cut - pending);
          c.cacheRead = Math.max(0, Math.min(c.input, (c.cacheRead || 0) - cut));
          c.cacheWrite = Math.max(0, Math.min(c.input - c.cacheRead, c.cacheWrite || 0));
          cut += pending; pending = 0;
          for (const t of c.toolCalls) if (t.resultTokens > ctx.o.bigResult) pending += t.resultTokens - ctx.o.toolKeep;
        }
      }
    },
    how: { harness: 'truncate or summarize tool output above the cap; return a pointer (path, line range, page) for the rest' }, verify: 'quality gate on real tasks (a capped result can hide what the agent needed)' });
  const offered = ctx.calls.some(c => c.toolsOffered && c.toolDefTokens);
  add({ id: 'unused-tools', layer: 'harness', title: 'Load tool definitions on demand (tool search) instead of sending every tool with every call', risk: 'none', effort: 'code',
    applies: () => (offered && ctx.findings.some(f => f.cause === 'unused-tools') ? true : 'no unused tool definitions in these calls'),
    calls: cs => { const used = new Map(); for (const c of cs) { const k = `${c.harness}|${c.session}`; if (!used.has(k)) used.set(k, new Set()); for (const t of c.toolCalls) used.get(k).add(t.name); }
      for (const c of cs) { if (!c.toolsOffered || !c.toolDefTokens) continue; const u = used.get(`${c.harness}|${c.session}`), drop = c.toolDefTokens * c.toolsOffered.filter(x => !u.has(x)).length / c.toolsOffered.length; c.input = Math.max(1, c.input - drop); c.cacheRead = Math.max(0, (c.cacheRead || 0) - drop); } },
    how: { harness: 'expose a tool-search tool and load definitions when the agent asks for them' }, verify: 'harness-ledger: unused-tools findings drop' });
  const cold = chainsOf(ctx.calls).some(ch => ch.some((c, i) => i && c.t - ch[i - 1].t > ctx.cacheTtlS && c.input >= 2 * ctx.o.compactMin));
  add({ id: 'compact-cold', layer: 'context', title: `Compact long contexts after pauses past the cache lifetime (to ~${Math.round(100 * ctx.o.compactKeep)}%)`, risk: 'quality', effort: 'code',
    applies: () => (cold ? true : 'no long context restarts cold after a pause'),
    calls: cs => {
      for (const chain of chainsOf(cs)) {
        let cut = 0;
        for (let i = 0; i < chain.length; i++) {
          const c = chain[i], prev = chain[i - 1];
          if (i && c.input < prev.input * 0.5) cut = 0;
          if (cut) { c.input = Math.max(1, c.input - cut); c.cacheRead = Math.max(0, (c.cacheRead || 0) - cut); }
          if (i && c.t - prev.t > ctx.cacheTtlS && c.input >= 2 * ctx.o.compactMin) {
            const keep = Math.max(ctx.o.compactMin, c.input * ctx.o.compactKeep), drop = c.input - keep;
            c.output += keep; // the summary, generated from the context this call prefills anyway
            cut += drop;
          }
        }
      }
    },
    how: { harness: 'when a session resumes after the cache has expired, summarize it first and continue from the summary' }, verify: 'quality gate on long tasks' });
  const caps = ctx.outcomes ? exactCaps(ctx.calls) : null, cap = caps && caps.filter(c => c.rateLossPts <= 1).sort((a, b) => b.saved - a.saved)[0];
  add({ id: 'step-cap', layer: 'agent', title: cap ? `Stop sessions after ${cap.cap} calls (${cap.successesLost} successes lost)` : 'Stop runaway sessions after N calls', risk: 'successes', effort: 'config',
    applies: () => (cap && cap.saved > 0 ? true : ctx.outcomes ? 'no cap saves without losing more than a point of success rate' : 'needs outcomes (--outcomes) to count the successes a cap costs'),
    calls: cs => { const seen = new Map(); for (const c of cs) { const k = `${c.harness}|${c.session}`; const n = (seen.get(k) || 0) + 1; seen.set(k, n); if (n > cap.cap) c.drop = true; } return cs.filter(c => !c.drop); },
    how: { harness: `max ${cap ? cap.cap : 'N'} model calls per task (or a spend limit)` }, verify: 'outcomes before and after' });
  const reasoning = ctx.calls.some(c => c.cls === 'reasoning' && (c.reasoning || 0) > 0);
  add({ id: 'output-budget', layer: 'model', title: `Lower reasoning effort or cap output on the reasoning class (−${Math.round(100 * ctx.o.outputCut)}% reasoning tokens)`, risk: 'quality', effort: 'config',
    applies: () => (reasoning ? true : 'no reasoning-heavy calls'),
    calls: cs => { for (const c of cs) if (c.cls === 'reasoning' && c.reasoning) { const cut = c.reasoning * ctx.o.outputCut; c.output = Math.max(1, c.output - cut); c.reasoning -= cut; } },
    how: { harness: 'reasoning_effort lower, or max_tokens on calls whose answers are short' }, verify: 'quality gate on reasoning tasks' });
  const batch = ctx.calls.some(c => c.cls === 'batch');
  add({ id: 'batch-offpeak', layer: 'scheduling', title: `Move batch traffic out of the peak${ctx.o.batchDiscount ? ` (and use the provider's batch discount, ${Math.round(100 * ctx.o.batchDiscount)}%)` : ''}`, risk: 'none', effort: 'config',
    applies: () => (batch ? true : 'no batch traffic'),
    calls: cs => { for (const c of cs) if (c.cls === 'batch') { c.offpeak = true; if (api && ctx.o.batchDiscount) c.discount = ctx.o.batchDiscount; } },
    how: { harness: 'schedule batch jobs outside the busiest hours, or submit them through a batch endpoint' }, verify: 'peak arrivals in fleetops / live-twin' });
  if (api) return L;
  // ---------- serving, model options, GPU, scheduling (self-hosted) ----------
  const s0 = ctx.settings({ gpu: ctx.gpu, model: ctx.model });
  add({ id: 'prefix-routing', layer: 'serving', title: 'Route each session to the replica that holds its prefix (prefix-aware routing / session affinity)', risk: 'none', effort: 'infra',
    applies: () => (ctx.server && ctx.server.hitRate != null && ctx.potential != null && ctx.potential - ctx.server.hitRate > 0.05 ? true : 'the engine\'s hit rate is not below what the traces could reuse (or no --engine-metrics)'),
    serving: S => { S.hitOverride = ctx.server.hitRate + 0.9 * (ctx.potential - ctx.server.hitRate); }, // routing recovers most, not all, of the gap
    how: { 'llm-d': 'the endpoint picker\'s prefix-cache scorer (precise, from KV events)', dynamo: 'KV-aware router', vllm: 'session affinity at the gateway (hash on session id)' }, verify: 'engine prefix-cache hit rate, then fleetops shadow' });
  const wprec = ctx.wprec || s0.wprec || 'bf16';
  if (wprec === 'bf16' && s0.tfFp8) add({ id: 'fp8-weights', layer: 'model-options', title: 'FP8 weights', risk: 'quality', effort: 'config', exclusive: 'wprec', applies: () => true, serving: S => { S.wprec = 'fp8'; }, how: { vllm: '--quantization fp8 (or an FP8 checkpoint)' }, verify: 'fleetops shadow answers + quality gate' });
  if (wprec !== 'fp4' && s0.tfFp4) add({ id: 'fp4-weights', layer: 'model-options', title: 'FP4 weights (NVFP4/MXFP4)', risk: 'quality', effort: 'config', exclusive: 'wprec', applies: () => true, serving: S => { S.wprec = 'fp4'; }, how: { vllm: 'an NVFP4 or MXFP4 checkpoint' }, verify: 'fleetops shadow answers + quality gate' });
  if ((ctx.kvprec || s0.kvprec) !== 'fp8') add({ id: 'fp8-kv', layer: 'model-options', title: 'FP8 KV cache', risk: 'quality', effort: 'config', applies: () => true, serving: S => { S.kvprec = 'fp8'; }, how: { vllm: '--kv-cache-dtype fp8', sglang: '--kv-cache-dtype fp8_e5m2' }, verify: 'quality gate' });
  if (!ctx.specOn) add({ id: 'spec-decode', layer: 'model-options', title: `Speculative decoding (${ctx.o.specTokens} drafted tokens, ${Math.round(100 * ctx.o.specAccept)}% acceptance assumed)`, risk: 'none', effort: 'config', applies: () => true,
    serving: S => { S.spec = { accept: ctx.o.specAccept, tokens: ctx.o.specTokens }; }, how: { vllm: '--speculative-config with num_speculative_tokens (MTP heads where the model ships them, else a small draft model)' }, verify: 'fleetops shadow: TPOT; acceptance rate from the engine' });
  add({ id: 'priority', layer: 'scheduling', title: 'Interactive classes ahead of batch (priority scheduling)', risk: 'none', effort: 'config',
    applies: () => (ctx.interactiveShare > 0 && ctx.interactiveShare < 1 && batch ? true : 'needs interactive and batch traffic sharing the fleet'),
    serving: S => { S.priority = true; }, how: { vllm: '--scheduling-policy priority, with a priority per request class' }, verify: 'fleetops shadow: TTFT by class' });
  add({ id: 'disaggregate', layer: 'serving', title: 'Disaggregated prefill/decode', risk: 'none', effort: 'infra', applies: () => true, serving: S => { S.disagg = true; },
    how: { 'llm-d': 'P/D disaggregation with NIXL', dynamo: 'disaggregated serving' }, verify: 'fleetops shadow', note: 'measured as GPUs needed for the targets; TTFT and TPOT at your fleet are modelled for aggregated serving' });
  add({ id: 'add-replica', layer: 'gpu', title: `One more instance (+${(ctx.baseline && ctx.baseline.g) || 8} GPUs)`, risk: 'none', effort: 'infra', applies: () => true, serving: (S, m) => { S.addGpus = (m && m.g) || 8; }, how: { k8s: 'replicas + 1' }, verify: 'fleetops shadow' });
  for (const g of ctx.altGpus) add({ id: `gpu-${g}`, layer: 'gpu', title: `Move to ${g} (the same number of GPUs)`, risk: 'none', effort: 'infra', exclusive: 'gpu', applies: () => true, serving: S => { S.gpu = g; }, how: { k8s: `node pool of ${g}` }, verify: 'fleetops shadow, then gpu-health' });
  for (const m of ctx.altModels) add({ id: `model-${m}`, layer: 'model', title: `Serve ${m} instead`, risk: 'quality', effort: 'infra', exclusive: 'model', applies: () => true, serving: S => { S.model = m; }, how: { k8s: `a deployment of ${m}` }, verify: 'quality gate first, then fleetops shadow' });
  return L;
}

export function scenario(ids, ctx) {
  const levers = ids.map(id => ctx.levers.find(l => l.id === id)).filter(Boolean);
  let cs = clone(ctx.calls);
  const S = { mode: ctx.mode, gpu: ctx.gpu, model: ctx.model, gpus: ctx.fleetGpus, wprec: ctx.wprec, kvprec: ctx.kvprec, hitOverride: ctx.mode === 'api' ? null : ctx.baseHit, spec: ctx.specOn ? { accept: ctx.o.specAccept, tokens: ctx.o.specTokens } : null };
  for (const l of levers) if (l.calls) { const r = l.calls(cs); if (Array.isArray(r)) cs = r; }
  for (const l of levers) if (l.serving) l.serving(S, ctx.baseline);
  // a workload lever's hit-rate change rides on top of the engine's own rate: scale it, don't replace it
  if (ctx.mode !== 'api' && ctx.baseHit != null && !levers.some(l => l.id === 'prefix-routing')) {
    const traceHit = sum(cs, c => c.cacheRead) / Math.max(1, sum(cs, c => c.input));
    S.hitOverride = Math.min(0.99, ctx.baseHit * (ctx.traceHit ? traceHit / ctx.traceHit : 1));
  }
  return measure(cs, S, ctx);
}

const change = (a, b) => (a == null || b == null ? null : a === 0 ? null : (b - a) / Math.abs(a));
const better = (goal, a, b) => { const g = GOALS[goal], c = change(a, b); return c == null ? null : g.lower ? -c : c; };

export function advise(calls, report, findings, opt = {}) {
  const o = Object.assign({}, DEFAULTS, opt);
  const goal = o.goal || 'ttft'; if (!GOALS[goal]) throw new Error(`goal: one of ${Object.keys(GOALS).join(', ')}`);
  const mode = o.model || o.gpu ? 'self-host' : 'api';
  classify(calls, { classMap: o.classMap });
  const interactive = sum(calls.filter(c => c.cls === 'realtime' || c.cls === 'critical'), fresh) / Math.max(1, sum(calls, fresh));
  const settings = S => Object.assign(sizerSettings({ model: S.model || o.model || 'deepseek-v3', gpu: S.gpu || o.gpu || 'H200', ttft: o.ttft || 2000, tpot: o.tpot || 50, spare: false, calibration: o.calibration }), S.wprec ? { wprec: S.wprec } : {}, S.kvprec ? { kvprec: S.kvprec } : {});
  const gpuPrice = id => { const g = CAT.GPUS.find(x => x.id === (id || o.gpu)); return g && g.price ? g.price : null; };
  const traceHit = sum(calls, c => c.cacheRead) / Math.max(1, sum(calls, c => c.input));
  const ctx = { layouts: new Map(), o, goal, mode, calls, findings, report, outcomes: report && report.outcomes && report.outcomes.known > 0, cacheTtlS: o.cacheTtlS, days: o.days, settings, gpuPrice, gpuRate: o.gpuRate ?? null,
    model: o.model, gpu: o.gpu, wprec: o.wprec, kvprec: o.kvprec, specOn: !!o.specOn, interactiveShare: interactive, server: o.server || null, potential: o.potential ?? null,
    altGpus: [].concat(o.altGpus || []), altModels: [].concat(o.altModels || []), traceHit, baseHit: mode === 'api' ? null : o.server && o.server.hitRate != null ? o.server.hitRate : traceHit, fleetGpus: o.fleetGpus || null };
  if (ctx.potential == null) ctx.potential = traceHit; // what the clients' own cache accounting shows is reusable
  ctx.latency = mode === 'api' ? fitLatency(calls) : null;
  if (mode !== 'api' && !ctx.fleetGpus) { const m0 = measure(clone(calls), { mode, gpu: o.gpu, model: o.model, wprec: o.wprec, kvprec: o.kvprec, hitOverride: ctx.baseHit }, ctx); ctx.fleetGpus = m0.gpus; ctx.fleetFromSizer = true; }
  if (mode !== 'api' && !o.altGpus) ctx.altGpus = defaultAltGpus(o.gpu);
  ctx.levers = [];
  const base = scenario([], ctx); ctx.baseline = { g: base.instanceGpus || 8 };
  ctx.levers = LEVERS(ctx);
  const keys = mode === 'api' ? ['cost', 'ttft', 'e2e', 'cacheHit', 'freshPerCall', 'outputPerCall'] : ['ttft', 'tpot', 'e2e', 'gpus', 'throughput', 'cost', 'cacheHit', 'util'];
  const levers = [], notApplicable = [];
  for (const l of ctx.levers) {
    const ok = l.applies(); if (ok !== true) { notApplicable.push({ id: l.id, layer: l.layer, why: ok }); continue; }
    const m = scenario([l.id], ctx);
    levers.push({ id: l.id, layer: l.layer, title: l.title, risk: l.risk, effort: l.effort, exclusive: l.exclusive || null, note: l.note || null, how: l.how, verify: l.verify,
      effect: Object.fromEntries(keys.map(k => [k, { before: base[k] ?? null, after: m[k] ?? null, change: change(base[k], m[k]) }])), gain: better(goal, base[goal], m[goal]), saturated: !!m.saturated });
    const moved = keys.some(k => Math.abs(levers.at(-1).effect[k].change || 0) >= 0.001) || m.saturated !== !!base.saturated;
    if (!moved) { levers.pop(); notApplicable.push({ id: l.id, layer: l.layer, why: 'no measurable effect on this workload' }); }
  }
  levers.sort((a, b) => (b.gain ?? -Infinity) - (a.gain ?? -Infinity));
  const bundle = (filter, costCap = o.maxCostIncrease) => {
    const pool = levers.filter(l => (l.gain ?? 0) > 0.005 && filter(l)), chosen = [], steps = []; let cur = base;
    for (let round = 0; round < 8 && pool.length; round++) {
      let best = null;
      for (const l of pool) {
        if (chosen.includes(l.id) || (l.exclusive && chosen.some(id => (levers.find(x => x.id === id) || {}).exclusive === l.exclusive))) continue;
        const m = scenario([...chosen, l.id], ctx), g = better(goal, cur[goal], m[goal]);
        if (costCap != null && goal !== 'cost' && base.cost && m.cost != null && (m.cost - base.cost) / base.cost > costCap + 1e-9) continue;
        if (g != null && g > 0.005 && (!best || g > best.g)) best = { l, m, g };
      }
      if (!best) break;
      chosen.push(best.l.id); steps.push({ add: best.l.id, [goal]: best.m[goal], gain: best.g }); cur = best.m;
    }
    return { levers: chosen, steps, after: cur, gain: better(goal, base[goal], cur[goal]) };
  };
  const out = { kind: 'harness-ledger.advise', goal, goalLabel: GOALS[goal].label, mode, costUnit: report && report.pricing && report.pricing.currency === 'units' ? 'units' : 'USD', model: o.model || null, gpu: o.gpu || null, targets: mode === 'api' ? null : { ttft: o.ttft || 2000, tpot: o.tpot || 50 },
    fleet: mode === 'api' ? null : { gpus: ctx.fleetGpus, fromSizer: !!ctx.fleetFromSizer }, latencyModel: ctx.latency, baseline: base, levers, notApplicable,
    bundles: { best: bundle(() => true), noExtraCost: goal === 'cost' ? null : bundle(() => true, Math.min(0, o.maxCostIncrease ?? 0)), safe: bundle(l => l.risk === 'none') }, maxCostIncrease: o.maxCostIncrease ?? null, assumptions: assumptions(ctx) };
  if (o.apply) out.dryRun = dryRun([].concat(o.apply), ctx, base, keys);
  if (o.failIf && out.dryRun) out.gate = gate(o.failIf, out.dryRun);
  return out;
}
function defaultAltGpus(id) {
  const g = CAT.GPUS.find(x => x.id === id); if (!g) return [];
  return CAT.GPUS.filter(x => x.kind !== 'tpu' && x.id !== g.id && x.vendor === g.vendor && x.hbmTBs > g.hbmTBs && x.price).sort((a, b) => a.hbmTBs - b.hbmTBs).slice(0, 2).map(x => x.id);
}
function assumptions(ctx) {
  const A2 = ['Each lever is evaluated on your recorded calls changed as the lever would change them; the effects are model estimates to verify with fleetops shadow and the quality gate.'];
  const T = ctx.report && ctx.report.totals;
  if (ctx.report && ctx.report.pricing && ctx.report.pricing.currency === 'units') A2.push('Prices are relative (a million fresh input tokens = 1 unit; cache reads 0.1, writes 1.25, output 5): cost changes are right as shares, not as dollars. Pass --prices FILE for dollars.');
  else if (ctx.mode === 'api' && T && T.unpricedCalls) A2.push(`${T.unpricedCalls} of ${T.calls} calls have no price (${(T.unpricedModels || []).slice(0, 4).join(', ') || 'unknown models'}): their cost counts as zero. Pass --prices FILE, or --prices relative, or --model and --gpu to price them as self-hosted.`);
  if (ctx.mode === 'api') A2.push(ctx.latency && ctx.latency.ok ? `Latency: a fit of ${ctx.latency.source === 'ttft' ? 'recorded time to first token to prefilled and cached input tokens' : 'call duration to prefilled input, cached input and output tokens'} (R² ${ctx.latency.r2.toFixed(2)}, ${ctx.latency.n} calls)${ctx.latency.tied ? ', with a cached token taken as a tenth of a fresh one (the fit couldn\'t separate them)' : ''}; ${ctx.latency.source === 'ttft' ? '' : '; TTFT is its input part'}.` : `No latency model: ${ctx.latency ? ctx.latency.why : 'no durations'}; cost and token levers only.`);
  else A2.push(`Self-hosted on ${ctx.gpu} serving ${ctx.model}, ${ctx.fleetGpus} GPUs${ctx.fleetFromSizer ? ' (the sizer\'s answer for the targets; pass --gpus for your fleet)' : ''}, at the busiest minute's arrival rate; TTFT/TPOT from the Inference Sizer's operating point; cost is the GPUs needed for the targets at ${ctx.gpuRate != null ? `$${ctx.gpuRate}/GPU-h` : 'the catalog\'s GPU-hour price (--gpu-rate for yours)'}.`);
  if (ctx.levers.some(l => l.id === 'spec-decode')) A2.push(`Speculative decoding: ${ctx.o.specTokens} drafted tokens at ${Math.round(100 * ctx.o.specAccept)}% acceptance (--spec-accept to change; measure the real rate in a shadow test).`);
  if (ctx.server) A2.push(`Engine prefix-cache hit rate ${Math.round(100 * ctx.server.hitRate)}% (from --engine-metrics) is the self-hosted baseline; workload levers scale it.`);
  return A2;
}

export function dryRun(ids, ctx, base, keys) {
  const unknown = ids.filter(id => !ctx.levers.some(l => l.id === id));
  if (unknown.length) throw new Error(`unknown change ${unknown.join(', ')}: one of ${ctx.levers.map(l => l.id).join(', ')}`);
  const after = scenario(ids, ctx);
  const changes = ids.map(id => { const l = ctx.levers.find(x => x.id === id); return { id, layer: l.layer, title: l.title, risk: l.risk, how: l.how, verify: l.verify }; });
  return { applied: ids, before: Object.fromEntries(keys.map(k => [k, base[k] ?? null])), after: Object.fromEntries(keys.map(k => [k, after[k] ?? null])), change: Object.fromEntries(keys.map(k => [k, change(base[k], after[k])])), saturated: !!after.saturated, changes,
    next: ['fleetops shadow plan/replay/compare on the changed endpoint', ...(changes.some(c => c.risk !== 'none') ? ['fleetops shadow quality on real tasks (these changes can change answers)'] : [])] };
}

// "ttft>+5%", "cost>+0%", "gpus>12": fail when the dry run moves a metric past the bound
export function gate(spec, D) {
  const fails = [];
  for (const cond of String(spec).split(',').map(x => x.trim()).filter(Boolean)) {
    const m = cond.match(/^([a-zA-Z]+)\s*(>=|<=|>|<)\s*([+-]?\d+(?:\.\d+)?)(%?)$/); if (!m) throw new Error(`--fail-if "${cond}": metric>+5% or metric>value`);
    const [, k, op, v, isPct] = m, val = isPct ? D.change[k] : D.after[k], bound = isPct ? Number(v) / 100 : Number(v);
    if (val == null) continue;
    const bad = op === '>' ? val > bound : op === '>=' ? val >= bound : op === '<' ? val < bound : val <= bound;
    if (bad) fails.push({ condition: cond, value: val });
  }
  return { pass: !fails.length, fails };
}

// ---------- text ----------
const fmtV = (k, v) => (v == null || !Number.isFinite(v) ? '–' : k === 'cost' ? (v >= 1e4 ? '$' + Math.round(v).toLocaleString('en-US') : '$' + v.toFixed(v >= 100 ? 0 : 2)) : k === 'cacheHit' || k === 'util' ? `${(100 * v).toFixed(0)}%` : k === 'ttft' || k === 'tpot' || k === 'e2e' ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : k === 'throughput' ? v.toFixed(1) : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : `${Math.round(v)}`);
const fmtC = c => (c == null ? '' : `${c > 0 ? '+' : ''}${(100 * c).toFixed(Math.abs(c) < 0.1 ? 1 : 0)}%`);
export function adviseText(R) {
  // relative prices (no price for the model): cost in units of a million fresh input tokens, not dollars
  const fv = (k, v) => (k === 'cost' && R.costUnit === 'units' && Number.isFinite(v) ? `${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)} units` : fmtV(k, v));
  const L = [], g = R.goal, b = R.baseline;
  L.push(`Optimize ${R.goalLabel}${R.mode === 'api' ? ' (hosted API)' : ` (self-hosted ${R.model} on ${R.fleet.gpus} × ${R.gpu})`}: now ${fv(g, b[g])}${b.ttftScope ? '' : ''}`);
  if (b.saturated) L.push('  the fleet is over capacity at the busiest minute: latency is unbounded until something below adds capacity or removes load');
  L.push('', 'Every change that moves it (alone, on your recorded calls):', '  ' + 'change'.padEnd(18) + 'layer'.padEnd(15) + g.padStart(9) + '   risk       ' + 'also');
  const others = R.mode === 'api' ? ['cost', 'cacheHit'] : ['tpot', 'gpus', 'cost'].filter(k => k !== g);
  const flat = R.levers.filter(l => l.gain == null || Math.abs(l.effect[g].change || 0) < 0.001);
  for (const l of R.levers.filter(x => !flat.includes(x))) {
    const e = l.effect, also = others.filter(k => k !== g && e[k] && e[k].change && Math.abs(e[k].change) >= 0.01).map(k => `${k} ${fmtC(e[k].change)}`).join(', ');
    L.push(`  ${l.id.padEnd(18)}${l.layer.padEnd(15)}${(l.gain == null ? '–' : fmtC(e[g].change)).padStart(9)}   ${l.risk.padEnd(10)} ${also}${l.saturated ? '  (still over capacity)' : ''}`);
  }
  if (flat.length) L.push(`  no effect on ${g}: ${flat.map(l => { const e = l.effect, also = others.filter(k => e[k] && Math.abs(e[k].change || 0) >= 0.01).map(k => `${k} ${fmtC(e[k].change)}`); return also.length ? `${l.id} (${also.join(', ')})` : l.id; }).join(', ')}`);
  for (const [name, B] of [[R.maxCostIncrease != null ? `Best combination (cost up at most ${fmtC(R.maxCostIncrease)})` : 'Best combination', R.bundles.best], ['At no extra cost', R.bundles.noExtraCost], ['No quality risk', R.bundles.safe]]) {
    if (!B || !B.levers.length) continue;
    if (name === 'At no extra cost' && B.levers.join() === R.bundles.best.levers.join()) continue;
    const dc = g !== 'cost' && b.cost && B.after.cost != null ? `, cost ${fmtC((B.after.cost - b.cost) / b.cost)}` : '';
    L.push('', `${name}: ${B.levers.join(' + ')} → ${fv(g, B.after[g])} (${fmtC(change(b[g], B.after[g]))}${dc})`);
  }
  if (R.dryRun) {
    const D = R.dryRun; L.push('', `Dry run of ${D.applied.join(' + ')}:`);
    for (const k of Object.keys(D.before).filter(k => D.before[k] != null || D.after[k] != null)) L.push(`  ${k.padEnd(13)} ${fv(k, D.before[k]).padStart(10)} → ${fv(k, D.after[k]).padEnd(10)} ${fmtC(D.change[k])}`);
    L.push('', '  How to make each change:'); for (const c of D.changes) L.push(`    ${c.id}: ${Object.entries(c.how || {}).map(([k, v]) => `${k}: ${v}`).join('; ')}  → verify: ${c.verify}`);
    L.push(`  Then: ${D.next.join('; ')}`);
    if (R.gate) L.push('', R.gate.pass ? 'Gate: pass' : `Gate: FAIL (${R.gate.fails.map(f => f.condition).join(', ')})`);
  } else if (R.bundles.best.levers.length) L.push('', `Dry run: --apply ${R.bundles.best.levers.join(',')}`);
  if (R.notApplicable.length) L.push('', 'Not applicable here: ' + R.notApplicable.map(x => `${x.id} (${x.why})`).join('; '));
  L.push('', ...R.assumptions.map(a => `Note: ${a}`));
  return L.join('\n') + '\n';
}
