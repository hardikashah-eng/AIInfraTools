// fleetops query ask "… since DATE TIME": a time of day with seconds is the window's start, not a silent last 24 h.
// The normalizer once appended ":00" to any value ending in two-digit pairs, so 02:00:30 became 02:00:30:00, which
// does not parse, and the question was answered over the 24 h up to the latest record with no note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { loadExample } from '../src/query/example.mjs';
import { ask } from '../src/query/ask.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-ask-since-'));
const store = new DataStore(dir);
loadExample(store);
const START = Date.parse('2026-12-01T02:00:30Z') / 1000;

test('since a date and time with seconds starts the window at that second', () => {
  for (const q of ['TTFT since 2026-12-01T02:00:30', 'TTFT since 2026-12-01 02:00:30', 'TTFT since 2026-12-01T02:00:30Z']) {
    const a = ask(store, q);
    assert.ok(a.window.between, `${q}: a bounded window, not SINCE 1d (${JSON.stringify(a.window)})`);
    assert.equal(a.window.between[0], START, q);
    assert.ok(a.runs.length && a.runs.every(r => /BETWEEN "2026-12-01T02:00:30Z"/.test(r.query)), `${q}: ${a.runs.map(r => r.query).join(' / ')}`);
    assert.ok(a.interpretation.some(x => x.startsWith('When:') && x.includes('2026-12-01 02:00 UTC')), a.interpretation.join('\n'));
  }
});

test('since a date and time without seconds still reads as before', () => {
  assert.equal(ask(store, 'TTFT since 2026-12-01T02:00').window.between[0], Date.parse('2026-12-01T02:00:00Z') / 1000);
  assert.equal(ask(store, 'TTFT since 2026-12-01T02:00Z').window.between[0], Date.parse('2026-12-01T02:00:00Z') / 1000);
  assert.equal(ask(store, 'TTFT since 2026-11-30').window.between[0], Date.parse('2026-11-30T00:00:00Z') / 1000);
});

test('a date and time it cannot read says so instead of answering over the last 24 h in silence', () => {
  const a = ask(store, 'TTFT since 2026-12-01T02:00:61');
  assert.deepEqual(a.window, { since: 86400 });
  assert.ok(a.notes.some(n => n.includes('"since 2026-12-01t02:00:61" is not a date and time this reads') && n.endsWith('using the last 24 h')), a.notes.join('\n'));
  assert.ok(a.interpretation.some(x => x.startsWith('When: the last 24 h')), a.interpretation.join('\n'));
});

test('the CLI answers over the asked window', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/fleetops.mjs'), 'query', 'ask', 'TTFT since 2026-12-01 02:00:30', '--store', dir, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(r.stdout).ask;
  assert.equal(a.window.between[0], START);
});
