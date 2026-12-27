// fleetops CLI: qos (see ../fleetops.mjs for the entry point and dispatch)
import * as Flow from '../../src/adapters/flow.mjs';
import { J, OUT, say, read, time, dur } from './common.mjs';

// The flags, checked before anything is read. A value qos could not read used to give a report with exit 0:
// --headroom abc or 80% read as NaN, and no saturation is below NaN, so the shed-with-headroom finding (requests
// shed while the GPUs had room) never fired; --window abc read as NaN and was dropped, so the flows carried no
// window; --to junk read as no bound, so the store's latest window was checked, not the one at that time; a bare
// flag fell back to its default. Saturation is 1.0 at the gating point (../../src/adapters/flow.mjs), so the
// headroom is a saturation from 0 to 1. Now each is a usage error, exit 2.
const got = (o, k) => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
export function qosFlagError(o) {
  if (o.headroom !== undefined && (o.headroom === true || !/^\d+(?:\.\d+)?$/.test(String(o.headroom)) || +o.headroom > 1)) return `--headroom takes a saturation from 0 to 1, such as 0.8 (1.0 is the gating point) (${got(o, 'headroom')})`;
  if (o.window !== undefined && (o.window === true || !(dur(o.window) > 0))) return `--window takes the seconds between the two scrapes, above 0, such as 300 or 5m (${got(o, 'window')})`;
  if (o.to !== undefined && (o.to === true || time(o.to) == null)) return `--to takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds (${got(o, 'to')})`;
  if (o.before === true) return '--before takes the earlier EPP /metrics scrape\'s file (no value)';
  return null;
}

// fleetops qos [FILE]: flow-control QoS findings from an EPP scrape (and an earlier one), or from the store's latest window
export function qosCmd(store, files, o) {
  const bad = qosFlagError(o);
  if (bad) { const msg = `fleetops qos: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  const opt = k => (o[k] != null && o[k] !== true ? o[k] : undefined);
  let flows;
  if (files.length) flows = files.flatMap(f => Flow.flowSnapshot(read(f), { before: opt('before') ? read(opt('before')) : undefined, windowS: opt('window') !== undefined ? dur(opt('window')) : undefined, pool: opt('pool') }));
  else {
    const to = time(opt('to')), recs = store.query('flow', { where: r => (!opt('pool') || r.pool === opt('pool')) && (to == null || r.t <= to) });
    // the latest window per pool and band
    const last = new Map();
    for (const r of recs) { const k = `${r.pool}|${r.priority}`; if (!last.has(k) || last.get(k).t < r.t) last.set(k, r); }
    flows = [...last.values()];
  }
  if (!flows.length) throw new Error('no flow-control data: give an EPP /metrics scrape (fleetops qos FILE [--before FILE --window S]) or import one (fleetops data import epp FILE)');
  const findings = Flow.qosCheck(flows, { headroom: opt('headroom') !== undefined ? +opt('headroom') : undefined });
  if (J) { OUT.qos = { flows, findings }; return; }
  for (const f of flows) {
    const tn = f.tenants ? Object.keys(f.tenants).length : 0;
    say(`${f.pool.padEnd(16)} priority ${String(f.priority).padStart(4)}  ${String(f.arrivals).padStart(7)} in  ${String(f.dispatched).padStart(7)} dispatched  ${String(f.shed).padStart(5)} shed${f.noEndpoints ? `  ${f.noEndpoints} no endpoints` : ''}${f.waitP99 != null ? `  wait p99 ${f.waitP99.toFixed(3)} s` : ''}${f.saturation != null ? `  saturation ${f.saturation.toFixed(2)}` : ''}${tn ? `  ${tn} tenant(s)` : ''}`);
  }
  say(findings.length ? '' : '\nno QoS findings');
  for (const x of findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.pool}: ${x.summary}\n         → ${x.action}`);
}
