// aiinfra inference cuda-preflight: will each engine image start on the GPU nodes it can be scheduled to?
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readEngines, readNodes, mergeNodes, parseOverrides, preflight } from '../cuda-preflight.mjs';

export const meta = {
  name: 'cuda-preflight',
  what: 'check engine images against the nodes they can schedule to: CUDA driver floor, removed GPU architectures, toolkit driver, GPU vendor',
  multi: ['profile', 'nodes', 'cuda'],
  bool: ['fail'],
  usage: `
aiinfra inference cuda-preflight --profile FILE [--profile FILE…] --nodes FILE [--nodes FILE…] [--cuda IMAGE=VER…] [--fail] [--json]

  --profile   repeatable; - reads stdin. Kubernetes manifests (Deployment, StatefulSet, Pod, LeaderWorkerSet,
              llm-d DisaggregatedSet, a \`kubectl get -o yaml\` List): every GPU container with its image, env, and its
              pod's nodeSelector and required node affinity; or a JSON/YAML profile {name?, image, env?, nodeSelector?,
              vendor?}, or a list of them.
  --nodes     repeatable. \`kubectl get nodes -o json\` with GPU Feature Discovery labels, DRA ResourceSlices (driverVersion,
              cudaDriverVersion, productName), or a CSV node,pool,vendor,driver,gpu,computeCapability[,labels "k=v;k=v"].
              A node in several files is merged.
  --cuda      repeatable: the CUDA version an image was built with (IMAGE=13.2.1, a repository without a tag matches
              every tag; =rocm marks a ROCm image). Wins over the container env, the tag and the built-in table.
  --fail      exit 3 when an engine is blocked on any node it can schedule to`,
};

export function run(o) {
  need(o, 'profile', 'nodes');
  const pf = [].concat(o.profile).filter(f => f !== true), nf = [].concat(o.nodes).filter(f => f !== true);
  if (!pf.length) throw new UsageError('missing --profile');
  if (!nf.length) throw new UsageError('missing --nodes');
  if ([...pf, ...nf].filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  const engines = pf.flatMap(f => readEngines(readText(f), f));
  const nodes = mergeNodes(nf.flatMap(f => readNodes(readText(f), f)));
  const r = preflight(engines, nodes, { cuda: parseOverrides(o.cuda) });
  const g = x => `${x.product || '(unknown GPU)'} cc ${x.computeCapability == null ? '?' : x.computeCapability.toFixed(1)} driver ${x.driver || (x.cudaDriver ? `CUDA ${x.cudaDriver}` : '?')}`;
  emit(o, r, x => [
    `CUDA preflight: ${x.verdict} (${x.counts.blocker} blocked, ${x.counts.warning} warnings, ${x.counts.unknown} unknown, ${x.counts.ok} ok) across ${x.engines.length} engine${x.engines.length === 1 ? '' : 's'} and ${x.nodes.gpu} GPU node${x.nodes.gpu === 1 ? '' : 's'}`,
    '',
    table(x.engines, [['engine', e => e.name], ['status', e => e.status], ['image', e => e.image || '(none)'],
      ['cuda', e => (e.vendor === 'amd' ? 'rocm' : e.cuda ? `${e.cuda} (${e.cudaFrom})` : '?')],
      ['starts', e => `${e.starts}/${e.schedulable}`, 'r'], ['blocked', e => e.blocked, 'r'], ['unknown', e => e.unknown, 'r']]),
    '',
    ...x.engines.flatMap(e => [
      `${e.name}`,
      ...e.groups.flatMap(gr => [
        `  ${gr.status.padEnd(7)} ${String(gr.count).padStart(3)} node${gr.count === 1 ? ' ' : 's'}  ${g(gr)}${gr.pools.length ? `  [${gr.pools.join(', ')}]` : ''}`,
        ...gr.findings.flatMap(f => [`          ${f.id}: ${f.message}`, `          → ${f.action}`]),
      ]),
      ...e.notes.map(n => `  note: ${n}`),
    ]),
    ...(x.fleet.split.length ? ['', 'Rollouts that would half-fail:', ...x.fleet.split.map(s => `  ${s.message}\n  → ${s.action}`)] : []),
    ...(x.fleet.driverUpgrade ? ['', 'Driver upgrade:',
      ...(x.fleet.driverUpgrade.clearsBlockers ? [`  ${x.fleet.driverUpgrade.clearsBlockers.driver} or later clears every driver blocker (${x.fleet.driverUpgrade.clearsBlockers.engines.join(', ')}); ${x.fleet.driverUpgrade.clearsBlockers.nodesBelow.length} node(s) are below it`] : []),
      `  ${x.fleet.driverUpgrade.clearsAll.driver} or later clears every driver finding (${x.fleet.driverUpgrade.clearsAll.engines.join(', ')}); ${x.fleet.driverUpgrade.clearsAll.nodesBelow.length} node(s) are below it`] : []),
    '',
    x.scope,
    `Sources: ${x.sources.cuda13_0} · ${x.sources.cuda13_2}`,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
