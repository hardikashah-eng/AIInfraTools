// drift --site files: a command line saved as args.txt (the layout docs/drift.md shows) is a command line, not a
// /metrics scrape; and a file nothing is read from is exit 2 naming it, not a site that drops out of the comparison
// while --fail exits 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromFile } from '../src/drift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const drift = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'drift', ...args], { encoding: 'utf8', cwd: ROOT });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-site-files-'));
const put = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const ex = f => path.join(ROOT, 'examples', f);

test('a .txt is a scrape only when its content is one', () => {
  const args = fromFile('vllm serve org/m --max-model-len 8192 --tool-call-parser hermes', 'args.txt');
  assert.equal(args.kind, 'args');
  assert.deepEqual(args.settings, { model: 'org/m', max_model_len: 8192, tool_call_parser: 'hermes' });
  assert.equal(fromFile('# HELP vllm:cache_config_info x\nvllm:cache_config_info{model_name="m",cache_dtype="fp8"} 1\n', 'metrics.txt').kind, 'metrics');
  assert.equal(fromFile('vllm:cache_config_info{model_name="m"} 1', 'x.txt').kind, 'metrics');
  assert.equal(fromFile('# HELP x y\nx 1\n', 'scrape.prom').kind, 'metrics', '.prom stays a scrape by name');
});

test('the shipped command lines saved as .txt give the same drift as .args, and --fail still fails', () => {
  const neo = put('neocloud.txt', fs.readFileSync(ex('drift-neocloud.args'), 'utf8'));
  const cloud = put('args.txt', fs.readFileSync(ex('drift-cloud.args'), 'utf8'));
  const asArgs = drift(['--site', `neocloud=${ex('drift-neocloud.args')}`, '--site', `cloud=${ex('drift-cloud.args')}`, '--json']);
  const asTxt = drift(['--site', `neocloud=${neo}`, '--site', `cloud=${cloud}`, '--json']);
  assert.equal(asTxt.status, 0, asTxt.stderr);
  assert.deepEqual(JSON.parse(asTxt.stdout), JSON.parse(asArgs.stdout));
  const r = JSON.parse(asTxt.stdout);
  assert.equal(r.models.length, 1);
  assert.deepEqual(r.models[0].sites, ['neocloud', 'cloud']);
  const ctx = r.models[0].diffs.find(d => d.key === 'max_model_len');
  assert.deepEqual(ctx.values, { neocloud: 32768, cloud: 131072 });
  assert.equal(drift(['--site', `neocloud=${neo}`, '--site', `cloud=${cloud}`, '--fail']).status, 3, 'behavior drift fails the gate');
});

test('args.txt,metrics.prom (the docs layout): the command line is read, not reported as defaults', () => {
  const cloud = put('cloud-args.txt', fs.readFileSync(ex('drift-cloud.args'), 'utf8'));
  const r = drift(['--site', `dc1=${ex('drift-dc1.yaml')}`, '--site', `cloud=${cloud},${ex('drift-cloud.prom')}`, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const keys = Object.fromEntries(JSON.parse(r.stdout).models[0].diffs.map(d => [d.key, d.values.cloud]));
  assert.equal(keys.tool_call_parser, 'pythonic');
  assert.ok(!('max_model_len' in keys), 'both sites set 131072: no drift');
});

test('bom reads the same files: an args.txt site is in the bill of materials, not missing from it', () => {
  const cloud = put('bom-args.txt', fs.readFileSync(ex('drift-cloud.args'), 'utf8'));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'bom', '--site', `cloud=${cloud}`, '--json'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
  const b = JSON.parse(r.stdout);
  assert.deepEqual(b.sites, ['cloud']);
  assert.equal(b.rows[0].model, 'meta-llama/Llama-3.3-70B-Instruct');
});

test('a file nothing is read from is exit 2 naming the site and the file', () => {
  const empty = put('empty.prom', '# HELP process_cpu_seconds_total x\nprocess_cpu_seconds_total 1\n');
  const r = drift(['--site', `dc1=${ex('drift-dc1.yaml')}`, '--site', `b=${empty}`, '--fail']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--site b: nothing read from .*empty\.prom.*vllm:cache_config_info/);
  const blank = put('blank.sh', '\n');
  const s = drift(['--site', `dc1=${ex('drift-dc1.yaml')}`, '--site', `c=${ex('drift-cloud.args')},${blank}`]);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /--site c: nothing read from .*blank\.sh/);
});
