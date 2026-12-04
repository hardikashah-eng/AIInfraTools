import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canon, classOf, words, fromArgs, fromManifest, fromManifests, fromMetrics, fromFile, siteSettings, siteEntries, compare, why } from '../src/drift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'drift', ...args], { encoding: 'utf8', cwd: ROOT });

test('names, classes, words', () => {
  assert.equal(canon('--kv-cache-dtype'), 'kv_cache_dtype');
  assert.equal(canon('cache_dtype'), 'kv_cache_dtype', 'the metrics label and the flag are one setting');
  assert.equal(classOf('tool_call_parser'), 'behavior'); assert.equal(classOf('max_num_seqs'), 'capacity'); assert.equal(classOf('port'), 'other');
  assert.deepEqual(words(`vllm serve m \\\n  --a "x y" --b='{"k": 1}' --c "q\\"d" e\\ f ''`), ['vllm', 'serve', 'm', '--a', 'x y', '--b={"k": 1}', '--c', 'q"d', 'e f', '']);
  assert.match(why('enable_auto_tool_choice'), /agents break/); assert.equal(why('max_num_seqs'), null);
});

test('engine args: positional model, values, =, booleans, --no-', () => {
  const s = fromArgs(words('vllm serve org/m --tp 4 --max-model-len=8192 --enable-prefix-caching --no-enable-chunked-prefill --gpu-memory-utilization 0.9 --x True'), 'img:1');
  assert.deepEqual(s, { model: 'org/m', tensor_parallel_size: 4, max_model_len: 8192, enable_prefix_caching: true, enable_chunked_prefill: false, gpu_memory_utilization: 0.9, x: true, image: 'img:1' });
  const py = fromArgs(words('python3 -m vllm.entrypoints.openai.api_server --model org/m'));
  assert.equal(py.model, 'org/m');
});

test('Kubernetes manifests: the vLLM container, args with spaces split', () => {
  const doc = { spec: { template: { spec: { initContainers: [], containers: [{ name: 'side', image: 'envoy' }, { name: 'e', image: 'vllm/vllm-openai:v1', command: ['vllm', 'serve', 'm'], args: ['--max-num-seqs 64', '--seed=1'] }] } } } };
  assert.deepEqual(fromManifest(doc), { model: 'm', max_num_seqs: 64, seed: 1, image: 'vllm/vllm-openai:v1' });
  assert.throws(() => fromManifest({ kind: 'Service' }), /no container/);
});

test('metrics: vllm:cache_config_info per model', () => {
  const m = fromMetrics('vllm:cache_config_info{model_name="a",cache_dtype="fp8",enable_prefix_caching="True",num_gpu_blocks="10",num_cpu_blocks="None"} 1\nvllm:other{model_name="a"} 2\nvllm:cache_config_info{block_size="16"} 1');
  assert.deepEqual(m.a, { kv_cache_dtype: 'fp8', enable_prefix_caching: true, num_gpu_blocks: 10, num_cpu_blocks: null });
  assert.deepEqual(m.model, { block_size: 16 });
  assert.equal(fromFile('vllm:cache_config_info{model_name="a"} 1', 'x.txt').kind, 'metrics');
  assert.equal(fromFile('kind: Deployment\nspec:\n  containers:\n    - image: vllm\n', 'd.yaml').kind, 'manifest');
  assert.equal(fromFile('{"containers":[{"image":"vllm","args":["--seed","2"]}]}', 'd.json').settings.seed, 2);
  assert.equal(fromFile('a: 1\n---\nspec:\n  containers:\n    - image: vllm\n      args: ["--seed", "3"]\n', 'd.yaml').settings.seed, 3, 'multi-document YAML');
  assert.equal(fromFile('vllm serve m --seed 4', 'cmd').kind, 'args');
});

test('comparing sites: explicit vs default is drift, reported vs unknown is not, derived values never', () => {
  const a = siteSettings('a', [{ kind: 'args', settings: { model: 'm', max_model_len: 8192, tool_call_parser: 'hermes' } }, { kind: 'metrics', perModel: { srv: { kv_cache_dtype: 'auto', block_size: 16, num_gpu_blocks: 100 } } }]);
  const b = siteSettings('b', [{ kind: 'args', settings: { model: 'm', served_model_name: 'srv', max_model_len: 4096, kv_cache_dtype: 'fp8' } }]);
  const c = siteSettings('c', [{ kind: 'args', settings: { model: 'm', served_model_name: 'srv', max_model_len: 8192, tool_call_parser: 'hermes', enforce_eager: true } }, { kind: 'metrics', perModel: { srv: { num_gpu_blocks: 7, block_size: 16 } } }]);
  assert.equal(a.model, 'srv'); assert.ok(a.reported.has('block_size'));
  const [r] = compare([a, b, c]);
  assert.deepEqual(r.sites, ['a', 'b', 'c']);
  const keys = r.diffs.map(d => d.key);
  assert.deepEqual(keys, ['kv_cache_dtype', 'max_model_len', 'tool_call_parser', 'enforce_eager']);
  assert.equal(r.behavior, 3); assert.equal(r.capacity, 1);
  assert.ok(!keys.includes('num_gpu_blocks') && !keys.includes('block_size'));
  const other = siteSettings('o', [{ kind: 'args', settings: { model: 'm', served_model_name: 'srv', api_server_count: 2 } }]);
  assert.ok(!compare([a, other])[0].diffs.some(d => d.key === 'api_server_count'));
  assert.ok(compare([a, other], { includeOther: true })[0].diffs.some(d => d.key === 'api_server_count' && d.class === 'other'));
  // two served names: two groups, unless --model joins them
  const d = siteSettings('d', [{ kind: 'args', settings: { model: 'other', max_model_len: 1 } }]);
  assert.equal(compare([a, d]).length, 2);
  assert.equal(compare([a, d], { model: 'x' }).length, 1);
  assert.throws(() => siteSettings('e', [{ kind: 'metrics', perModel: { p: {}, q: {} } }]), /pick one with --model/);
  assert.equal(siteSettings('e', [{ kind: 'metrics', perModel: { 'org/p': { seed: 1 }, q: {} } }], 'p').settings.seed, 1);
});

test('the CLI on the example, as a CI gate', () => {
  const args = ['--site', 'dc1=examples/drift-dc1.yaml', '--site', 'neocloud=examples/drift-neocloud.args', '--site', 'cloud=examples/drift-cloud.args,examples/drift-cloud.prom'];
  const r = cli(args);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /llama-3\.3-70b: 3 sites \(dc1, neocloud, cloud\), \d+ settings compared; 4 change behavior, 4 change capacity/);
  assert.match(r.stdout, /tool_call_parser +behavior +llama3_json +\(default\) +pythonic/);
  assert.match(r.stdout, /kv_cache_dtype +behavior +\(default\) +fp8 +auto/);
  assert.doesNotMatch(r.stdout, /num_gpu_blocks|block_size|port/);
  assert.equal(cli(args.concat('--fail')).status, 3);
  const j = JSON.parse(cli(args.concat('--all', '--json')).stdout);
  assert.equal(j.behaviorDiffs, 4);
  assert.ok(j.models[0].diffs.every(d => d.key !== 'port'), 'ports differ by design');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-')), f = path.join(d, 'same.args');
  fs.writeFileSync(f, 'vllm serve m --max-model-len 8192');
  assert.equal(cli(['--site', `a=${f}`, '--site', `b=${f}`, '--fail']).status, 0);
  assert.match(cli(['--site', `a=${f}`, '--site', `b=${f}`]).stdout, /no drift/);
  assert.equal(cli(['--site', `a=${f}`]).status, 2);
  assert.equal(cli(['--site', f, '--site', f]).status, 2);
});

test('a kubectl List with several engines: one entry per model, scrapes joined by served name', () => {
  const dep = (name, image, args) => ({ kind: 'Deployment', metadata: { name }, spec: { template: { spec: { containers: [{ name: 'c', image, args }] } } } });
  const list = { kind: 'List', items: [dep('embed', 'ghcr.io/hf/tei:1', ['--model-id', 'bge']), dep('small', 'vllm/vllm-openai:v1', ['--model', 'org/small', '--max-model-len', '8192']),
    dep('big', 'vllm/vllm-openai:v1', ['--model', 'org/big', '--served-model-name', 'big', '--max-model-len', '131072'])] };
  assert.deepEqual(fromManifests(list).map(x => x.model), ['org/small', 'org/big'], 'the vLLM containers, not the embedder');
  assert.equal(fromManifests({ spec: { containers: [{ image: 'tgi', args: ['--port', '1'] }] } })[0].port, 1, 'no vLLM container: the first one');
  const m = { kind: 'metrics', perModel: { big: { kv_cache_dtype: 'fp8' }, other: { kv_cache_dtype: 'auto' } } };
  const e = siteEntries('a', [{ kind: 'manifest', list: fromManifests(list), settings: null }, m]);
  assert.deepEqual(e.map(x => x.model).sort(), ['big', 'org/small', 'other']);
  assert.equal(e.find(x => x.model === 'big').settings.kv_cache_dtype, 'fp8', 'the scrape joins the deployment with its served name');
  assert.ok(e.find(x => x.model === 'big').reported.has('kv_cache_dtype'));
  assert.deepEqual(siteEntries('a', [{ kind: 'manifest', list: fromManifests(list) }], 'big').map(x => x.model), ['big']);
  assert.deepEqual(siteEntries('a', [{ kind: 'manifest', list: fromManifests(list) }], 'small').map(x => x.model), ['org/small'], 'a repo suffix picks too');
  assert.throws(() => siteEntries('a', [{ kind: 'manifest', list: fromManifests(list) }], 'nope'), /serves org\/small, big, not nope/);
  assert.throws(() => siteSettings('a', [{ kind: 'manifest', list: fromManifests(list) }]), /pick one with --model/);
  const b = siteEntries('b', [{ kind: 'args', settings: fromArgs(words('vllm serve org/big --served-model-name big --max-model-len 32768')) }]);
  const [big] = compare(e.concat(b)).filter(x => x.model === 'big');
  assert.deepEqual(big.diffs.map(d => d.key), ['max_model_len']);
});

test('the CLI on a kubectl List', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-list-')), list = path.join(d, 'all.yaml'), other = path.join(d, 'other.args');
  fs.writeFileSync(list, ['apiVersion: v1', 'kind: List', 'items:',
    '  - kind: Deployment', '    spec: { template: { spec: { containers: [ { name: v, image: vllm/vllm-openai:v1, args: ["--model", "org/a", "--max-model-len", "8192"] } ] } } }',
    '  - kind: Deployment', '    spec: { template: { spec: { containers: [ { name: v, image: vllm/vllm-openai:v1, args: ["--model", "org/b", "--max-model-len", "131072"] } ] } } }', ''].join('\n'));
  fs.writeFileSync(other, 'vllm serve org/b --max-model-len 32768');
  const r = cli(['--site', `dc1=${list}`, '--site', `cloud=${other}`, '--fail']);
  assert.equal(r.status, 3, 'the second deployment in the list drifts');
  assert.match(r.stdout, /org\/b: 2 sites \(dc1, cloud\)[\s\S]*max_model_len +behavior +131072 +32768/);
});
