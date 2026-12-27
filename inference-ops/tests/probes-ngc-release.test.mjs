// An NGC container's tag is its monthly release (nvcr.io/nvidia/vllm:25.09-py3), not the vLLM version inside it, so
// the probe checks must not read it as vLLM 25.9.0 and judge /health_generate (vLLM 0.35 and later) against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as probes from '../src/probes.mjs';

const { versionOf, fromManifests, checkEngine, SOURCES } = probes;
const ngcReleaseOf = image => probes.ngcReleaseOf(image);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NGC = 'nvcr.io/nvidia/vllm:25.09-py3';
const http = (p, t = {}) => ({ httpGet: { path: p, port: 8000 }, ...t });
const container = (image, readinessProbe, extra = {}) => ({
  name: 'engine', image, command: ['vllm', 'serve'], args: ['m', ...(extra.args || [])],
  startupProbe: http('/health', { periodSeconds: 10, failureThreshold: 90 }), readinessProbe, livenessProbe: http('/health'),
});
const deploy = c => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd' }, spec: { template: { spec: { terminationGracePeriodSeconds: 90, containers: [c] } } } });
const check = c => { const es = fromManifests(deploy(c), 'x.yaml'); assert.equal(es.length, 1); return checkEngine(es[0]); };
const ids = r => r.findings.map(f => f.id).sort();

test('an NGC release tag gives no vLLM version; engine-version tags read as before', () => {
  for (const img of [NGC, 'nvcr.io/nvidia/vllm:25.01-py3', `${NGC}@sha256:${'a'.repeat(64)}`, 'registry.internal:5000/mirror/vllm:25.09-py3', 'nvcr.io/nvidia/tritonserver:24.05-vllm-python-py3']) {
    assert.equal(versionOf(img), null, img);
  }
  assert.equal(ngcReleaseOf(NGC), '25.09');
  assert.equal(ngcReleaseOf('registry.internal:5000/mirror/vllm:25.09-py3'), '25.09');
  assert.deepEqual(versionOf('vllm/vllm-openai:v0.35.0'), [0, 35, 0]);
  assert.deepEqual(versionOf('reg:5000/vllm/vllm-openai:v0.35.1-cu130'), [0, 35, 1]);
  assert.equal(ngcReleaseOf('vllm/vllm-openai:v0.35.0'), null);
  // a YY.MM-looking tag with no NGC mark (registry, tritonserver name or -py3) is still read as written
  assert.deepEqual(versionOf('myco/vllm:24.05'), [24, 5, 0]);
  assert.equal(ngcReleaseOf('myco/vllm:24.05'), null);
});

test('NGC vLLM with /health readiness: no /health_generate advice from a made-up 25.9.0; the version is reported unknown', () => {
  const r = check(container(NGC, http('/health')));
  assert.equal(r.engine.version, null);
  assert.deepEqual(ids(r), ['version-unknown']);
  const f = r.findings[0];
  assert.equal(f.severity, 'info');
  assert.equal(f.probe, 'image');
  assert.match(f.message, /25\.09 is the NGC container's release/);
  assert.match(f.message, /not judged either way/);
  assert.equal(f.source, SOURCES.ngc);
});

test('NGC vLLM with /health_generate readiness: no claim either way, as for any unknown version', () => {
  const r = check(container(NGC, http('/health_generate', { timeoutSeconds: 10 })));
  assert.deepEqual(ids(r), ['version-unknown']);
  // a missing readiness probe gets the plain /health advice, not /health_generate
  const m = check({ ...container(NGC, undefined) });
  assert.deepEqual(ids(m), ['readiness-missing', 'version-unknown']);
  assert.doesNotMatch(m.findings.find(f => f.id === 'readiness-missing').advice, /health_generate/);
});

test('a worker gets no version note; other images keep their findings', () => {
  const w = check(container(NGC, http('/health'), { args: ['--headless'] }));
  assert.ok(!w.findings.some(f => f.id === 'version-unknown'));
  assert.deepEqual(ids(check(container('vllm/vllm-openai:v0.35.0', http('/health')))), ['health-generate-available']);
  assert.deepEqual(ids(check(container('ghcr.io/llm-d/llm-d-cuda:v0.8.0', http('/health')))), []);
});

test('the CLI shows the NGC engine with no version and the note', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probes-ngc-'));
  const file = path.join(dir, 'ngc.json');
  fs.writeFileSync(file, JSON.stringify(deploy(container(NGC, http('/health')))));
  const run = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'probes', '--profile', file, ...args], { encoding: 'utf8' });
  const text = run([]);
  assert.equal(text.status, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /25\.9\.0/);
  assert.doesNotMatch(text.stdout, /health-generate-available/);
  assert.match(text.stdout, /version-unknown/);
  const json = JSON.parse(run(['--json']).stdout);
  assert.equal(json.engines[0].version, null);
  assert.equal(json.verdict, 'ok');
  fs.rmSync(dir, { recursive: true, force: true });
});
