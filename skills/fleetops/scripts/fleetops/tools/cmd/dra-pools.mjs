// fleetops CLI: dra-pools (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import { poolObjects, poolStatus, requestManifests, DEFAULTS, MAX_LIMIT } from '../../src/dra-pools.mjs';
import { J, OUT, say, read, time, fmt, dur, usageError } from './common.mjs';

const USAGE = 'fleetops dra-pools FILE... [--store DIR] [--emit FILE] [--driver D[,D…]] [--at T] [--max-age 1h] [--fail] [--json]   (kubectl get resourcepoolstatusrequests -o json; ResourceSlices beside them name the drivers for --emit)';

// every flag checked before a file is read: a value it can't use is a usage error, exit 2
export function draPoolsFlagError(o) {
  const got = k => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
  if (o.at !== undefined && (o.at === true || !Number.isFinite(time(o.at)))) return `--at takes a time such as 2026-12-27T12:00:00Z, a date or epoch seconds (${got('at')})`;
  if (o['max-age'] !== undefined && (o['max-age'] === true || !(dur(o['max-age']) > 0))) return `--max-age takes a duration above 0 such as 30m, 1h or 2d (${got('max-age')})`;
  if (o.emit === true) return '--emit takes the file to write the ResourcePoolStatusRequest manifests to';
  if (o.driver === true || (o.driver !== undefined && !String(o.driver).split(',').some(s => s.trim()))) return '--driver takes DRA driver names, comma-separated, such as gpu.nvidia.com,gpu.amd.com';
  return null;
}

// fleetops dra-pools FILE…: the control plane's own per-pool device counts against the fleet's inventory
export function draPoolsCmd(store, files, o) {
  const bad = draPoolsFlagError(o);
  if (bad) throw usageError(`fleetops dra-pools: ${bad}`);
  const drivers = o.driver !== undefined ? String(o.driver).split(',').map(s => s.trim()).filter(Boolean) : [];
  const objs = { requests: [], sliceDrivers: [] };
  for (const f of files) {
    let t; try { t = read(f); } catch (e) { throw new Error(`${f}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
    const x = poolObjects(t, f); objs.requests.push(...x.requests); objs.sliceDrivers.push(...x.sliceDrivers);
  }
  // --emit with --driver (or slices) and no requests yet: write the manifests only
  if (o.emit !== undefined) {
    const names = [...drivers, ...objs.sliceDrivers, ...objs.requests.map(r => r.spec && r.spec.driver)];
    fs.writeFileSync(o.emit, requestManifests(names, { limit: MAX_LIMIT }));
    if (!objs.requests.length) {
      if (J) { OUT.draPools = { kind: 'fleetops.dra-pools', emitted: o.emit, drivers: [...new Set(names.filter(Boolean))].sort() }; return; }
      return say(`ResourcePoolStatusRequest manifests for ${[...new Set(names.filter(Boolean))].sort().join(', ')} written to ${o.emit}. Nothing was applied.`);
    }
  }
  if (!files.length && o.emit === undefined) throw usageError(USAGE);
  const r = poolStatus(objs, { inventory: store, at: time(o.at), maxAgeS: o['max-age'] !== undefined ? dur(o['max-age']) : DEFAULTS.maxAgeS });
  if (o.emit !== undefined) r.emitted = o.emit;
  if (o.fail && (r.counts.critical || r.counts.high)) process.exitCode = 3;
  if (J) { OUT.draPools = r; return; }
  say(`DRA pool status at ${fmt(r.at)}: ${r.verdict} (${r.counts.high} high, ${r.counts.warning} warning, ${r.counts.note} note) from ${r.requests.length} request(s)`);
  for (const d of r.drivers) say(`  ${d.driver.padEnd(22)} ${String(d.pools).padStart(4)} pool(s) on ${d.nodes} node(s): ${d.available}/${d.total} available, ${d.allocated} allocated, ${d.unavailable} unavailable${d.incomplete ? `, ${d.incomplete} pool(s) incomplete` : ''}` +
    (d.shareable ? `; shareable ${d.shareable.fullyAvailable} fully, ${d.shareable.partiallyAvailable} partly available` : ''));
  for (const d of r.drivers) for (const x of d.partitions) say(`    partitions ${x.attribute}=${x.type}: ${x.allocatable}/${x.total} allocatable`);
  say(r.checks.inventory === 'checked'
    ? `inventory: checked (${r.checks.nodesInInventory} node(s) in the store): ${r.checks.missing.length} node(s) with GPUs DRA does not publish`
    : 'inventory: not checked (give --store DIR to compare with the GPUs each node has)');
  say(r.findings.length ? '' : '\nno findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.id}: ${x.message}\n         → ${x.action}`);
  if (r.superseded.length) say(`\nsuperseded by a newer request for the same driver: ${r.superseded.join(', ')}`);
  if (r.emitted) say(`\nResourcePoolStatusRequest manifests written to ${r.emitted}. Nothing was applied.`);
  say(`\n${r.scope}`);
}
