// JSON files saved with a UTF-8 byte order mark (Windows PowerShell 5.1's -Encoding UTF8, Notepad's "UTF-8 with BOM")
// read the same as without one, in every CLI flag that takes a JSON file. They used to fail with "Unexpected token",
// and ttft-timeout took a BOM'd OTLP export for a records file and failed with "expected a list of attempts".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripBom, readJson, readText } from '../src/read-json.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(here, '..', 'examples', f);
const TOOL = f => path.join(here, '..', 'tools', f);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'read-json-bom-'));
// No SKEW_* from the caller's shell leaks into a run.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SKEW_')));
const run = (tool, ...args) => spawnSync(process.execPath, [TOOL(tool), ...args], { encoding: 'utf8', env, timeout: 20000 });
// A copy of an example file with a UTF-8 BOM (EF BB BF) in front.
const bom = (f, text = fs.readFileSync(EX(f), 'utf8')) => {
  const dst = path.join(tmp, `bom-${path.basename(f)}`);
  fs.writeFileSync(dst, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
  return dst;
};
const ok = r => { assert.equal(r.status, 0, r.stderr); return r.stdout; };

test('stripBom drops one leading U+FEFF only', () => {
  assert.equal(stripBom('\uFEFF{"a":1}'), '{"a":1}');
  assert.equal(stripBom('{"a":1}'), '{"a":1}');
  assert.equal(stripBom('\uFEFF\uFEFF{}'), '\uFEFF{}');
  assert.equal(stripBom(''), '');
});

test('readJson parses a BOM file and names the file on a parse error', () => {
  assert.deepEqual(readJson(bom('dynamo-synthetic-known-offsets.json')), JSON.parse(fs.readFileSync(EX('dynamo-synthetic-known-offsets.json'), 'utf8')));
  assert.equal(readText(bom('ttft-attempts.csv')), readText(EX('ttft-attempts.csv')));
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{oops');
  assert.throws(() => readJson(bad), e => e.message.startsWith(`${bad}: `));
});

test('hybrid doctor: a BOM --input and --sites give the same report', () => {
  const plain = ok(run('hybrid.mjs', 'doctor', '--input', EX('litellm-v2-trace.json'), '--sites', EX('litellm-sites.json'), '--json'));
  const withBom = ok(run('hybrid.mjs', 'doctor', '--input', bom('litellm-v2-trace.json'), '--sites', bom('litellm-sites.json'), '--json'));
  assert.deepEqual(JSON.parse(withBom), JSON.parse(plain));
});

test('hybrid diagnose: a BOM evidence file gives the same report', () => {
  const plain = ok(run('hybrid.mjs', 'diagnose', '--input', EX('path-evidence.json')));
  assert.deepEqual(JSON.parse(ok(run('hybrid.mjs', 'diagnose', '--input', bom('path-evidence.json')))), JSON.parse(plain));
});

test('hybrid ttft-timeout: a BOM OTLP export is still read as OTLP, and a BOM --sites file is read', () => {
  const plain = JSON.parse(ok(run('hybrid.mjs', 'ttft-timeout', '--input', EX('ttft-litellm-trace.json'), '--sites', EX('ttft-sites.json'), '--json')));
  const withBom = JSON.parse(ok(run('hybrid.mjs', 'ttft-timeout', '--input', bom('ttft-litellm-trace.json'), '--sites', bom('ttft-sites.json'), '--json')));
  assert.equal(withBom.source, 'litellm-otlp');
  assert.deepEqual(withBom, plain);
});

test('hybrid ttft-timeout and token-limits: a BOM .json --config is read', () => {
  const cfg = path.join(tmp, 'ttft.json');
  fs.writeFileSync(cfg, JSON.stringify({ model_list: [] }));
  const plain = JSON.parse(ok(run('hybrid.mjs', 'ttft-timeout', '--input', EX('ttft-attempts.csv'), '--config', cfg, '--json')));
  const bomCfg = path.join(tmp, 'bom-cfg.json');
  fs.writeFileSync(bomCfg, '\uFEFF' + JSON.stringify({ model_list: [] }));
  assert.deepEqual(JSON.parse(ok(run('hybrid.mjs', 'ttft-timeout', '--input', EX('ttft-attempts.csv'), '--config', bomCfg, '--json'))), plain);
  const limits = JSON.parse(ok(run('hybrid.mjs', 'token-limits', '--input', EX('token-limits-requests.csv'), '--config', cfg, '--json')));
  assert.deepEqual(JSON.parse(ok(run('hybrid.mjs', 'token-limits', '--input', EX('token-limits-requests.csv'), '--config', bomCfg, '--json'))), limits);
});

test('hybrid lint: a BOM --rules file is read', () => {
  const rules = path.join(tmp, 'rules.json');
  fs.writeFileSync(rules, '\uFEFF{"allow_content": true}');
  const plain = path.join(tmp, 'rules-plain.json');
  fs.writeFileSync(plain, '{"allow_content": true}');
  assert.deepEqual(JSON.parse(ok(run('hybrid.mjs', 'lint', '--input', EX('lint-trace.json'), '--rules', rules, '--json'))),
    JSON.parse(ok(run('hybrid.mjs', 'lint', '--input', EX('lint-trace.json'), '--rules', plain, '--json'))));
});

test('hybrid dynamo: a BOM --known offsets file is read', () => {
  const args = ['dynamo', '--dynamo', EX('dynamo-synthetic-request-trace.jsonl'), '--otlp', EX('dynamo-synthetic-otlp.json'), '--json'];
  const plain = JSON.parse(ok(run('hybrid.mjs', ...args, '--known', EX('dynamo-synthetic-known-offsets.json'))));
  assert.deepEqual(JSON.parse(ok(run('hybrid.mjs', ...args, '--known', bom('dynamo-synthetic-known-offsets.json')))), plain);
});

test('fix-skew: a BOM --known file is read; an unreadable one is a usage error (exit 2), not exit 1', () => {
  const args = [EX('dynamo-synthetic-otlp.json'), '--dry-run', '--json'];
  const plain = JSON.parse(ok(run('fix-skew.mjs', ...args, '--known', EX('dynamo-synthetic-known-offsets.json'))));
  assert.deepEqual(JSON.parse(ok(run('fix-skew.mjs', ...args, '--known', bom('dynamo-synthetic-known-offsets.json')))), plain);
  const bad = path.join(tmp, 'bad-known.json');
  fs.writeFileSync(bad, '{oops');
  for (const known of [bad, path.join(tmp, 'missing.json')]) {
    const r = run('fix-skew.mjs', ...args, '--known', known);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /^--known: /);
    assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
  }
});

test('skew-corrector: an unreadable --known file is a usage error (exit 2), not a stack trace', () => {
  const bad = path.join(tmp, 'bad-known2.json');
  fs.writeFileSync(bad, '{oops');
  const r = run('skew-corrector.mjs', '--port', '0', '--known', bad);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^--known \(or SKEW_KNOWN\): /);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
});

test('skew-corrector: a BOM --known file is read and the service starts', async () => {
  const child = spawn(process.execPath, [TOOL('skew-corrector.mjs'), '--port', '0', '--known', bom('dynamo-synthetic-known-offsets.json')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  try {
    await new Promise((resolve, reject) => {
      child.stderr.on('data', d => { err += d; if (/skew-corrector on :\d+/.test(err)) resolve(); });
      child.on('exit', code => reject(new Error(`exited ${code} before listening:\n${err}`)));
    });
  } finally {
    await new Promise(r => { if (child.exitCode != null) return r(); child.on('exit', r); child.kill('SIGTERM'); });
  }
});
