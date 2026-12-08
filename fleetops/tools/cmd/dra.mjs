// fleetops CLI: dra (see ../fleetops.mjs for the entry point and dispatch)
import * as Dra from '../../src/adapters/dra.mjs';
import { J, OUT, say, read, fmt } from './common.mjs';

// fleetops dra FILE…: Kubernetes DRA devices, what is free, what waits and what holds a device that is gone (no store)
export function draCmd(files, o) {
  if (!files.length) throw new Error('fleetops dra FILE... [--json]   (kubectl get resourceslices,resourceclaims,deviceclasses,pods -A -o json)');
  const objs = { slices: [], claims: [], classes: [], pods: [] };
  for (const f of files) { const x = Dra.draObjects(read(f)); for (const k of Object.keys(objs)) objs[k].push(...x[k]); }
  const r = Dra.draReport(objs);
  if (J) { OUT.dra = r; return; }
  const T = r.totals;
  say(`${T.nodes} node(s): ${T.gpusFree}/${T.gpus} GPUs free${T.partitions ? `, ${T.partitionsFree}/${T.partitions} partitions free` : ''}; ${T.claims} claim(s): ${T.allocated} allocated, ${T.pending} pending, ${T.stale} on a device that is gone`);
  for (const n of r.nodes) say(`  ${n.node.padEnd(24)} ${String(n.gpusFree).padStart(3)}/${String(n.gpus).padEnd(3)} GPUs free${n.partitions ? `  ${n.partitionsFree}/${n.partitions} partitions free` : ''}  ${n.sku || ''}`);
  if (r.stale.length) {
    say('\nHolding a device no ResourceSlice publishes (the driver dropped it: a GPU off the bus, a driver restart, a node gone):');
    for (const s of r.stale) say(`  ${s.namespace}/${s.claim}  ${s.pool}/${s.device}  pods: ${s.pods.join(', ') || '–'}`);
  }
  if (r.pending.length) {
    say('\nPending claims:');
    for (const p of r.pending) {
      say(`  ${p.fits ? '·' : '✗'} ${p.namespace}/${p.claim} since ${fmt(p.since)}: ${p.reason}`);
      for (const n of p.notes || []) say(`      ${n}`);
    }
  }
}
