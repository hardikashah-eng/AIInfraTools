// Mooncake-format serving traces: one request per line, { timestamp (ms), input_length, output_length, hash_ids,
// session_id?, model? }, where hash_ids are chained block hashes (two requests share their first N hashes exactly when
// they share their first N blocks of prompt). The format is shared by Mooncake's published traces, NVIDIA AIPerf
// (--custom-dataset-type mooncake_trace) and other replay tools.
//
// In:  calls for the optimizer, with the prefix-cache hits a cache of a given size would give; the hit rate by cache
//      size up to the unbounded ceiling; and what replicas would get under random routing versus prefix-aware routing
//      (the gap prefix routing closes).
// Out: request bodies (a gateway log) → a Mooncake trace with no text in it: lengths estimated, hashes salted.
import { createHash } from 'node:crypto';
import { call, estTokens } from './record.mjs';

export const BLOCK = 512;
export function rows(text) {
  return String(text).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)).filter(r => Array.isArray(r.hash_ids) && r.input_length != null);
}
export const looksLikeMooncake = head => /"hash_ids"\s*:/.test(head) && /"input_length"\s*:/.test(head);

// an LRU of blocks holding at most `capacity` tokens (Infinity: never evicts)
function lru(capacity, block) {
  const m = new Map(), max = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity / block)) : Infinity;
  return {
    // tokens of this request found cached (its leading blocks present), then its blocks are inserted
    serve(r) {
      const ids = r.hash_ids; let k = 0;
      while (k < ids.length && m.has(ids[k])) k++;
      for (const id of ids) { m.delete(id); m.set(id, 1); if (m.size > max) m.delete(m.keys().next().value); }
      return Math.min(r.input_length, k * block);
    },
  };
}
const ordered = rs => [...rs].sort((a, b) => a.timestamp - b.timestamp);

export function hitRate(rs, { cacheTokens = Infinity, block = BLOCK } = {}) {
  const c = lru(cacheTokens, block); let hit = 0, tot = 0;
  for (const r of ordered(rs)) { hit += c.serve(r); tot += r.input_length; }
  return tot ? hit / tot : 0;
}
export function reuseCurve(rs, { sizes = [16e3, 64e3, 256e3, 1e6, 4e6, 16e6, Infinity], block = BLOCK } = {}) {
  return sizes.map(s => ({ cacheTokens: s, hitRate: hitRate(rs, { cacheTokens: s, block }) }));
}

// replicas, each with its own cache: random routing (or round robin) spreads a prefix across replicas; prefix routing
// sends a request to the replica that holds most of its leading blocks (ties: the least loaded), as llm-d's prefix
// scorer and Dynamo's KV router do
export function routing(rs, { replicas = 4, cacheTokensPerReplica = 4e6, block = BLOCK, seed = 1 } = {}) {
  const run = mode => {
    const cs = Array.from({ length: replicas }, () => ({ c: lru(cacheTokensPerReplica, block), ids: new Set(), load: 0 })); let hit = 0, tot = 0, s = seed;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (const r of ordered(rs)) {
      let pick;
      if (mode === 'random') pick = cs[Math.floor(rnd() * replicas)];
      else { let best = -1; for (const x of cs) { let k = 0; while (k < r.hash_ids.length && x.ids.has(r.hash_ids[k])) k++; if (k > best || (k === best && x.load < pick.load)) { best = k; pick = x; } } }
      hit += pick.c.serve(r); for (const id of r.hash_ids) pick.ids.add(id); pick.load += r.input_length; tot += r.input_length;
    }
    return tot ? hit / tot : 0;
  };
  return { replicas, cacheTokensPerReplica, random: run('random'), prefix: run('prefix'), ceiling: hitRate(rs, { block }) };
}

// → llm_call records (cache hits from a cache of cacheTokens, unbounded by default: the ceiling)
export function mooncakeCalls(text, { harness = 'mooncake', model = null, cacheTokens = Infinity, block = BLOCK, t0 = 0 } = {}) {
  const rs = ordered(rows(text)), c = lru(cacheTokens, block);
  return rs.map((r, i) => {
    const hit = c.serve(r);
    return call({ t: t0 + r.timestamp / 1000, harness, session: r.session_id != null ? String(r.session_id) : `req-${i}`, id: `mc-${i}`, model: r.model || model, input: r.input_length, cacheRead: hit, cacheWrite: 0, output: r.output_length || 0, source: 'mooncake' });
  });
}

// request bodies → a Mooncake trace. The prompt is serialized in the order a prefix cache sees it (tools, system,
// messages) and cut into blocks of `block` tokens (4 characters a token); each block's id hashes the previous id with
// the block, salted, so equal prefixes give equal ids and nothing of the text can be read back.
export function toMooncake(requests, { block = BLOCK, salt = 'aiinfra', outputs = null } = {}) {
  const t0 = requests.length ? requests.reduce((m, r) => Math.min(m, r.t ?? 0), Infinity) : 0, ids = new Map(); let next = 0; // no spread: it throws past ~125,000
  const idOf = h => { if (!ids.has(h)) ids.set(h, next++); return ids.get(h); };
  return [...requests].sort((a, b) => (a.t ?? 0) - (b.t ?? 0)).map((r, i) => {
    const q = r.req || r.request, sys = q.system != null ? [q.system] : [];
    const s = [q.tools || q.functions || null, ...sys, ...(q.messages || [])].filter(x => x != null).map(x => JSON.stringify(x)).join('\n');
    const hash = []; let prev = salt;
    for (let o = 0; o < s.length; o += block * 4) { prev = createHash('sha256').update(prev).update(s.slice(o, o + block * 4)).digest('hex'); hash.push(idOf(prev)); }
    return { timestamp: Math.round(((r.t ?? 0) - t0) * 1000), input_length: estTokens(s), output_length: outputs ? outputs[i] ?? 0 : q.max_tokens || 0, hash_ids: hash, session_id: r.session };
  });
}
