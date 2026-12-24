// fleetops CLI: recovery (see ../fleetops.mjs for the entry point and dispatch)
import { objects, recovery } from '../../src/recovery.mjs';
import { J, OUT, say, read } from './common.mjs';

const USAGE = 'fleetops recovery FILE... [--json]   (kubectl get leaderworkersets,pods,events -A -o json; kubectl get dynamographdeployments,dynamocomponentdeployments -A -o json)';

// fleetops recovery FILE…: serving groups LeaderWorkerSet or Dynamo have stopped recovering, and the GPUs they leave idle
export function recoveryCmd(files, o) {
  if (!files.length) throw new Error(USAGE);
  const objs = [];
  for (const f of files) { try { objs.push(...objects(read(f))); } catch (e) { throw new Error(`${f}: ${e.message}`); } }
  if (!objs.some(x => ['LeaderWorkerSet', 'DynamoGraphDeployment', 'DynamoComponentDeployment'].includes(x.kind))) throw new Error(`no LeaderWorkerSet, DynamoGraphDeployment or DynamoComponentDeployment in ${files.join(', ')}: ${USAGE}`);
  const r = recovery(objs);
  if (J) { OUT.recovery = r; return; }
  const T = r.totals, C = r.checks;
  say(`${C.leaderWorkerSets} LeaderWorkerSet(s), ${C.graphs} Dynamo graph(s), ${C.components} component(s): ${T.stuck} stuck (${T.budgetExhausted} restart budget exhausted, ${T.unschedulable} unschedulable, ${T.crashLooping} crash-looping), ${T.idleGpus} GPU(s) not serving`);
  if (C.leaderWorkerSets && !C.pods) say('pods: not given (add kubectl get pods -A -o json for the recover command per retained leader pod)');
  for (const s of r.sets) say(`  ${s.ref.padEnd(34)} ${s.status.padEnd(17)} ${String(s.ready ?? '?').padStart(3)}/${String(s.replicas).padEnd(3)} ready  ${s.size} pod(s)/group  ${s.gpusPerGroup} GPU/group  budget ${s.maxGroupRestarts ?? 'unset'}`);
  for (const d of r.dynamo) say(`  ${d.ref.padEnd(34)} ${d.status.padEnd(17)} ${d.kind}${d.gpus ? `  ${d.gpus} GPU` : ''}`);
  say(r.findings.length ? '' : '\nno findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.id} ${x.object}: ${x.message}\n         → ${x.action}`);
}
