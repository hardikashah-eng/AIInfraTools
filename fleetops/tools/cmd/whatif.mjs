// fleetops CLI: whatif (see ../fleetops.mjs for the entry point and dispatch)
import crypto from 'node:crypto';
import { whatif, verify, parseSpeedups, predictionRecord } from '../../src/whatif.mjs';
import { J, OUT, say, time, fmt, dur } from './common.mjs';

const pct = x => `${(100 * x).toFixed(1)}%`;
const sec = x => (x >= 1 ? `${x.toFixed(3)} s` : `${(x * 1000).toFixed(1)} ms`);
const usd = x => `$${Math.round(x).toLocaleString('en-US')}`;

// fleetops whatif job:NAME|pool:NAME --speedup PART=X[,…] [--gpu-hour USD] [--gpus N] [--window 6h] [--to T] [--record [--id ID] [--at T]]
// fleetops whatif verify [--id ID] [--window 6h] [--now T]
export function whatifCmd(store, scope, o) {
  const windowS = o.window && o.window !== true ? dur(o.window) : undefined;
  if (scope === 'verify') {
    const out = verify(store, { now: time(o.now) ?? Math.floor(Date.now() / 1000), windowS, id: o.id && o.id !== true ? o.id : undefined });
    const done = out.filter(r => r.status === 'verified');
    if (done.length) store.append('prediction', done.map(({ status, ...r }) => r));
    if (J) { OUT.verified = out; return; }
    if (!out.length) { say('no recorded predictions to verify (fleetops whatif … --record)'); return; }
    for (const r of out) say(r.status === 'verified'
      ? `${r.id}  ${r.scope}: predicted ${pct(1 - r.predictedRatio)} saving, observed ${pct(1 - r.observedRatio)}${r.realization != null ? ` → ${Math.round(r.realization * 100)}% realized` : ''} (shipped ${fmt(r.at)})`
      : `${r.id}  ${r.scope}: waiting: ${r.why}`);
    return;
  }
  if (!scope) throw new Error('fleetops whatif job:NAME|pool:NAME --speedup PART=FACTOR[,…] [--gpu-hour USD] [--record]  |  fleetops whatif verify');
  const to = time(o.to) ?? Math.floor(Date.now() / 1000);
  const r = whatif(store, scope, parseSpeedups(o.speedup), { to, windowS, gpuHour: o['gpu-hour'] ? +o['gpu-hour'] : undefined, gpus: o.gpus ? +o.gpus : undefined });
  if (o.record) {
    const id = o.id && o.id !== true ? o.id : `wf-${crypto.createHash('sha256').update(`${scope}|${JSON.stringify(r.speedups)}|${to}`).digest('hex').slice(0, 8)}`;
    store.append('prediction', [predictionRecord(r, { id, t: to, at: time(o.at) })]);
    r.recorded = id;
  }
  if (J) { OUT.whatif = r; return; }
  const m = r.measured, p = r.prediction;
  say(`${scope}: ${Object.entries(r.speedups).map(([k, v]) => `${k} ×${v}`).join(', ')}  (measured over ${m.samples} ${m.type === 'job' ? 'step' : 'request'}s${m.profile ? `, kernel mix from ${m.profile}` : ''})`);
  for (const [part, b] of Object.entries(p.byPart)) say(`  ${part.padEnd(8)} ${sec(b.before).padStart(10)} → ${sec(b.after).padStart(10)}`);
  say(`  per ${m.unit}: ${sec(p.before)} → ${sec(p.after)}: ${pct(p.saving)} faster, ${r.capacity.toFixed(2)}× capacity`);
  if (p.unused.length) say(`  not applied (nothing measured matches): ${p.unused.join(', ')}`);
  if (r.impact) say(`  on ${r.impact.gpus} GPU(s): ${r.impact.gpuHoursPerMonth.toLocaleString('en-US')} GPU-hours a month freed${r.impact.usdPerMonth != null ? `, ${usd(r.impact.usdPerMonth)} a month` : ' (add --gpu-hour for dollars)'}`);
  else say('  GPUs unknown (no placements for it): add --gpus N for GPU-hours');
  if (r.calibration.n) say(`  calibrated: ${r.calibration.n} past ${m.type} change(s) delivered ${Math.round(100 * r.calibration.realization)}% of their predicted saving (${Math.round(100 * r.calibration.low)}–${Math.round(100 * r.calibration.high)}%) → expect ${pct(r.adjusted.saving)}${r.adjusted.gpuHoursPerMonth != null ? `, ${r.adjusted.gpuHoursPerMonth.toLocaleString('en-US')} GPU-hours a month` : ''}${r.adjusted.usdPerMonth != null ? `, ${usd(r.adjusted.usdPerMonth)}` : ''}`);
  else say('  uncalibrated: no verified predictions yet (record this one with --record, then fleetops whatif verify after it ships)');
  if (r.recorded) say(`  recorded as ${r.recorded}`);
}
