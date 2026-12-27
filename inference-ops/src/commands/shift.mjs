// aiinfra inference shift: run deferrable inference where and when GPU-hours are cheapest and cleanest.
import fs from 'node:fs';
import { readRecords, emit, fmt, table, num, need, UsageError } from '../cli.mjs';
import { normalizeSlots, normalizeJobs, plan } from '../shift.mjs';

export const meta = {
  name: 'shift',
  what: 'schedule deferrable inference (batch, evals, backfills) across sites and hours by price and grid carbon',
  usage: `
aiinfra inference shift --slots slots.csv --jobs jobs.csv [--objective blend|cost|carbon] [--carbon-price 100] [--gpu-kw 1.0]
       [--schedule-out schedule.csv] [--json]

  --slots   per site and hour: site, hour, free_gpus, price_per_gpu_hour, carbon_g_per_kwh [, pue, speed]
            (speed: work per GPU-hour relative to the GPU the jobs' gpu_hours are measured on)
  --jobs    name, gpu_hours, release, deadline (hours, as in the slots) [, max_gpus, sites: allowed site patterns]
  --objective   cost ($), carbon (kgCO2e), or blend: $ + carbon price ($/tCO2e) × emissions (default)
  --gpu-kw  power per GPU at the wall before PUE, kW (default 1.0: an H100 SXM and its share of the server)`,
};

// RFC 4180: a cell holding a comma, a double quote or a line break is quoted, with its quotes doubled, so a job or
// site name such as "evals, nightly" stays one cell for parseCsv (cli.mjs), spreadsheets and other CSV readers
const csvCell = v => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const scheduleCsv = rows => ['job,site,hour,gpus', ...rows.map(r => [r.job, r.site, r.hour, r.gpus].map(csvCell).join(','))].join('\n') + '\n';

export async function run(o) {
  need(o, 'slots', 'jobs');
  const objective = o.objective && o.objective !== true ? o.objective : 'blend';
  if (!['cost', 'carbon', 'blend'].includes(objective)) throw new UsageError('--objective: cost, carbon or blend');
  const p = plan({ slots: normalizeSlots(readRecords(o.slots)), jobs: normalizeJobs(readRecords(o.jobs)), objective, gpuKw: num(o, 'gpu-kw', 1.0), carbonPrice: num(o, 'carbon-price', 100) });
  if (o['schedule-out'] && o['schedule-out'] !== true) fs.writeFileSync(o['schedule-out'], scheduleCsv(p.schedule));
  const pctOf = (a, b) => (b > 0 ? ` (${fmt.pct(Math.abs(a) / b)})` : '');
  const signed = (v, f, d = 2) => { const r = Math.round(v * 10 ** d) / 10 ** d; return (r > 0 ? '+' : r < 0 ? '−' : '') + f(Math.abs(r)); };
  const change = (saved, base, f, unit) => (Math.abs(saved) < 1e-9 ? `no change in ${unit}` : saved > 0 ? `saves ${f(saved)}${pctOf(saved, base)}` : `adds ${f(-saved)}${pctOf(saved, base)}`);
  emit(o, p, x => [
    `Shift: ${x.perJob.length} jobs, objective ${x.objective}${x.objective === 'blend' ? ` at $${x.carbonPrice}/tCO2e` : ''}, ${x.gpuKw} kW per GPU before PUE`,
    '',
    table(x.perJob, [['job', j => j.job], ['GPU-h', j => fmt.n(j.gpuHours), 'r'], ['window', j => `${j.release}–${j.deadline}`, 'r'], ['runs', j => (j.firstHour == null ? '–' : `${j.firstHour}–${j.lastHour + 1}`), 'r'],
      ['where (GPU-h)', j => Object.entries(j.sites).map(([s, g]) => `${s} ${fmt.n(g)}`).join(', ')], ['cost', j => fmt.usd(j.usd), 'r'], ['kgCO2e', j => fmt.n(j.kgCO2), 'r'], ['vs run-now', j => signed(j.usd - j.baselineUsd, fmt.usd) + ' / ' + signed(j.kgCO2 - j.baselineKgCO2, v => fmt.n(v) + ' kg', 0), 'r'], ['late GPU-h', j => (j.shortfall > 1e-6 ? fmt.n(j.shortfall, 1) : ''), 'r']]),
    '',
    `Shifted: ${fmt.usd(x.total.usd)} and ${fmt.n(x.total.kgCO2 / 1000, 2)} tCO2e. Run-now: ${fmt.usd(x.baseline.usd)} and ${fmt.n(x.baseline.kgCO2 / 1000, 2)} tCO2e.`,
    `Shifting ${change(x.savedUsd, x.baseline.usd, fmt.usd, 'cost')} and ${change(x.savedKgCO2, x.baseline.kgCO2, v => fmt.n(v / 1000, 2) + ' tCO2e', 'emissions')}` +
      (x.objective === 'blend' && x.savedKgCO2 < 0 ? `: at $${x.carbonPrice}/t, the cheaper GPU-hours outweigh the dirtier grid (--objective carbon to put emissions first).` : '.'),
    x.total.shortfall > 1e-6 ? `Not enough free GPUs before the deadlines: ${fmt.n(x.total.shortfall, 1)} GPU-hours of work would be late. Add capacity or move a deadline.` : null,
    o['schedule-out'] && o['schedule-out'] !== true ? `Schedule: ${o['schedule-out']} (job, site, hour, GPUs).` : null,
  ].filter(l => l !== null).join('\n'));
  return 0;
}
