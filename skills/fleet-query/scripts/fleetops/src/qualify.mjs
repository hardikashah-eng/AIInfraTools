// GPU performance qualification: each GPU against the same model's peers, so a GPU that passes its diagnostic but is
// slow (degraded HBM, a PCIe link trained narrow, clocks held down) is caught before it reaches production.
//
// Input: `gpu-perf` check records (tools/gpu-qualify.py: GEMM TFLOPS, HBM GB/s, host↔device GB/s per GPU), the
// latest per GPU in the window. Each metric is compared with the median of the same SKU's GPUs on other nodes (at
// least minPeers of them), else with the policy's perfRef. A GPU is:
//   failed     the script could not run on it
//   slow       a metric below perfFrac of the reference (with its robust z-score against the peers)
//   regressed  a metric below regressFrac of the same GPU's previous qualification
//   pass       otherwise; missing when a GPU of the node has no result or a metric has no reference
import { medianUpper as median } from './stats.mjs';

export const QUALIFY_POLICY = { lookbackS: 30 * 86400, perfFrac: 0.9, regressFrac: 0.9, minPeers: 3, metrics: ['gemmTflops', 'hbmGBps', 'h2dGBps', 'd2hGBps'], perfRef: {} };
const LABEL = { gemmTflops: ['GEMM', 'TFLOPS'], hbmGBps: ['HBM', 'GB/s'], h2dGBps: ['host→device', 'GB/s'], d2hGBps: ['device→host', 'GB/s'] };
const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const fmtV = (m, v) => `${LABEL[m]?.[0] ?? m} ${Number.isFinite(v) ? (v >= 100 ? Math.round(v) : v.toFixed(1)) : '–'} ${LABEL[m]?.[1] ?? ''}`.trim();

function robustZ(v, xs) {
  const m = median(xs), mad = median(xs.map(x => Math.abs(x - m)));
  return mad > 0 ? (v - m) / (1.4826 * mad) : undefined;
}

export function qualify(store, { now = Math.floor(Date.now() / 1000), policy = {} } = {}) {
  const P = { ...QUALIFY_POLICY, ...policy };
  const recs = safe(store, 'check', { to: now, where: c => c.check === 'gpu-perf' }).sort((a, b) => a.t - b.t);
  const inv = new Map();
  for (const r of safe(store, 'inventory', { to: now })) { const p = inv.get(r.node); if (!p || p.t <= r.t) inv.set(r.node, { ...p, ...r }); }
  // latest and previous per GPU; the latest must be inside the window
  const hist = new Map();
  for (const r of recs) { const k = `${r.node}/${r.gpu}`; if (!hist.has(k)) hist.set(k, []); hist.get(k).push(r); }
  const gpus = [];
  for (const [key, rs] of hist) {
    const last = rs.at(-1); if (last.t < now - P.lookbackS) continue;
    const prev = [...rs].reverse().find(r => r.t < last.t - 3600 && r.ok !== false);
    gpus.push({ key, node: last.node, gpu: String(last.gpu), sku: last.sku || inv.get(last.node)?.sku || 'unknown', t: last.t, ok: last.ok !== false, detail: last.detail, values: Object.fromEntries(P.metrics.filter(m => Number.isFinite(last[m])).map(m => [m, last[m]])), prev });
  }
  // references per SKU and metric from other nodes' GPUs
  const refOf = (sku, metric, node) => {
    const xs = gpus.filter(g => g.sku === sku && g.node !== node && g.ok && Number.isFinite(g.values[metric])).map(g => g.values[metric]);
    if (xs.length >= P.minPeers) return { ref: median(xs), basis: `median of ${xs.length} ${sku} GPU(s) on other nodes`, peers: xs };
    const r = P.perfRef[sku]?.[metric];
    return Number.isFinite(r) ? { ref: r, basis: 'the policy reference', peers: xs } : null;
  };
  for (const g of gpus) {
    g.findings = []; g.missing = [];
    if (!g.ok) { g.status = 'failed'; g.findings.push(`the qualification did not run: ${g.detail || 'error'}`); continue; }
    for (const m of P.metrics) {
      const v = g.values[m]; if (!Number.isFinite(v)) { g.missing.push(`${LABEL[m]?.[0] ?? m}: not measured`); continue; }
      const r = refOf(g.sku, m, g.node);
      if (!r) { g.missing.push(`${LABEL[m]?.[0] ?? m}: nothing to compare with (fewer than ${P.minPeers} peers, no perfRef.${g.sku})`); continue; }
      if (v < P.perfFrac * r.ref) {
        const z = r.peers.length >= P.minPeers ? robustZ(v, r.peers) : undefined;
        g.findings.push({ kind: 'slow', metric: m, value: v, ref: r.ref, frac: v / r.ref, ...(z != null ? { z: +z.toFixed(1) } : {}), what: `${fmtV(m, v)}, ${Math.round(100 * v / r.ref)}% of ${fmtV(m, r.ref).replace(/^\S+ /, '')} (${r.basis}${z != null ? `; z ${z.toFixed(1)}` : ''})` });
      }
      const pv = g.prev?.[m];
      if (Number.isFinite(pv) && v < P.regressFrac * pv) g.findings.push({ kind: 'regressed', metric: m, value: v, prev: pv, frac: v / pv, what: `${fmtV(m, v)}, down from ${fmtV(m, pv).replace(/^\S+ /, '')} at its previous qualification` });
    }
    g.status = g.findings.some(f => f.kind === 'slow') ? 'slow' : g.findings.some(f => f.kind === 'regressed') ? 'regressed' : g.missing.length ? 'missing' : 'pass';
  }
  // per node: the worst GPU decides; a node with fewer results than GPUs is missing some
  const nodes = [...new Set([...gpus.map(g => g.node)])].sort().map(node => {
    const mine = gpus.filter(g => g.node === node).sort((a, b) => +a.gpu - +b.gpu), expected = inv.get(node)?.devices;
    const bad = mine.filter(g => ['failed', 'slow', 'regressed'].includes(g.status));
    const status = bad.length ? 'fail' : (expected && mine.length < expected) || mine.some(g => g.status === 'missing') ? 'missing' : 'pass';
    return { node, sku: mine[0]?.sku, status, gpus: mine.length, expected, bad: bad.map(g => g.gpu), at: Math.max(...mine.map(g => g.t)) };
  });
  return { at: now, nodes, gpus: gpus.sort((a, b) => a.node.localeCompare(b.node) || +a.gpu - +b.gpu).map(({ prev, ...g }) => ({ ...g, ...(prev ? { prevT: prev.t } : {}) })) };
}

// The admission check for one node: pass, fail or missing, with the evidence and the fix
export function perfCheck(store, node, { now, policy } = {}) {
  const q = qualify(store, { now, policy }), n = q.nodes.find(x => x.node === node), mine = q.gpus.filter(g => g.node === node);
  if (!n) return { status: 'missing', evidence: 'no GPU performance results', fix: 'tools/gpu-qualify.py on the node (admit-node.sh runs it when PyTorch is there)' };
  if (n.status === 'fail') return { status: 'fail', evidence: mine.filter(g => ['failed', 'slow', 'regressed'].includes(g.status)).map(g => `GPU ${g.gpu}: ${g.findings.map(f => (typeof f === 'string' ? f : f.what)).join('; ')}`).join(' | ') };
  if (n.status === 'missing') return { status: 'missing', evidence: n.expected && n.gpus < n.expected ? `${n.gpus} of ${n.expected} GPUs measured` : [...new Set(mine.flatMap(g => g.missing))].join('; '), fix: n.expected && n.gpus < n.expected ? 'run tools/gpu-qualify.py on every GPU' : 'qualify more nodes of this SKU, or set perfRef in the policy' };
  const med = m => median(mine.map(g => g.values[m]).filter(Number.isFinite));
  return { status: 'pass', evidence: `${n.gpus} GPU(s) within ${Math.round(100 * (policy?.perfFrac ?? QUALIFY_POLICY.perfFrac))}% of their peers: ${QUALIFY_POLICY.metrics.filter(m => Number.isFinite(med(m))).map(m => fmtV(m, med(m))).join(', ')}` };
}
