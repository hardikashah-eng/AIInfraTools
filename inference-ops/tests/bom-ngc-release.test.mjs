// An NGC container tag (Triton Inference Server's tritonserver:24.05-trtllm-python-py3, the vLLM container's
// vllm:25.09-py3) carries the container's monthly release, YY.MM, not the version of the engine inside it. The BOM read
// it as "tensorrt-llm 24.05" / "vllm 24.05", so OSV advisories were matched against a version that does not exist (an
// advisory fixed in 0.10.0 read as fixed), and no "unknown engine version" note asked for the real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { engineOf, inventory, report } from '../src/bom.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REV = '0e9e39f249a16976918f6564b8830bc894c89659';
const manifest = (image, extra = '') => `apiVersion: apps/v1
kind: Deployment
metadata: {name: llama}
spec:
  template:
    spec:
      containers:
      - name: server
        image: ${image}
${extra}        args: ["--model", "meta-llama/Llama-3.1-8B-Instruct", "--revision", "${REV}", "--served-model-name", "llama"]
`;
const VLLM_CMD = '        command: ["python3", "-m", "vllm.entrypoints.openai.api_server"]\n';
// two OSV advisories, fixed in 0.10.0 (TensorRT-LLM) and 0.5.5 (vLLM): every 0.x release before those is affected
const OSV = { vulns: [
  { id: 'GHSA-test-trtllm', summary: 'test advisory', affected: [{ package: { name: 'tensorrt-llm', ecosystem: 'PyPI' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '0.10.0' }] }] }] },
  { id: 'GHSA-test-vllm', summary: 'test advisory', affected: [{ package: { name: 'vllm', ecosystem: 'PyPI' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '0.5.5' }] }] }] },
] };

test('an NGC container release is not read as the engine version', () => {
  for (const [image, engine, release] of [
    ['nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3', 'tensorrt-llm', '24.05'],
    ['nvcr.io/nvidia/tritonserver:24.05-vllm-python-py3', 'vllm', '24.05'],
    [`nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3@sha256:${'a'.repeat(64)}`, 'tensorrt-llm', '24.05'],
    ['registry.local:5000/mirror/tritonserver:25.01-vllm-python-py3', 'vllm', '25.01'],
    ['nvcr.io/nvidia/vllm:25.09-py3', 'vllm', '25.09'],
  ]) {
    const e = engineOf(image);
    assert.equal(e.engine, engine, image);
    assert.equal(e.version, null, image);
    assert.match(e.source, new RegExp(`NGC container release ${release.replace('.', '\\.')}`), image);
  }
  // engine images tagged with the engine's own version still read it, NGC-hosted ones included
  assert.equal(engineOf('nvcr.io/nvidia/tensorrt-llm/release:0.17.0').version, '0.17.0');
  assert.equal(engineOf('nvcr.io/nvidia/tensorrt-llm/release:1.0.0rc4').version, '1.0.0rc4');
  assert.equal(engineOf('vllm/vllm-openai:v0.11.2').version, '0.11.2');
  // an override still wins
  assert.deepEqual(engineOf('nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3', '0.10.0'), { engine: 'tensorrt-llm', version: '0.10.0', source: 'given' });
});

test('a Triton site gets an unknown-version note, not a made-up version matched against advisories', () => {
  const sites = {
    a: [{ name: 'a.yaml', text: manifest('nvcr.io/nvidia/tritonserver:24.05-vllm-python-py3', VLLM_CMD) }],
    b: [{ name: 'b.yaml', text: manifest('nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3') }],
  };
  const rows = inventory(sites);
  assert.deepEqual(rows.map(r => [r.site, r.engine, r.engineVersion]), [['a', 'vllm', null], ['b', 'tensorrt-llm', null]]);
  const r = report(rows, { advisories: OSV.vulns });
  assert.equal(r.counts.advisories, 0);
  assert.deepEqual(r.findings.filter(f => f.rule === 'bom/unknown-engine-version').map(f => f.sites[0]), ['a', 'b']);
  assert.ok(!r.findings.some(f => /24\.05 at/.test(f.message)), 'no finding names 24.05 as an engine version');
  // with the real version given, the advisory matches
  const given = report(inventory(sites, { versions: { b: '0.9.0' } }), { advisories: OSV.vulns });
  assert.deepEqual(given.advisories.map(a => [a.site, a.id, a.version]), [['b', 'GHSA-test-trtllm', '0.9.0']]);
});

test('aiinfra inference bom on a Triton manifest, end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bom-ngc-'));
  try {
    fs.writeFileSync(path.join(dir, 'b.yaml'), manifest('nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3'));
    fs.writeFileSync(path.join(dir, 'osv.json'), JSON.stringify(OSV));
    const run = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'bom', '--site', `b=${path.join(dir, 'b.yaml')}`, '--advisories', path.join(dir, 'osv.json'), '--json'], { encoding: 'utf8', cwd: ROOT });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(out.rows[0].engineVersion, null);
    assert.match(out.rows[0].engineSource, /NGC container release 24\.05/);
    assert.ok(out.findings.some(f => f.rule === 'bom/unknown-engine-version'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
