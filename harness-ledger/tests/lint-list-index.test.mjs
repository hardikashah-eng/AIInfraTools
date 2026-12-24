// Prompt lint on a JSON list: `file#i` names the entry at index i of the file's list, even when entries before it are
// not requests (a response, a log line, a number) and are skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintFile } from '../src/lint.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const STATIC = 'Policy text that never changes. '.repeat(40);
const clean = { messages: [{ role: 'system', content: `Static rules. ${STATIC}` }, { role: 'user', content: 'q' }] };
const dated = { messages: [{ role: 'system', content: `Today is 2026-12-24T10:00:00Z. ${STATIC}` }, { role: 'user', content: 'q' }] };
const response = { id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: 'hi' } }] };

test('a skipped entry before a request does not shift the #i label onto the wrong request', () => {
  const R = lintFile('reqs.json', JSON.stringify([response, clean, dated]));
  assert.deepEqual(R.map(r => r.file), ['reqs.json#1', 'reqs.json#2']);
  assert.deepEqual(R.map(r => r.issues.length), [0, 1], 'the timestamp is in entry 2, not entry 1');
  assert.equal(R[1].issues[0].kind, 'timestamp');
});

test('wrapped requests ({ request }) and non-objects keep their own index too', () => {
  const R = lintFile('log.json', JSON.stringify([5, null, { request: dated }, 'text', clean]));
  assert.deepEqual(R.map(r => r.file), ['log.json#2', 'log.json#4']);
  assert.equal(R[0].issues[0].kind, 'timestamp');
});

test('a list with one request among other entries still names its index; a lone request keeps the bare name', () => {
  assert.deepEqual(lintFile('one.json', JSON.stringify([response, dated])).map(r => r.file), ['one.json#1']);
  assert.deepEqual(lintFile('solo.json', JSON.stringify([dated])).map(r => r.file), ['solo.json']);
  assert.deepEqual(lintFile('obj.json', JSON.stringify(dated)).map(r => r.file), ['obj.json']);
});

test('harness-ledger lint prints the index of the request that holds the issue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-list-index-'));
  try {
    const f = path.join(dir, 'reqs.json');
    fs.writeFileSync(f, JSON.stringify([response, clean, dated]));
    const r = spawnSync(process.execPath, [CLI, 'lint', f, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const J = JSON.parse(r.stdout);
    assert.deepEqual(J.results.filter(x => x.issues.length).map(x => path.basename(x.file)), ['reqs.json#2']);
    const t = spawnSync(process.execPath, [CLI, 'lint', f], { encoding: 'utf8' });
    assert.match(t.stdout, /reqs\.json#2 \(/);
    assert.doesNotMatch(t.stdout, /reqs\.json#1 \(/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
