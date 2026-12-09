// fleetops CLI: dra-health (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import * as Dra from '../../src/adapters/dra.mjs';
import { draHealth, rulesYaml, taintText } from '../../src/dra-health.mjs';
import { J, OUT, say, read, time, dur, fmt } from './common.mjs';

const USAGE = 'fleetops dra-health FILE... [--store DIR] [--emit FILE] [--at T] [--lookback 24h] [--stuck 10m] [--json]   (kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json)';

// fleetops dra-health FILE…: Kubernetes' own view of device health and taints (DRA) against the fleet's evidence
export function draHealthCmd(store, files, o) {
  if (!files.length) throw new Error(USAGE);
  const objs = { slices: [], claims: [], classes: [], pods: [], rules: [] };
  for (const f of files) { const x = Dra.draObjects(read(f)); for (const k of Object.keys(objs)) objs[k].push(...x[k]); }
  if (!objs.slices.length) throw new Error(`no ResourceSlice in ${files.join(', ')}: ${USAGE}`);
  const opt = (k, d) => (o[k] && o[k] !== true ? dur(o[k]) ?? d : d);
  const r = draHealth(objs, { store, at: time(o.at), lookbackS: opt('lookback', 24 * 3600), stuckS: opt('stuck', 600) });
  if (o.emit && o.emit !== true) fs.writeFileSync(o.emit, r.rules.length ? rulesYaml(r.rules) : '# no faulty GPU without a taint: nothing to write\n');
  if (J) { OUT.draHealth = r; return; }
  const T = r.totals;
  say(`${T.devices} GPU(s)${T.partitions ? `, ${T.partitions} partition(s)` : ''} at ${fmt(r.at)}: tainted NoSchedule ${T.tainted.NoSchedule}, NoExecute ${T.tainted.NoExecute}, None ${T.tainted.None}; ` +
    `health Unhealthy ${T.unhealthy}, Unknown ${T.unknown}; ${T.gpusStranded} GPU(s) stranded; ${T.rules} DeviceTaintRule(s)`);
  say(r.checks.storeEvidence === 'checked'
    ? `fleet evidence: checked (the store, last ${Math.round(r.checks.lookbackS / 3600)} h): ${T.untaintedFaulty} faulty GPU(s) without a taint`
    : 'fleet evidence: not checked (give --store DIR to compare with gpu-health, NVSentinel and XID logs)');
  for (const d of r.devices) say(`  ${d.device.padEnd(44)} ${(d.health || '').padEnd(9)} ${d.taints.map(taintText).join(', ') || '–'}${d.pods.length ? `  pods ${d.pods.join(', ')}` : ''}`);
  say(r.findings.length ? '' : '\nno findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.id}: ${x.message}\n         → ${x.action}`);
  if (r.unresolved.length) say(`\n${r.unresolved.length} pod status entr${r.unresolved.length === 1 ? 'y names' : 'ies name'} a device no ResourceSlice publishes: ${r.unresolved.map(u => u.resourceID).join(', ')}`);
  if (r.rules.length) say(`\n${r.rules.length} DeviceTaintRule(s) ${o.emit && o.emit !== true ? `written to ${o.emit}` : 'to write (give --emit FILE)'}: effect None, a dry run. Nothing was applied.`);
}
