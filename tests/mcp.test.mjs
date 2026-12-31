// The MCP server over real stdio, as a client sees it: the handshake, the tool list, real calls whose
// structuredContent matches each tool's outputSchema, errors, and the refusal to act on infrastructure.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate } from '../scripts/schemas.mjs';
import { generate } from '../hybrid-tracing/src/synth.mjs';
import { inferenceTools, installed } from '../mcp/inference.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));

class Client {
  constructor(argv) {
    this.p = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
    this.buf = ''; this.waiting = new Map(); this.id = 0; this.unsolicited = [];
    this.p.stdout.on('data', d => {
      this.buf += d; let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (!line.trim()) continue;
        const m = JSON.parse(line), w = this.waiting.get(m.id);
        if (w) { this.waiting.delete(m.id); w(m); } else this.unsolicited.push(m);
      }
    });
  }
  send(method, params) { const id = ++this.id; this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return new Promise(r => this.waiting.set(id, r)); }
  notify(method, params) { this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
  raw(line) { this.p.stdin.write(line + '\n'); }
  close() { this.p.stdin.end(); this.p.kill(); }
}

let c, tools;
before(async () => { c = new Client([path.join(ROOT, 'bin', 'aiinfra.mjs'), 'mcp']); });
after(() => c && c.close());

test('handshake: negotiates the protocol, names the server, answers ping; notifications get no reply', async () => {
  const r = await c.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.equal(r.result.serverInfo.name, 'aiinfra-tools'); assert.ok(r.result.capabilities.tools);
  c.notify('notifications/initialized');
  assert.deepEqual((await c.send('ping')).result, {});
  const old = await c.send('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(old.result.protocolVersion, '2025-06-18', 'an unknown version gets the latest we speak');
  assert.equal(c.unsolicited.length, 0);
});

// 32 typed tools, run_command, and one inference_* tool per installed inference command
const N = 33 + inferenceTools().length;

test(`tools/list: ${N} tools, valid input and output schemas, nothing that acts on infrastructure`, async () => {
  tools = (await c.send('tools/list')).result.tools;
  assert.equal(tools.length, N); assert.equal(new Set(tools.map(t => t.name)).size, N);
  for (const t of tools) {
    assert.match(t.name, /^[a-z_]+$/); assert.ok(t.description.length > 30, t.name);
    assert.equal(t.inputSchema.type, 'object');
    for (const k of Object.keys(t.inputSchema.properties || {})) assert.doesNotMatch(k, /live|apply|approve|execute/i, `${t.name}.${k}`);
    if (t.outputSchema) assert.equal(t.outputSchema.type, 'object');
    assert.equal(t.annotations.destructiveHint, false, t.name);
  }
});

const call = async (name, args) => (await c.send('tools/call', { name, arguments: args })).result;
const checked = (name, r) => {
  assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text?.slice(0, 300)}`);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent, 'the text and structured results agree');
  const s = tools.find(t => t.name === name).outputSchema;
  if (s) assert.deepEqual(validate(s, r.structuredContent), [], `${name} matches its outputSchema`);
  return r.structuredContent;
};

test('calls: sizing, fit and capacity, a fleet simulation, a what-if', { timeout: 300000 }, async () => {
  assert.ok(checked('list_catalog', await call('list_catalog', {})));
  const plan = checked('size_inference', await call('size_inference', { model: 'llama33-70b', gpu: 'H100', inputs: { conc: 200, tpot: 40 } }));
  assert.ok(plan);
  const cmp = await call('size_inference', { model: 'llama33-70b', compare: ['H100', 'H200', 'B200'] });
  assert.ok(!cmp.isError && cmp.structuredContent);
  const mix = await call('size_inference', { model: 'llama33-70b', pdSearch: ['MI355X', 'Gaudi3'] });
  assert.ok(!mix.isError); assert.equal(mix.structuredContent.results.length, 4, 'two chips alone and two pairs');
  const pair = await call('size_inference', { model: 'llama33-70b', prefillGpu: 'Gaudi3', decodeGpu: 'MI355X' });
  assert.ok(pair.structuredContent.results.some(o => o.kind === 'mixed' && o.prefillGpu === 'Gaudi3' && o.decodeGpu === 'MI355X'));
  const fit = checked('what_fits', await call('what_fits', { gpu: 'H100', nodes: 2, rate: 5 }));
  assert.ok(JSON.stringify(fit).includes('llama33-70b'));
  checked('model_capacity', await call('model_capacity', { model: 'llama33-70b', gpu: 'H100', nodes: 2 }));
  const tpl = await call('fleetscope_templates', {}); assert.ok(!tpl.isError);
  checked('fleetscope_run', await call('fleetscope_run', { template: 'burst' }));
  checked('fleetscope_ask', await call('fleetscope_ask', { question: 'What if traffic doubles?', template: 'xpd' }));
});

test('calls on data: GPU health, the ledger, root cause, power, trace skew', { timeout: 300000 }, async () => {
  const cli = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), ...a], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
  cli('gpu-health', 'demo', '--out', path.join(dir, 'g'));
  checked('gpu_health_analyze', await call('gpu_health_analyze', { samples: path.join(dir, 'g/data/samples.jsonl'), jobs: path.join(dir, 'g/data/jobs.json'), state: path.join(dir, 'gs') }));
  cli('ledger', 'demo', '--out', path.join(dir, 'l'));
  const L = { usage: path.join(dir, 'l/usage.jsonl'), config: path.join(dir, 'l/ledger.json') };
  checked('ledger_report', await call('ledger_report', L)); checked('ledger_insights', await call('ledger_insights', L));
  const hw = await call('harness_waste', { paths: path.join(ROOT, 'harness-ledger/tests/fixtures') });
  assert.ok(!hw.isError, hw.content[0].text); assert.equal(hw.structuredContent.totals.calls, 6);
  const demo = JSON.parse(cli('fleetops', 'demo', '--store', path.join(dir, 'f'), '--json')).demo;
  const d = checked('rca_diagnose', await call('rca_diagnose', { store: path.join(dir, 'f'), symptom: demo.incident.symptom, from: String(demo.incident.from), to: String(demo.incident.to) }));
  assert.ok(JSON.stringify(d).length > 100);
  const pw = JSON.parse(cli('fleetops', 'power', 'demo', '--store', path.join(dir, 'p'), '--json')).demo;
  const P = { store: path.join(dir, 'p'), budgets: pw.budgets, from: String(pw.from), to: String(pw.to) };
  checked('power_report', await call('power_report', P));
  checked('power_plan', await call('power_plan', Object.assign({ out: path.join(dir, 'plan.json') }, P)));
  assert.ok(fs.existsSync(path.join(dir, 'plan.json')), 'the plan is written; nothing is applied');
  const g = generate({ requests: 60 }); fs.writeFileSync(path.join(dir, 'traces.json'), JSON.stringify(g.request));
  const sk = checked('fix_trace_skew', await call('fix_trace_skew', { traces: path.join(dir, 'traces.json') }));
  assert.ok(sk.after.startBeforeParent <= sk.before.startBeforeParent);
});

test('calls: the fleet query layer (schema, a saved query, a query as a tree and as text, explain)', { timeout: 300000 }, async () => {
  const cli = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), ...a], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
  const store = path.join(dir, 'q');
  cli('fleetops', 'query', 'demo', '--store', store, '--json');
  const sc = checked('fleet_schema', await call('fleet_schema', { store }));
  assert.ok(sc.schema.absent.includes('span') && sc.schema.datasets.find(d => d.name === 'log').coverage.records === 8);
  const sv = checked('fleet_saved_query', await call('fleet_saved_query', { store, name: 'gpu_blast_radius', params: { node: 'sd-gpu-01', gpu: 0 } }));
  assert.deepEqual(sv.query.rows.map(r => r['h.pod']), ['chat-a', 'chat-a', 'batch-x', 'batch-x']);
  const tree = { from: 'job', stages: [{ since: '1d' }, { summarize: { aggs: [{ name: 'n', fn: 'count' }], by: [{ name: 'status', expr: { field: 'status' } }] } }, { sort: [{ field: 'n', desc: true }] }] };
  const a = checked('fleet_query', await call('fleet_query', { store, query: tree })), b = checked('fleet_query', await call('fleet_query', { store, query: 'FROM job | SINCE 1d | SUMMARIZE n = count() BY status | SORT n DESC' }));
  assert.deepEqual(a.query.rows, b.query.rows);
  assert.deepEqual(a.query.rows[0], { status: 'failed', n: 3 });
  const x = checked('fleet_query', await call('fleet_query', { store, query: 'FROM log | FOLLOW holder AS h', explain: true }));
  assert.deepEqual(x.explain.stages, ['follow']);
  const bad = await call('fleet_query', { store, query: 'FROM log | WHERE __proto__ = 1' });
  assert.ok(bad.isError); assert.match(bad.content[0].text, /not allowed as a name/);
  const p = await call('fleet_saved_query', { store, name: 'gpu_blast_radius', params: { node: 'x', gpu: '0', live: '--live' } });
  assert.ok(p.isError, 'an unknown parameter is refused'); assert.match(p.content[0].text, /unknown parameter "live"/);
  // a plain-English question: the queries it became, their results and the sentences, as the CLI gives them
  const ak = checked('fleet_ask', await call('fleet_ask', { store, question: 'What is the TTFT in EU?' }));
  assert.match(ak.ask.answer[0], /^In eu-west, pool chat-eu, over the 24 h/);
  assert.deepEqual(ak.ask.runs.map(r => r.purpose), ['value', 'exact']);
  assert.equal(JSON.parse(cli('fleetops', 'query', 'ask', 'What is the TTFT in EU?', '--store', store, '--json')).ask.answer.join(' '), ak.ask.answer.join(' '));
  const why = checked('fleet_ask', await call('fleet_ask', { store, question: 'When did TTFT degrade, and was it concurrency or context length?' }));
  assert.deepEqual(why.ask.runs.map(r => r.purpose), ['episodes', 'drivers', 'series']);
  const odd = checked('fleet_ask', await call('fleet_ask', { store, question: '--live TTFT in EU' }));
  assert.ok(odd.ask.runs.length, 'a question that starts with dashes is a question, not a flag');
});

test('calls: Hybrid Path Doctor on evidence and on a LiteLLM export', { timeout: 300000 }, async () => {
  const EXH = p => path.join(ROOT, 'hybrid-tracing', 'examples', p);
  const dx = checked('hybrid_diagnose', await call('hybrid_diagnose', { input: EXH('path-evidence.json') }));
  assert.ok(dx.paths.length && dx.fallback && dx.fabric && dx.kv);
  const lite = { input: EXH('litellm-v2-trace.json'), sites: EXH('litellm-sites.json') };
  const doc = checked('hybrid_doctor', await call('hybrid_doctor', lite));
  assert.deepEqual(doc.paths[0].attempts.map(a => [a.site, a.outcome]), [['on-prem', 'failed'], ['neocloud', 'succeeded']]);
  assert.equal(doc.paths[0].diagnosis, 'unknown', 'no client or engine timing: no verdict');
  assert.doesNotMatch(JSON.stringify(doc), /internal|example/, 'site names only, no hostnames');
  checked('hybrid_diagnose', await call('hybrid_diagnose', Object.assign({ preset: 'litellm-v2' }, lite)));
  const bad = await call('hybrid_diagnose', { input: EXH('path-evidence.json'), sites: EXH('litellm-sites.json') });
  assert.ok(bad.isError, 'sites without the preset is refused');
  const lint = checked('hybrid_lint', await call('hybrid_lint', { input: EXH('lint-trace.json') }));
  assert.ok(lint.counts.error > 0 && lint.findings.some(f => f.rule === 'privacy/pii'));
  assert.doesNotMatch(JSON.stringify(lint), /jane\.doe|4111 1111|example0not0a0real/, 'flagged values are masked');
  const allowed = checked('hybrid_lint', await call('hybrid_lint', { input: EXH('lint-trace.json'), allowContent: true }));
  assert.ok(!allowed.findings.some(f => f.rule === 'privacy/content-captured'));
  const patch = path.join(dir, 'ttft-patch.yaml');
  const tt = checked('hybrid_ttft_timeout', await call('hybrid_ttft_timeout', { input: EXH('ttft-attempts.csv'), config: EXH('ttft-litellm.yaml'), sites: EXH('ttft-sites.json'), sweep: [2, 4], maxCut: 1, patchOut: patch }));
  assert.equal(tt.kind, 'aiinfra.hybrid.ttft-timeout');
  assert.equal(tt.deployments.find(d => d.deployment === 'onprem-vllm').recommended.timeoutS, 4);
  assert.ok(tt.findings.some(f => f.id === 'below-p99' && f.severity === 'error') && fs.existsSync(patch));
  const limits = path.join(dir, 'limits-patch.yaml');
  const tl = checked('hybrid_token_limits', await call('hybrid_token_limits', { input: EXH('token-limits-requests.csv'), config: EXH('token-limits-litellm.yaml'), patchOut: limits }));
  assert.equal(tl.kind, 'aiinfra.hybrid.token-limits');
  assert.ok(tl.findings.some(f => f.id === 'reservation-only' && f.deployment === 'onprem-vllm') && fs.existsSync(limits));
  const tlFlag = checked('hybrid_token_limits', await call('hybrid_token_limits', { input: EXH('token-limits-requests.csv'), itpm: 1000000, otpm: 1000000, maxReject: 1, headroom: 10, window: 60, reserveFraction: 0.25, maxOutput: 4096, minSamples: 5 }));
  assert.equal(tlFlag.counts.error, 0);
});

test('calls for the loop: a shadow verdict (store and Prometheus), a canary\'s status, agent economics', { timeout: 300000 }, async () => {
  const cli = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), ...a], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
  const store = path.join(dir, 'sh'); cli('fleetops', 'shadow', 'demo', '--store', store, '--json');
  const v = await call('shadow_verdict', { store, baseline: 'variant=baseline', candidate: 'variant=candidate' });
  assert.ok(!v.isError, v.content[0].text); assert.equal(v.structuredContent.shadow.decision, 'roll back');
  const sc = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'fleetops.shadow.compare.schema.json'), 'utf8'));
  assert.deepEqual(validate(sc, v.structuredContent), [], 'matches the compare schema');
  const unreachable = await call('shadow_verdict', { store, prom: 'http://127.0.0.1:1', baselineMatchers: 'llm_isvc_name="a"', candidateMatchers: 'llm_isvc_name="b"' });
  assert.ok(unreachable.isError, 'Prometheus mode reports an unreachable server as an error');
  // a canary started outside the server (`true` stands in for kubectl); the server only reads it
  cli('fleetops', 'shadow', 'canary', 'start', '--name', 'chat', '--group', 'chat', '--baseline', 'v1', '--candidate', 'v2', '--live', '--kubectl', 'true', '--store', store, '--json');
  const cs = checked('canary_status', await call('canary_status', { store, name: 'chat' }));
  assert.equal(cs.canary.status, 'running'); assert.equal(cs.canary.steps[0], 1);
  assert.ok(!tools.some(t => /canary_(advance|approve)/.test(t.name)), 'advancing or approving a canary is a person\'s, outside the server');
  const e = checked('agent_economics', await call('agent_economics', { paths: path.join(ROOT, 'harness-ledger/tests/fixtures'), days: 30, selfHostModel: 'qwen3-32b', gpu: 'H100', gpuRate: 2 }));
  assert.ok(e.fixes && e.selfHost && e.selfHost.gpus > 0);
  const sneaky = await call('canary_status', { store, name: '--live' }); assert.ok(sneaky.isError);
});

test('errors: unknown tool and method, a missing argument, bad JSON; and a smuggled --live is refused', async () => {
  const u = await c.send('tools/call', { name: 'drain_node', arguments: {} }); assert.equal(u.error.code, -32602);
  assert.equal((await c.send('resources/list')).error.code, -32601);
  const m = await call('size_inference', {}); assert.ok(m.isError); assert.match(m.content[0].text, /missing required argument: model/);
  const bad = new Promise(r => { const n = c.unsolicited.length; const t = setInterval(() => { if (c.unsolicited.length > n) { clearInterval(t); r(c.unsolicited.at(-1)); } }, 10); });
  c.raw('{not json'); assert.equal((await bad).error.code, -32700);
  const sneaky = await call('ledger_report', { usage: 'u.jsonl', config: 'c.json', by: '--live' });
  assert.ok(sneaky.isError); assert.match(sneaky.content[0].text, /never acts on infrastructure/);
  const sneaky2 = await call('rca_diagnose', { store: 's', symptom: 'latency', from: '1', to: '2', pool: '--apply' });
  assert.ok(sneaky2.isError);
});

test('run_command: the read-only commands without a typed tool, and nothing else', { timeout: 300000 }, async () => {
  const run = async (command, args) => call('run_command', { command, args });
  const f = await run('harness-ledger formats', []);
  assert.ok(!f.isError, f.content[0].text); assert.match(f.content[0].text, /mooncake|otel|claude/i);
  const g = await run('fleetops serving gpus', ['--json']);
  assert.ok(!g.isError && g.structuredContent, g.content[0].text);
  const lint = await run('harness-ledger lint', [path.join(ROOT, 'harness-ledger/tests/fixtures'), '--json']);
  assert.ok(lint.structuredContent, lint.content[0].text);
  const runT = tools.find(t => t.name === 'run_command');
  assert.ok(runT.inputSchema.properties.command.enum.includes('fleetops goodput'));
  for (const no of ['fleetops serving deploy', 'gpu-health actions approve', 'fleetops inject', 'fleetops shadow canary', 'mcp', 'rm -rf /']) {
    assert.ok(!runT.inputSchema.properties.command.enum.includes(no), no);
    const r = await run(no, []); assert.ok(r.isError); assert.match(r.content[0].text, /not a command run_command may start/);
  }
  for (const flag of ['--live', '--apply', '--record', '--slack=https://x', '--kubectl']) {
    const r = await run('fleetops admit check', ['n1', flag]); assert.ok(r.isError, flag); assert.match(r.content[0].text, /refused/);
  }
  const m = await call('run_command', {}); assert.ok(m.isError); assert.match(m.content[0].text, /missing required argument: command/);
});

// one call per installed inference command, on its example; every installed command has a tool
const EX = p => path.join(ROOT, 'inference-ops', 'examples', p);
const INFERENCE_CALLS = {
  'nixl-telemetry': [{ profiles: [EX('nixl-fleet.yaml')] }, r => r.verdict === 'errors' && r.blocking === 3 && r.agents.length === 4 && r.findings.some(f => f.id === 'local-but-scraped')],
  probes: [{ profiles: [EX('probes-engines.yaml')] }, r => r.verdict === 'failing' && r.blocking === 3 && r.engines.length === 5],
  'ngc-preflight': [{ manifests: [EX('ngc-fleet.yaml')], target: '26.12' }, r => r.verdict === 'blocked' && r.blocking === 3 && r.containers.length === 4 && r.findings.some(f => f.rule === 'sglang-mtp-nemotron-3-super')],
  'sglang-preflight': [{ profile: EX('sglang-upgrade.json'), manifests: [EX('sglang-fleet.yaml')], target: '1.0' }, r => r.verdict === 'blocked' && r.blocking === 7 && r.servers.length === 1 && r.findings.some(f => f.id === 'admin-route-no-key')],
  'cuda-preflight': [{ profiles: [EX('cuda-engines.yaml')], nodes: [EX('cuda-nodes.json')] }, r => r.verdict === 'blocked' && r.blocking === 2 && r.fleet.split.length === 1],
  'dynamo-preflight': [{ profiles: [EX('dynamo-upgrade.yaml'), EX('dynamo-values.yaml')], target: '1.7' }, r => r.verdict === 'blocked' && r.blocking === 3 && r.components.length === 4],
  'trtllm-preflight': [{ profiles: [EX('trtllm-upgrade.yaml')], target: '1.4' }, r => r.verdict === 'blocked' && r.blocking === 3 && r.blockingReleased === 1 && r.servers.length === 4 && r.findings.some(f => f.id === 'transceiver-to-nixl')],
  'lmcache-preflight': [{ profiles: [EX('lmcache-fleet.yaml')], target: '0.5.9' }, r => r.verdict === 'blocked' && r.blocking === 7 && r.components.length === 4 && r.findings.some(f => f.id === 'transport-default')],
  'ray-preflight': [{ profiles: [EX('ray-fleet.yaml')], target: '2.61' }, r => r.verdict === 'blocked' && r.blocking === 5 && r.components.length === 2 && r.findings.some(f => f.id === 'metrics-auth')],
  'ascend-preflight': [{ manifests: [EX('ascend-fleet.yaml')], target: '0.35' }, r => r.verdict === 'blocked' && r.blocking === 7 && r.engines.length === 3 && r.findings.some(f => f.id === 'kv-lease-mismatch')],
  'litellm-preflight': [{ profiles: [EX('litellm-gateway.yaml'), EX('litellm-Dockerfile'), EX('litellm-keys.json')], target: '1.114' }, r => r.verdict === 'blocked' && r.blocking === 2 && r.components.length === 4 && r.findings.some(f => f.id === 'proxy-extra')],
  'vllm-preflight': [{ profiles: [EX('vllm-upgrade.yaml')], target: '0.34' }, r => r.verdict === 'blocked' && r.blocking === 1 && r.findings.some(f => f.id === 'pd-block-size')],
  'spec-decode': [{ metrics: [EX('spec-decode-before.prom'), EX('spec-decode-after.prom')], model: 'llama31-8b', method: 'eagle3' }, r => r.measured.positions === 3 && r.rows.length >= 3],
  'router-preflight': [{ profiles: [EX('router-values.yaml'), EX('router-manifests.yaml'), EX('router-alerts.yaml')], values_out: path.join(dir, 'llm-d-router-values.yaml') }, r => r.verdict === 'blocked' && r.blocking === 10 && r.valuesOut.moves.length === 10 && fs.existsSync(path.join(dir, 'llm-d-router-values.yaml'))],
  'kv-tiers': [{ trace: EX('kv-tiers-trace.jsonl'), model: 'qwen3-32b', gpu: 'H100', replicas: 2, sizes: [0, 32, 64] }, r => r.sweep.rows.length === 3 && r.now.hit > 0],
  spill: [{ demand: EX('spill-demand.csv'), options: EX('spill-options.yaml') }, r => r.best && r.litellm.model_list.length >= 2],
  residency: [{ config: EX('residency-litellm.yaml'), policy: EX('residency-policy.yaml') }, r => r.counts.violation === 2],
  policy: [{ policy: EX('policy.yaml'), config: EX('residency-litellm.yaml'), manifests: [EX('policy-serving.yaml')], sarif: path.join(dir, 'policy.sarif') }, r => r.counts.error === 7 && fs.existsSync(path.join(dir, 'policy.sarif'))],
  keys: [{ keys: EX('keys.json'), teams: EX('keys-teams.json'), policy: EX('policy.yaml'), now: '2026-12-06T00:00:00Z' }, r => r.counts.error === 2],
  evidence: [{ in: [EX('keys.json'), EX('keys-teams.json')], pack: path.join(dir, 'evidence-pack'), at: '2026-12-06T00:00:00Z' }, r => r.files.length === 2 && /^[0-9a-f]{64}$/.test(r.root) && fs.existsSync(path.join(dir, 'evidence-pack', 'manifest.json'))],
  lora: [{ adapters: EX('lora-adapters.csv'), replicas: 4 }, r => ['spread', 'affinity', 'split'].includes(r.recommended)],
  coldstart: [{ sites: EX('coldstart-sites.yaml'), ready_within: 120 }, r => r.sites.length === 3],
  mig: [{ workloads: EX('mig-workloads.csv'), gpu: 'H100', price: 2.49 }, r => r.migGpus < r.wholeGpus],
  shift: [{ slots: EX('shift-slots.csv'), jobs: EX('shift-jobs.csv'), objective: 'carbon' }, r => r.savedKgCO2 > 0],
  survive: [{ fleet: EX('survive-fleet.yaml') }, r => r.worst.length === 3],
  exit: [{ fleet: EX('exit-fleet.yaml') }, r => r.counts.notReady === 1 && r.providers[0].verdict === 'not-ready'],
  drift: [{ sites: { dc1: [EX('drift-dc1.yaml')], neocloud: [EX('drift-neocloud.args')], cloud: [EX('drift-cloud.args'), EX('drift-cloud.prom')] } }, r => r.behaviorDiffs === 4],
  bom: [{ sites: { dc1: [EX('bom-dc1.yaml')], neocloud: [EX('bom-neocloud.yaml')] }, advisories: [EX('bom-advisories.json')], cyclonedx: path.join(dir, 'bom.cdx.json') }, r => r.counts.skew === 1 && r.counts.advisories === 1 && fs.existsSync(path.join(dir, 'bom.cdx.json'))],
  retire: [{ configs: [EX('retire-litellm.yaml')], catalog: EX('retire-costmap.json'), retire: [EX('retire-notices.csv')], usage: [EX('retire-usage.csv')], date: '2026-12-10', days: 45 }, r => r.counts['retired-now'] === 1 && r.counts.dead === 1 && r.counts.deadFallbacks === 1 && r.failing],
};

test('inference_*: every installed inference command has a tool, and each runs on its example', { timeout: 300000 }, async () => {
  for (const c of installed()) {
    const t = tools.find(x => x.name === 'inference_' + c.replace(/-/g, '_'));
    assert.ok(t, `no MCP tool for aiinfra inference ${c}: add it to mcp/inference.mjs`);
    assert.ok(INFERENCE_CALLS[c], `no MCP test call for aiinfra inference ${c}: add one to tests/mcp.test.mjs`);
    const [args, check] = INFERENCE_CALLS[c];
    const r = await call(t.name, args);
    assert.ok(!r.isError, `${t.name}: ${r.content[0].text.slice(0, 300)}`);
    assert.ok(r.structuredContent && check(r.structuredContent), `${t.name}: unexpected result`);
  }
  if (installed().includes('residency')) {
    // the same tool on Agent Router (Envoy AI Gateway) resources: told apart by their API group
    const ar = await call('inference_residency', { config: EX('residency-agent-router.yaml'), policy: EX('residency-policy.yaml') });
    assert.ok(!ar.isError, ar.content[0].text.slice(0, 300));
    assert.ok(ar.structuredContent.gateway === 'agent-router' && ar.structuredContent.counts.violation === 2 && ar.structuredContent.counts.missing === 2, 'inference_residency on Agent Router');    // Bedrock cross-Region inference profiles, with get-inference-profile output: a global fallback and a second India Region leak
    const bp = await call('inference_residency', { config: EX('residency-bedrock-litellm.yaml'), policy: EX('residency-bedrock-policy.yaml'), bedrock_profiles: [EX('residency-bedrock-profiles.json')] });
    assert.ok(!bp.isError && bp.structuredContent.counts.violation === 2 && bp.structuredContent.counts.ok === 2, 'inference_residency with bedrock_profiles');
  }
  if (installed().length) {
    const bad = await call(tools.find(x => x.name.startsWith('inference_')).name, {});
    assert.ok(bad.isError, 'a missing required argument is an error');
  }
});
