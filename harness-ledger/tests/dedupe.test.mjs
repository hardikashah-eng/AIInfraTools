// Reading the same record twice merges it into one record, unchanged: a file named twice, a folder and a file in it,
// or an export read beside its source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call, dedupe } from '../src/record.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'harness-ledger.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const twice = c => [c, structuredClone(c)];

test('dedupe: a record without a time keeps no time (not 0, which is 1970)', () => {
  const c = call({ t: null, harness: 'langfuse', session: 's', id: 'g1', output: 5 });
  const [r] = dedupe(twice(c));
  assert.equal(r.t, null);
  const { t: _t, ...noKey } = c;                                     // a record written without the key at all
  assert.equal(dedupe(twice(noKey))[0].t, null);
  assert.equal(dedupe([c, { ...c, t: 1797760800 }])[0].t, 1797760800, 'a time from either copy is kept');
  assert.equal(dedupe([{ ...c, t: 1797760900 }, { ...c, t: 1797760800 }])[0].t, 1797760800, 'the earlier of two times');
});

test('dedupe: tool calls without an id are not added again when the same record is read twice', () => {
  const c = call({ t: 1797760800, harness: 'langfuse', session: 's', id: 'g1', output: 5,
    toolCalls: [{ name: 'search', argHash: 'a1' }, { name: 'search', argHash: 'a1' }, { name: 'fetch', argHash: 'b2' }, { name: 'Read', id: 't1', argHash: 'c3' }] });
  const [r] = dedupe([...twice(c), structuredClone(c)]);
  assert.equal(r.toolCalls.length, 4, 'two identical calls stay two, read three times');
  assert.deepEqual(r.toolCalls.map(x => x.name), ['search', 'search', 'fetch', 'Read']);
  // A later line of the same response that adds a call still adds it.
  const more = { ...structuredClone(c), toolCalls: [...structuredClone(c.toolCalls), { name: 'fetch', argHash: 'd4' }] };
  assert.equal(dedupe([c, more])[0].toolCalls.length, 5);
  // Lines that each carry a different id-less call (one content block per line) still add up.
  const a = call({ t: 1, harness: 'h', session: 's', id: 'x', toolCalls: [{ name: 'search', argHash: 'a1' }] });
  const b = call({ t: 1, harness: 'h', session: 's', id: 'x', toolCalls: [{ name: 'fetch', argHash: 'b2' }] });
  assert.deepEqual(dedupe([a, b])[0].toolCalls.map(x => x.name), ['search', 'fetch']);
});

test('CLI: the same calls file read twice gives the same calls, and --since keeps a call with no time', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-dd-')), src = path.join(d, 'lf.json'), out = path.join(d, 'calls.jsonl');
  // A Langfuse export: one generation without a start time, one with; tool calls without ids.
  fs.writeFileSync(src, JSON.stringify([
    { id: 'gen-1', type: 'GENERATION', traceId: 'tr-1', sessionId: 's-1', model: 'gpt-4o', usage: { input: 1000, output: 50 }, output: { toolCalls: [{ name: 'search', arguments: '{"q":"a"}' }] } },
    { id: 'gen-2', type: 'GENERATION', traceId: 'tr-1', sessionId: 's-1', model: 'gpt-4o', startTime: new Date(Date.now() - 3600e3).toISOString(),
      usage: { input: 1200, output: 40 }, output: { toolCalls: [{ name: 'search', arguments: '{"q":"b"}' }, { name: 'search', arguments: '{"q":"b"}' }] } }]));
  assert.equal(run(['import', src, '--format', 'langfuse', '--out', out]).status, 0);
  const once = fs.readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const r = run(['import', out, out, '--since', '7d']); assert.equal(r.status, 0, r.stderr);
  const again = r.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(again.length, 2, 'the call with no time is not dropped by --since');
  assert.deepEqual(again, once);
});
