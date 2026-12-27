// KV cache tiers: how much prefix cache each tier (GPU HBM, host DRAM, local NVMe, a shared store) serves on your
// traffic, and how big to make the offload tiers, from a trace of prefix block hashes.
//
// A request reuses a prefix only while every block of it is still cached, so the hit of block j at capacity C is
// "the prefix-max of the LRU stack distances of blocks 0..j is below C". Stack distances (Mattson's algorithm, with a
// Fenwick tree over access times: O(N log N)) are computed once per stream, and any capacity is then a lookup:
//   - node-local tiers (HBM, DRAM, NVMe) see their replica's stream, routed by session or first block (prefix-aware
//     routing) or round-robin. They are inclusive, as vLLM's CPU offload, LMCache and Dynamo's KVBM run them: a block
//     is copied down (written to DRAM once computed, to disk from DRAM) and stays in the tier above until that tier
//     evicts it, so every tier holds the most recent C_t blocks of the same stream and the node keeps max(C_t), not
//     the sum. A block is served by the fastest tier that still holds it: tier t when max(C_<t) ≤ d < max(C_≤t), so a
//     tier no larger than the ones above it serves nothing;
//   - a shared tier (LMCache remote, Mooncake store) sees every replica's stream.
// Output blocks are inserted as fresh blocks (they take room; the trace has no hashes for them), and a hit's tokens are
// a whole block except the request's last, partial one.
//
// Time: with a TTL (a provider's prompt-cache lifetime, an engine's eviction timer), a block also needs its previous
// read to have completed at most the TTL before this one arrives, or to be still in flight (its request will write it).
// That is how the FreeInference release's own cache replay judges a read, so the two agree on its weeks.
//
// Block size: a trace's hashes stand for a fixed number of tokens (512 in Mooncake's release, 16 in FreeInference's).
// Chained hashes name their whole prefix, so keeping every k-th hash (and the last) is the same trace at a k-times
// coarser cache block (--cache-block), which is also how a 16-token trace is replayed at an engine's 256-token chunks.
import { require } from './cli.mjs';

export const TIERS = ['gpu', 'cpu', 'nvme', 'shared'];

// The tokens one hash stands for, when the trace says: a row's block_tokens, else 16 for FreeInference's block_ids
// (16-token blocks of the o200k tokenizer), else null (the caller's default: 512, Mooncake's).
export function traceBlock(rows) {
  for (const r of rows) {
    if (Number.isFinite(+r.block_tokens) && +r.block_tokens > 0) return +r.block_tokens;
    if (Array.isArray(r.block_ids)) return 16;
    if (Array.isArray(r.hash_ids) || Array.isArray(r.blocks) || Array.isArray(r.hashes)) return null;
  }
  return null;
}

// every k-th hash and the last: chained hashes name their whole prefix, so this is the trace at k-times larger blocks
export const regroup = (h, k) => (k <= 1 || h.length <= 1 ? h : h.filter((_, i) => (i + 1) % k === 0 || i === h.length - 1));

// requests from a trace, sorted by arrival:
//   Mooncake ({ timestamp ms, input_length, output_length, hash_ids }); rows { t s, blocks|hash_ids, input_length|in,
//   output_length|out, session }; or FreeInference requests ({ start_ms, end_ms, block_ids, input_tokens|prompt_tokens,
//   completion_tokens, session|session_id, model }). `end` (s) is when the request completed, where the trace says.
// `group` keeps every group-th hash (see regroup); `byModel` keys hashes by the request's model (KV isn't shared
// across models).
export function requests(rows, block, { group = 1, byModel = false } = {}) {
  const out = [];
  for (const r of rows) {
    let h = r.hash_ids || r.blocks || r.hashes || r.block_ids;
    if (!Array.isArray(h)) continue;
    const t = r.t != null ? +r.t : r.timestamp != null ? +r.timestamp / 1000 : r.start_ms != null ? +r.start_ms / 1000 : out.length;
    const end = r.end_ms != null ? +r.end_ms / 1000 : r.end != null ? +r.end : t;
    const n = h.length;
    const isl = +(r.input_length ?? r.in ?? r.input_tokens ?? r.prompt_tokens ?? n * block * group), osl = +(r.output_length ?? r.out ?? r.completion_tokens ?? 0);
    h = regroup(h, group);
    if (byModel && r.model != null) h = h.map(x => `${r.model}\u0000${x}`);
    out.push({ t, end: Number.isFinite(end) && end >= t ? end : t, isl, osl, hashes: h, blocks: n, model: r.model ?? null, session: r.session ?? r.session_id ?? r.conversation_id ?? null });
  }
  if (!out.length) throw new Error('no requests with block hashes (hash_ids or block_ids) in the trace');
  return out.sort((a, b) => a.t - b.t);
}

// a block size that doesn't fit the trace: the prompt's tokens per hash, against the block size used. A 16-token trace
// read as 512-token blocks makes every hash 32 times too big, so tier sizes in GB hold 32 times too few blocks.
export function blockCheck(reqs, traceBlock) {
  let tok = 0, n = 0;
  for (const q of reqs) if (q.blocks > 1 && q.isl > 0) { tok += q.isl; n += q.blocks; }
  if (!n) return null;
  const per = tok / n;
  return { tokensPerHash: per, block: traceBlock, fits: per >= traceBlock / 2 && per <= traceBlock * 2 };
}

class Fenwick {
  constructor(n) { this.n = n; this.a = new Int32Array(n + 1); }
  add(i, v) { for (i++; i <= this.n; i += i & -i) this.a[i] += v; }
  sum(i) { let s = 0; for (i++; i > 0; i -= i & -i) s += this.a[i]; return s; } // [0, i]
}

// LRU stack distances of an access stream (ids): distinct ids touched since the last access; Infinity on first access
export function stackDistances(ids) {
  const n = ids.length, f = new Fenwick(n), last = new Map(), d = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    const id = ids[t], s = last.get(id);
    if (s === undefined) d[t] = Infinity;
    else { d[t] = f.sum(t - 1) - f.sum(s); f.add(s, -1); }
    f.add(t, 1); last.set(id, t);
  }
  return d;
}

const hash32 = s => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };

// per access: request, tokens, local distance (in the replica's stream) and shared distance (all replicas), and for each
// stream the gap from the block's previous read's completion to this arrival (Infinity on a first read; negative while
// the previous request is still in flight)
export function analyse(reqs, { block = 512, replicas = 1, routing = 'affinity', countOutput = true } = {}) {
  const acc = { req: [], tok: [], local: null, shared: null, localGap: null, sharedGap: null };
  const doneL = Array.from({ length: replicas }, () => new Map()), doneS = new Map(), gapL = [], gapS = [];
  const localIds = Array.from({ length: replicas }, () => []), localIdx = Array.from({ length: replicas }, () => []);
  const sharedIds = [], sharedIdx = [];
  reqs.forEach((q, i) => {
    const rep = replicas === 1 ? 0 : routing === 'round-robin' ? i % replicas : hash32(q.session ?? q.hashes[0]) % replicas;
    q.hashes.forEach((h, j) => {
      const k = acc.req.length;
      acc.req.push(i);
      acc.tok.push(j < q.hashes.length - 1 ? block : Math.max(1, Math.min(block, q.isl - block * (q.hashes.length - 1))));
      localIds[rep].push(h); localIdx[rep].push(k); sharedIds.push(h); sharedIdx.push(k);
      const pl = doneL[rep].get(h), ps = doneS.get(h);
      gapL.push(pl === undefined ? Infinity : q.t - pl); gapS.push(ps === undefined ? Infinity : q.t - ps);
      // the block is written when the request completes; the latest completion is what a later read is judged against
      doneL[rep].set(h, pl === undefined ? q.end : Math.max(pl, q.end)); doneS.set(h, ps === undefined ? q.end : Math.max(ps, q.end));
    });
    if (countOutput) {
      // fresh blocks: room taken, never re-hit (no hash), not counted as accesses
      for (let j = 0; j < Math.ceil(q.osl / block); j++) { const id = {}; localIds[rep].push(id); localIdx[rep].push(-1); sharedIds.push(id); sharedIdx.push(-1); }
    }
  });
  const n = acc.req.length;
  acc.local = new Float64Array(n); acc.shared = new Float64Array(n);
  localIds.forEach((ids, r) => { const d = stackDistances(ids); localIdx[r].forEach((k, x) => { if (k >= 0) acc.local[k] = d[x]; }); });
  { const d = stackDistances(sharedIds); sharedIdx.forEach((k, x) => { if (k >= 0) acc.shared[k] = d[x]; }); }
  acc.localGap = Float64Array.from(gapL); acc.sharedGap = Float64Array.from(gapS);
  acc.n = n;
  return acc;
}

// the reach of the node-local tiers, fastest first: inclusive tiers each hold the most recent C_t blocks, so the
// deepest distance served from HBM, then DRAM, then NVMe is the running maximum of their capacities, not the sum
export const localReach = cap => { const g = cap.gpu || 0, c = Math.max(g, cap.cpu || 0); return [g, c, Math.max(c, cap.nvme || 0)]; };

// tokens served by each tier at capacities (in blocks; gpu/cpu/nvme per replica, shared total), with a block's
// lifetime capped at ttl seconds (Infinity: no TTL)
export function serve(acc, cap, ttl = Infinity) {
  const cl = localReach(cap), cs = cap.shared || 0;
  const by = { gpu: 0, cpu: 0, nvme: 0, shared: 0 };
  let total = 0, open = true, cur = -1;
  for (let k = 0; k < acc.n; k++) {
    if (acc.req[k] !== cur) { cur = acc.req[k]; open = true; }
    const t = acc.tok[k]; total += t;
    if (!open) continue;
    let dl = acc.local[k], ds = acc.shared[k];
    if (ttl !== Infinity) {
      // expired since its last read (and not in flight): as good as evicted
      const gl = acc.localGap[k], gs = acc.sharedGap[k];
      if (!(gl < 0 || gl <= ttl)) dl = Infinity;
      if (!(gs < 0 || gs <= ttl)) ds = Infinity;
    }
    if (dl < cl[0]) by.gpu += t;
    else if (dl < cl[1]) by.cpu += t;
    else if (dl < cl[2]) by.nvme += t;
    else if (ds < cs) by.shared += t;
    else open = false; // a miss ends the prefix: the rest of the request is prefilled
  }
  return { total, by, hit: (by.gpu + by.cpu + by.nvme + by.shared) / total };
}

// the per-token costs: KV bytes, prefill time on the replica, load time from each tier
export function costs({ model, gpu, tp = 1, kvprec = 'bf16', ctx = 8192, memUtil = 0.9, bw = {} }) {
  const C = require('../../inference-sizer/src/catalog.js'), M = require('../../inference-sizer/src/model.js');
  const md = C.MODELS.find(m => m.id === model), g = C.GPUS.find(x => x.id === gpu);
  if (!md) throw new Error(`unknown model ${model}`);
  if (!g) throw new Error(`unknown GPU ${gpu}`);
  const d = M.derive(Object.assign({}, M.SETTINGS, g, md, { kvprec }));
  const kv = M.kvBytes(d, ctx) / ctx, W = d.Wd + d.We;
  const F = ({ fp4: g.tfFp4 || g.tfFp8 || g.tfBf16, fp8: g.tfFp8 || g.tfBf16 }[md.wprec] || g.tfBf16) * 1e12 * tp * M.SETTINGS.effPrefill;
  const prefillS = (2 * md.active * 1e9 + 2 * md.qHeads * md.headDim * md.layers * ctx) / F; // seconds per prompt token
  const hbmKv = Math.max(0, g.hbmGB * 1e9 * tp * memUtil - W - M.SETTINGS.reserveGB * 1e9 * tp);
  // load bandwidth into the replica's GPUs, bytes/s: PCIe for host DRAM (per GPU: each GPU has its own link, so bw.cpu,
  // given or the 25 GB/s default, is one GPU's and the replica loads at tp times it), NVMe drives, the network (per replica)
  const B = { cpu: (bw.cpu ?? 25e9) * tp, nvme: bw.nvme ?? 12e9, shared: bw.shared ?? 12.5e9 };
  return { model: md.id, gpu: g.id, tp, kvprec, kvBytesPerToken: kv, weightBytes: W, hbmKvBytes: hbmKv, prefillS, loadS: { gpu: 0, cpu: kv / B.cpu, nvme: kv / B.nvme, shared: kv / B.shared }, bw: B };
}

// one configuration: tokens per tier, prefill saved, the net TTFT effect per request
export function evaluate(acc, reqs, c, bytes, block, ttl = Infinity) {
  const cap = Object.fromEntries(TIERS.map(t => [t, Math.floor((bytes[t] || 0) / (c.kvBytesPerToken * block))]));
  const s = serve(acc, cap, ttl);
  const span = Math.max(1, reqs[reqs.length - 1].t - reqs[0].t), n = reqs.length;
  const perTier = TIERS.map(t => ({ tier: t, bytes: bytes[t] || 0, tokens: s.by[t], share: s.by[t] / s.total,
    // per reused token: prefill avoided minus the load from this tier
    netMsPerToken: (c.prefillS - c.loadS[t]) * 1e3, worthIt: c.loadS[t] < c.prefillS }));
  const savedS = TIERS.reduce((x, t) => x + s.by[t] * (c.prefillS - c.loadS[t]), 0);
  return { capBlocks: cap, hit: s.hit, perTier, promptTokens: s.total, prefillTokensSavedPerS: (s.total * s.hit) / span, ttftSavedMsPerRequest: savedS / n * 1e3 };
}

// sweep one tier's size; the knee: the smallest size within 1 point of the hit an unlimited tier would give
export function sweep(acc, reqs, c, bytes, block, tier, sizes, ttl = Infinity) {
  const rows = sizes.map(b => Object.assign({ size: b }, evaluate(acc, reqs, c, Object.assign({}, bytes, { [tier]: b }), block, ttl)));
  const inf = evaluate(acc, reqs, c, Object.assign({}, bytes, { [tier]: 1e18 }), block, ttl);
  const knee = rows.find(r => r.hit >= inf.hit - 0.01) || null;
  return { tier, rows, unlimited: inf.hit, knee };
}

export const GB = 1e9;
export const defaultSizes = tier => (tier === 'gpu' ? [0, 10, 20, 40, 60, 80] : tier === 'shared' ? [0, 1000, 2000, 5000, 10000, 20000, 50000] : [0, 32, 64, 128, 256, 512, 1000, 2000]).map(x => x * GB);

// the hit rate by cache lifetime: each TTL at the tiers given, and with every tier unlimited (the reuse ceiling)
export function ttlTable(acc, reqs, c, bytes, block, ttls) {
  const unlimited = Object.fromEntries(TIERS.map(t => [t, 1e18]));
  return ttls.map(ttl => ({ ttl, hit: evaluate(acc, reqs, c, bytes, block, ttl).hit, unlimited: serve(acc, unlimited, ttl).hit }));
}
