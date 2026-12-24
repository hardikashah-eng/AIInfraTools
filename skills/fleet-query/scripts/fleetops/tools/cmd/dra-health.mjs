// fleetops CLI: dra-health (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import * as Dra from '../../src/adapters/dra.mjs';
import { draHealth, rulesYaml, taintText } from '../../src/dra-health.mjs';
import { J, OUT, say, read, time, dur, fmt } from './common.mjs';

const USAGE = 'fleetops dra-health FILE... [--store DIR] [--emit FILE] [--at T] [--lookback 24h] [--stuck 10m] [--json]   (kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json)';

// --at, --lookback and --stuck, checked before anything is read. A value that is not a time or a duration used to give
// a wrong report with exit 0: --stuck 2hours or 30min (not a duration dur() reads) or a bare --stuck fell back to the
// default 10 minutes without a word, so a DeviceTaintRule evicting for 30 min was CRITICAL eviction-stuck where
// --stuck 2h calls it a note; --lookback 7days, a bare --lookback or 0 read the store's evidence over 24 h or from --at
// on only; and --at junk or a bare --at judged the snapshot at its newest timestamp instead. Now each is a usage error,
// exit 2. --stuck 0 stays allowed: every eviction in progress is then stuck.
export function draHealthFlagError(o) {
  const got = k => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
  if (o.at !== undefined && (o.at === true || time(o.at) == null)) return `--at takes a time such as 2026-12-09T12:00:00Z, a date or epoch seconds (${got('at')})`;
  if (o.lookback !== undefined && (o.lookback === true || !(dur(o.lookback) > 0))) return `--lookback takes a duration above 0 such as 90s, 30m, 6h or 2d (${got('lookback')})`;
  if (o.stuck !== undefined && (o.stuck === true || !(dur(o.stuck) >= 0))) return `--stuck takes a duration such as 0, 90s, 10m or 1h (${got('stuck')})`;
  return null;
}

// fleetops dra-health FILE…: Kubernetes' own view of device health and taints (DRA) against the fleet's evidence
export function draHealthCmd(store, files, o) {
  const bad = draHealthFlagError(o);
  if (bad) { const msg = `fleetops dra-health: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  if (!files.length) throw new Error(USAGE);
  const objs = { slices: [], claims: [], classes: [], pods: [], rules: [] };
  for (const f of files) { const x = Dra.draObjects(read(f)); for (const k of Object.keys(objs)) objs[k].push(...x[k]); }
  if (!objs.slices.length) throw new Error(`no ResourceSlice in ${files.join(', ')}: ${USAGE}`);
  const opt = (k, d) => (o[k] !== undefined ? dur(o[k]) : d);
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
