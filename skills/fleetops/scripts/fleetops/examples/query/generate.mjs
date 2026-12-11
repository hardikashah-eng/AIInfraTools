#!/usr/bin/env node
// Writes fleet.json next to this file: a small synthetic two-site fleet for `fleetops query` (its tests, its demo and
// the saved queries' checked results). Deterministic: no randomness, fixed times from 2026-12-01T00:00:00Z.
//
// What it plants, so a query can be checked against a hand-known answer:
//   - sd-gpu-01/0 is held by pod chat-a until T0+1h, then by batch-x (chat-a moved to chat-b on /1 and /3): an XID before
//     the move maps to chat-a, one at exactly T0+1h (end exclusive) and one after map to batch-x
//   - neo-gpu-01/0 has the same index and PCI address as sd-gpu-01/0 but is another GPU, held by chat-neo
//   - a MIG slice of sd-gpu-01/2 held by embed-mig; an XID naming the MIG UUID resolves to the parent GPU, shared
//   - train-n on sd-gpu-02 is known only by node (no devices): inferred, not observed
//   - dup-a and dup-b both claim neo-gpu-01/2: ambiguous, excluded
//   - an XID on a node with no inventory: unknown
//   - device samples (one GPU without temperature), serving and flow windows, KV tiers, gateway spend, jobs, fabric
//     ports, requests with stages, and findings
//   - regions: site sd is us-west, site neo is eu-west (on inventory and serving records)
//   - two longer serving series for `fleetops query ask` and DEGRADATIONS / DRIVERS: chat-eu (eu-west), whose TTFT
//     degrades while concurrent requests (running) climb and prompt length stays flat, and docs-us (us-west), whose
//     TTFT degrades when long documents arrive (islMean) while concurrency stays flat; and requests in chat-eu with
//     their own TTFT, for exact request percentiles
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const T0 = Date.parse('2026-12-01T00:00:00Z') / 1000;
const H = 3600;

export function fleet() {
  const out = {};
  const add = (k, r) => (out[k] = out[k] || []).push(r);
  const gpus = (pfx, n, mig) => Array.from({ length: n }, (_, i) => Object.assign({ gpu: String(i), uuid: `GPU-${pfx}-${i}`, pci: `0000:${(0x1a + i).toString(16)}:00.0` },
    mig && i === 2 ? { mig: [{ uuid: `MIG-${pfx}-2-a`, profile: '1g.10gb' }] } : {}));
  add('inventory', { t: T0 - 60, node: 'sd-gpu-01', site: 'sd', region: 'us-west', vendor: 'nvidia', kind: 'gpu', sku: 'NVIDIA H100 80GB HBM3', devices: 4, deviceMemGB: 80, gpus: gpus('sd01', 4, true), versions: { driver: '580.95.05', cuda: '13.0' }, source: 'nvidia-smi' });
  add('inventory', { t: T0 - 60, node: 'neo-gpu-01', site: 'neo', region: 'eu-west', vendor: 'nvidia', kind: 'gpu', sku: 'NVIDIA H200', devices: 4, deviceMemGB: 141, gpus: gpus('neo01', 4), versions: { driver: '570.172.08', cuda: '12.8' }, source: 'dra' });
  add('inventory', { t: T0 - 60, node: 'sd-gpu-02', site: 'sd', region: 'us-west', vendor: 'nvidia', kind: 'gpu', sku: 'NVIDIA L40S', devices: 2, source: 'k8s-nodes' });

  const P = (pod, job, extra) => add('placement', Object.assign({ t: extra.start, job, pod, namespace: 'llm', source: 'k8s-pods' }, extra));
  P('chat-a', 'chat', { pool: 'chat-70b', class: 'inference', owner: 'team-chat', start: T0, end: T0 + H, node: 'sd-gpu-01', gpuCount: 2, devices: [{ node: 'sd-gpu-01', gpu: '0' }, { node: 'sd-gpu-01', gpu: '1' }] });
  P('chat-b', 'chat', { pool: 'chat-70b', class: 'inference', owner: 'team-chat', start: T0 + H, node: 'sd-gpu-01', gpuCount: 2, devices: [{ node: 'sd-gpu-01', gpu: '1' }, { node: 'sd-gpu-01', gpu: '3' }] });
  P('batch-x', 'batch-x', { class: 'batch', owner: 'team-data', start: T0 + H, end: T0 + 2 * H, node: 'sd-gpu-01', gpuCount: 1, devices: [{ node: 'sd-gpu-01', gpu: '0' }] });
  P('chat-neo', 'chat', { pool: 'chat-70b', class: 'inference', owner: 'team-chat', start: T0, node: 'neo-gpu-01', gpuCount: 1, devices: [{ uuid: 'GPU-neo01-0' }] });
  P('embed-mig', 'embed', { pool: 'embed', class: 'inference', owner: 'team-search', start: T0, node: 'sd-gpu-01', gpuCount: 0, devices: [{ uuid: 'MIG-sd01-2-a', parentUUID: 'GPU-sd01-2' }] });
  P('train-n', 'train-n', { class: 'batch', owner: 'team-ml', start: T0, node: 'sd-gpu-02', gpuCount: 2 });
  P('dup-a', 'dup', { class: 'batch', owner: 'team-x', start: T0, node: 'neo-gpu-01', gpuCount: 1, devices: [{ node: 'neo-gpu-01', gpu: '2' }] });
  P('dup-b', 'dup', { class: 'batch', owner: 'team-y', start: T0, node: 'neo-gpu-01', gpuCount: 1, devices: [{ node: 'neo-gpu-01', gpu: '2' }] });

  const L = (dt, r) => add('log', Object.assign({ t: T0 + dt, source: 'kernel' }, r));
  L(1800, { node: 'sd-gpu-01', pci: '0000:1a:00.0', code: 'XID 79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid (PCI:0000:1a:00): 79, GPU has fallen off the bus' });
  L(H, { node: 'sd-gpu-01', gpu: '0', code: 'XID 79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid 79 at the reschedule boundary' });
  L(5400, { node: 'sd-gpu-01', gpuUuid: 'GPU-sd01-0', code: 'XID 48', class: 'ecc', severity: 'hard', msg: 'NVRM: Xid 48, DBE', source: 'nvsentinel' });
  L(1800, { node: 'neo-gpu-01', gpu: '0', code: 'XID 13', class: 'app', severity: 'soft', msg: 'NVRM: Xid 13, graphics engine exception' });
  L(2000, { node: 'sd-gpu-02', gpu: '1', code: 'XID 31', class: 'app', severity: 'soft', msg: 'NVRM: Xid 31, MMU fault' });
  L(2500, { node: 'neo-gpu-01', gpu: '2', code: 'XID 94', class: 'ecc', severity: 'soft', msg: 'NVRM: Xid 94, contained ECC error' });
  L(3000, { node: 'sd-gpu-01', gpuUuid: 'MIG-sd01-2-a', code: 'XID 63', class: 'ecc', severity: 'soft', msg: 'NVRM: Xid 63, row remap' });
  L(3300, { node: 'lost-node', gpu: '0', code: 'XID 79', class: 'bus', severity: 'hard', msg: 'NVRM: Xid 79 on a node with no inventory' });

  for (let k = 0; k <= 12; k++) for (const node of ['sd-gpu-01', 'neo-gpu-01']) for (let g = 0; g < 4; g++) {
    const sd = node.startsWith('sd');
    const r = { t: T0 + k * 600, node, gpu: String(g), site: sd ? 'sd' : 'neo', vendor: 'nvidia', kind: 'gpu', sku: sd ? 'NVIDIA H100 80GB HBM3' : 'NVIDIA H200',
      sm: +((0.3 + 0.05 * g + 0.01 * k) % 1).toFixed(3), powerW: 300 + 20 * g + 5 * k, tempC: 55 + 3 * g + k + (sd ? 0 : 2), eccDbeTotal: sd && g === 0 ? Math.floor(k / 4) : 0, source: 'exporter' };
    if (!sd && g === 3) delete r.tempC;
    add('device', r);
  }
  for (let k = 1; k <= 24; k++) {
    const spike = k >= 10 && k <= 13;
    add('serving', { t: T0 + k * 300, pool: 'chat-70b', serviceType: 'chat', model: 'llama-3.3-70b', gpu: 'H100', site: 'sd', region: 'us-west', windowS: 300, rate: 10 + (k % 5), ttftP50: 0.2, ttftP99: spike ? +(2.5 + k / 10).toFixed(2) : +(0.6 + (k % 3) / 10).toFixed(2), tpotP99: 0.04, kvUsage: +Math.min(0.99, 0.5 + k / 50).toFixed(2), queued: spike ? 30 : 2, source: 'vllm' });
    add('serving', { t: T0 + k * 300, pool: 'embed', serviceType: 'embedding', model: 'bge-m3', gpu: 'H100', site: 'sd', region: 'us-west', windowS: 300, rate: 40, ttftP50: 0.02, ttftP99: 0.05, kvUsage: 0.2, source: 'vllm' });
  }
  // chat-eu: TTFT follows concurrency (running), and turns steep past ~50 requests in flight; prompt length is flat
  // docs-us: TTFT follows prompt length (islMean); long documents arrive in a burst; concurrency is flat
  for (let k = 1; k <= 36; k++) {
    const t = T0 + k * 300, busy = k >= 18 && k <= 22, docs = k >= 26 && k <= 30;
    const running = busy ? 58 + 3 * (k - 18) : 20 + ((k * 7) % 9), islEu = 1800 + ((k * 11) % 13) * 15;
    const ttftEu = +(0.3 + running * 0.006 + Math.max(0, running - 50) * 0.1 + ((k * 3) % 5) * 0.01).toFixed(3);
    add('serving', { t, pool: 'chat-eu', serviceType: 'chat', model: 'llama-3.3-70b', gpu: 'H200', site: 'neo', region: 'eu-west', windowS: 300, rate: +(8 + running / 5).toFixed(1),
      islMean: islEu, oslMean: 350, ttftP50: +(ttftEu * 0.4).toFixed(3), ttftP99: ttftEu, tpotP99: 0.035, kvUsage: +(0.4 + running / 200).toFixed(2), running, queued: running > 50 ? 12 : 1, source: 'vllm' });
    const isl = docs ? 22000 + 2000 * (k - 26) : 3000 + ((k * 5) % 7) * 120, runUs = 12 + ((k * 13) % 5);
    const ttftUs = +(0.35 + isl / 12000 + ((k * 2) % 3) * 0.02).toFixed(3);
    add('serving', { t, pool: 'docs-us', serviceType: 'report-generation', model: 'qwen3-32b', gpu: 'L40S', site: 'sd', region: 'us-west', windowS: 300, rate: 4,
      islMean: isl, oslMean: 600, ttftP50: +(ttftUs * 0.5).toFixed(3), ttftP99: ttftUs, tpotP99: 0.05, kvUsage: +(0.3 + isl / 100000).toFixed(2), running: runUs, queued: 1, source: 'vllm' });
  }
  for (let k = 1; k <= 4; k++) for (const pr of ['0', '10']) {
    const lo = pr === '10';   // the higher band is shed while the lower one is served: a priority inversion
    add('flow', { t: T0 + k * 1800, pool: 'chat-70b', priority: pr, windowS: 1800, arrivals: 1000, dispatched: lo ? 900 - 50 * k : 1000, shed: lo ? 100 + 50 * k : 0, capacityRejected: lo ? 100 + 50 * k : 0, ttlEvicted: 0, noEndpoints: 0, cancelled: 3,
      waitP99: lo ? 1.5 : 0.05, saturation: +(0.7 + k / 20).toFixed(2),
      tenants: lo ? { beta: { arrivals: 600, dispatched: 450, shed: 150 }, gamma: { arrivals: 400, dispatched: 400 - 50 * k, shed: 50 * k } } : { acme: { arrivals: 1000, dispatched: 1000, shed: 0 } }, source: 'epp' });
  }
  for (let k = 0; k <= 4; k++) {
    add('memtier', { t: T0 + k * 1800, server: 'mooncake', tier: 'dram', pool: 'chat-70b', capacityBytes: 512 * 2 ** 30, usedBytes: Math.round((0.6 + k * 0.09) * 512 * 2 ** 30), lookups: 1000 * k, hitTokens: 400000 * k, requestedTokens: 1000000 * k, evictions: 10 * k * k, source: 'mooncake' });
    add('memtier', { t: T0 + k * 1800, server: 'mooncake', tier: 'ssd', pool: 'chat-70b', capacityBytes: 4 * 2 ** 40, usedBytes: Math.round((0.2 + k * 0.02) * 4 * 2 ** 40), source: 'mooncake' });
  }
  for (let k = 1; k <= 4; k++) for (const [model, spend] of [['llama-3.3-70b', 0], ['gpt-5', 40 + k], ['claude-sonnet', 25 + 2 * k]]) {
    add('gateway', { t: T0 + k * 1800, gateway: 'litellm', model, windowS: 1800, rate: 5 + k, failRate: model === 'gpt-5' ? 0.02 : 0.001, spend, ttftP99: 1.2, source: 'litellm' });
  }
  add('job', { t: T0 + 2 * H, job: 'batch-x', status: 'ok', cause: 'unknown', start: T0 + H, end: T0 + 2 * H, gpus: 1, source: 'sacct' });
  add('job', { t: T0 + 2100, job: 'train-n', status: 'failed', cause: 'device', start: T0, end: T0 + 2100, gpus: 2, source: 'sacct' });
  add('job', { t: T0 + 4000, job: 'etl-7', status: 'failed', cause: 'app', start: T0 + 1000, end: T0 + 4000, gpus: 1, source: 'sacct' });
  add('job', { t: T0 + 5000, job: 'etl-8', status: 'failed', cause: 'app', start: T0 + 2000, end: T0 + 5000, gpus: 1, source: 'sacct' });
  add('job', { t: T0 + 6000, job: 'eval-1', status: 'timeout', cause: 'infra', start: T0 + 3000, end: T0 + 6000, gpus: 4, source: 'sacct' });
  for (const [dt, m] of [[0, 0], [2 * H, 1]]) for (let p = 1; p <= 3; p++) {
    add('port', { t: T0 + dt, switch: 'leaf-1', port: String(p), symbolErrors: p === 2 ? 5 + 900 * m : 1, linkDowned: p === 2 ? 2 * m : 0, rcvErrors: p === 3 ? 10 + 40 * m : 0, source: 'perfquery' });
  }
  const RQ = [[100, 0.3, 0.05, 0.2], [200, 0.4, 0.1, 0.25], [3100, 2.9, 2.4, 0.4], [3200, 3.4, 2.8, 0.5], [3300, 0.5, 0.1, 0.3], [6000, 0.6, 0.05, 0.5]];
  RQ.forEach(([dt, ttft, q, pf], i) => add('request', { t: T0 + dt, traceId: `tr-${i}`, pool: 'chat-70b', replica: i % 2 ? 'chat-b' : 'chat-a', node: 'sd-gpu-01', isl: 2000 + 100 * i, osl: 300, cached: 500,
    ttft, e2e: +(ttft + 10).toFixed(2), stages: { router: 0.01, queue: q, prefill: pf, decode: 9.5 }, source: 'otlp' }));
  // requests in chat-eu (eu-west): ten at ordinary load, two during the concurrency spike (T0+1h25m … T0+1h50m)
  const EU = [[600, 0.38], [1500, 0.42], [2400, 0.45], [3300, 0.4], [4200, 0.5], [5400, 1.9], [6300, 2.3], [7200, 0.47], [8100, 0.41], [9000, 0.44], [9900, 0.39], [10500, 0.43]];
  EU.forEach(([dt, ttft], i) => add('request', { t: T0 + dt, traceId: `tr-eu-${i}`, pool: 'chat-eu', replica: 'chat-neo', node: 'neo-gpu-01', isl: 1800 + 20 * i, osl: 350, cached: 400,
    ttft, e2e: +(ttft + 12).toFixed(2), stages: { router: 0.01, queue: ttft > 1 ? +(ttft - 0.35).toFixed(2) : 0.04, prefill: 0.25, decode: 11.5 }, source: 'otlp' }));
  add('finding', { t: T0 + H, command: 'fleetops qos', severity: 'high', entity: { type: 'pool', id: 'chat-70b' }, title: 'priority 10 shed while priority 0 is served', action: "raise priority 10's band capacity", evidence: [{ rule: 'priority-inversion', count: 300 }], source: 'findings' });
  add('finding', { t: T0 + 5400, command: 'fleetops impact', severity: 'critical', entity: { type: 'gpu', id: 'sd-gpu-01/0' }, title: 'hard faults on sd-gpu-01/0 (XID 79, XID 48)', action: "checkpoint and requeue batch-x off sd-gpu-01/0, then drain it through gpu-health's approvals", evidence: [{ code: 'XID 48' }], source: 'findings' });
  add('finding', { t: T0 + 6000, command: 'aiinfra inference drift', severity: 'note', entity: { type: 'model', id: 'llama-3.3-70b' }, title: 'max_model_len differs across sites', action: 'align max_model_len across sites', evidence: [], source: 'findings' });
  return out;
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const recs = fleet();
  const body = Object.entries(recs).map(([k, v]) => `${JSON.stringify(k)}: [\n${v.map(r => '  ' + JSON.stringify(r)).join(',\n')}\n]`).join(',\n');
  fs.writeFileSync(path.join(path.dirname(self), 'fleet.json'), `{"about": "Synthetic two-site fleet for fleetops query (generated by generate.mjs; deterministic). Times start 2026-12-01T00:00:00Z.",\n"records": {\n${body}\n}}\n`);
  console.log(Object.fromEntries(Object.entries(recs).map(([k, v]) => [k, v.length])));
}
