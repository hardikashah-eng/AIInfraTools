// aiinfra inference mig: pack the small models of an AI stack onto MIG instances instead of whole GPUs.
import fs from 'node:fs';
import { readRecords, toYaml, emit, fmt, table, num, need, modelFacts, UsageError } from '../cli.mjs';
import { plan, migParted } from '../mig.mjs';
import { cell } from '../cells.mjs';

export const meta = {
  name: 'mig',
  what: 'pack embedders, rerankers, guard and small models onto MIG instances; profiles, layouts, GPUs saved',
  usage: `
aiinfra inference mig --workloads workloads.csv --gpu H100 [--price 2.49] [--mig-parted-out mig.yaml] [--json]

  --workloads  rows { name, replicas, gpu_share, memory_gb | model [concurrency ctx kv_prec] }, CSV or JSON:
               gpu_share is the share of a whole GPU's compute the workload needs at peak (DCGM SM activity);
               memory_gb what it needs, or a sizer catalog model with its concurrency and context for the KV cache
  --gpu        A100, H100, H200 or B200
  --price      per GPU-hour, for the saving per month
  --mig-parted-out  write the layouts as an NVIDIA mig-parted config (GPU Operator MIG manager)`,
};

// The first named column that holds a value, and that value: a blank cell counts as left out (cells.mjs).
function given(r, names) {
  for (const n of names) {
    const v = cell(r, [n]);
    if (v !== undefined) return { col: n, v };
  }
  return null;
}

// A cell's number: a JSON number, or a string that reads as one; anything else is NaN, never a default.
const asNumber = v => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN);

// The sizer model's KV cache precisions (inference-sizer/src/model.js: bf16 2 bytes, fp8 1 byte per element).
const KV_PRECS = ['bf16', 'fp8'];

export function workloads(rows) {
  return rows.map((r, i) => {
    const name = String(cell(r, ['name'], ''));
    if (!name) throw new UsageError(`row ${i + 1}: every workload needs a name`);
    const at = `workload "${name}" (row ${i + 1})`;
    // a value in a named column must read as one; a blank or missing one takes the default
    const read = (names, dflt, ok, what) => {
      const g = given(r, names);
      if (!g) return dflt;
      const x = asNumber(g.v);
      if (!ok(x)) throw new UsageError(`${at}: ${g.col} must be ${what} (got "${g.v}")`);
      return x;
    };
    const whole = x => Number.isInteger(x) && x >= 1;
    let memGB = read(['memory_gb', 'memGB'], undefined, x => x > 0 && Number.isFinite(x), 'a number of GB above 0');
    if (memGB === undefined && cell(r, ['model']) !== undefined) {
      const ctx = read(['ctx'], 4096, whole, 'a whole number of tokens of 1 or more');
      const concurrency = read(['concurrency'], 8, whole, 'a whole number of sequences of 1 or more');
      const kvprec = String(cell(r, ['kv_prec'], 'bf16')).trim().toLowerCase();
      if (!KV_PRECS.includes(kvprec)) throw new UsageError(`${at}: kv_prec must be ${KV_PRECS.join(' or ')} (got "${cell(r, ['kv_prec'])}")`);
      const f = modelFacts(String(cell(r, ['model'])), { kvprec, ctx });
      memGB = (f.weightBytes + f.kvBytesPerToken * ctx * concurrency) / 1e9 + 2;
    }
    if (memGB === undefined) throw new UsageError(`${at}: give memory_gb, or a model`);
    const gpuShare = read(['gpu_share', 'gpuShare'], 0.1, x => x > 0 && Number.isFinite(x), 'a share of a GPU above 0 (0.25 for a quarter, 2 for two GPUs)');
    const replicas = read(['replicas'], 1, whole, 'a whole number of 1 or more');
    return { name, memGB, gpuShare, replicas };
  });
}

export async function run(o) {
  need(o, 'workloads');
  const gpu = o.gpu && o.gpu !== true ? o.gpu : 'H100';
  const p = plan({ gpu, workloads: workloads(readRecords(o.workloads)), pricePerGpuHour: num(o, 'price', 0) });
  const mp = migParted(p);
  p.migParted = mp;
  if (o['mig-parted-out'] && o['mig-parted-out'] !== true) fs.writeFileSync(o['mig-parted-out'], `# MIG layouts from aiinfra inference mig (${gpu}); label each node with nvidia.com/mig.config=<name>.\n${toYaml(mp.config)}\n`);
  emit(o, p, x => [
    `MIG on ${x.gpu} (profiles ${x.profiles.join(', ')})`,
    '',
    table(x.workloads, [['workload', w => w.name], ['replicas', w => w.replicas, 'r'], ['memory', w => fmt.n(w.memGB, 1) + ' GB', 'r'], ['GPU share', w => fmt.pct(w.gpuShare), 'r'], ['profile', w => w.profile || 'whole GPU'], ['request', w => w.k8sResource]]),
    '',
    `Whole GPUs: ${x.wholeGpus}. With MIG: ${x.migGpus}` + (x.saved > 0 ? `, ${x.saved} fewer GPU${x.saved > 1 ? 's' : ''}${x.savedPerMonth ? ` (${fmt.usd(x.savedPerMonth)} a month)` : ''}.` : '.'),
    x.unpackable.length ? `Too big for any MIG profile, on whole GPUs: ${x.unpackable.join(', ')}` : null,
    '',
    'Layouts:',
    ...x.layouts.map(l => `  GPU ${l.gpu}: ${l.instances.map(i => `${i.profile} ${i.workload}`).join(' | ')}   (${l.computeUsed}/7 compute, ${l.memSlicesUsed}/8 memory slices)`),
    '',
    `mig-parted configs: ${mp.assignment.map(a => `${a.config} on ${a.gpus} GPU${a.gpus > 1 ? 's' : ''} (${a.layout})`).join('; ')}` + (o['mig-parted-out'] && o['mig-parted-out'] !== true ? ` → ${o['mig-parted-out']}` : ''),
  ].filter(l => l !== null).join('\n'));
  return 0;
}
