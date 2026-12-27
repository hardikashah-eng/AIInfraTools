// data import: a count flag that cuts how many rows are stored (tracelens --top, azure-llm and acme --limit) is a usage
// error when it is not a whole number of 1 or more, and nothing is written. Before, the value went straight into the
// adapter and the import exited 0: tracelens --top abc stored the report with no op, kernel or roofline rows, and
// azure-llm --limit abc stored the whole file. A store dedupes on append, so rows stored past the count stay there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { importFlagError, importSource } from '../tools/cmd/data.mjs';
import { MemStore } from '../src/memstore.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const REPORT = path.join(here, 'fixtures', 'tracelens', 'llama-node1-before');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-count-flags-'));
const records = (store, kind) => JSON.parse(run(['data', 'query', kind, '--store', store, '--json']).stdout).records;

// five requests in the Azure LLM inference trace's columns (TIMESTAMP, ContextTokens, GeneratedTokens)
function azureCsv(dir) {
  const f = path.join(dir, 'azure.csv');
  fs.writeFileSync(f, ['TIMESTAMP,ContextTokens,GeneratedTokens', ...[1, 2, 3, 4, 5].map(i => `2023-11-16 18:15:4${i}.000000,${100 * i},${10 * i}`)].join('\n') + '\n');
  return f;
}

test('tracelens --top that is not a whole number of 1 or more: exit 2, the reason, and no kernel record stored', () => {
  for (const v of ['abc', '-3', '0', '2.5', null]) {
    const dir = tmp(), store = path.join(dir, 'store');
    try {
      const r = run(['data', 'import', 'tracelens', REPORT, '--store', store, '--top', ...(v == null ? [] : [v])]);
      assert.equal(r.status, 2, `--top ${v}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /fleetops data import tracelens: --top takes a whole number of rows per level, 1 or more/);
      assert.match(r.stderr, v == null ? /no value/ : new RegExp(`got "${v.replace('.', '\\.')}"`));
      assert.equal(r.stdout, '');
      assert.deepEqual(records(store, 'kernel'), [], `--top ${v} stored records`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('tracelens --top with --json: the error as JSON on stdout, exit 2', () => {
  const dir = tmp(), store = path.join(dir, 'store');
  try {
    const r = run(['data', 'import', 'tracelens', REPORT, '--store', store, '--top', 'abc', '--json']);
    assert.equal(r.status, 2);
    assert.deepEqual(JSON.parse(r.stdout), { error: 'fleetops data import tracelens: --top takes a whole number of rows per level, 1 or more (got "abc")' });
    assert.deepEqual(records(store, 'kernel'), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a usable --top reads as before: --top 1 keeps the largest op and kernel, and every timeline row', () => {
  const dir = tmp(), store = path.join(dir, 'store');
  try {
    const r = run(['data', 'import', 'tracelens', REPORT, '--store', store, '--top', '1', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const levels = records(store, 'kernel').reduce((m, x) => ({ ...m, [x.level]: (m[x.level] || 0) + 1 }), {});
    assert.equal(levels.op, 1); assert.equal(levels.kernel, 1); assert.equal(levels.timeline, 8);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('azure-llm and acme --limit that is not a whole number of 1 or more: exit 2 and nothing stored; --limit 2 stores 2', () => {
  const dir = tmp();
  try {
    const f = azureCsv(dir);
    for (const v of ['abc', '-3', '0', '2.5']) {
      const store = path.join(dir, `store-${v}`);
      const r = run(['data', 'import', 'azure-llm', f, '--store', store, '--limit', v]);
      assert.equal(r.status, 2, `--limit ${v}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /fleetops data import azure-llm: --limit takes a whole number of rows, 1 or more/);
      assert.deepEqual(records(store, 'request'), [], `--limit ${v} stored records`);
    }
    const ok = path.join(dir, 'store-ok');
    assert.equal(run(['data', 'import', 'azure-llm', f, '--store', ok, '--limit', '2']).status, 0);
    assert.equal(records(ok, 'request').length, 2);
    const acme = path.join(dir, 'store-acme');
    const r = run(['data', 'import', 'acme', path.join(here, 'fixtures', 'acme_trace.csv'), '--store', acme, '--limit', 'abc']);
    assert.equal(r.status, 2);
    assert.deepEqual(records(acme, 'job'), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('importSource refuses the same values before it writes, for callers other than the CLI (auto-detected files, bundles)', () => {
  const dir = tmp();
  try {
    const s = new MemStore();
    assert.throws(() => importSource(s, 'auto', [azureCsv(dir)], { limit: 'abc' }), /data import azure-llm: --limit takes a whole number of rows/);
    assert.throws(() => importSource(s, 'tracelens', [REPORT], { top: true }), /--top takes a whole number of rows per level, 1 or more \(no value\)/);
    assert.equal(s.query('request').length + s.query('kernel').length, 0);
    assert.equal(importFlagError('tracelens', { top: '30' }), null);
    assert.equal(importFlagError('tracelens', {}), null);
    assert.equal(importFlagError('vllm', { top: 'abc', limit: 'abc' }), null, 'a flag the source does not read is not checked');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
