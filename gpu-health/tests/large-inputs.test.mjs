// Inputs past ~125,000 samples: Math.max(...a) and push(...a) pass every element as an argument, and Node 22 throws
// "Maximum call stack size exceeded" above about that many. 200,000 samples is under 2 days of 8 GPUs at a 15 s scrape;
// the default window is 7 days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { analyze } from '../src/analyze.mjs';

const N = 200000, T0 = 1794484800, STEP = 15, here = path.dirname(fileURLToPath(import.meta.url));
// one GPU under a steady job, its framework peak rising to 150 GB on the last sample
const samples = () => Array.from({ length: N }, (_, i) => ({ t: T0 + i * STEP, node: 'n1', gpu: '0', vendor: 'nvidia', sku: 'B200', tensor: 0.5, sm: 0.8, dram: 0.4,
  memUsedGB: 160, memTotalGB: 180, frameworkPeakGB: i === N - 1 ? 150 : 100, tempC: 55, faults: [] }));
const jobs = [{ id: 'train-llm', class: 'training', start: T0, gpus: [{ node: 'n1', gpu: '0' }] }];

test("analyze takes 200,000 samples without --now, and a job's memory peak over all of them", () => {
  const a = analyze({ samples: samples(), jobs, cfg: loadConfig({}), windowDays: 40 });
  assert.equal(a.summary.window.to, T0 + (N - 1) * STEP);
  assert.equal(a.jobUsage.find(j => j.job === 'train-llm').memPeakGB, 150);
});

test('gpu-health analyze reads a samples file of 200,000 lines', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-health-large-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'samples.jsonl');
  fs.writeFileSync(f, samples().map(s => JSON.stringify(s)).join('\n') + '\n');
  const out = execFileSync(process.execPath, [path.join(here, '../tools/gpu-health.mjs'), 'analyze', '--samples', f, '--json', '--state', path.join(dir, 'state')], { encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.match(out, /"summary"/);
});
