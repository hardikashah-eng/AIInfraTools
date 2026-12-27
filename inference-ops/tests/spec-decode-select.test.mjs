// spec-decode --select: every matcher is read or refused (none silently dropped), and values reach PromQL escaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools', 'inference.mjs');
const cli = args => spawnSync(process.execPath, [TOOL, 'spec-decode', ...args], { encoding: 'utf8', cwd: ROOT });

// the example scrape, plus a second model on the same server whose drafts are accepted far less often
function twoModels() {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'spec-decode-after.prom'), 'utf8');
  const other = src.split('\n').filter(l => l && l[0] !== '#').map(l => {
    const r = l.replace(/model_name="llama-3\.1-8b"/, 'model_name="qwen"');
    if (!l.startsWith('vllm:spec_decode_num_accepted_tokens_per_pos')) return r;
    const i = r.lastIndexOf(' ');
    return r.slice(0, i + 1) + String(Math.round(Number(r.slice(i + 1)) * 0.3));
  });
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'spec-select-')), 'two.prom');
  fs.writeFileSync(f, src + '\n' + other.join('\n') + '\n');
  return f;
}

test('a bare name=value (quotes eaten by the shell) selects the model, as name="value" does', () => {
  const f = twoModels();
  const run = sel => { const r = cli(['--metrics', f, ...(sel ? ['--select', sel] : []), '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout).measured.acceptance; };
  const quoted = run('model_name="llama-3.1-8b"'), all = run(null);
  assert.notDeepEqual(quoted, all, 'the two models differ, so pooling them shows');
  assert.deepEqual(run('model_name=llama-3.1-8b'), quoted);
  assert.deepEqual(run("model_name='llama-3.1-8b'"), quoted);
  assert.deepEqual(run('{model_name="llama-3.1-8b"}'), quoted);
});

test('matchers that cannot be honoured are refused, not dropped', () => {
  const f = twoModels();
  for (const [sel, why] of [['model_name!="qwen"', /only = matchers/], ['model_name=~"llama.*"', /only = matchers/],
    ['model_name="a" engine="0"', /can't read/], ['model_name=', /can't read/], ['model_name="a",model_name="b"', /given twice/]]) {
    const r = cli(['--metrics', f, '--select', sel]);
    assert.equal(r.status, 2, `${sel}: ${r.stdout}`);
    assert.match(r.stderr, why, sel);
  }
});

test('--prom: a value with a quote, a backslash or a newline stays one exact matcher in the query', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('query'); seen.push(q);
    const result = q.includes('by (position)') ? [0, 1].map(p => ({ metric: { position: String(p) }, value: [0, String([700, 400][p])] }))
      : q.includes('num_drafts') ? [{ metric: {}, value: [0, '1000'] }] : [{ metric: {}, value: [0, '12'] }];
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    // the PromQL string "a\"b\\c" is the value a"b\c; written back escaped, never as a"b\c or a cut-off "a\"
    const p = spawn(process.execPath, [TOOL, 'spec-decode', '--prom', `http://127.0.0.1:${srv.address().port}`, '--select', String.raw`model_name="a\"b\\c",pool="x\ny"`, '--json']);
    let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    assert.equal(await new Promise(r => p.on('close', r)), 0, err + out);
    assert.equal(seen.length, 3);
    for (const q of seen) assert.ok(q.includes(String.raw`{model_name="a\"b\\c",pool="x\ny"}`), q);
  } finally { srv.close(); }
});

test('promString and promSelector escape what PromQL strings require', async () => {
  const { matchers, promString, promSelector } = await import('../src/commands/spec-decode.mjs');
  assert.equal(promString('plain'), '"plain"');
  assert.equal(promString('a"b\\c\nd'), String.raw`"a\"b\\c\nd"`);
  // a value can't add a matcher of its own
  const sel = { model_name: 'x",model_name=~".*' };
  assert.equal(promSelector(sel), String.raw`model_name="x\",model_name=~\".*"`);
  assert.deepEqual(matchers(promSelector(sel)), sel, 'what is written reads back as the same value');
  assert.deepEqual(matchers(true), {});
});
