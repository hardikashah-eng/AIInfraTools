// fleetops CLI: qos (see ../fleetops.mjs for the entry point and dispatch)
import * as Flow from '../../src/adapters/flow.mjs';
import { J, OUT, say, read, time } from './common.mjs';

// fleetops qos [FILE]: flow-control QoS findings from an EPP scrape (and an earlier one), or from the store's latest window
export function qosCmd(store, files, o) {
  const opt = k => (o[k] != null && o[k] !== true ? o[k] : undefined);
  let flows;
  if (files.length) flows = files.flatMap(f => Flow.flowSnapshot(read(f), { before: opt('before') ? read(opt('before')) : undefined, windowS: opt('window') ? +opt('window') : undefined, pool: opt('pool') }));
  else {
    const to = time(opt('to')), recs = store.query('flow', { where: r => (!opt('pool') || r.pool === opt('pool')) && (to == null || r.t <= to) });
    // the latest window per pool and band
    const last = new Map();
    for (const r of recs) { const k = `${r.pool}|${r.priority}`; if (!last.has(k) || last.get(k).t < r.t) last.set(k, r); }
    flows = [...last.values()];
  }
  if (!flows.length) throw new Error('no flow-control data: give an EPP /metrics scrape (fleetops qos FILE [--before FILE --window S]) or import one (fleetops data import epp FILE)');
  const findings = Flow.qosCheck(flows, { headroom: opt('headroom') ? +opt('headroom') : undefined });
  if (J) { OUT.qos = { flows, findings }; return; }
  for (const f of flows) {
    const tn = f.tenants ? Object.keys(f.tenants).length : 0;
    say(`${f.pool.padEnd(16)} priority ${String(f.priority).padStart(4)}  ${String(f.arrivals).padStart(7)} in  ${String(f.dispatched).padStart(7)} dispatched  ${String(f.shed).padStart(5)} shed${f.noEndpoints ? `  ${f.noEndpoints} no endpoints` : ''}${f.waitP99 != null ? `  wait p99 ${f.waitP99.toFixed(3)} s` : ''}${f.saturation != null ? `  saturation ${f.saturation.toFixed(2)}` : ''}${tn ? `  ${tn} tenant(s)` : ''}`);
  }
  say(findings.length ? '' : '\nno QoS findings');
  for (const x of findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.pool}: ${x.summary}\n         → ${x.action}`);
}
