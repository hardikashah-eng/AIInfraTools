// fleetops disagg: P/D serving health from LeaderWorkerSet DisaggregatedSets. The sets are built from llm-d's own P/D
// guide manifest (fixtures/real/llm-d, prefill TP=1 + decode TP=4) with slices and replicas raised, and every status
// written here is checked against the real DisaggregatedSet v1 CRD schema from LWS v1.1.0, so the fixtures carry only
// fields the API server would accept, in its types and enums.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as D from '../src/adapters/disagg.mjs';
import { parseYaml } from '../../inference-ops/src/cli.mjs';
import { validate } from './crd-schema.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), REAL = path.join(here, 'fixtures', 'real', 'llm-d'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const GUIDE_TEXT = fs.readFileSync(path.join(REAL, 'pd-disaggregation.disaggregatedset.yaml'), 'utf8');
const SCHEMA = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(REAL, 'disaggregatedset.crd-v1.schema.json.gz'))).toString()).openAPIV3Schema;
const run = (a, cwd) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', cwd });

const T0 = '2026-12-08T10:00:00Z';
const cnd = (type, status, reason, message = '') => ({ type, status, reason, message, lastTransitionTime: T0 });
const container = (ds, role) => ds.spec.roles.find(r => r.name === role).spec.leaderWorkerTemplate.workerTemplate.spec.containers[0];
const setArg = (ds, role, flag, value) => { const c = container(ds, role); c.args = c.args.filter(a => !a.startsWith(`--${flag}=`) && a !== `--${flag}`); if (value != null) c.args.push(`--${flag}=${value}`); };
const setKv = (ds, role, patch) => { const c = container(ds, role), i = c.args.indexOf('--kv-transfer-config'); c.args[i + 1] = JSON.stringify(Object.assign(JSON.parse(c.args[i + 1]), patch)); };

// The guide's set with 4 slices of 2 prefill (1 GPU each) + 1 decode (4 GPUs): 8 prefill, 4 decode, 24 GPUs.
function guideSet({ name = 'chat-pd', slices = 4, prefill = 2, decode = 1, image = 'vllm/vllm-openai:v0.34.0', generation = 3 } = {}) {
  const ds = parseYaml(GUIDE_TEXT);
  ds.metadata = Object.assign(ds.metadata, { name, namespace: 'serving', generation });
  ds.spec.slices = slices;
  ds.spec.roles[0].spec.replicas = prefill; ds.spec.roles[1].spec.replicas = decode;
  for (const r of ['prefill', 'decode']) container(ds, r).image = image;
  return ds;
}
// status: each role { replicas, ready, available, updated, desired, min } (defaults: all of desired)
function withStatus(ds, roles = {}, extra = {}) {
  const slices = ds.spec.slices;
  const roleStatuses = ds.spec.roles.map(r => {
    const want = r.spec.replicas * slices, x = Object.assign({ replicas: want, ready: want, available: want, updated: want, desired: want, min: want }, roles[r.name] || {});
    const o = { name: r.name, replicas: x.replicas, readyReplicas: x.ready, availableReplicas: x.available, updatedReplicas: x.updated };
    if (x.desired != null) o.desiredReplicas = x.desired;
    if (x.min != null) o.minAvailableReplicas = x.min;
    return o;
  });
  ds.status = Object.assign({ observedGeneration: ds.metadata.generation, targetRevision: 'rev-b', updatedSlices: slices, updatingSlices: 0, roleStatuses,
    conditions: [cnd('Available', 'True', 'AllGroupsReady'), cnd('Progressing', 'True', 'RolloutComplete'), cnd('MinimumReplicasAvailable', 'True', 'MinimumReplicasAvailable')] }, extra);
  const errs = validate(SCHEMA, ds);
  assert.deepEqual(errs, [], `fixture ${ds.metadata.name} must pass the DisaggregatedSet v1 CRD schema`);
  return ds;
}
const report = (...sets) => D.disaggReport(sets);
const ids = r => r.findings.map(f => `${f.severity}:${f.id}${f.role ? ':' + f.role : ''}`);

test('the vendored guide parses, passes the CRD schema, and reads as 1 GPU prefill + 4 GPU decode with matching engines', () => {
  const [ds] = D.disaggObjects(GUIDE_TEXT);
  assert.deepEqual(validate(SCHEMA, ds), [], 'our YAML reader gives the API server\'s view of llm-d\'s manifest');
  const r = report(ds), [p, d] = r.sets[0].roles;
  assert.deepEqual([p.name, p.gpusPerReplica, p.resource, p.engine.tp, p.engine.blockSize, p.engine.kvConnector, p.engine.kvRole, p.engine.model],
    ['prefill', 1, 'nvidia.com/gpu', 1, 128, 'NixlConnector', 'kv_producer', 'openai/gpt-oss-120b']);
  assert.deepEqual([d.gpusPerReplica, d.engine.tp, d.engine.kvRole], [4, 4, 'kv_consumer']);
  assert.deepEqual(ids(r), ['info:no-status'], 'a manifest without status says so and nothing else (same model, block size, connector, roles)');
  assert.deepEqual(r.totals, { sets: 1, roles: 2, desiredReplicas: 2, availableReplicas: 0, gpusDesired: 5, gpusAvailable: 0, strandedGpus: 0 });
});

test('parsing: a List, an array, JSON lines, multi-document YAML and a kubectl -o yaml List; pods and other kinds ignored', () => {
  const a = withStatus(guideSet({ name: 'a' })), b = withStatus(guideSet({ name: 'b' }));
  const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'x' }, spec: {} };
  const names = objs => objs.map(o => o.metadata.name);
  assert.deepEqual(names(D.disaggObjects(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [a, pod, b] }))), ['a', 'b']);
  assert.deepEqual(names(D.disaggObjects(JSON.stringify([a, b]))), ['a', 'b']);
  assert.deepEqual(names(D.disaggObjects([a, pod, b].map(x => JSON.stringify(x)).join('\n'))), ['a', 'b']);
  assert.deepEqual(names(D.disaggObjects({ items: [a] })), ['a'], 'an object already parsed');
  assert.deepEqual(names(D.disaggObjects(`${GUIDE_TEXT}\n---\napiVersion: v1\nkind: Pod\nmetadata:\n  name: p\n---\n${GUIDE_TEXT.replace('name: pd-disagg-vllm', 'name: second')}`)), ['pd-disagg-vllm', 'second']);
  // kubectl -o yaml: a List with items at the key's indent, the last-applied annotation as a | block, status included
  const indented = GUIDE_TEXT.split('\n').map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`)).join('\n')
    .replace('  metadata:\n', `  metadata:\n    annotations:\n      kubectl.kubernetes.io/last-applied-configuration: |\n        {"apiVersion":"disaggregatedset.x-k8s.io/v1","kind":"DisaggregatedSet"}\n    generation: 2\n`);
  const list = `apiVersion: v1\nitems:\n${indented}\n  status:\n    observedGeneration: 2\n    roleStatuses:\n    - name: prefill\n      availableReplicas: 1\n      readyReplicas: 1\n    - name: decode\n      availableReplicas: 0\n      readyReplicas: 0\nkind: List\nmetadata:\n  resourceVersion: ""\n`;
  const [y] = D.disaggObjects(list);
  assert.equal(y.metadata.generation, 2);
  assert.equal(y.spec.roles[1].spec.leaderWorkerTemplate.workerTemplate.spec.containers[0].resources.limits['nvidia.com/gpu'], '4');
  assert.deepEqual(ids(report(y)), ['critical:role-down']);
  assert.deepEqual(D.disaggObjects(JSON.stringify({ apiVersion: 'leaderworkerset.x-k8s.io/v1', kind: 'DisaggregatedSet', metadata: { name: 'other-group' } })), [], 'only the disaggregatedset.x-k8s.io group');
});

test('healthy: no findings; totals across sets and roles', () => {
  const r = report(withStatus(guideSet()), withStatus(guideSet({ name: 'b', slices: 1 })));
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.totals, { sets: 2, roles: 4, desiredReplicas: 15, availableReplicas: 15, gpusDesired: 30, gpusAvailable: 30, strandedGpus: 0 });
  const s = r.sets[0];
  assert.deepEqual([s.namespace, s.name, s.slices, s.targetRevision, s.desiredReplicas, s.gpusDesired], ['serving', 'b', 1, 'rev-b', 3, 6]);
  assert.deepEqual(r.sets[1].roles.map(x => [x.name, x.desired, x.available, x.ready, x.updated, x.minAvailable]), [['prefill', 8, 8, 8, 8, 8], ['decode', 4, 4, 4, 4, 4]]);
});

test('decode down to 1 of 4: the ready prefill it cannot feed are stranded GPUs (upstream semantics and the plain ratio)', () => {
  // as the controller counts it: prefill in the three slices without a ready decode are ready but not available
  const down = { prefill: { available: 2 }, decode: { ready: 1, available: 1 } };
  const r = report(withStatus(guideSet(), down, { conditions: [cnd('Available', 'False', 'GroupsNotReady'), cnd('Progressing', 'True', 'RolloutComplete'), cnd('MinimumReplicasAvailable', 'False', 'BelowMinimum', 'decode 1/4')] }));
  assert.deepEqual(ids(r), ['high:below-minimum:prefill', 'high:below-minimum:decode', 'high:pd-imbalance:decode', 'high:available-false'], 'MinimumReplicasAvailable is not repeated when the counts already say which role');
  const im = r.findings.find(f => f.id === 'pd-imbalance');
  assert.equal(im.strandedGpus, 6);
  assert.deepEqual(im.stranded, [{ role: 'prefill', unpaired: 6, excess: 0, replicas: 6, gpus: 6 }]);
  assert.match(im.message, /decode has 1 of 4 available; at the desired 8:4 prefill:decode ratio, stranded: 6 prefill replica\(s\), 6 GPU\(s\) \(6 ready with no ready partner in their revision and slice\)$/);
  const bp = r.findings[0], bd = r.findings[1];
  assert.match(bp.message, /prefill: 2 available, below its floor of 8 \(desired 8\); 8 are ready, 6 of them with no ready partner role/);
  assert.match(bp.action, /^prefill is up but unpaired: restore the other role/);
  assert.match(bd.action, /^Find why decode replicas are not Ready .*kubectl -n serving get pods/);
  assert.equal(r.totals.strandedGpus, 6);
  // a controller that counts every Ready prefill as available: the excess over what 1 decode feeds at 8:4
  const r2 = report(withStatus(guideSet(), { prefill: { min: 0 }, decode: { ready: 1, available: 1, min: 0 } }));
  const im2 = r2.findings.find(f => f.id === 'pd-imbalance');
  assert.deepEqual([im2.strandedGpus, im2.stranded[0].excess], [6, 6]);
  assert.match(im2.action, /Bring decode back to 4, or scale prefill down to the ratio and free 6 GPU\(s\)/);
  assert.deepEqual(ids(r2), ['high:pd-imbalance:decode', 'medium:degraded:decode']);
});

test('pd-imbalance threshold: under one stranded replica is no finding; one is', () => {
  // decode 4/4 but prefill 7/8: decode can serve 3.5 prefill-equivalents more than it gets: half a replica, not stranded
  const r = report(withStatus(guideSet(), { prefill: { ready: 7, available: 7, min: 6 } }));
  assert.deepEqual(ids(r), ['medium:degraded:prefill']);
  // decode 3/4 (above its floor of 3): 8 prefill against 6 it can feed → 2 stranded prefill GPUs
  const r2 = report(withStatus(guideSet(), { decode: { ready: 3, available: 3, min: 3 } }));
  assert.deepEqual(ids(r2), ['high:pd-imbalance:decode', 'medium:degraded:decode']);
  assert.equal(r2.totals.strandedGpus, 2);
  // the over-supplied role is decode: 4 GPUs each
  const r3 = report(withStatus(guideSet(), { prefill: { ready: 4, available: 4, min: 0 } }));
  assert.equal(r3.findings.find(f => f.id === 'pd-imbalance').strandedGpus, 8, '2 decode replicas beyond what 4 prefill feed, 4 GPUs each');
});

test('role-down: a role at 0 available is critical, with what waits unpaired', () => {
  const r = report(withStatus(guideSet(), { prefill: { available: 0 }, decode: { ready: 0, available: 0 } }));
  assert.deepEqual(ids(r), ['critical:role-down'], 'no below-minimum, imbalance or degraded on top of it');
  const f = r.findings[0];
  assert.deepEqual([f.roles, f.strandedGpus], [['prefill', 'decode'], 8]);
  assert.match(f.message, /decode has 0 of 4 ready; 8 ready prefill wait unpaired \(8 GPU\(s\)\)/);
  assert.match(f.action, /^Restore decode first/);
  // every role has Ready replicas, but in different revisions: nothing can serve
  const split = report(withStatus(guideSet(), { prefill: { available: 0 }, decode: { available: 0 } }));
  assert.match(split.findings[0].message, /none in a revision and slice where all roles do/);
  assert.equal(split.findings[0].strandedGpus, 24);
  assert.match(split.findings[0].action, /Finish or roll back the rollout/);
});

test('below-minimum from the condition alone; desiredReplicas from status (an external scaler) over spec', () => {
  const r = report(withStatus(guideSet(), { decode: { desired: 6, min: undefined } }, { conditions: [cnd('MinimumReplicasAvailable', 'False', 'BelowMinimum', 'decode below floor')] }));
  assert.equal(r.sets[0].roles[1].desired, 6);
  assert.deepEqual(ids(r), ['high:below-minimum', 'high:pd-imbalance:decode', 'medium:degraded:decode']);
  assert.match(r.findings[0].message, /MinimumReplicasAvailable is False \(BelowMinimum: decode below floor\)/);
});

test('mid-rollout with prefill fully updated and decode not: mixed-revision, with the share of crossing hand-offs', () => {
  const st = { prefill: { updated: 8 }, decode: { updated: 0 } };
  const r = report(withStatus(guideSet(), st, { targetRevision: 'rev-c', updatedSlices: 0, updatingSlices: 4 }));
  assert.deepEqual(ids(r), ['high:mixed-revision']);
  const f = r.findings[0];
  assert.deepEqual([f.crossShare, f.updated], [1, [{ role: 'prefill', share: 1 }, { role: 'decode', share: 0 }]]);
  assert.match(f.message, /mid-rollout to rev-c, prefill 100%, decode 0% updated; .* about 100% of KV hand-offs cross engine versions/);
  // roles rolling together (within the threshold) are not a finding
  const even = report(withStatus(guideSet(), { prefill: { updated: 4 }, decode: { updated: 2 } }, { updatingSlices: 2 }));
  assert.deepEqual(ids(even), []);
  const near = report(withStatus(guideSet(), { prefill: { replicas: 10, updated: 6 }, decode: { updated: 2 } }));
  assert.deepEqual(ids(near), ['high:mixed-revision'], '60% against 50% is over the 10-point threshold');
  assert.equal(near.findings[0].crossShare, 0.5);
  // different images mid-rollout are the rollout, not image skew
  const imgs = withStatus(guideSet(), st, { updatingSlices: 4 });
  container(imgs, 'decode').image = 'vllm/vllm-openai:v0.33.1';
  assert.ok(!ids(report(imgs)).some(x => /image-skew/.test(x)));
});

test('rollout-stalled: Progressing False mid-rollout or with a failure reason; the controller behind the spec', () => {
  const r = report(withStatus(guideSet(), { decode: { updated: 1 }, prefill: { updated: 2 } }, { updatingSlices: 1, conditions: [cnd('Progressing', 'False', 'ProgressDeadlineExceeded', 'slice 1 decode not ready after 600s')] }));
  assert.deepEqual(ids(r), ['medium:rollout-stalled']);
  assert.match(r.findings[0].message, /Progressing is False \(ProgressDeadlineExceeded: slice 1 decode not ready after 600s\) with the rollout unfinished/);
  // Progressing False after a finished rollout with a neutral reason is not a stall
  assert.deepEqual(ids(report(withStatus(guideSet(), {}, { conditions: [cnd('Progressing', 'False', 'Complete')] }))), []);
  const fail = report(withStatus(guideSet(), {}, { conditions: [cnd('Progressing', 'False', 'RolloutFailed')] }));
  assert.deepEqual(ids(fail), ['medium:rollout-stalled']);
  const behind = report(withStatus(guideSet({ generation: 4 }), {}, { observedGeneration: 3 }));
  assert.deepEqual(ids(behind), ['medium:rollout-stalled']);
  assert.match(behind.findings[0].message, /seen generation 3, the spec is at 4/);
});

test('canary: unsettled is medium, settled is info, and Available False during the hold is not an outage', () => {
  const canary = { dimension: 'Groups', percent: 25, settled: false, targetRevision: 'rev-d', baselineRevisions: ['rev-c'] };
  const conditions = [cnd('Available', 'False', 'CanaryHeld', 'partial canary'), cnd('Progressing', 'True', 'CanaryInProgress')];
  const r = report(withStatus(guideSet(), { prefill: { updated: 2 }, decode: { updated: 1 } }, { canary, conditions, targetRevision: 'rev-d' }));
  assert.deepEqual(ids(r), ['medium:canary']);
  assert.match(r.findings[0].message, /canary at 25% by Groups, not settled: rev-d against baseline rev-c/);
  const held = report(withStatus(guideSet(), { prefill: { updated: 2 }, decode: { updated: 1 } }, { canary: Object.assign({}, canary, { settled: true, baselineRevisions: [] }), conditions, targetRevision: 'rev-d' }));
  assert.deepEqual(ids(held), ['info:canary']);
  assert.match(held.findings[0].message, /settled .*baseline not yet recorded/);
  assert.equal(held.findings[0].settled, true);
  const av = report(withStatus(guideSet(), {}, { conditions: [cnd('Available', 'False', 'RolloutInProgress')] }));
  assert.deepEqual(ids(av), ['high:available-false']);
});

test('block size: decode on the engine default while prefill pins 16 (v0.34.0 changed the default 16 → 64)', () => {
  const ds = guideSet();
  setArg(ds, 'prefill', 'block-size', 16); setArg(ds, 'decode', 'block-size', null);
  const r = report(withStatus(ds));
  assert.deepEqual(ids(r), ['medium:block-size-mismatch']);
  const f = r.findings[0];
  assert.deepEqual(f.blockSizes, { prefill: 16, decode: 'default' });
  assert.match(f.message, /prefill 16, decode default .*from 16 to 64, vllm-project\/vllm#63231.*#59746.*#59747/);
  // both explicit and different: no note about the default
  setArg(ds, 'decode', 'block-size', 64);
  const r2 = report(ds);
  assert.doesNotMatch(r2.findings.find(x => x.id === 'block-size-mismatch').message, /63231/);
  // both default, different images outside a rollout: image skew, with the default's change named
  setArg(ds, 'prefill', 'block-size', null); setArg(ds, 'decode', 'block-size', null);
  container(ds, 'decode').image = 'vllm/vllm-openai:v0.33.1';
  const r3 = report(withStatus(ds));
  assert.deepEqual(ids(r3), ['info:image-skew']);
  assert.match(r3.findings[0].message, /every role takes the default --block-size, which changed in vLLM v0\.34\.0/);
});

test('pairing: KV connector, model and kv_role mismatches', () => {
  const ds = guideSet();
  setKv(ds, 'decode', { kv_connector: 'LMCacheConnectorV1' });
  assert.deepEqual(ids(report(withStatus(ds))), ['medium:connector-mismatch']);
  assert.match(report(ds).findings.find(f => f.id === 'connector-mismatch').message, /prefill NixlConnector, decode LMCacheConnectorV1/);
  const m = guideSet(); container(m, 'decode').args[0] = 'openai/gpt-oss-20b';
  assert.deepEqual(ids(report(withStatus(m))), ['high:model-mismatch']);
  const k = guideSet(); setKv(k, 'decode', { kv_role: 'kv_producer' });
  const kr = report(withStatus(k));
  assert.deepEqual(ids(kr), ['medium:kv-role:decode']);
  assert.match(kr.findings[0].message, /kv_role is kv_producer; a decode role should be kv_consumer or kv_both/);
  const both = guideSet(); setKv(both, 'prefill', { kv_role: 'kv_both' }); setKv(both, 'decode', { kv_role: 'kv_both' });
  assert.deepEqual(ids(report(withStatus(both))), [], 'kv_both is fine on either role');
  const none = guideSet(); const c = container(none, 'prefill'), i = c.args.indexOf('--kv-transfer-config'); c.args.splice(i, 2);
  assert.deepEqual(ids(report(withStatus(none))), ['medium:connector-mismatch', 'medium:kv-role:prefill']);
});

test('AMD: amd.com/gpu counted; multi-host roles count the leader and size − 1 workers', () => {
  const ds = guideSet({ image: 'rocm/vllm:rocm7.0_vllm0.34.0' });
  ds.metadata.labels['llm-d.ai/accelerator-vendor'] = 'amd';
  for (const r of ['prefill', 'decode']) for (const k of ['limits', 'requests']) { const res = container(ds, r).resources[k]; res['amd.com/gpu'] = res['nvidia.com/gpu']; delete res['nvidia.com/gpu']; }
  setKv(ds, 'prefill', { kv_buffer_device: 'cuda' });
  const r = report(withStatus(ds));
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.sets[0].roles.map(x => [x.resource, x.gpusPerReplica]), [['amd.com/gpu', 1], ['amd.com/gpu', 4]]);
  assert.equal(r.totals.gpusDesired, 24);
  // decode across two hosts: a leader with the engine args and 8 GPUs, one worker with 8
  const mh = guideSet();
  const lwt = mh.spec.roles[1].spec.leaderWorkerTemplate;
  lwt.size = 2;
  setArg(mh, 'decode', 'tensor-parallel-size', 16);
  lwt.leaderTemplate = JSON.parse(JSON.stringify(lwt.workerTemplate));
  for (const t of [lwt.leaderTemplate, lwt.workerTemplate]) for (const k of ['limits', 'requests']) t.spec.containers[0].resources[k]['nvidia.com/gpu'] = '8';
  lwt.workerTemplate.spec.containers[0].args = ['--worker'];
  const mr = report(withStatus(mh));
  assert.deepEqual([mr.sets[0].roles[1].size, mr.sets[0].roles[1].gpusPerReplica, mr.sets[0].roles[1].engine.tp], [2, 16, 16]);
  assert.deepEqual(mr.findings, []);
});

test('CLI: text and --json (no store), the usage error, and a file with no set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disagg-'));
  const f = path.join(dir, 'ds.json');
  fs.writeFileSync(f, JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [withStatus(guideSet(), { prefill: { min: 0 }, decode: { ready: 1, available: 1, min: 0 } })] }));
  const t = run(['disagg', f]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^1 DisaggregatedSet\(s\), 2 role\(s\): 9\/12 replicas available, 12\/24 GPUs; 6 GPU\(s\) stranded/);
  assert.match(t.stdout, /serving\/chat-pd {2}4 slice\(s\) {2}revision rev-b/);
  assert.match(t.stdout, /decode +1\/4 +available {2}ready 1 {2}updated 4 {2}4 GPU\/replica {2}TP 4 {2}block 128 {2}NixlConnector kv_consumer {2}openai\/gpt-oss-120b/);
  assert.match(t.stdout, /HIGH +pd-imbalance: .*\n +→ Bring decode back to 4/);
  // run in an empty directory: a store would show up there as fleet-data/
  const j = run(['disagg', f, '--json'], dir);
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout).disagg;
  assert.equal(out.totals.strandedGpus, 6);
  assert.deepEqual(out.findings.map(x => x.id), ['pd-imbalance', 'degraded']);
  assert.ok(!fs.existsSync(path.join(dir, 'fleet-data')), 'no store opened');
  const ok = path.join(dir, 'ok.yaml'); fs.writeFileSync(ok, GUIDE_TEXT);
  assert.match(run(['disagg', ok]).stdout, /INFO +no-status/);
  const healthy = path.join(dir, 'h.json'); fs.writeFileSync(healthy, JSON.stringify(withStatus(guideSet())));
  assert.match(run(['disagg', healthy]).stdout, /no P\/D findings/);
  const u = run(['disagg']);
  assert.equal(u.status, 1); assert.match(u.stderr, /fleetops disagg FILE\.\.\. \[--json\] +\(kubectl get disaggregatedsets -A -o json/);
  const none = path.join(dir, 'none.json'); fs.writeFileSync(none, JSON.stringify({ kind: 'List', items: [{ kind: 'Pod', metadata: { name: 'p' } }] }));
  const n = run(['disagg', none, '--json']);
  assert.equal(n.status, 1); assert.match(JSON.parse(n.stdout).error, /no DisaggregatedSet/);
  assert.match(run(['--help']).stdout, /fleetops disagg FILE\.\.\. \[--json\]/);
});
