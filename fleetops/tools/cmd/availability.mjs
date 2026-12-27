// fleetops CLI: availability (see ../fleetops.mjs for the entry point and dispatch)
import { availability } from '../../src/availability.mjs';
import { J, OUT, say, time, fmt } from './common.mjs';

// fleetops availability [--from T] [--to T] [--gateway G] [--slo 99.5] [--by day|hour|none] [--min-requests 200]
export function availabilityCmd(store, o) {
  const opt = k => (o[k] != null && o[k] !== true ? o[k] : undefined);
  const from = time(opt('from')), to = time(opt('to'));
  const by = opt('by') === 'none' ? null : opt('by') || 'day';
  if (by && !['day', 'hour'].includes(by)) throw new Error(`--by takes day, hour or none (got ${by})`);
  const slo = opt('slo') ? +opt('slo') : 99.5, minRequests = opt('min-requests') ? +opt('min-requests') : 200;
  if (!Number.isFinite(slo)) throw new Error(`--slo takes a number such as 99.5 (got ${opt('slo')})`);
  if (!Number.isFinite(minRequests) || minRequests < 0) throw new Error(`--min-requests takes a count (got ${opt('min-requests')})`);
  const recs = store.query('gateway', { from, to });
  if (!recs.length) throw new Error('no gateway records in the range: import some (fleetops data import swissai FILE, gentd26 DIR, or stream LiteLLM)');
  const r = availability(recs, { slo, minRequests, by, gateway: opt('gateway') });
  if (J) { OUT.availability = r; return; }
  // rounded down, never up: a breached 99.986% prints 99.986%, not its 99.99% SLO, and 4 failures in 100,000 print
  // 99.996%, not 100.000% (the 1e-6 keeps a value that is exactly 99.95% from printing as 99.94% after float error)
  const pct = v => { if (v == null) return '–'; const d = v >= 0.999 ? 3 : 2; return (Math.floor(100 * v * 10 ** d + 1e-6) / 10 ** d).toFixed(d) + '%'; };
  say(`Availability against a ${pct(r.slo)} SLO${r.exact ? '' : ' (some counts estimated from rate × window)'}: ${r.fleet.models} models, ${r.fleet.met} met, ${r.fleet.breached} breached; fleet ${pct(r.fleet.availability)} over ${Math.round(r.fleet.requests)} requests`);
  say('');
  for (const m of r.models) {
    say(`${m.met ? 'met     ' : 'BREACHED'} ${pct(m.availability).padStart(8)}  ${String(Math.round(m.requests)).padStart(9)} requests  ${String(Math.round(m.failed)).padStart(7)} failed  budget ${Math.round(100 * m.budgetSpent)}% spent  ${m.pool}`);
    for (const w of m.worst.slice(0, 3)) say(`           ${fmt(w.t).slice(0, r.by === 'hour' ? 16 : 10)}  ${pct(w.availability)}  ${Math.round(w.failed)} of ${Math.round(w.requests)} failed (burn ${w.burnRate}×)`);
  }
  if (r.neverServed.length) say(`\nNever served (every request failed: check the model name or deployment): ${r.neverServed.map(x => `${x.model} (${Math.round(x.requests)})`).join(', ')}`);
  if (r.lowVolume.length) say(`Below ${r.minRequests} requests, not judged: ${r.lowVolume.length} model(s)`);
}
