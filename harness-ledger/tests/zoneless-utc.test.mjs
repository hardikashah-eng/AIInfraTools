// A time written without a zone reads as UTC on every machine: in --since, and in the timestamps an importer reads
// (TraceLab timing events, Langfuse and OTel string times, the doctor's request rows). Before, Date.parse read
// "2026-12-20T10:00" as the machine's local time, so a laptop in Los Angeles dropped calls a UTC server kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toSec, parseTime } from '../src/record.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'harness-ledger.mjs');
const run = (a, tz) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata'];

// two Claude Code calls, at 08:00 and 12:00 UTC (Claude Code writes its timestamps with a Z)
function claudeCode() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-tz-')), f = path.join(d, 'session.jsonl');
  const line = (id, t, input) => JSON.stringify({ type: 'assistant', sessionId: 's1', uuid: `u${id}`, timestamp: t,
    message: { id: `m${id}`, model: 'claude-sonnet-4-5', usage: { input_tokens: input, output_tokens: 10 } } });
  fs.writeFileSync(f, [line(1, '2026-12-20T08:00:00.000Z', 100), line(2, '2026-12-20T12:00:00.000Z', 200)].join('\n') + '\n');
  return f;
}

test('--since with a date and time but no zone is UTC on every machine', () => {
  const f = claudeCode();
  for (const tz of ZONES) {
    for (const since of ['2026-12-20T10:00', '2026-12-20 10:00:00', '2026-12-20T10:00:00.000Z', '2026-12-20T02:00-08:00']) {
      const r = run(['report', f, '--since', since, '--json'], tz);
      assert.equal(r.status, 0, `${tz} ${since}: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).totals.calls, 1, `${tz} --since ${since}: only the 12:00 UTC call is after 10:00 UTC`);
    }
  }
});

test('an imported timestamp with no zone is UTC on every machine', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-tz-')), f = path.join(d, 'trace.jsonl');
  fs.writeFileSync(f, JSON.stringify({ session_id: 't1', round_id: 'r1', provider: 'claude', model: 'claude-sonnet-4-5', input_tokens_total: 100,
    claude_cache_read_input_tokens: 0, claude_cache_creation_input_tokens: 0, output_tokens: 5, tools: [],
    timing_events: [{ event_type: 'user_message', timestamp: '2026-12-20 08:00:00' }, { event_type: 'assistant', timestamp: '2026-12-20 08:00:03' }] }) + '\n');
  for (const tz of ZONES) {
    const out = path.join(d, `calls-${tz.replace('/', '-')}.jsonl`), r = run(['import', f, '--out', out], tz);
    assert.equal(r.status, 0, r.stderr);
    const c = JSON.parse(fs.readFileSync(out, 'utf8').trim());
    assert.equal(c.t, Date.UTC(2026, 11, 20, 8) / 1000, `${tz}: 08:00 with no zone is 08:00 UTC`);
    assert.equal(c.durS, 3);
  }
});

test('toSec: zone-less date-times are UTC; a zone, a date alone, epoch numbers and junk read as before', () => {
  const at = Date.UTC(2026, 11, 20, 10) / 1000;
  assert.equal(toSec('2026-12-20T10:00'), at);
  assert.equal(toSec('2026-12-20 10:00:00'), at);
  assert.equal(toSec('2026-12-20T10:00:00.250'), at + 0.25);
  assert.equal(toSec(' 2026-12-20T10:00:00 '), at);
  assert.equal(toSec('2026-12-20T10:00:00Z'), at);
  assert.equal(toSec('2026-12-20T02:00:00-08:00'), at);
  assert.equal(toSec('2026-12-20'), Date.UTC(2026, 11, 20) / 1000, 'a date alone was already UTC');
  assert.equal(toSec(at * 1000), at);
  assert.equal(toSec(String(at)), at);
  assert.equal(toSec('not a time'), null);
  assert.ok(Number.isNaN(parseTime('2026-12-20T25:00')), 'an impossible hour stays unreadable');
});
