// KV cache tiers: how much prefix cache each tier (GPU HBM, host DRAM, local NVMe, a shared store) serves on your
// traffic, and how big to make the offload tiers, from a trace of prefix block hashes.
//
// A request reuses a prefix only while every block of it is still cached, so the hit of block j at capacity C is
// "the prefix-max of the LRU stack distances of blocks 0..j is below C". Stack distances (Mattson's algorithm, with a
// Fenwick tree over access times: O(N log N)) are computed once per stream, and any capacity is then a lookup:
//   - node-local tiers (HBM, DRAM, NVMe) see their replica's stream, routed by session or first block (prefix-aware
//     routing) or round-robin; they act as one inclusive LRU, so a block in tier t hit when C_<t ≤ d < C_≤t;
//   - a shared tier (LMCache remote, Mooncake store) sees every replica's stream.
// Output blocks are inserted as fresh blocks (they take room; the trace has no hashes for them), and a hit's tokens are
// a whole block except the request's last, partial one.
import { require } from './cli.mjs';

export const TIERS = ['gpu', 'cpu', 'nvme', 'shared'];

// requests from a trace: Mooncake ({ timestamp ms, input_length, output_length, hash_ids }), or { t s, blocks|hash_ids,
// input_length|in, output_length|out, session } rows; sorted by time
export function requests(rows, block) {
  const out = [];
  for (const r of rows) {
    const h = r.hash_ids || r.blocks || r.hashes;
    if (!Array.isArray(h)) continue;
    const t = r.t != null ? +r.t : r.timestamp != null ? +r.timestamp / 1000 : out.length;
    const isl = +(r.input_length ?? r.in ?? h.length * block), osl = +(r.output_length ?? r.out ?? 0);
    out.push({ t, isl, osl, hashes: h, session: r.session ?? r.session_id ?? r.conversation_id ?? null });
  }
  if (!out.length) throw new Error('no requests with block hashes (hash_ids) in the trace');
  return out.sort((a, b) => a.t - b.t);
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

// per access: request, tokens, local distance (in the replica's stream) and shared distance (all replicas)
export function analyse(reqs, { block = 512, replicas = 1, routing = 'affinity', countOutput = true } = {}) {
  const acc = { req: [], tok: [], local: null, shared: null };
  const localIds = Array.from({ length: replicas }, () => []), localIdx = Array.from({ length: replicas }, () => []);
  const sharedIds = [], sharedIdx = [];
  reqs.forEach((q, i) => {
    const rep = replicas === 1 ? 0 : routing === 'round-robin' ? i % replicas : hash32(q.session ?? q.hashes[0]) % replicas;
    q.hashes.forEach((h, j) => {
      const k = acc.req.length;
      acc.req.push(i);
      acc.tok.push(j < q.hashes.length - 1 ? block : Math.max(1, Math.min(block, q.isl - block * (q.hashes.length - 1))));
      localIds[rep].push(h); localIdx[rep].push(k); sharedIds.push(h); sharedIdx.push(k);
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
  acc.n = n;
  return acc;
}

// tokens served by each tier at capacities (in blocks; gpu/cpu/nvme per replica, shared total)
export function serve(acc, cap) {
  const cl = [cap.gpu || 0, (cap.gpu || 0) + (cap.cpu || 0), (cap.gpu || 0) + (cap.cpu || 0) + (cap.nvme || 0)], cs = cap.shared || 0;
  const by = { gpu: 0, cpu: 0, nvme: 0, shared: 0 };
  let total = 0, open = true, cur = -1;
  for (let k = 0; k < acc.n; k++) {
    if (acc.req[k] !== cur) { cur = acc.req[k]; open = true; }
    const t = acc.tok[k]; total += t;
    if (!open) continue;
    const dl = acc.local[k], ds = acc.shared[k];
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
  // load bandwidth into the replica's GPUs, bytes/s: PCIe for host DRAM (per GPU), NVMe drives, the network
  const B = Object.assign({ cpu: 25e9 * tp, nvme: 12e9, shared: 12.5e9 }, bw);
  return { model: md.id, gpu: g.id, tp, kvprec, kvBytesPerToken: kv, weightBytes: W, hbmKvBytes: hbmKv, prefillS, loadS: { gpu: 0, cpu: kv / B.cpu, nvme: kv / B.nvme, shared: kv / B.shared }, bw: B };
}

// one configuration: tokens per tier, prefill saved, the net TTFT effect per request
export function evaluate(acc, reqs, c, bytes, block) {
  const cap = Object.fromEntries(TIERS.map(t => [t, Math.floor((bytes[t] || 0) / (c.kvBytesPerToken * block))]));
  const s = serve(acc, cap);
  const span = Math.max(1, reqs[reqs.length - 1].t - reqs[0].t), n = reqs.length;
  const perTier = TIERS.map(t => ({ tier: t, bytes: bytes[t] || 0, tokens: s.by[t], share: s.by[t] / s.total,
    // per reused token: prefill avoided minus the load from this tier
    netMsPerToken: (c.prefillS - c.loadS[t]) * 1e3, worthIt: c.loadS[t] < c.prefillS }));
  const savedS = TIERS.reduce((x, t) => x + s.by[t] * (c.prefillS - c.loadS[t]), 0);
  return { capBlocks: cap, hit: s.hit, perTier, promptTokens: s.total, prefillTokensSavedPerS: (s.total * s.hit) / span, ttftSavedMsPerRequest: savedS / n * 1e3 };
}

// sweep one tier's size; the knee: the smallest size within 1 point of the hit an unlimited tier would give
export function sweep(acc, reqs, c, bytes, block, tier, sizes) {
  const rows = sizes.map(b => Object.assign({ size: b }, evaluate(acc, reqs, c, Object.assign({}, bytes, { [tier]: b }), block)));
  const inf = evaluate(acc, reqs, c, Object.assign({}, bytes, { [tier]: 1e18 }), block);
  const knee = rows.find(r => r.hit >= inf.hit - 0.01) || null;
  return { tier, rows, unlimited: inf.hit, knee };
}

export const GB = 1e9;
export const defaultSizes = tier => (tier === 'gpu' ? [0, 10, 20, 40, 60, 80] : tier === 'shared' ? [0, 1000, 2000, 5000, 10000, 20000, 50000] : [0, 32, 64, 128, 256, 512, 1000, 2000]).map(x => x * GB);
