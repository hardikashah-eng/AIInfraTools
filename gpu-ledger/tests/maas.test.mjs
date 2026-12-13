// Alibaba MaaS 2026 (cluster-trace-v2026-maas): the importer, and what the trace exposed in the ledger. Rows are
// synthetic, in the trace's exact columns (instance_daily exported to CSV).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { maas, maasRow } from '../src/adapters.mjs';
import { gpuKey, GPU_SPECS } from '../src/core.mjs';
import { ledger, groupBy } from '../src/ledger.mjs';
import { insights } from '../src/insights.mjs';
import { reportText } from '../src/export.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ledger.mjs');
const HEAD = 'day,instance_id,app_id,model_id,base_id,cluster_id,site_id,gpu_type,workload,model_arch,params_b,pd_role,gpu_count,gpu_hours,samples,zero_samples,sm_util,gpu_mem_util,cpu_usage,mem_usage,base_arch,variant_arch,gpu_mem_alloc';
// a hex digest that happens to contain "A10" and "B200", as an anonymized GPU type can
const GPU = 'gpu_2c76bc8a0add06cc9ccdfb9ca9e2a10fb2008d3e';
const row = o => {
  const r = Object.assign({ day: 3, instance_id: 'instance_aa', app_id: 'app_chat', model_id: 'b_chat', base_id: 'base_x', cluster_id: 'cluster_1', site_id: 'site_1', gpu_type: GPU, workload: 'online',
    model_arch: 'dense', params_b: 70, pd_role: 'fused', gpu_count: 8, gpu_hours: 192, samples: 4320, zero_samples: 432, sm_util: 27, gpu_mem_util: 88, cpu_usage: 12, mem_usage: 300,
    base_arch: 'dense', variant_arch: 'dense', gpu_mem_alloc: 640 }, o);
  return HEAD.split(',').map(k => r[k]).join(',');
};
const csv = (...rows) => [HEAD, ...rows].join('\n') + '\n';

test('a row: relative day, GPU-hours kept exactly, fractional GPU equivalents, busy from the duty cycle, SM while busy', () => {
  const [r] = maas(csv(row({ gpu_count: 0.5, gpu_hours: 6 })), { origin: 1_700_000_000 });
  assert.equal(r.start, 1_700_000_000 + 3 * 86400);
  assert.equal(r.end - r.start, 12 * 3600, '6 GPU-h on half a GPU is 12 hours');
  assert.equal(r.gpus, 0.5);
  assert.equal(r.util.busy, 0.9);
  assert.equal(r.util.sm, 0.27 / 0.9);
  assert.equal(r.util.smAlloc, 0.27);
  assert.equal(r.util.smSource, 'gpu_util');
  assert.equal(r.util.memMean, 0.88);
  assert.equal(r.util.memPeak, undefined, 'a mean is never used as a peak');
  assert.equal(r.useCase, 'inference');
  assert.deepEqual(r.labels, { workload: 'online', pdRole: 'fused', modelArch: 'dense', paramsB: 70, gpuMemAllocGiB: 640, instance: 'instance_aa' });
  assert.equal(r.team, 'app_chat'); assert.equal(r.name, 'b_chat'); assert.equal(r.project, 'base_x'); assert.equal(r.cluster, 'cluster_1'); assert.equal(r.region, 'site_1');
  assert.equal(r.gpuType, GPU, 'the anonymized type is kept');
});

test('NULLs, placeholders and rows that carry no allocation', () => {
  const recs = maas(csv(
    row({ workload: 'offline', base_id: '-', sm_util: '\\N', gpu_mem_util: '', params_b: '\\N', pd_role: '\\N' }),
    row({ samples: 0, zero_samples: 0 }),
    row({ gpu_count: 0 }), row({ gpu_hours: '\\N' }), row({ day: '\\N' }),
    row({ gpu_hours: 400, gpu_count: 8 }),
  ));
  assert.equal(recs.length, 3);
  assert.deepEqual(recs.skipped, { noGpus: 2, noTime: 1 });
  const [off, nosamples, capped] = recs;
  assert.equal(off.useCase, 'batch-inference'); assert.equal(off.project, null); assert.equal(off.util.sm, undefined); assert.equal(off.util.memMean, undefined);
  assert.equal(off.labels.pdRole, undefined); assert.equal(off.labels.paramsB, undefined);
  assert.equal(nosamples.util, undefined, 'no samples: utilization unknown, not zero');
  assert.equal(capped.end - capped.start, 86400, 'a segment never runs past its day');
  assert.equal(maasRow({ day: 1, gpu_count: 1, gpu_hours: 1, samples: 10, zero_samples: 10, sm_util: 5 }).util.sm, 0, 'never busy: SM while busy is 0');
});

test('anonymized GPU types are never matched to a real GPU; real names still are', () => {
  assert.equal(gpuKey(GPU), GPU);
  assert.equal(gpuKey('unknown_0f3a9b10c2d4e5f6a7b8'), 'unknown_0f3a9b10c2d4e5f6a7b8');
  assert.equal(gpuKey('deadbeefa100b200cafe'), 'deadbeefa100b200cafe');
  assert.ok(!GPU_SPECS[gpuKey(GPU)]);
  for (const [s, k] of [['NVIDIA-H100-80GB-HBM3', 'H100'], ['NVIDIA GB200', 'GB200'], ['NVIDIA-A10G', 'A10'], ['NVIDIA-A100-SXM4-80GB', 'A100'], ['H100SXM', 'H100'], ['AMD Instinct MI300X', 'MI300X'], ['Tesla T4', 'T4'], ['NVIDIA L4', 'L4']])
    assert.equal(gpuKey(s), k, s);
});

test('the ledger on the trace: totals, idle, roles by label, coverage says busy is a duty cycle', () => {
  const recs = maas(csv(
    row({ instance_id: 'i1', gpu_hours: 192, zero_samples: 432 }),                                  // online, busy 90%
    row({ instance_id: 'i2', pd_role: 'prefill', gpu_hours: 48, gpu_count: 2, zero_samples: 0 }),  // prefill, busy 100%
    row({ instance_id: 'i3', workload: 'offline', model_id: 's_batch', gpu_hours: 96, gpu_count: 4, zero_samples: 2160, sm_util: '\\N' }), // offline, busy 50%, no SM
  ));
  const L = ledger(recs);
  assert.equal(Math.round(L.totals.alloc / 3600), 336);
  assert.equal(+(L.totals.idle / L.totals.alloc).toFixed(4), +((192 * 0.1 + 96 * 0.5) / 336).toFixed(4));
  assert.equal(L.coverage.busyFromGpuUtil, 1);
  assert.equal(+L.coverage.sm.toFixed(4), +(240 / 336).toFixed(4));
  const roles = Object.fromEntries(groupBy(L, ['label:pdRole']).map(g => [g.key['label:pdRole'], g]));
  assert.equal(Math.round(roles.prefill.alloc / 3600), 48); assert.equal(roles.prefill.idle, 0);
  assert.equal(groupBy(L, ['label:nope'])[0].key['label:nope'], '–');
  const text = reportText(L, { by: ['useCase'], ins: [], top: 5 });
  assert.match(text, /busy comes from GPU utilization or a duty cycle for 100% of GPU-hours/);
  assert.match(text, /SM activity measured for 71%/);
  assert.match(text, /batch-inference/);
});

test('idle serving replicas are found; busy ones, token-counted ones and batch work are not; unpriced savings rank by GPU-hours', () => {
  const days = d => Array.from({ length: 10 }, (_, i) => d(i));
  const recs = maas(csv(
    ...days(i => row({ day: i, instance_id: 'idle1', model_id: 'b_idle', zero_samples: 4320 })),               // online, never busy: 1,920 GPU-h idle
    ...days(i => row({ day: i, instance_id: 'idle2', model_id: 'b_idle', zero_samples: 4104 })),               // a second replica, busy 5%
    ...days(i => row({ day: i, instance_id: 'quiet', model_id: 'b_quiet', gpu_count: 1, gpu_hours: 24, zero_samples: 4200 })), // small: 233 GPU-h idle
    ...days(i => row({ day: i, instance_id: 'busy', model_id: 'b_busy', zero_samples: 100 })),                 // busy 98%
    ...days(i => row({ day: i, instance_id: 'batch', model_id: 's_batch', workload: 'offline', zero_samples: 4320 })), // offline: held-idle, not a replica
  ));
  const tok = Object.assign({}, recs[0], { id: 'tok', serving: { model: 'x', tokensOut: 1, tokensIn: 1, requests: 1 } });
  const L = ledger([...recs, tok]);
  const I = insights(L);
  const reps = I.filter(i => i.kind === 'idle-replicas');
  assert.deepEqual(reps.map(i => i.title.split(':')[0]), ['b_idle', 'b_quiet']);
  assert.match(reps[0].evidence, /^2 replica\(s\), 20 allocation\(s\) busy 3% of the time; 3,7\d\d GPU-h idle \(busy from GPU utilization/);
  assert.match(reps[0].action, /scale to zero/);
  assert.ok(I.some(i => i.kind === 'held-idle' && /s_batch/.test(i.title)));
  assert.ok(!I.some(i => /b_busy/.test(i.title)));
  assert.equal(I.filter(i => /tok/.test(i.id)).length, 0);
  const g = I.map(i => i.savings.gpuHMonth);
  assert.deepEqual(g, [...g].sort((a, b) => b - a), 'unpriced: by GPU-hours');
  assert.equal(I[0].savings.usdMonth, null);
});

test('CLI: import maas with an origin, report and insights in JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maas-')), f = path.join(dir, 'daily.csv'), out = path.join(dir, 'usage.jsonl');
  fs.writeFileSync(f, csv(row({}), row({ instance_id: 'b', day: 4, zero_samples: 4320 }), row({ gpu_count: 0 })));
  const r = spawnSync(process.execPath, [CLI, 'import', 'maas', f, '--origin', '2026-01-01', '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /skipped 1 row\(s\) with no GPUs or GPU-hours, 0 with no day/);
  assert.match(r.stdout, /2 usage record\(s\), 384 GPU-h/);
  const recs = fs.readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].start, Date.parse('2026-01-01T00:00:00Z') / 1000 + 3 * 86400);
  const j = JSON.parse(execFileSync(process.execPath, [CLI, 'report', '--usage', out, '--by', 'label:workload', '--json'], { encoding: 'utf8' }));
  assert.equal(Math.round(j.totals.alloc / 3600), 384);
  assert.equal(j.coverage.busyFromGpuUtil, 1);
  assert.equal(j.groups[0].key['label:workload'], 'online');
  const e = spawnSync(process.execPath, [CLI, 'import', 'nope', f, '--out', out], { encoding: 'utf8' });
  assert.notEqual(e.status, 0); assert.match(e.stderr + e.stdout, /acme \| maas \| philly/);
  fs.rmSync(dir, { recursive: true, force: true });
});
