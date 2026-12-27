// `fleetops data import requests` on a gateway log past ~125,000 rows. The parser takes up to 5,000,000 rows, but the
// import placed relative times with Math.max(0, ...rows), which passes every row as an argument: Node 22 throws
// "Maximum call stack size exceeded" above about 125,000, so a day of gateway logs at 1.5 requests/s (129,600 rows)
// failed with that error unless --start was given. Both tests fail that way on the spread version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', maxBuffer: 1 << 26 });
const N = 200000, STEP = 0.5; // 200,000 requests, one every 0.5 s: 27.8 hours of one gateway at 2 requests/s

test('a LiteLLM-style log of 200,000 requests imports, ending at the file time (--t) as a short one does', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-req-large-')), f = path.join(d, 'litellm.jsonl'), store = path.join(d, 's');
  const t0 = Date.parse('2026-12-01T00:00:00Z'), lines = [];
  for (let i = 0; i < N; i++) {
    const s = t0 + i * STEP * 1000;
    lines.push(JSON.stringify({ startTime: new Date(s).toISOString(), endTime: new Date(s + 4200).toISOString(), usage: { prompt_tokens: 1000 + (i % 7), completion_tokens: 200 } }));
  }
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const end = Date.parse('2026-12-02T12:00:00Z') / 1000;
  const r = run(['data', 'import', 'requests', f, '--pool', 'chat', '--t', '2026-12-02T12:00:00Z', '--store', store]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`request: ${N} written`));
  const s = JSON.parse(run(['data', 'summary', '--store', store, '--json']).stdout).summary.request;
  assert.equal(s.records, N);
  assert.equal(s.to, end, 'the last request lands at the file time');
  assert.equal(s.from, end - (N - 1) * STEP, 'the first lands its offset earlier');
});

test('a CSV of 200,000 requests with offsets only ends at the file time (--t), as a short one does', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-req-large-')), f = path.join(d, 'gw.csv'), store = path.join(d, 's');
  const rows = ['timestamp,input_tokens,output_tokens,cached_tokens,ttft_s,queue_s,e2e_s,session'];
  for (let i = 0; i < N; i++) rows.push(`${i * STEP},${1000 + (i % 7)},200,,0.3,,4.2,`);
  fs.writeFileSync(f, rows.join('\n') + '\n');
  const end = Date.parse('2026-12-02T00:00:00Z') / 1000;
  const r = run(['data', 'import', 'requests', f, '--t', '2026-12-02T00:00:00Z', '--store', store]);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(run(['data', 'summary', '--store', store, '--json']).stdout).summary.request;
  assert.equal(s.records, N);
  assert.equal(s.to, end, 'the last request lands at the file time');
  assert.equal(s.from, end - (N - 1) * STEP, 'the first lands its offset earlier');
});
