import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, engineOf, loras, inventory, gatewayRoutes, cmpVersion, advisoriesOf, affects, matchAdvisories, findings, report, cyclonedx } from '../src/bom.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'bom', ...args], { encoding: 'utf8', cwd: ROOT });
const ex = f => path.join(ROOT, 'examples', f);
const D = 'a'.repeat(64);
const site = (name, text) => ({ [name]: [{ name: `${name}.args`, text }] });

test('engine and version from the image, an override, or nothing', () => {
  assert.deepEqual(engineOf('vllm/vllm-openai:v0.11.2'), { engine: 'vllm', version: '0.11.2', source: 'image tag' });
  assert.equal(engineOf(`vllm/vllm-openai:v0.11.2@sha256:${D}`).version, '0.11.2');
  assert.equal(engineOf(`vllm/vllm-openai@sha256:${D}`).source, 'image digest only');
  assert.equal(engineOf('vllm/vllm-openai:latest').source, 'image tag latest');
  assert.equal(engineOf('registry:5000/vllm-openai').source, 'image tag (none)');
  assert.equal(engineOf('lmsysorg/sglang:v0.5.1.post2').version, '0.5.1.post2');
  assert.equal(engineOf('nvcr.io/nvidia/tensorrt-llm/release:1.0.0rc4').engine, 'tensorrt-llm');
  assert.equal(engineOf('ghcr.io/huggingface/text-generation-inference:3.3.4').engine, 'tgi');
  assert.equal(engineOf('busybox:1.36').engine, 'unknown');
  assert.deepEqual(engineOf(null), { engine: 'vllm', version: null, source: 'no image' });
  assert.deepEqual(engineOf(`vllm/vllm-openai@sha256:${D}`, '0.11.2'), { engine: 'vllm', version: '0.11.2', source: 'given' });
  assert.equal(engineOf(null, 'sglang@v0.5.0').engine, 'sglang');
});

test('LoRA modules in every form', () => {
  assert.deepEqual(loras(undefined), []);
  assert.deepEqual(loras(true), []);
  assert.deepEqual(loras('a=/p/a b=/p/b'), [{ name: 'a', path: '/p/a' }, { name: 'b', path: '/p/b' }]);
  assert.deepEqual(loras('{"name":"x","path":"/p","base_model_name":"m"}'), [{ name: 'x', path: '/p', base: 'm' }]);
  assert.deepEqual(loras('{broken'), [{ name: '{broken', path: null }]);
  assert.deepEqual(loras('bare'), [{ name: 'bare', path: 'bare' }]);
});

test('versions compare like PEP 440; OSV ranges, versions and limits', () => {
  assert.equal(cmpVersion('0.10.1', '0.9.2'), 1);
  assert.equal(cmpVersion('v0.11', '0.11.0'), 0);
  assert.equal(cmpVersion('0.11.0rc1', '0.11.0'), -1);
  assert.equal(cmpVersion('0.11.0.dev3', '0.11.0a1'), -1);
  assert.equal(cmpVersion('0.11.0.post1', '0.11.0'), 1);
  assert.equal(cmpVersion('0.11.0rc2', '0.11.0rc1'), 1);
  assert.equal(cmpVersion('abc', 'abd'), -1);
  const r = events => ({ ranges: [{ type: 'ECOSYSTEM', events }] });
  assert.ok(affects(r([{ introduced: '0' }, { fixed: '0.8.5' }]), '0.8.4'));
  assert.ok(!affects(r([{ introduced: '0' }, { fixed: '0.8.5' }]), '0.8.5'));
  assert.ok(!affects(r([{ introduced: '0.9.0' }]), '0.8.0'));
  assert.ok(affects(r([{ introduced: '0.9.0' }, { last_affected: '0.9.2' }]), '0.9.2'));
  assert.ok(!affects(r([{ introduced: '0.9.0' }, { last_affected: '0.9.2' }]), '0.9.3'));
  assert.ok(!affects(r([{ introduced: '0' }, { limit: '1.0' }]), '1.0'));
  assert.ok(affects(r([{ introduced: '1.0' }, { fixed: '1.1' }, { introduced: '2.0' }]), '2.5'), 'a re-introduced range');
  assert.ok(!affects({ ranges: [{ type: 'GIT', events: [{ introduced: '0' }] }] }, '1.0'));
  assert.ok(affects({ versions: ['0.7.3'] }, '0.7.3'));
  assert.ok(!affects({}, '0.7.3'));
  assert.deepEqual(advisoriesOf(null), []);
  assert.equal(advisoriesOf({ vulns: [{ id: 'a' }] }).length, 1);
  assert.equal(advisoriesOf({ results: [{ vulns: [{ id: 'a' }] }, { vulns: [{ id: 'b' }] }] }).length, 2);
  assert.equal(advisoriesOf([{ id: 'a', affected: [] }, { id: 'b', affected: [] }]).length, 2);
  assert.deepEqual(advisoriesOf({ nothing: 1 }), []);
});

test('advisories match by package, ecosystem and version; the next fixed version is named', () => {
  const rows = [{ site: 's', served: 'm', engine: 'vllm', engineVersion: '0.10.1' }, { site: 't', served: 'm', engine: 'vllm', engineVersion: null }, { site: 'u', served: 'n', engine: 'sglang', engineVersion: '0.5.0' }];
  const adv = [
    { id: 'A', summary: 's', database_specific: { severity: 'MODERATE' }, affected: [{ package: { ecosystem: 'PyPI', name: 'vLLM' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '0.9.0' }, { introduced: '0.10.0' }, { fixed: '0.10.2' }] }] }] },
    { id: 'B', details: 'd', affected: [{ package: { ecosystem: 'npm', name: 'vllm' }, versions: ['0.10.1'] }] },
    { id: 'C', affected: [{ package: { name: 'sglang' }, versions: ['0.5.0'], ecosystem_specific: { severity: 'LOW' } }] },
    { id: 'D', affected: [{ package: { ecosystem: 'PyPI', name: 'vllm' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }] }] },
  ];
  const m = matchAdvisories(rows, adv);
  assert.deepEqual(m.map(x => `${x.id}@${x.site}`), ['A@s', 'D@s', 'C@u']);
  assert.equal(m[0].fixed, '0.10.2');
  assert.equal(m[1].fixed, null);
  assert.equal(m[2].severity, 'LOW');
  const f = findings(rows, m).findings.filter(x => x.rule === 'bom/advisory');
  assert.match(f.find(x => x.advisory === 'A').fix, /Upgrade vllm to 0.10.2/);
  assert.match(f.find(x => x.advisory === 'D').fix, /No fixed version/);
});

test('the inventory: sites, models, revisions, images, adapters, tasks; skew and unpinned parts', () => {
  const sites = Object.assign(
    site('a', `vllm serve org/m --revision r1 --served-model-name m --quantization fp8 --lora-modules x=/x`),
    site('b', `vllm serve org/m --served-model-name m`),
    site('c', `vllm serve /local/m --served-model-name local --task embed`),
  );
  sites.a[0] = { name: 'a.yaml', text: `kind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: vllm\n          image: vllm/vllm-openai:v0.11.0@sha256:${D}\n          command: [vllm, serve, org/m]\n          args: [--revision=r1, --served-model-name=m, --quantization=fp8, --lora-modules=x=/x]\n` };
  sites.b.push({ name: 'b.prom', text: 'vllm:cache_config_info{model_name="m",cache_dtype="fp8"} 1\n' });
  const rows = inventory(sites, { versions: { b: '0.10.0' } });
  const by = s => rows.find(r => r.site === s);
  assert.equal(by('a').revision, 'r1');
  assert.equal(by('a').digest, D);
  assert.deepEqual(by('a').loras, [{ name: 'x', path: '/x' }]);
  assert.equal(by('b').engineVersion, '0.10.0');
  assert.equal(by('b').kvCacheDtype, 'fp8');
  assert.equal(by('c').task, 'feature-extraction');
  const f = findings(rows).findings;
  const rules = f.map(x => `${x.rule}:${x.sites.join('+')}`).sort();
  assert.deepEqual(rules, ['bom/engine-skew:a+b', 'bom/model-skew:a+b', 'bom/precision-skew:a+b', 'bom/unknown-engine-version:c', 'bom/unpinned-revision:b']);
  // the same model and versions everywhere: no skew
  const same = inventory(Object.assign(site('x', 'vllm serve org/m --revision r'), site('y', 'vllm serve org/m --revision r')), { versions: { x: '1', y: '1' } });
  assert.deepEqual(findings(same).findings, []);
  // an engine version known at one site only is not called skew
  const half = inventory(Object.assign(site('x', 'vllm serve org/m --revision r'), site('y', 'vllm serve org/m --revision r')), { versions: { x: '1' } });
  assert.deepEqual(findings(half).findings.map(x => x.rule), ['bom/unknown-engine-version']);
  for (const [, [lvl]] of Object.entries(RULES)) assert.ok(['error', 'warning', 'note'].includes(lvl));
});

test('gateway routes: provider, endpoint host, region, self-hosted', () => {
  const cfg = { model_list: [
    { model_name: 'a', litellm_params: { model: 'hosted_vllm/org/m', api_base: 'http://vllm.dc1:8000/v1' }, model_info: { id: 'a1', region: 'eu-1' } },
    { model_name: 'b', litellm_params: { model: 'gpt-4.1' } },
    { model_name: 'c', litellm_params: { model: 'openai/x', api_base: 'os.environ/BASE' } },
    { model_name: 'd', litellm_params: { model: 'hosted_vllm/y', api_base: 'not a url' } },
  ] };
  const r = gatewayRoutes(cfg);
  assert.deepEqual(r.map(x => [x.provider, x.host, x.selfHosted]), [['hosted_vllm', 'vllm.dc1:8000', true], ['openai', null, false], ['openai', null, false], ['hosted_vllm', null, false]]);
  assert.equal(r[0].region, 'eu-1');
  assert.equal(r[0].id, 'a1');
  assert.throws(() => gatewayRoutes({}), /no model_list/);
});

test('CycloneDX 1.6: components deduplicated across sites, dependencies resolve, services, vulnerabilities, stable serial', () => {
  const sites = {
    a: [{ name: 'a.yaml', text: `kind: Pod\nspec:\n  containers:\n    - name: vllm\n      image: registry:5000/vllm/vllm-openai:v0.10.1\n      command: [vllm, serve, org/m]\n      args: [--revision, r1, --lora-modules, x=/x]\n` }],
    b: [{ name: 'b.yaml', text: `kind: Pod\nspec:\n  containers:\n    - name: vllm\n      image: vllm/vllm-openai@sha256:${D}\n      command: [vllm, serve, org/m]\n      args: [--revision, r1]\n` }],
    c: [{ name: 'c.args', text: 'vllm serve /mnt/m' }],
    d: [{ name: 'd.yaml', text: 'kind: Pod\nspec:\n  containers:\n    - name: x\n      image: busybox:1\n' }],
  };
  const rows = inventory(sites, { versions: { b: '0.10.1' } });
  const adv = [{ id: 'A', database_specific: { severity: 'weird' }, affected: [{ package: { name: 'vllm' }, versions: ['0.10.1'] }] }];
  const r = report(rows, { routes: gatewayRoutes({ model_list: [{ model_name: 'g', litellm_params: { model: 'hosted_vllm/org/m', api_base: 'http://h:1/v1' } }, { model_name: 'h', litellm_params: { model: 'bedrock/x' } }] }), advisories: adv });
  assert.equal(r.counts.advisories, 2);
  const bom = cyclonedx(r, { at: '2026-12-06T00:00:00Z', toolVersion: '9' });
  assert.equal(bom.specVersion, '1.6');
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(cyclonedx(r, { at: '2030-01-01T00:00:00Z' }).serialNumber, cyclonedx(r, { at: '2026-01-01T00:00:00Z' }).serialNumber, 'the serial does not depend on the time');
  const refs = new Set(bom.components.map(c => c['bom-ref']));
  const model = bom.components.find(c => c['bom-ref'] === 'model:org/m@r1');
  assert.deepEqual(model.properties.filter(p => p.name === 'aiinfra:site').map(p => p.value), ['a', 'b']);
  assert.equal(model.purl, 'pkg:huggingface/org/m@r1');
  assert.ok(bom.components.some(c => c.name === '/mnt/m' && !c.group && !c.purl));
  assert.ok(bom.components.find(c => c.type === 'container' && c.name === 'registry:5000/vllm/vllm-openai').purl.includes('@v0.10.1'));
  assert.equal(bom.components.find(c => c.type === 'container' && c.hashes).version, `sha256:${D}`);
  assert.ok(bom.components.some(c => c.name === 'busybox'));
  for (const d of bom.dependencies) { assert.ok(refs.has(d.ref), d.ref); for (const x of d.dependsOn) assert.ok(refs.has(x), x); }
  assert.ok(bom.dependencies.some(d => d.ref === 'engine:vllm@unknown'), 'an engine with no image depends on its model directly');
  assert.equal(bom.services.length, 2);
  assert.deepEqual(bom.services[0].endpoints, ['https://h:1']);
  assert.equal(bom.vulnerabilities.length, 1);
  assert.equal(bom.vulnerabilities[0].affects.length, 1);
  assert.equal(bom.vulnerabilities[0].ratings[0].severity, 'unknown');
  const bare = cyclonedx(report([]), { at: '2026-12-06T00:00:00Z' });
  assert.equal(bare.services, undefined);
  assert.equal(bare.vulnerabilities, undefined);
});

test('CLI: the example, CycloneDX output, --fail and --strict, usage errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bom-'));
  const cdx = path.join(dir, 'sub', 'bom.json');
  const base = ['--site', `dc1=${ex('bom-dc1.yaml')}`, '--site', `neocloud=${ex('bom-neocloud.yaml')}`, '--advisories', ex('bom-advisories.json')];
  const r = cli([...base, '--gateway', ex('residency-litellm.yaml'), '--policy', ex('residency-policy.yaml'), '--cyclonedx', cdx, '--at', '2026-12-06T00:00:00Z', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.kind, 'aiinfra.inference.bom');
  assert.deepEqual([j.counts.components, j.counts.skew, j.counts.advisories, j.counts.error], [3, 1, 1, 2]);
  assert.equal(JSON.parse(fs.readFileSync(cdx, 'utf8')).bomFormat, 'CycloneDX');
  assert.equal(cli([...base, '--fail']).status, 3);
  const t = cli([...base, '--cyclonedx', path.join(dir, 'b2.json')]);
  assert.match(t.stdout, /≠ llama-3.3-70b/);
  assert.match(t.stdout, /CycloneDX 1.6 BOM written/);
  const one = ['--site', `dc1=${ex('bom-dc1.yaml')}`];
  assert.equal(cli([...one, '--fail']).status, 0);
  assert.equal(cli([...one, '--engine-version', 'dc1=0.11.2', '--fail', '--strict']).status, 0);
  assert.equal(cli(['--site', `n=${ex('bom-neocloud.yaml')}`, '--fail', '--strict']).status, 3);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--site', 'nofile']).status, 2);
  assert.equal(cli([...one, '--engine-version', 'x']).status, 2);
  assert.equal(cli([...one, '--at', 'soon']).status, 2);
});
