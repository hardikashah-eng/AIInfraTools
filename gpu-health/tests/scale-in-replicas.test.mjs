import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { recommend } from '../src/savings.mjs';

// An inference service scales in by whole replicas: the scale-in action runs kubectl scale --replicas=N, which leaves
// N × gpusPerReplica GPUs. Sizing said "5 GPUs cover the peak" for 8 GPUs in 4-GPU replicas, then proposed
// --replicas=1 (Math.round(5 / 4)): 4 GPUs, below the peak it had just sized, while the savings counted 3 GPUs freed.
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'gpu-health.mjs');
const cfg = loadConfig({ pricePerGpuHour: { H200: 4 } });
const window = { from: 0, to: 7 * 24 * 3600 };
// one job's stats as efficiency.mjs gives them: 20% effective use, framework peak 45% of HBM → 0.54 GPU per GPU
const job = (G, gpusPerReplica) => ({
  job: { id: 'svc', class: 'inference', gpusPerReplica }, sku: 'H200', cls: 'underused',
  gpus: Array.from({ length: G }, (_, i) => ({ node: 'n1', gpu: String(i) })),
  st: { hours: 168, memPeakGB: 63.45, memTotalGB: 141, memSource: 'framework', effP50: 0.2, effP95: 0.2, tensorP50: 0.15, dramP50: 0.2, dramP95: 0.2 },
});

test('a target between replicas rounds up to a whole replica, not to the nearest one', () => {
  // 12 GPUs in 4-GPU replicas, need 0.54 × 12 = 6.5 → 7 GPUs → 2 replicas (8 GPUs), so 4 GPUs are freed, not 5
  const [r] = recommend([job(12, 4)], [], cfg, window);
  assert.equal(r.action, 'scale-in');
  assert.equal(r.replicas, 2);
  assert.equal(r.rightSize.target, 8);
  assert.equal(r.gpusFreed, 4);
  assert.equal(r.weekly, 4 * 4 * 168);
  assert.match(r.text, /2 replica\(s\) of 4 GPUs \(8 GPUs\) cover the observed peak/);
});

test('no scale-in when the needed replicas are all the replicas there are', () => {
  // 8 GPUs in 4-GPU replicas, need 0.54 × 8 = 4.3 → 5 GPUs → 2 replicas: nothing to free
  assert.deepEqual(recommend([job(8, 4)], [], cfg, window), []);
});

test('one-GPU replicas are unchanged', () => {
  const [r] = recommend([job(8, 1)], [], cfg, window);
  assert.equal(r.replicas, 5); assert.equal(r.gpusFreed, 3); assert.match(r.text, /5 GPU\(s\) cover the observed peak/);
});

test('end to end: analyze proposes no scale-in that would leave fewer GPUs than the peak needs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-replicas-'));
  try {
    const now = 1_795_089_600, lines = [];
    for (let t = now - 7 * 86400; t <= now; t += 600) for (let gpu = 0; gpu < 8; gpu++) lines.push(JSON.stringify({ t, site: 's', node: 'm1', gpu: String(gpu), vendor: 'nvidia', sku: 'H200',
      tensor: 0.15, sm: 0.3, dram: 0.2, memUsedGB: 70, memTotalGB: 141, frameworkPeakGB: 63.5, clockMHz: 1980, maxClockMHz: 1980, throttle: 0, tempC: 50, memTempC: 56, powerW: 300,
      eccSbeTotal: 1, eccDbeTotal: 0, remapPending: 0, remapFailed: 0, pcieWidth: 16, pcieWidthMax: 16, linkErrTotal: 0, faults: [] }));
    fs.writeFileSync(path.join(dir, 'samples.jsonl'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify([{ id: 'serve-llm', class: 'inference', namespace: 'serving', gpusPerReplica: 4, start: now - 8 * 86400,
      gpus: Array.from({ length: 8 }, (_, g) => ({ node: 'm1', gpu: String(g) })) }]));
    execFileSync(process.execPath, [CLI, 'analyze', '--state', path.join(dir, 'state'), '--samples', path.join(dir, 'samples.jsonl'), '--jobs', path.join(dir, 'jobs.json'), '--now', String(now)], { encoding: 'utf8' });
    const a = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'analysis.json'), 'utf8'));
    const scaleIn = a.recommendations.filter(r => r.action === 'scale-in');
    assert.deepEqual(scaleIn.map(r => [r.replicas, r.gpusFreed]), [], 'two 4-GPU replicas are what a 5-GPU peak needs');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
