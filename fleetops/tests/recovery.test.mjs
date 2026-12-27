// fleetops recovery: serving groups LeaderWorkerSet (v1.0 restart budget, GroupUnschedulable) and Dynamo (v1.8
// component_crash_looping, ContainerCrashLooping) have stopped recovering. The example objects (examples/recovery) are
// synthetic, written from the fields and reasons the LWS v1.0.0 and Dynamo v1.8.0 release notes name; the cases below
// change one thing at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { objects, recovery, accelOf, LWS, REASONS, ACCEL } from '../src/recovery.mjs';
import { normalize } from '../src/query/findings.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const EX = path.join(here, '..', 'examples', 'recovery');
const LWSF = path.join(EX, 'lws.json'), DYNF = path.join(EX, 'dynamo.json');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-'));
const example = () => [...objects(fs.readFileSync(LWSF, 'utf8')), ...objects(fs.readFileSync(DYNF, 'utf8'))];
const ids = r => r.findings.map(f => `${f.id}:${f.object}`).sort();
const lws = (name, { replicas = 2, ready = 2, size = 2, gpus = 8, res = 'nvidia.com/gpu', budget, conds = [], ns = 'ns', leader } = {}) => ({ apiVersion: 'leaderworkerset.x-k8s.io/v1', kind: 'LeaderWorkerSet', metadata: { namespace: ns, name },
  spec: { replicas, leaderWorkerTemplate: { size, ...(budget !== undefined ? { maxGroupRestarts: budget } : {}), ...(leader ? { leaderTemplate: leader } : {}), workerTemplate: { spec: { containers: [{ name: 'c', resources: { limits: { [res]: String(gpus) } } }] } } } },
  status: { ...(ready === null ? {} : { readyReplicas: ready }), conditions: conds } });
const pod = (set, g, w, phase, { ns = 'ns', recover = false } = {}) => ({ kind: 'Pod', metadata: { namespace: ns, name: w ? `${set}-${g}-${w}` : `${set}-${g}`,
  labels: { [LWS.name]: set, [LWS.groupIndex]: String(g), [LWS.workerIndex]: String(w) }, ...(recover ? { annotations: { [LWS.recover]: 'true' } } : {}) }, status: { phase } });
const degraded = { type: 'Degraded', status: 'True', reason: REASONS.budget };

test('the example: a set out of restart budget, an unschedulable group, a crash-looping Dynamo graph; 44 GPUs idle', () => {
  const r = recovery(example());
  assert.deepEqual(r.checks, { leaderWorkerSets: 3, pods: 11, events: 1, graphs: 2, components: 1 });
  assert.deepEqual(r.totals, { stuck: 4, budgetExhausted: 1, unschedulable: 1, crashLooping: 2, idleGpus: 44, withRestartBudget: 2 });
  assert.deepEqual(ids(r), ['component-crash-looping:dynamo/kimi-disagg-vllmdecodeworker', 'graph-crash-looping:dynamo/kimi-disagg', 'group-unschedulable:llm-d/qwen-prefill', 'restart-budget-exhausted:llm-d/deepseek-decode']);
  assert.deepEqual(r.findings.map(f => f.severity), ['critical', 'critical', 'high', 'high']);
  const b = r.findings.find(f => f.id === 'restart-budget-exhausted');
  assert.equal(b.gpus, 16);
  assert.deepEqual(b.terminalLeaders, ['deepseek-decode-2']);
  assert.match(b.action, /kubectl annotate pod -n llm-d deepseek-decode-2 leaderworkerset\.sigs\.k8s\.io\/recover=true/);
  assert.match(b.message, /maxGroupRestarts \(3\)/);
  const u = r.findings.find(f => f.id === 'group-unschedulable');
  assert.match(u.message, /1 GroupUnschedulable warning event/);
  assert.match(u.action, /16 amd\.com\/gpu per group, on 2 pod\(s\)/);
  assert.match(r.findings.find(f => f.id === 'graph-crash-looping').message, /exit code 137\. Its spec asks for 12 GPU\(s\) across 3 service\(s\)/);
  assert.match(r.findings.find(f => f.id === 'component-crash-looping').action, /its graph kimi-disagg reports failed/);
  assert.deepEqual(r.sets.map(s => [s.ref, s.status, s.gpusPerGroup, s.maxGroupRestarts]), [['llm-d/deepseek-decode', 'budget-exhausted', 16, 3], ['llm-d/qwen-prefill', 'unschedulable', 16, null], ['serving/llama-70b', 'ok', 4, 5]]);
  assert.deepEqual(r.sets.find(s => s.name === 'llama-70b').restartBackoff, { baseSeconds: 20, capSeconds: 600 });
  assert.deepEqual(r.dynamo.map(d => [d.ref, d.status]), [['dynamo/kimi-disagg', 'crash-looping'], ['dynamo/kimi-disagg-vllmdecodeworker', 'crash-looping'], ['dynamo/llama-agg', 'successful']]);
  assert.ok(r.findings.every(f => f.source.startsWith('https://')));
});

test('accelerators: every vendor resource in the registry, limit or request, leader and workers', () => {
  assert.ok(ACCEL.has('nvidia.com/gpu') && ACCEL.has('amd.com/gpu') && ACCEL.has('habana.ai/gaudi'));
  assert.deepEqual(accelOf({ containers: [{ resources: { requests: { 'habana.ai/gaudi': '8' } } }, { resources: { limits: { cpu: '4' } } }, 'junk'] }), { n: 8, resource: 'habana.ai/gaudi' });
  assert.deepEqual(accelOf(null), { n: 0, resource: null });
  const leader = { spec: { containers: [{ resources: { limits: { 'nvidia.com/gpu': '0' } } }] } };
  const r = recovery([lws('a', { size: 4, gpus: 8, leader })]);
  assert.equal(r.sets[0].gpusPerGroup, 24, 'a leader with no GPU and three workers with eight');
});

test('restart budget: the recover command per retained leader, a leader already annotated, no pods given', () => {
  const set = lws('s', { replicas: 3, ready: 1, budget: 2, conds: [degraded] });
  const pods = [pod('s', 0, 0, 'Running'), pod('s', 1, 0, 'Failed'), pod('s', 1, 1, 'Failed'), pod('s', 2, 0, 'Failed', { recover: true }), pod('s', 0, 0, 'Running', { ns: 'other' })];
  const r = recovery([set, ...pods]);
  const b = r.findings.find(f => f.id === 'restart-budget-exhausted');
  assert.equal(b.gpus, 32);
  assert.deepEqual(b.terminalLeaders, ['s-1', 's-2']);
  assert.deepEqual(b.recovering, ['s-2']);
  assert.match(b.action, /kubectl annotate pod -n ns s-1 /);
  assert.doesNotMatch(b.action, /pod -n ns s-2 /, 'already annotated');
  assert.ok(ids(r).includes('recover-pending:ns/s'));
  assert.equal(r.sets[0].groups.length, 3, 'pods of the same name in another namespace are not this set\'s');
  const bare = recovery([lws('s', { ready: null, conds: [{ ...degraded, message: undefined }] })]);
  const f = bare.findings[0];
  assert.match(f.message, /The status gives no readyReplicas/);
  assert.match(f.action, /<leader> leaderworkerset\.sigs\.k8s\.io\/recover=true/);
  assert.equal(f.gpus, null);
  assert.equal(bare.sets[0].status, 'budget-exhausted');
  assert.equal(recovery([lws('s', { conds: [{ ...degraded, status: 'False' }] })]).findings.length, 0, 'Degraded=False is not exhausted');
});

test('unschedulable, events alone, groups not ready, all ready', () => {
  const ev = { kind: 'Event', reason: REASONS.unschedulable, metadata: { namespace: 'ns' }, involvedObject: { kind: 'LeaderWorkerSet', name: 'u' } };
  const u = recovery([lws('u', { ready: 2, conds: [{ type: 'Progressing', status: 'True', reason: REASONS.unschedulable }] }), ev]);
  assert.deepEqual(ids(u), ['group-unschedulable:ns/u']);
  assert.doesNotMatch(u.findings[0].message, /group\(s\) down/, 'nothing down: no down sentence');
  const e = recovery([lws('u'), ev, { ...ev, involvedObject: { kind: 'Deployment', name: 'u' } }]);
  assert.deepEqual(ids(e), ['unschedulable-events:ns/u']);
  assert.equal(e.checks.events, 1, 'events about other kinds are not read');
  const d = recovery([lws('d', { replicas: 3, ready: 2, budget: 4 })]);
  assert.deepEqual(ids(d), ['groups-not-ready:ns/d']);
  assert.match(d.findings[0].message, /maxGroupRestarts 4 caps/);
  assert.equal(d.sets[0].status, 'degraded');
  assert.equal(recovery([lws('k', { ready: null })]).sets[0].status, 'unknown');
  const ok = recovery([lws('ok')]);
  assert.deepEqual(ok.findings, []);
  assert.equal(ok.totals.idleGpus, 0);
});

test('Dynamo: the reason in status.reason, a condition or the message; failed for another reason; GPUs from a device plugin resource', () => {
  const g = (status, spec = { services: { W: { replicas: 2, resources: { requests: { gpu: '2' } } } } }) => ({ kind: 'DynamoGraphDeployment', metadata: { namespace: 'd', name: 'g' }, spec, status });
  assert.equal(recovery([g({ state: 'failed', reason: REASONS.graph })]).findings[0].id, 'graph-crash-looping');
  assert.equal(recovery([g({ phase: 'Failed', message: `x ${REASONS.graph}` })]).findings[0].id, 'graph-crash-looping');
  const other = recovery([g({ state: 'failed', conditions: [{ type: 'Ready', status: 'False', message: 'image pull' }] })]);
  assert.deepEqual(ids(other), ['graph-failed:d/g']);
  assert.match(other.findings[0].message, /image pull/);
  assert.equal(other.totals.idleGpus, 4);
  assert.equal(recovery([g({ state: 'pending' })]).findings.length, 0, 'pending is not failed');
  assert.equal(recovery([g(undefined)]).dynamo[0].status, 'unknown');
  const dev = recovery([g({ state: 'failed', reason: REASONS.graph }, { services: { W: { replicas: 1, extraPodSpec: { mainContainer: { resources: { limits: { 'amd.com/gpu': '8' } } } } }, F: 'junk' } })]);
  assert.equal(dev.findings[0].gpus, 8);
  const c = (owner) => ({ kind: 'DynamoComponentDeployment', metadata: { namespace: 'd', name: 'c', ...(owner ? { ownerReferences: [{ kind: 'DynamoGraphDeployment', name: owner }] } : {}) },
    spec: { replicas: 1, resources: { limits: { 'nvidia.com/gpu': '4' } } }, status: { conditions: [{ type: 'Available', status: 'False', reason: REASONS.component }] } });
  const alone = recovery([c(null)]);
  assert.deepEqual(ids(alone), ['component-crash-looping:d/c']);
  assert.equal(alone.totals.idleGpus, 4, 'a component with no failed graph counts its own GPUs');
  assert.doesNotMatch(alone.findings[0].action, /its graph/);
  assert.equal(recovery([c('g'), g({ state: 'failed', reason: REASONS.graph })]).totals.idleGpus, 4, 'counted once, with its graph');
  const avail = recovery([{ ...c(null), status: { conditions: [{ type: 'Available', status: 'True' }] } }]);
  assert.equal(avail.dynamo[0].status, 'available');
});

test('inputs: JSON List, JSON lines, YAML; other kinds dropped; a bad line is an error with its number', () => {
  assert.equal(objects('').length, 0);
  assert.equal(objects(JSON.stringify(lws('a')) + '\n' + JSON.stringify({ kind: 'ConfigMap' }) + '\n').length, 1);
  const y = objects('apiVersion: leaderworkerset.x-k8s.io/v1\nkind: LeaderWorkerSet\nmetadata:\n  name: y\nspec:\n  replicas: 1\n---\nkind: Service\nmetadata:\n  name: s\n');
  assert.deepEqual(y.map(o => o.metadata.name), ['y']);
  assert.throws(() => objects('{"kind":"Pod"}\nnot json'), /line 2: not JSON/);
  assert.equal(recovery(objects([{ apiVersion: 'other.io/v1', kind: 'LeaderWorkerSet', metadata: { name: 'x' } }])).checks.leaderWorkerSets, 0, 'another group\'s LeaderWorkerSet is not LWS');
});

test('CLI: text, --json through the findings normalizer, and usage errors', () => {
  const t = run(['recovery', LWSF, DYNF]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /3 LeaderWorkerSet\(s\), 2 Dynamo graph\(s\), 1 component\(s\): 4 stuck .* 44 GPU\(s\) not serving/);
  assert.match(t.stdout, /CRITICAL restart-budget-exhausted llm-d\/deepseek-decode/);
  const j = JSON.parse(run(['recovery', LWSF, DYNF, '--json']).stdout);
  assert.equal(j.recovery.totals.idleGpus, 44);
  const n = normalize(j, { t: 0 });
  assert.equal(n.findings.length, 4);
  assert.ok(n.findings.every(f => f.command === 'fleetops recovery' && f.entity.type === 'object'));
  const nopods = path.join(dir, 'lws-only.json');
  fs.writeFileSync(nopods, JSON.stringify({ kind: 'List', items: [lws('a')] }));
  assert.match(run(['recovery', nopods]).stdout, /pods: not given/);
  assert.match(run(['recovery', DYNF]).stdout, /0 LeaderWorkerSet/);
  const none = path.join(dir, 'none.json');
  fs.writeFileSync(none, JSON.stringify({ kind: 'List', items: [{ kind: 'Pod', metadata: { name: 'p' } }] }));
  const e = run(['recovery', none]);
  assert.notEqual(e.status, 0);
  assert.match(e.stderr, /no LeaderWorkerSet, DynamoGraphDeployment or DynamoComponentDeployment/);
  assert.notEqual(run(['recovery']).status, 0);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"kind":"Pod"}\n{oops');
  assert.match(run(['recovery', bad]).stderr, /bad\.json: line 2: not JSON/);
  assert.match(run(['help']).stdout, /fleetops recovery FILE\.\.\. \[--json\]/);
});
