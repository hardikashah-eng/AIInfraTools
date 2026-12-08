// fleetops CLI: disagg (see ../fleetops.mjs for the entry point and dispatch)
import * as Disagg from '../../src/adapters/disagg.mjs';
import { J, OUT, say, read } from './common.mjs';

// fleetops disagg FILE…: prefill/decode (P/D) serving health from DisaggregatedSet objects (no store)
export function disaggCmd(files, o) {
  if (!files.length) throw new Error('fleetops disagg FILE... [--json]   (kubectl get disaggregatedsets -A -o json, or -o yaml)');
  const sets = files.flatMap(f => Disagg.disaggObjects(read(f)));
  if (!sets.length) throw new Error(`no DisaggregatedSet (${Disagg.GROUP}) in ${files.join(', ')}: kubectl get disaggregatedsets -A -o json`);
  const r = Disagg.disaggReport(sets);
  if (J) { OUT.disagg = r; return; }
  const T = r.totals;
  say(`${T.sets} DisaggregatedSet(s), ${T.roles} role(s): ${T.availableReplicas}/${T.desiredReplicas} replicas available, ${T.gpusAvailable}/${T.gpusDesired} GPUs${T.strandedGpus ? `; ${T.strandedGpus} GPU(s) stranded (up, but with no partner role to pair with)` : ''}`);
  for (const s of r.sets) {
    say(`\n${s.namespace ? s.namespace + '/' : ''}${s.name}  ${s.slices} slice(s)${s.targetRevision ? `  revision ${s.targetRevision}` : ''}${s.updatingSlices ? `  ${s.updatingSlices} slice(s) updating` : ''}`);
    for (const x of s.roles) {
      const e = x.engine, n = v => (v == null ? '–' : v);
      say((`  ${x.name.padEnd(10)} ${String(n(x.available)).padStart(3)}/${String(x.desired).padEnd(3)} available  ready ${n(x.ready)}  updated ${n(x.updated)}  ${x.gpusPerReplica} GPU/replica` +
        `  TP ${n(e.tp)}  block ${e.blockSize ?? 'default'}  ${e.kvConnector || 'no connector'} ${e.kvRole || ''}  ${e.model || ''}`).trimEnd());
    }
  }
  say(r.findings.length ? '' : '\nno P/D findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.id}: ${x.message}\n         → ${x.action}`);
}
