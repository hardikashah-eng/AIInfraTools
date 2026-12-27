// Multi-LoRA serving: where to place adapters, and the vLLM settings that follow from the traffic.
//
// vLLM batches requests for up to max_loras distinct adapters per step; each of those GPU slots is preallocated at
// max_lora_rank for every LoRA-wrapped layer, so slots taken from HBM are taken from the KV cache, and one rank-64
// adapter in a pool of rank-8 ones makes every slot eight times bigger. Adapters not in a slot wait in a CPU cache
// of max_cpu_loras, and beyond that load from disk.
//
// Distinct adapters active on a replica at once: adapter a with request rate λ_a on the replica and requests lasting
// L seconds is active with probability p_a = 1 − exp(−λ_a·L). The count is a sum of Bernoullis; max_loras is set at
// its 99th percentile (normal approximation, at least the mean rounded up), so a step rarely has to hold back a
// request for want of a slot.
//
// Two placements are compared:
//   spread    every adapter on every replica (round-robin routing);
//   affinity  each adapter on as few replicas as its load needs (adapter-aware routing, as llm-d's scheduler and
//             LoRA-aware gateways do), packed by load: the hottest adapters get several replicas, the cold ones share.
import { require, UsageError } from './cli.mjs';
import { cell } from './cells.mjs';

const VOCAB = 128256; // for the FFN width estimate when the catalog has no intermediate size

// per-layer LoRA-wrapped projections (in, out) of a catalog model; MoE models: attention projections only
export function projections(md) {
  const h = md.hidden, q = md.qHeads * md.headDim, kv = md.kvHeads * md.headDim;
  const attn = [[h, q], [h, kv], [h, kv], [q, h]];
  if (md.experts > 0) return { attn, mlp: [], ffn: null };
  const perLayer = (md.total * 1e9 - 2 * VOCAB * h) / md.layers, attnP = 2 * h * q + 2 * h * kv;
  const ffn = Math.max(h, Math.round((perLayer - attnP) / (3 * h)));
  return { attn, mlp: [[h, ffn], [h, ffn], [ffn, h]], ffn };
}

// bytes of a LoRA of rank r over the wrapped projections (A: in×r, B: r×out), bf16
export function loraBytes(md, r, { modules = 'all', bytes = 2 } = {}) {
  const p = projections(md), mods = modules === 'attn' ? p.attn : p.attn.concat(p.mlp);
  return md.layers * mods.reduce((s, [i, o]) => s + r * (i + o), 0) * bytes;
}

// Adapter rows → { name, rank, rps }. A row the plan can't use is a usage error naming it, not a row left out: an
// adapter dropped here is traffic and slots the plan never sizes. A row with every cell blank is skipped.
export function normalizeAdapters(rows, file = 'adapters') {
  if (!Array.isArray(rows)) throw new UsageError(`${file}: expected rows { name, rank, rps | requests_per_hour | requests_per_day }`);
  const out = [];
  rows.forEach((r, i) => {
    const at = `${file} row ${i + 1}`;
    if (r === null || typeof r !== 'object' || Array.isArray(r)) throw new UsageError(`${at}: expected a row { name, rank, rps }`);
    if (!Object.keys(r).some(k => cell(r, [k]) !== undefined)) return;
    const name = String(cell(r, ['name', 'adapter', 'id'], ''));
    if (!name) throw new UsageError(`${at}: needs a name (column name, adapter or id)`);
    const rankIn = cell(r, ['rank', 'r'], 16), rank = Number(rankIn);
    if (!(Number.isInteger(rank) && rank > 0)) throw new UsageError(`${at} (${name}): rank takes a whole number above 0 (got ${rankIn})`);
    if (rank > RANKS[RANKS.length - 1]) throw new UsageError(`${at} (${name}): rank ${rank} is above ${RANKS[RANKS.length - 1]}, the largest --max-lora-rank vLLM accepts`);
    const [col, per] = [['rps', 1], ['requests_per_day', 86400], ['requests_per_hour', 3600]].find(([c]) => cell(r, [c]) !== undefined) || [null, 1];
    const rateIn = col ? cell(r, [col]) : 0, rate = Number(rateIn);
    if (!(Number.isFinite(rate) && rate >= 0)) throw new UsageError(`${at} (${name}): ${col} takes a number 0 or above (got ${rateIn})`);
    out.push({ name, rank, rps: rate / per });
  });
  if (!out.length) throw new UsageError('no adapters (rows need name, rank, and rps, requests_per_hour or requests_per_day)');
  const dup = out.find((a, i) => out.findIndex(b => b.name === a.name) !== i);
  if (dup) throw new UsageError(`adapter ${dup.name} is listed twice`);
  return out.sort((a, b) => b.rps - a.rps);
}

// vLLM accepts these max_lora_rank values (docs/lora.md); a pool's slots are sized at the next one up from its largest
// adapter. normalizeAdapters refuses a rank above the last, so there is always one.
export const RANKS = [8, 16, 32, 64, 128, 256, 320, 512];
export const slotRank = r => RANKS.find(x => x >= r) ?? r;

// the 99th percentile of the number of active adapters, from their activity probabilities
export function slotsNeeded(ps, z = 2.326) {
  const mu = ps.reduce((a, p) => a + p, 0), v = ps.reduce((a, p) => a + p * (1 - p), 0);
  return Math.min(ps.length, Math.max(Math.ceil(mu), Math.ceil(mu + z * Math.sqrt(v)), ps.length ? 1 : 0));
}

// assign adapters to replicas: spread puts every adapter everywhere; affinity gives adapter a ceil(share × R)
// replicas (at least one) and packs by load, least-loaded replica first. pinned: adapters that may only go on the
// first `on` replicas (the high-rank ones, kept together so the other replicas' slots stay small)
export function placeAdapters(adapters, R, mode, { pinned = new Set(), on = R } = {}) {
  const reps = Array.from({ length: R }, (_, i) => ({ id: i, adapters: [], rps: 0 }));
  const total = adapters.reduce((s, a) => s + a.rps, 0) || 1;
  const order = adapters.filter(a => pinned.has(a.name)).concat(adapters.filter(a => !pinned.has(a.name)));
  for (const a of order) {
    const pool = pinned.has(a.name) ? reps.slice(0, on) : reps;
    const n = mode === 'spread' ? pool.length : Math.min(pool.length, Math.max(1, Math.ceil(a.rps / total * R - 1e-9)));
    const pick = pool.slice().sort((x, y) => x.rps - y.rps || x.adapters.length - y.adapters.length || x.id - y.id).slice(0, n);
    for (const r of pick) { r.adapters.push({ name: a.name, rank: a.rank, rps: a.rps / n }); r.rps += a.rps / n; }
  }
  return reps;
}

export function evaluatePlacement(reps, { md, L, kvBytesPerToken }) {
  return reps.map(r => {
    const ps = r.adapters.map(a => 1 - Math.exp(-a.rps * L));
    const maxRank = r.adapters.length ? slotRank(Math.max(...r.adapters.map(a => a.rank))) : 0;
    const slots = slotsNeeded(ps);
    const slotBytes = loraBytes(md, maxRank);
    const gpuBytes = slots * slotBytes;
    return { replica: r.id, adapters: r.adapters.length, rps: r.rps, maxRank, maxLoras: slots, maxCpuLoras: r.adapters.length,
      gpuBytes, kvTokensLost: gpuBytes / kvBytesPerToken, cpuBytes: r.adapters.reduce((s, a) => s + loraBytes(md, a.rank), 0), meanActive: ps.reduce((s, p) => s + p, 0), names: r.adapters.map(a => a.name) };
  });
}

// rank classes: when the largest rank is ≥ 4× the traffic-weighted median, serving the high-rank adapters on their
// own replicas keeps the common slots small
export function rankSplit(adapters) {
  const sorted = adapters.slice().sort((a, b) => a.rank - b.rank);
  const total = sorted.reduce((s, a) => s + a.rps, 0);
  let acc = 0, median = sorted[0].rank;
  for (const a of sorted) { acc += a.rps; if (acc >= total / 2) { median = a.rank; break; } }
  const max = sorted[sorted.length - 1].rank;
  if (max < 4 * median) return null;
  const cut = median * 2;
  const high = adapters.filter(a => a.rank > cut), low = adapters.filter(a => a.rank <= cut);
  return { cut, low, high, highShare: high.reduce((s, a) => s + a.rps, 0) / (total || 1) };
}

export function plan({ adapters, model, gpu, tp = 1, replicas, durationS, kvprec = 'bf16' }) {
  const C = require('../../inference-sizer/src/catalog.js'), M = require('../../inference-sizer/src/model.js');
  const md = C.MODELS.find(m => m.id === model);
  if (!md) throw new Error(`unknown model ${model}`);
  const g = C.GPUS.find(x => x.id === gpu);
  if (!g) throw new Error(`unknown GPU ${gpu}`);
  const d = M.derive(Object.assign({}, M.SETTINGS, g, md, { kvprec }));
  const kvBytesPerToken = M.kvBytes(d, 8192) / 8192, hbmKv = g.hbmGB * 1e9 * tp * 0.9 - (d.Wd + d.We) - M.SETTINGS.reserveGB * 1e9 * tp;
  const ctx = { md, L: durationS, kvBytesPerToken };
  const sum = rs => ({ maxLoras: Math.max(...rs.map(r => r.maxLoras)), maxRank: Math.max(...rs.map(r => r.maxRank)), maxCpuLoras: Math.max(...rs.map(r => r.maxCpuLoras)),
    gpuBytes: Math.max(...rs.map(r => r.gpuBytes)), kvShareLost: Math.max(...rs.map(r => r.gpuBytes)) / Math.max(1, hbmKv), cpuBytes: Math.max(...rs.map(r => r.cpuBytes)) });
  const spread = evaluatePlacement(placeAdapters(adapters, replicas, 'spread'), ctx);
  const affinity = evaluatePlacement(placeAdapters(adapters, replicas, 'affinity'), ctx);
  const split = rankSplit(adapters);
  let splitPlan = null;
  if (split && split.high.length && split.low.length && replicas >= 2) {
    // the high-rank adapters together on as few replicas as their load needs; the low-rank ones fill in by load
    const rh = Math.max(1, Math.min(replicas - 1, Math.ceil(split.highShare * replicas - 1e-9)));
    const reps = evaluatePlacement(placeAdapters(adapters, replicas, 'affinity', { pinned: new Set(split.high.map(a => a.name)), on: rh }), ctx);
    const hi = reps.slice(0, rh).map(r => Object.assign(r, { pool: 'high-rank' })), lo = reps.slice(rh);
    splitPlan = { cutRank: split.cut, highAdapters: split.high.map(a => a.name), lowReplicas: replicas - rh, highReplicas: rh, low: sum(lo), high: sum(hi), replicas: reps };
  }
  const S = sum(spread), A = sum(affinity);
  return {
    model: md.id, gpu: g.id, tp, replicas, durationS, hbmKvBytes: hbmKv, slotBytesAtMaxRank: loraBytes(md, S.maxRank), mlpWrapped: projections(md).mlp.length > 0,
    spread: Object.assign({ replicas: spread }, S), affinity: Object.assign({ replicas: affinity }, A), split: splitPlan,
    // split when it at least halves the slot memory of the pool that carries most of the traffic
    recommended: splitPlan && splitPlan.low.gpuBytes <= 0.5 * A.gpuBytes ? 'split' : A.gpuBytes < S.gpuBytes ? 'affinity' : 'spread',
  };
}

// max_cpu_loras must be at least max_loras
export const vllmFlags = p => `--enable-lora --max-loras ${p.maxLoras} --max-lora-rank ${p.maxRank} --max-cpu-loras ${Math.max(p.maxLoras, p.maxCpuLoras)}`;
