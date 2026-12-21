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

export function workloads(rows) {
  return rows.map(r => {
    const name = String(cell(r, ['name'], ''));
    if (!name) throw new UsageError('every workload needs a name');
    let memGB = Number(cell(r, ['memory_gb', 'memGB']));
    if (!(memGB > 0) && r.model) {
      const f = modelFacts(String(r.model), { kvprec: r.kv_prec || 'bf16', ctx: Number(r.ctx) || 4096 });
      memGB = (f.weightBytes + f.kvBytesPerToken * (Number(r.ctx) || 4096) * (Number(r.concurrency) || 8)) / 1e9 + 2;
    }
    if (!(memGB > 0)) throw new UsageError(`${name}: give memory_gb, or a model`);
    const gpuShare = Number(cell(r, ['gpu_share', 'gpuShare'], 0.1)), replicas = Number(cell(r, ['replicas'], 1));
    if (!(gpuShare > 0) || !(replicas >= 1) || !Number.isInteger(replicas)) throw new UsageError(`${name}: gpu_share must be positive and replicas a whole number`);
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
