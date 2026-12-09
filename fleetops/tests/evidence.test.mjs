// fleetops evidence: one agent request joined down to the hardware. A support agent's trace: a tool call, then an LLM
// call served by chat-0 on gpu-12 (GPUs 0-3, placed by UUID through DRA) while the pool was saturated, its GPUs
// throttled, a GPU fault and NIC errors on the node, and a deploy of the pool three hours before; then a short call to
// a replica no placement knows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import { KINDS } from '../src/schema.mjs';
import { evidenceGraph, slowestTrace, classify } from '../src/evidence.mjs';
import { toDot } from '../tools/cmd/evidence.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, H = 3600, TR = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const U = i => `GPU-0000000${i}-1111-4000-8000-00000000000${i}`;
const span = (spanId, parent, name, t, durS, attrs = {}, extra = {}) => ({ t: T + t, traceId: TR, spanId, ...(parent ? { parentSpanId: parent } : {}), name, durS, attrs, source: 'otlp', ...extra });

function seed(s = new MemStore()) {
  s.append('span', [
    span('root', null, 'invoke_agent support-bot', 0, 6, { 'gen_ai.operation.name': 'invoke_agent' }, { service: 'support-bot' }),
    span('tool', 'root', 'execute_tool search_kb', 0.1, 0.8, { 'gen_ai.operation.name': 'execute_tool' }),
    span('llm1', 'root', 'chat llama-70b', 1.0, 4.5, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'chat', 'k8s.pod.name': 'chat-0', 'gen_ai.latency.time_in_queue': 2.5, 'gen_ai.latency.time_in_model_prefill': 0.4 }, { node: 'gpu-12' }),
    span('dec', 'llm1', 'decode', 3.9, 1.5),
    span('llm2', 'root', 'chat small', 5.6, 0.3, { 'gen_ai.request.model': 'embed', 'server.address': 'embed-1' }),
    { t: T + 100, traceId: 'other', spanId: 'o1', name: 'invoke_agent other', durS: 1, attrs: {}, service: 'other-bot' },
  ]);
  s.append('inventory', ['gpu-12', 'gpu-13'].map(node => ({ t: T - 10 * H, node, devices: 8, gpus: Array.from({ length: 8 }, (_, i) => ({ gpu: String(i), ...(node === 'gpu-12' ? { uuid: U(i) } : {}) })) })));
  s.append('placement', [{ t: T - 5 * H, job: 'chat', pod: 'chat-0', start: T - 5 * H, devices: [0, 1, 2, 3].map(i => ({ uuid: U(i) })), source: 'dra' }]);
  s.append('serving', [{ t: T + 2, pool: 'chat', windowS: 60, rate: 30, queued: 40, kvUsage: 0.97, ttftP99: 3.1 }]);
  s.append('device', [
    ...[0, 1, 2, 3].map(g => ({ t: T + 3, node: 'gpu-12', gpu: String(g), tensor: 0.92, clockMHz: 1400, throttle: true, faults: g === 2 ? ['xid79'] : [] })),
    { t: T + 3, node: 'gpu-12', gpu: '6', tensor: 0.1, clockMHz: 1980 },
    ...[0, 1].map(g => ({ t: T + 3, node: 'gpu-13', gpu: String(g), tensor: 0.8, clockMHz: 1980 })),
  ]);
  s.append('log', [{ t: T + 4, node: 'gpu-12', gpu: 2, code: 'xid79', class: 'bus', severity: 'hard', source: 'kernel' }, { t: T + 4, node: 'gpu-13', code: 'xid13', class: 'app', severity: 'soft' }]);
  s.append('port', [{ t: T - 30, switch: 'gpu-12', port: 'mlx5_0/1', nic: true, symbolErrors: 10 }, { t: T + 5, switch: 'gpu-12', port: 'mlx5_0/1', nic: true, symbolErrors: 900 }]);
  s.append('change', [{ t: T - 3 * H, kind: 'deploy', target: 'chat', summary: 'vLLM 0.31 rollout' }, { t: T - 30 * H, kind: 'deploy', target: 'chat', summary: 'too old' }]);
  if (KINDS.kernel) s.append('kernel', [{ t: T - 600, profile: 'chat-prof', level: 'timeline', name: 'total_time', job: 'chat', timeMs: 80 }]);
  return s;
}

test('span classes: agent, tool, llm, stage and other', () => {
  assert.deepEqual([
    { name: 'x', attrs: { 'gen_ai.operation.name': 'invoke_agent' } }, { name: 'tool: lookup' }, { name: 'decode' }, { name: 'call', attrs: { 'gen_ai.request.model': 'm' } }, { name: 'POST /v1/chat/completions' }, { name: 'db query' },
  ].map(classify), ['agent', 'tool', 'stage', 'llm', 'llm', 'other']);
});

test('the graph: spans with self times and the critical path; the LLM call joined to pool, replica, node, GPUs, load, hardware and changes', () => {
  const r = evidenceGraph(seed(), TR);
  assert.equal(r.durS, 6);
  assert.deepEqual(r.path.map(p => p.name), ['invoke_agent support-bot', 'chat small']);
  assert.deepEqual(r.selfByKind, { agent: 0.4, tool: 0.8, llm: 3.3, stage: 1.5 });
  const c = r.calls.find(x => x.span === 'llm1');
  assert.deepEqual([c.pool, c.replica, c.pod, c.job, c.node, c.gpus], ['chat', 'chat-0', 'chat-0', 'chat', 'gpu-12', ['gpu-12/0', 'gpu-12/1', 'gpu-12/2', 'gpu-12/3']]);
  assert.deepEqual([c.queueS, c.prefillS, c.decodeS], [2.5, 0.4, 1.5], 'latency attributes, and the decode stage from its child span');
  assert.deepEqual(c.load, { queued: 40, kvUsage: 0.97, ttftP99: 3.1, running: undefined });
  assert.deepEqual(c.hw, { util: 0.92, clockMHz: 1400, fleetClockMHz: 1980, throttled: true, faults: ['xid79'] }, 'only the call\'s GPUs; peers are other nodes');
  assert.deepEqual(c.events.map(e => [e.what, e.code, e.severity]), [['device', 'xid79', 'hard'], ['log', 'xid79', 'hard'], ['port', 'gpu-12 mlx5_0/1: symbolErrors', 'soft']]);
  assert.deepEqual(c.changes.map(x => x.summary), ['vLLM 0.31 rollout'], 'only the day before');
  assert.deepEqual(c.profiles, KINDS.kernel ? ['chat-prof'] : []);
  const small = r.calls.find(x => x.span === 'llm2');
  assert.deepEqual([small.pool, small.replica, small.node, small.gpus], ['embed', 'embed-1', undefined, []]);
  const types = r.graph.nodes.reduce((m, n) => ({ ...m, [n.type]: (m[n.type] || 0) + 1 }), {});
  assert.deepEqual({ ...types, 'kernel-profile': undefined }, { request: 1, agent: 1, tool: 1, llm: 2, stage: 1, pool: 2, replica: 2, node: 1, gpu: 4, load: 1, 'hardware-event': 3, change: 1, 'kernel-profile': undefined });
  const rel = (from, to) => r.graph.edges.find(e => e.from === from && e.to === to)?.rel;
  assert.equal(rel('span:llm1', 'pod:chat-0'), 'ran on replica');
  assert.equal(rel('pod:chat-0', 'node:gpu-12'), 'scheduled on');
  assert.equal(rel('pod:chat-0', 'gpu:gpu-12/2'), 'uses');
  assert.ok(r.graph.edges.some(e => e.from === 'gpu:gpu-12/2' && /xid79/.test(e.to) && e.rel === 'had'), 'a GPU event hangs off its GPU');
  assert.ok(r.graph.edges.some(e => /^change:deploy:chat/.test(e.from) && e.to === 'pool:chat'));
});

test('findings: queueing, the throttled GPUs, the hardware events and the change, largest first', () => {
  const r = evidenceGraph(seed(), TR);
  assert.deepEqual(r.findings.map(f => f.kind).slice(0, 4), ['hardware', 'queueing', 'gpu', 'change']);
  assert.match(r.findings[0].what, /2 hard event\(s\) on gpu-12 during the call: xid79, xid79/);
  assert.match(r.findings[1].what, /chat llama-70b waited 2\.50 s in the queue of chat-0 on gpu-12 \(pool chat at 97% KV cache\)/);
  assert.match(r.findings[2].what, /the GPUs of chat-0 on gpu-12 ran at 1400 MHz against 1980 elsewhere, throttled during the call/);
  assert.match(r.findings[3].what, /1 change\(s\) to chat in the day before: deploy \(vLLM 0\.31 rollout\)/);
  if (KINDS.kernel) assert.match(r.findings.find(f => f.kind === 'kernels').do, /fleetops kernels chat-prof/);
});

test('a quiet request: no findings; soft events only are a watch; errors and missing traces are clear', () => {
  const s = new MemStore();
  s.append('span', [span('r', null, 'invoke_agent quiet', 0, 1), span('c', 'r', 'chat', 0.1, 0.5, { 'gen_ai.request.model': 'p' }, { node: 'n1', status: 2 })]);
  s.append('log', [{ t: T + 0.2, node: 'n1', code: 'pcie_aer', class: 'pcie', severity: 'soft' }]);
  const r = evidenceGraph(s, TR);
  assert.deepEqual(r.findings.map(f => [f.kind, f.do]), [['hardware', 'watch n1']]);
  assert.equal(r.graph.nodes.find(n => n.id === 'span:c').error, true);
  assert.throws(() => evidenceGraph(s, 'nope'), /no spans for trace nope/);
  assert.equal(slowestTrace(seed(), {}), TR);
  assert.equal(slowestTrace(seed(), { service: 'other-bot' }), 'other');
  assert.equal(slowestTrace(new MemStore(), {}), undefined);
});

test('CLI: the text report, --slowest, --dot and --json', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-ev-')), 's'), st = await openStore(dir), m = seed();
  for (const k of Object.keys(m.data)) st.append(k, m.query(k, {}));
  const out = run(['evidence', '--slowest', '--store', dir]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`trace ${TR}: invoke_agent support-bot, 6\\.000 s`));
  assert.match(out.stdout, /LLM call chat llama-70b \(4\.500 s\): pool chat, replica chat-0, node gpu-12 GPUs gpu-12\/0 gpu-12\/1 gpu-12\/2 gpu-12\/3/);
  assert.match(out.stdout, /queue 2\.500 s, prefill 0\.400 s, decode 1\.500 s/);
  assert.match(out.stdout, /GPUs: util 92%, clock 1400 MHz \(fleet 1980\), throttled, faults xid79/);
  assert.match(out.stdout, /HARDWARE {2}2 hard event/);
  const dot = run(['evidence', TR, '--dot', '--store', dir]).stdout;
  assert.match(dot, /^digraph evidence \{/);
  assert.match(dot, /"pod:chat-0" -> "node:gpu-12" \[label="scheduled on"\]/);
  assert.match(dot, /shape=octagon, color=red/);
  assert.equal(JSON.parse(run(['evidence', TR, '--json', '--store', dir]).stdout).evidence.calls.length, 2);
  assert.notEqual(run(['evidence', '--store', dir]).status, 0);
  assert.match(run(['evidence', '--slowest', '--service', 'nobody', '--store', dir]).stderr, /no root spans/);
  assert.match(toDot({ nodes: [{ id: 'a"b', type: 'x', label: 'q"' }], edges: [] }), /"a\\"b" \[label="x: q\\""/);
});
