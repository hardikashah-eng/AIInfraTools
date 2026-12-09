// fleetops evidence: one performance evidence graph for one agent request, from the agent's spans down to the
// hardware. The data layer already holds each layer; this joins them for one trace and one moment:
//
//   agent request (trace)        span records: the root, tool calls, LLM calls (gen_ai.* attributes), stages
//   LLM call → replica and pool  the span's k8s.pod.name / replica / server.address, gen_ai.request.model
//   replica → node and GPUs      placements (pod, DRA devices by UUID), inventory (UUIDs), the span's host
//   pool → load                  serving records in the call's window (queue, KV usage, TTFT p99)
//   GPU → kernels                kernel records (TraceLens profiles) of the pool's job or the node, near the call
//   node and GPU → hardware      device samples (utilization, clocks, throttling, faults), hard and soft log lines,
//                                gpu-health state changes, NIC port errors
//   node and pool → changes      change records in the 24 hours before
//
// The result is a graph (nodes and edges, each edge with the records behind it), the critical path through the
// spans with self times, and findings ranked by the time they explain.
import { identityIndex } from './identity.mjs';

const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const median = xs => { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : undefined; };
const num = v => (v == null || v === '' ? undefined : Number.isFinite(+v) ? +v : undefined);

export function classify(s) {
  const a = s.attrs || {}, op = a['gen_ai.operation.name'];
  if (op === 'invoke_agent' || op === 'create_agent') return 'agent';
  if (op === 'execute_tool' || /^tool[.:\s]|tool_call|execute_tool/i.test(s.name)) return 'tool';
  if (/^(router|route|gateway|proxy|queue|scheduler|prefill|decode|generate)$/i.test(s.name)) return 'stage';
  if (op === 'chat' || op === 'text_completion' || op === 'generate_content' || a['gen_ai.request.model'] || /\b(chat|completion|llm)\b/i.test(s.name)) return 'llm';
  return 'other';
}

// The spans of one trace as a tree, with self time (duration not covered by children, overlap merged)
function tree(spans) {
  const by = new Map(spans.map(s => [s.spanId, { ...s, kind: classify(s), children: [] }]));
  let root = null;
  for (const s of by.values()) { const p = s.parentSpanId && by.get(s.parentSpanId); if (p) p.children.push(s); else if (!root || s.t < root.t) root = s; }
  for (const s of by.values()) {
    s.end = s.t + (s.durS || 0);
    const iv = s.children.map(c => [Math.max(c.t, s.t), Math.min(c.t + (c.durS || 0), s.end)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let covered = 0, cur = null;
    for (const [a, b] of iv) { if (!cur || a > cur[1]) { if (cur) covered += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b); }
    if (cur) covered += cur[1] - cur[0];
    s.selfS = Math.max(0, (s.durS || 0) - covered);
    s.children.sort((x, y) => x.t - y.t);
  }
  return { root, by };
}

// The chain that ends last at every level: what the request waited on
function criticalPath(root) {
  const path = [];
  for (let s = root; s; s = s.children.reduce((best, c) => (!best || c.end > best.end ? c : best), null)) path.push(s);
  return path;
}

// Where an LLM call ran: its replica, node and GPUs
function placeCall(store, idx, s, at) {
  const a = s.attrs || {}, replica = a['k8s.pod.name'] || a.replica || a['server.address'] || undefined;
  const out = { replica, pool: a['gen_ai.request.model'] || a.pool || undefined, node: s.node, gpus: [] };
  const pls = safe(store, 'placement', { to: at }).filter(p => (p.start ?? p.t) <= at && (p.end == null || p.end > at) && replica && (p.pod === replica || p.job === replica));
  const pl = pls.sort((x, y) => y.t - x.t)[0];
  if (pl) {
    out.pod = pl.pod || pl.job; out.job = String(pl.job).split('#')[0]; out.node = out.node || pl.node;
    if (pl.pool && !out.pool) out.pool = pl.pool;
    for (const d of pl.devices || []) {
      const u = d.uuid && idx.byUuid.get(d.uuid), node = d.node || (u && u.node), gpu = d.gpu ?? (u && u.gpu);
      if (node && gpu != null) { out.gpus.push(`${node}/${gpu}`); out.node = out.node || node; }
    }
  }
  if (!out.gpus.length && out.node) { const g = idx.gpusOf.get(out.node); if (g && pl && pl.gpuCount === g.length) out.gpus = g.slice(); }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export function evidenceGraph(store, traceId, { padS = 60, changesS = 24 * 3600, profileS = 3600 } = {}) {
  const spans = safe(store, 'span', { where: s => s.traceId === traceId });
  if (!spans.length) throw new Error(`no spans for trace ${traceId} (fleetops data import otlp-traces, or stream to fleetops serve)`);
  const { root, by } = tree(spans), idx = identityIndex(store, { at: root.end });
  const nodes = new Map(), edges = [];
  const node = (id, type, label, props = {}) => { if (!nodes.has(id)) nodes.set(id, { id, type, label, ...props }); return id; };
  const edge = (from, to, rel, refs) => edges.push({ from, to, rel, ...(refs ? { refs } : {}) });
  node(`trace:${traceId}`, 'request', root.name, { t: root.t, durS: root.durS, service: root.service });
  for (const s of by.values()) {
    node(`span:${s.spanId}`, s.kind === 'other' ? 'span' : s.kind, s.name, { t: s.t, durS: s.durS, selfS: +s.selfS.toFixed(6), ...(s.status === 2 || s.status === 'STATUS_CODE_ERROR' ? { error: true } : {}) });
    edge(s.parentSpanId && by.has(s.parentSpanId) ? `span:${s.parentSpanId}` : `trace:${traceId}`, `span:${s.spanId}`, 'calls');
  }
  const calls = [], findings = [];
  for (const s of [...by.values()].filter(x => x.kind === 'llm')) {
    const from = s.t - padS, to = s.end + padS, where = placeCall(store, idx, s, s.t), a = s.attrs || {};
    const call = { span: s.spanId, name: s.name, t: s.t, durS: s.durS, ...where, queueS: num(a['gen_ai.latency.time_in_queue']), prefillS: num(a['gen_ai.latency.time_in_model_prefill']), decodeS: num(a['gen_ai.latency.time_in_model_decode']), ttftS: num(a['gen_ai.latency.time_to_first_token']) };
    for (const c of s.children.filter(c => c.kind === 'stage')) { const k = /queue|schedul/i.test(c.name) ? 'queueS' : /prefill/i.test(c.name) ? 'prefillS' : /decode|generat/i.test(c.name) ? 'decodeS' : null; if (k && call[k] == null) call[k] = c.durS; }
    const sid = `span:${s.spanId}`;
    if (call.pool) { node(`pool:${call.pool}`, 'pool', call.pool); edge(sid, `pool:${call.pool}`, 'served by pool'); }
    if (call.replica) { node(`pod:${call.replica}`, 'replica', call.replica); edge(sid, `pod:${call.replica}`, 'ran on replica'); if (call.pool) edge(`pool:${call.pool}`, `pod:${call.replica}`, 'has replica'); }
    if (call.node) { node(`node:${call.node}`, 'node', call.node); edge(call.replica ? `pod:${call.replica}` : sid, `node:${call.node}`, 'scheduled on', call.pod ? [{ kind: 'placement', pod: call.pod }] : undefined); }
    for (const g of call.gpus || []) { node(`gpu:${g}`, 'gpu', g); edge(call.replica ? `pod:${call.replica}` : `node:${call.node}`, `gpu:${g}`, 'uses'); }
    // the pool's load in the call's window
    const sv = call.pool ? safe(store, 'serving', { from, to, where: r => r.pool === call.pool }) : [];
    if (sv.length) {
      const last = sv.sort((x, y) => x.t - y.t).at(-1);
      call.load = { queued: last.queued, kvUsage: last.kvUsage, ttftP99: last.ttftP99, running: last.running };
      node(`load:${call.pool}@${last.t}`, 'load', `${call.pool} load`, { t: last.t, ...call.load });
      edge(`pool:${call.pool}`, `load:${call.pool}@${last.t}`, 'under load', [{ kind: 'serving', pool: call.pool, t: last.t }]);
    }
    // hardware in the window: device samples, logs, health, NIC ports
    const gpus = new Set(call.gpus || []), onNode = r => call.node && r.node === call.node;
    const dev = safe(store, 'device', { from, to, where: d => onNode(d) && (!gpus.size || gpus.has(`${d.node}/${d.gpu}`)) });
    const peers = call.node ? safe(store, 'device', { from, to, where: d => d.node !== call.node }) : [];
    if (dev.length) {
      call.hw = { util: median(dev.map(d => d.tensor ?? d.sm)), clockMHz: median(dev.map(d => d.clockMHz)), fleetClockMHz: median(peers.map(d => d.clockMHz)), throttled: dev.some(d => d.throttle || d.powerBrake), faults: [...new Set(dev.flatMap(d => d.faults || []))].sort() };
      for (const k of Object.keys(call.hw)) if (call.hw[k] === undefined) delete call.hw[k];
    }
    const events = [
      ...safe(store, 'log', { from, to, where: l => onNode(l) && (l.severity === 'hard' || l.severity === 'soft') }).map(l => ({ t: l.t, what: 'log', code: l.code, severity: l.severity, gpu: l.gpu })),
      ...safe(store, 'health', { from, to, where: h => onNode(h) }).map(h => ({ t: h.t, what: 'health', code: `${h.from || '?'}→${h.to}`, severity: ['quarantined', 'remediate', 'rma'].includes(h.to) ? 'hard' : 'soft', gpu: h.gpu })),
      ...(call.hw?.faults || []).map(f => ({ t: s.t, what: 'device', code: f, severity: 'hard' })),
    ];
    const ports = safe(store, 'port', { from, to, where: r => r.nic && r.switch === call.node });
    const portKeys = [...new Set(ports.map(r => r.port))];
    for (const p of portKeys) {
      const rs = ports.filter(r => r.port === p).sort((x, y) => x.t - y.t);
      const grew = ['symbolErrors', 'linkDowned', 'rcvErrors', 'xmitDiscards', 'rdmaErrors'].filter(k => rs.length > 1 && (rs.at(-1)[k] ?? 0) > (rs[0][k] ?? 0));
      if (grew.length) events.push({ t: rs.at(-1).t, what: 'port', code: `${call.node} ${p}: ${grew.join(', ')}`, severity: grew.includes('linkDowned') ? 'hard' : 'soft' });
    }
    call.events = events.sort((x, y) => x.t - y.t);
    for (const e of call.events) { const id = `event:${call.node}:${e.what}:${e.code}:${e.t}`; node(id, 'hardware-event', `${e.what} ${e.code}`, e); edge(e.gpu != null && gpus.has(`${call.node}/${e.gpu}`) ? `gpu:${call.node}/${e.gpu}` : `node:${call.node}`, id, 'had'); }
    // kernel profiles of this job or node, near the call (TraceLens records, when the store has them)
    const profiles = [...new Set(safe(store, 'kernel', { from: s.t - profileS, to: s.end + profileS, where: k => (call.job && k.job === call.job) || (call.pool && k.job === call.pool) || onNode(k) }).map(k => k.profile))];
    for (const p of profiles) { node(`profile:${p}`, 'kernel-profile', p); edge(call.node ? `node:${call.node}` : sid, `profile:${p}`, 'profiled'); }
    call.profiles = profiles;
    // what changed on the node or pool in the day before
    const changes = safe(store, 'change', { from: s.t - changesS, to: s.t, where: c => [call.node, call.pool, call.replica, call.job].filter(Boolean).includes(c.target) });
    call.changes = changes.map(c => ({ t: c.t, kind: c.kind, target: c.target, summary: c.summary }));
    for (const c of changes) { const id = `change:${c.kind}:${c.target}:${c.t}`; node(id, 'change', `${c.kind} ${c.target}`, { t: c.t, summary: c.summary }); edge(id, `${c.target === call.node ? 'node' : c.target === call.pool ? 'pool' : 'pod'}:${c.target}`, 'changed'); }
    for (const k of Object.keys(call)) if (call[k] === undefined) delete call[k];
    calls.push(call);
    findings.push(...judge(call));
  }
  const path = criticalPath(root).map(s => ({ span: s.spanId, name: s.name, kind: s.kind, durS: s.durS, selfS: +s.selfS.toFixed(6) }));
  const byKind = {};
  for (const s of by.values()) byKind[s.kind] = +((byKind[s.kind] || 0) + s.selfS).toFixed(6);
  findings.sort((x, y) => (y.s || 0) - (x.s || 0));
  return { traceId, t: root.t, durS: root.durS, name: root.name, path, selfByKind: byKind, calls, findings, graph: { nodes: [...nodes.values()], edges } };
}

// Findings for one LLM call: the time each explains, and what it rests on
function judge(c) {
  const out = [], where = c.replica ? `${c.replica}${c.node ? ` on ${c.node}` : ''}` : c.node || 'an unknown replica';
  if (c.queueS != null && c.durS && c.queueS > 0.25 * c.durS) out.push({ s: c.queueS, kind: 'queueing', what: `${c.name} waited ${c.queueS.toFixed(2)} s in the queue of ${where}${c.load?.kvUsage != null ? ` (pool ${c.pool} at ${Math.round(c.load.kvUsage * 100)}% KV cache)` : ''}`, do: `pool ${c.pool || '?'} was saturated: more replicas or shed lower-priority traffic (fleetops qos)` });
  if (c.hw?.throttled || (c.hw?.clockMHz && c.hw?.fleetClockMHz && c.hw.clockMHz < 0.85 * c.hw.fleetClockMHz)) out.push({ s: (c.prefillS || 0) + (c.decodeS || 0), kind: 'gpu', what: `the GPUs of ${where} ran${c.hw.clockMHz ? ` at ${Math.round(c.hw.clockMHz)} MHz${c.hw.fleetClockMHz ? ` against ${Math.round(c.hw.fleetClockMHz)} elsewhere` : ''}` : ''}${c.hw.throttled ? ', throttled' : ''} during the call`, do: `gpu-health analyze ${c.node}; fleetops impact ${c.node}` });
  const hard = (c.events || []).filter(e => e.severity === 'hard'), soft = (c.events || []).filter(e => e.severity === 'soft');
  if (hard.length) out.push({ s: c.durS, kind: 'hardware', what: `${hard.length} hard event(s) on ${c.node} during the call: ${hard.map(e => e.code).slice(0, 3).join(', ')}`, do: `fleetops impact ${c.node}` });
  else if (soft.length) out.push({ s: 0, kind: 'hardware', what: `${soft.length} soft event(s) on ${c.node} during the call: ${soft.map(e => e.code).slice(0, 3).join(', ')}`, do: `watch ${c.node}` });
  if ((c.changes || []).length) out.push({ s: 0, kind: 'change', what: `${c.changes.length} change(s) to ${[...new Set(c.changes.map(x => x.target))].join(', ')} in the day before: ${c.changes.map(x => `${x.kind}${x.summary ? ` (${x.summary})` : ''}`).slice(0, 3).join('; ')}`, do: 'compare with calls before the change (fleetops shadow, or kernels --vs)' });
  if ((c.profiles || []).length) out.push({ s: 0, kind: 'kernels', what: `kernel profile(s) near the call: ${c.profiles.join(', ')}`, do: `fleetops kernels ${c.profiles[0]}` });
  return out.map(f => ({ call: c.span, ...f }));
}

// The slowest agent request (root span) in a window, optionally of one service
export function slowestTrace(store, { from, to, service } = {}) {
  const spans = safe(store, 'span', { from, to }), ids = new Set(spans.map(s => s.spanId));
  const roots = spans.filter(s => (!s.parentSpanId || !ids.has(s.parentSpanId)) && Number.isFinite(s.durS) && (!service || s.service === service));
  return roots.sort((a, b) => b.durS - a.durS)[0]?.traceId;
}
