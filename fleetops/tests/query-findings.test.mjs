// The findings contract: each diagnostic command's real --json output → one `finding` shape, and the import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { validate } from '../src/schema.mjs';
import { visible } from '../src/security.mjs';
import { normalize, detect, severityOf, SEVERITIES } from '../src/query/findings.mjs';
import { loadExample, EXAMPLE_T0 } from '../src/query/example.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(here, '../..');
const FLEETOPS = path.join(here, '..', 'tools', 'fleetops.mjs'), INFERENCE = path.join(ROOT, 'inference-ops', 'tools', 'inference.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fq-find-'));
const run = (cli, args, cwd) => { const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd }); assert.ok(r.stdout.trim().startsWith('{'), `${args.join(' ')}: ${r.stderr}`); return JSON.parse(r.stdout); };
const inference = (...a) => run(INFERENCE, [...a, '--json'], path.join(ROOT, 'inference-ops'));
const checkShape = fs0 => {
  for (const f of fs0) {
    assert.deepEqual(validate('finding', f), [], JSON.stringify(f));
    assert.ok(SEVERITIES.includes(f.severity));
    assert.ok(f.title && typeof f.title === 'string');
    assert.ok(f.entity && 'type' in f.entity && 'id' in f.entity);
    assert.ok(Array.isArray(f.evidence));
    assert.equal(f.source, 'findings');
  }
  for (let i = 1; i < fs0.length; i++) assert.ok(SEVERITIES.indexOf(fs0[i - 1].severity) <= SEVERITIES.indexOf(fs0[i].severity), 'worst first');
};

test('severity words map onto four levels; unknown words are not guessed', () => {
  assert.equal(severityOf('error'), 'high');
  assert.equal(severityOf('BLOCKER'), 'critical');
  assert.equal(severityOf('medium'), 'warning');
  assert.equal(severityOf('low'), 'note');
  assert.equal(severityOf('catastrophic'), null);
  assert.equal(severityOf('__proto__'), null);
  assert.equal(severityOf(undefined), null);
});

test('fleetops qos and impact: real output on the example fleet', () => {
  const dir = tmp();
  loadExample(new DataStore(dir));
  const q = run(FLEETOPS, ['qos', '--store', dir, '--to', '2026-12-01T04:00:00Z', '--json']);
  const nq = normalize(q, { t: 100 });
  assert.equal(nq.command, 'fleetops qos');
  assert.equal(nq.findings.length, q.qos.findings.length);
  assert.ok(nq.findings.some(f => f.severity === 'high' && /priority/.test(f.title)), 'the example fleet sheds priority 10 while 0 is served');
  assert.equal(nq.findings[0].entity.type, 'pool');
  assert.equal(nq.findings[0].entity.id, 'chat-70b');
  assert.ok(nq.findings.every(f => f.action && f.t === 100));
  checkShape(nq.findings);

  const im = run(FLEETOPS, ['impact', 'sd-gpu-01/0', '--at', String(EXAMPLE_T0 + 5500), '--store', dir, '--json']);
  const ni = normalize(im);
  assert.equal(ni.findings.length, 1);
  assert.equal(ni.findings[0].t, EXAMPLE_T0 + 5500, 'the time the impact was computed for');
  assert.equal(ni.findings[0].entity.id, 'sd-gpu-01/0');
  assert.match(ni.findings[0].title, /XID 48/);
  assert.equal(ni.findings[0].action, im.impact.action.do);
  checkShape(ni.findings);
});

test('fleetops dra: claims on a device that is gone, pending claims no node can take', () => {
  const r = run(FLEETOPS, ['dra', path.join(here, 'fixtures', 'dra.json'), '--json']);
  const n = normalize(r, { t: 5 });
  assert.equal(n.command, 'fleetops dra');
  assert.equal(n.findings.length, r.dra.stale.length + r.dra.pending.filter(p => !p.fits).length);
  checkShape(n.findings);
});

test('fleetops disagg shape (severity, id, set, message, action)', () => {
  const n = normalize({ disagg: { findings: [{ severity: 'high', id: 'stranded-gpus', set: 'llm/ds', message: '4 GPUs stranded', action: 'scale decode' }, { severity: 'critical', id: 'role-down', set: 'llm/ds', message: 'prefill at 0', action: 'fix prefill' }] } }, { t: 1 });
  assert.deepEqual(n.findings.map(f => [f.severity, f.entity.type, f.entity.id]), [['critical', 'disaggregatedset', 'llm/ds'], ['high', 'disaggregatedset', 'llm/ds']]);
  assert.deepEqual(n.findings[0].evidence, [{ id: 'role-down', set: 'llm/ds' }]);
});

test('aiinfra inference: vllm-preflight, keys, policy, drift, survive, exit (real outputs)', () => {
  const v = inference('vllm-preflight', '--profile', 'examples/vllm-upgrade.yaml', '--target', '0.34');
  const nv = normalize(v, { t: 1 });
  assert.equal(nv.command, 'aiinfra inference vllm-preflight');
  assert.equal(nv.findings.length, v.findings.length);
  assert.equal(nv.findings.filter(f => f.severity === 'high').length, v.findings.filter(f => f.severity === 'error').length);
  assert.equal(nv.findings[0].entity.type, 'profile');
  assert.ok(nv.findings.every(f => f.action), 'advice becomes the action');
  checkShape(nv.findings);

  const k = inference('keys', '--keys', 'examples/keys.json', '--teams', 'examples/keys-teams.json', '--policy', 'examples/policy.yaml', '--config', 'examples/residency-litellm.yaml', '--now', '2026-12-06T00:00:00Z');
  const nk = normalize(k, { t: 1 });
  assert.equal(nk.command, 'aiinfra inference keys');
  assert.equal(nk.findings.length, k.findings.length);
  assert.ok(nk.findings.some(f => f.entity.type === 'key'));
  checkShape(nk.findings);

  const p = inference('policy', '--policy', 'examples/policy.yaml', '--config', 'examples/residency-litellm.yaml', '--manifests', 'examples/policy-serving.yaml');
  const np = normalize(p, { t: 1 });
  assert.equal(np.findings.length, p.findings.length);
  assert.ok(np.findings.every(f => f.action), 'fix becomes the action');
  checkShape(np.findings);

  const d = inference('drift', '--site', 'dc1=examples/drift-dc1.yaml', '--site', 'neocloud=examples/drift-neocloud.args', '--site', 'cloud=examples/drift-cloud.args,examples/drift-cloud.prom');
  const nd = normalize(d, { t: 1 });
  assert.equal(nd.command, 'aiinfra inference drift');
  assert.equal(nd.findings.length, d.models.reduce((s, m) => s + m.diffs.length, 0));
  assert.ok(nd.findings.some(f => f.severity === 'high'), 'behaviour differences are high');
  checkShape(nd.findings);

  const s = inference('survive', '--fleet', 'examples/survive-fleet.yaml');
  const ns = normalize(s, { t: 1 });
  assert.equal(ns.command, 'aiinfra inference survive');
  assert.equal(ns.findings.length, s.worst.filter(w => w.shortfall > 0).length);
  checkShape(ns.findings);

  const e = inference('exit', '--fleet', 'examples/exit-fleet.yaml');
  const ne = normalize(e, { t: 1 });
  assert.equal(ne.command, 'aiinfra inference exit');
  assert.deepEqual(ne.findings.map(f => [f.entity.id, f.severity]), [['openai', 'high'], ['aws', 'warning'], ['api-provider', 'note']]);
  checkShape(ne.findings);
});

test('generic: any findings array; items without severity or message are skipped and counted; --command overrides', () => {
  const n = normalize({ findings: [{ level: 'warning', summary: 'x', fix: 'y', node: 'n1' }, { message: 'no severity' }, { severity: 'error' }, null, { severity: 'note', title: 't', entity: { type: 'gpu', id: 'n1/0' } }] }, { command: 'my-tool', t: 9 });
  assert.equal(n.command, 'my-tool');
  assert.equal(n.findings.length, 2);
  assert.equal(n.skipped, 3);
  assert.deepEqual(n.findings[0].entity, { type: 'node', id: 'n1' });
  assert.deepEqual(n.findings[1].entity, { type: 'gpu', id: 'n1/0' });
  assert.equal(n.findings[1].action, null);
  assert.equal(normalize({ nothing: 1 }).recognized, false);
  assert.equal(normalize([1, 2]).recognized, false);
  assert.equal(detect(null), null);
  // a prototype key in the input is data, not a way in
  const bad = normalize(JSON.parse('{"findings":[{"severity":"high","message":"m","__proto__":{"polluted":true}}]}'), { t: 1 });
  assert.equal(bad.findings.length, 1);
  assert.equal({}.polluted, undefined);
});

test('import: fleetops data import findings FILE; findings are infra-scoped on the server', () => {
  const dir = tmp(), f = path.join(dir, 'vllm.json');
  const v = inference('vllm-preflight', '--profile', 'examples/vllm-upgrade.yaml', '--target', '0.34');
  fs.writeFileSync(f, JSON.stringify(v));
  const r = spawnSync(process.execPath, [FLEETOPS, 'data', 'import', 'findings', f, '--store', path.join(dir, 's'), '--t', '2026-12-01T00:00:00Z', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).imported.finding.written, v.findings.length);
  const recs = new DataStore(path.join(dir, 's')).query('finding');
  assert.equal(recs.length, v.findings.length);
  assert.ok(recs.every(x => x.t === EXAMPLE_T0 && x.command === 'aiinfra inference vllm-preflight'));
  const none = path.join(dir, 'none.json');
  fs.writeFileSync(none, '{"hello":1}');
  const r2 = spawnSync(process.execPath, [FLEETOPS, 'data', 'import', 'findings', none, '--store', path.join(dir, 's')], { encoding: 'utf8' });
  assert.match(r2.stderr, /no findings in a shape fleetops knows/);
  assert.deepEqual(validate('finding', { t: 1, command: 'x', severity: 'severe' }), ['severity "severe" is not one of critical, high, warning, note']);
  assert.equal(visible({ namespaces: ['llm'] }, 'finding', recs[0]), false, 'a team token does not see fleet findings');
  assert.equal(visible({ infra: true }, 'finding', recs[0]), true);
});
