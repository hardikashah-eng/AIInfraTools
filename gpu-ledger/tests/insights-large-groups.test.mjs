// Insights over a group of more than 125,000 rows: one user's job array of 150,000 single-GPU tasks, and a year of one
// model's hourly serving rows across 15 replicas. Before, the insights took a group's peak memory, largest GPU count,
// smallest replica and busiest hour with Math.max(...rows.map(f)) / Math.min(...), which passes every row as an
// argument, and Node 22 throws "Maximum call stack size exceeded" past about 125,000: `gpu-ledger insights` and
// `report` stopped with that error, exit 1, and printed nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger } from '../src/ledger.mjs';
import { insights } from '../src/insights.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'ledger.mjs'), run = promisify(execFile);
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000, H = 3600, DAY = 86400;
// list prices per GPU-hour, made up for the test: only their order matters (L40S cheaper than H100)
const PRICES = { currency: 'USD', default: { provider: 'onprem' }, gpus: { H100: { onprem: 2.5 }, L40S: { onprem: 0.9 } } };

test('insights over one user\'s 150,000-task job array: no crash, the same GPU-type and sharing advice', { timeout: 120000 }, async () => {
  const N = 150000, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-large-')), usage = path.join(dir, 'u.jsonl'), prices = path.join(dir, 'p.json');
  // ten-minute embedding tasks spread over 30 days; peak memory 20–26% of the GPU, SM active 12%
  const lines = [];
  for (let i = 0; i < N; i++) {
    const s = T0 + Math.floor(i * 30 * DAY / N);
    lines.push(JSON.stringify({ id: `e${i}`, cluster: 'a', provider: 'onprem', start: s, end: s + 600, gpus: 1, gpuType: 'H100', user: 'dave', name: 'embed-batch',
      group: `embed-${i}`, status: 'succeeded', util: { busy: 0.25, sm: 0.12, memPeak: 0.2 + (i % 7) / 100, idleLong: 0 } }));
  }
  fs.writeFileSync(usage, lines.join('\n') + '\n');
  fs.writeFileSync(prices, JSON.stringify(PRICES));
  const { stdout } = await run(process.execPath, [cli, 'insights', '--usage', usage, '--prices', prices, '--now', '2026-12-01', '--json'], { maxBuffer: 64 << 20 });
  const I = JSON.parse(stdout).insights, kind = k => I.find(x => x.kind === k);
  assert.ok(kind('gpu-type'), 'gpu-type insight');
  assert.match(kind('gpu-type').title, /fits on L40S instead of H100/);
  assert.match(kind('gpu-type').evidence, /^peak memory 26% of 80 GB/, 'the largest memPeak of all 150,000 rows');
  assert.ok(kind('share-gpu'), 'share-gpu insight');
  assert.match(kind('share-gpu').evidence, /^150000 single-GPU allocation\(s\).*each under 26% memory and 12% SM active/);
  assert.match(kind('share-gpu').title, /\(3 per GPU\)/, 'floor(1 / max(0.26 × 1.2, 0.12 × 1.3)) = 3');
});

test('insights over a year of one model\'s hourly serving rows (15 replicas, 131,400 rows): no crash, serving-scale found', () => {
  const recs = [], days = 365, reps = 15;
  for (let h = 0; h < days * 24; h++) {
    // diurnal traffic: busy hours carry 6× the quiet ones, and every replica stays up all day
    const tok = (h % 24 >= 8 && h % 24 < 20 ? 6 : 1) * 2e6;
    for (let r = 0; r < reps; r++) recs.push({ id: `s${h}-${r}`, cluster: 'a', provider: 'onprem', start: T0 + h * H, end: T0 + (h + 1) * H, gpus: 1, gpuType: 'H100',
      user: 'eve', name: 'chat-8b', group: `chat-8b-${r}`, status: 'succeeded', serving: { model: 'chat-8b', tokensOut: tok / reps, tokensIn: 4 * tok / reps, requests: tok / reps / 200 },
      util: { busy: 0.5, sm: 0.3, memPeak: 0.6, idleLong: 0 } });
  }
  assert.ok(recs.length > 125000);
  const L = ledger(recs, { now: T0 + days * DAY, prices: PRICES });
  const scale = insights(L).find(x => x.kind === 'serving-scale');
  assert.ok(scale, 'serving-scale insight');
  assert.equal(scale.title, 'chat-8b: more replicas than the traffic needs');
});
