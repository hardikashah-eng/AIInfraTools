// --max-cut (ttft-timeout) and --max-reject (token-limits) are bounds on a share of recorded traffic. They are checked
// on the counts, not on the rounded percentage the report prints: rounded first, a share just over the bound read as
// equal to it and passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, requestsFromRecords, replayTtft } from '../src/ttft-timeout.mjs';
import { requestsFromRows, replayLimits } from '../src/token-limits.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'hybrid.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-rounding-'));
const write = (name, value) => { const f = path.join(tmp, name); fs.writeFileSync(f, JSON.stringify(value)); return f; };

// 96 successful streams on deployment a, one of them with first content at 1.5 s: a 1 s deadline cuts 1 of 96 = 1.04 %
const streams = [
  ...Array.from({ length: 95 }, (_, i) => ({ request: `r${i}`, deployment: 'a', firstContentMs: 500, elapsedMs: 4000, outcome: 'succeeded' })),
  { request: 'slow', deployment: 'a', firstContentMs: 1500, elapsedMs: 4000, outcome: 'succeeded' },
];
const ttftConfig = { model_list: [{ model_name: 'g', litellm_params: { model: 'x', stream_ttft_timeout: 1 }, model_info: { id: 'a' } }], router_settings: { num_retries: 1 } };

test('ttft-timeout: a value that cuts 1 of 96 streams (1.04 %) is over a 1 % --max-cut', () => {
  const r = replayTtft({ requests: requestsFromRecords(streams), config: readConfig(ttftConfig) }, { sweep: [1, 2], maxCutPct: 1 });
  const d = r.deployments[0];
  assert.equal(d.rows[0].falseCuts, 1);
  assert.equal(d.rows[0].falseCutPct, 1); // shown to one decimal, as before
  assert.equal(d.recommended.timeoutS, 2);
  const f = r.findings.find(x => x.id === 'below-p99');
  assert.equal(f.severity, 'error');
  assert.match(f.message, /cut 1 of 96 successful streams/);
  assert.match(f.advice, /^Use 2 s/);
  // exactly at the bound still passes: 1 cut of 100 streams is 1 %
  const hundred = [...streams, ...Array.from({ length: 4 }, (_, i) => ({ request: `x${i}`, deployment: 'a', firstContentMs: 500, elapsedMs: 4000, outcome: 'succeeded' }))];
  const at = replayTtft({ requests: requestsFromRecords(hundred) }, { sweep: [1, 2], maxCutPct: 1 });
  assert.equal(at.deployments[0].recommended.timeoutS, 1);
});

test('ttft-timeout CLI: --fail exits 3 on the configured value that cuts 1.04 %', () => {
  const p = spawnSync(process.execPath, [CLI, 'ttft-timeout', '--input', write('streams.json', streams), '--config', write('ttft-config.json', ttftConfig), '--sweep', '1,2', '--fail'], { encoding: 'utf8' });
  assert.equal(p.status, 3, p.stdout + p.stderr);
  assert.match(p.stdout, /error\s+below-p99/);
});

// 199 requests a minute apart; the first has 5,000 input tokens, so itpm 1000 rejects 1 of 199 = 0.5025 %
const rows = Array.from({ length: 199 }, (_, i) => ({ t: 1767000000 + i * 60, deployment: 'a', input: i === 0 ? 5000 : 100, output: 50, maxTokens: 100, status: 'success' }));

test('token-limits: limits that reject 1 of 199 requests (0.5025 %) are over a 0.5 % --max-reject', () => {
  const r = replayLimits({ requests: requestsFromRows(rows) }, { itpm: 1000, otpm: 100000 });
  const d = r.deployments[0];
  assert.equal(d.replay.rejected, 1);
  assert.equal(d.replay.rejectedPct, 0.5); // shown to two decimals, as before
  const f = r.findings.find(x => x.id === 'rejects-traffic');
  assert.ok(f, 'rejects-traffic finding');
  assert.equal(f.severity, 'error');
  assert.equal(r.verdict, 'errors');
  // exactly at the bound still passes: 1 rejection in 200 requests is 0.5 %
  const at = replayLimits({ requests: requestsFromRows([...rows, { ...rows[1], t: rows[198].t + 60 }]) }, { itpm: 1000, otpm: 100000 });
  assert.equal(at.findings.filter(x => x.id === 'rejects-traffic').length, 0);
});

test('token-limits CLI: --fail exits 3 when the limits reject 0.5025 %', () => {
  const p = spawnSync(process.execPath, [CLI, 'token-limits', '--input', write('rows.json', rows), '--itpm', '1000', '--otpm', '100000', '--fail'], { encoding: 'utf8' });
  assert.equal(p.status, 3, p.stdout + p.stderr);
  assert.match(p.stdout, /error\s+rejects-traffic/);
});
