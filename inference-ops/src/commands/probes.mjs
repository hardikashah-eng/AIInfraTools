// aiinfra inference probes: engine health probes against what vLLM and SGLang serve and how long they take to load.
import { emit, need, num, readText, table, UsageError } from '../cli.mjs';
import { readEngines, audit, DEFAULT_LOAD_SECONDS, LOAD_ANNOTATION } from '../probes.mjs';

export const meta = {
  name: 'probes',
  what: 'check inference engines\' startup, readiness and liveness probes against their port, served paths and load time',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference probes --profile FILE [--profile FILE…] [--load-seconds N] [--fail] [--json]

  --profile       repeatable; - reads stdin once. Kubernetes manifests: Deployment, StatefulSet, Pod, LeaderWorkerSet
                  (leader and worker templates), llm-d DisaggregatedSet roles, KServe pod specs, several per file, or
                  a \`kubectl get -o yaml|json\` List. Every vLLM or SGLang container is checked.
  --load-seconds  how long an engine takes to load its model and start serving (default ${DEFAULT_LOAD_SECONDS}, an assumption the
                  report says it made). The pod annotation ${LOAD_ANNOTATION} overrides it per engine.
  --fail          exit 3 when a probe would keep a pod from ever serving or restart it while it loads (an error)`,
};

const probeCell = p => (!p ? '-' : p.handler === 'http' || p.handler === 'exec-http' ? `${p.path}:${p.port ?? '?'}` : `${p.handler}:${p.port ?? p.portRaw ?? '?'}`);

export function run(o) {
  need(o, 'profile');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  const load = o['load-seconds'] === undefined ? null : num(o, 'load-seconds');
  const engines = files.flatMap(f => readEngines(readText(f), f === '-' ? 'stdin' : f));
  const r = audit(engines, { loadSeconds: load });
  emit(o, r, x => [
    `Engine probes: ${x.verdict} (${x.counts.error} errors, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.engines.length} engine${x.engines.length === 1 ? '' : 's'}; load time ${x.load.seconds} s${x.load.assumed ? ' (assumed: set --load-seconds or the ' + x.load.annotation + ' annotation)' : ''}`,
    '',
    table(x.engines, [['engine', e => e.name], ['kind', e => e.engine + (e.version ? ' ' + e.version : '')], ['port', e => e.port, 'r'],
      ['readiness', e => (e.worker ? 'worker' : probeCell(e.probes.readiness))], ['liveness', e => probeCell(e.probes.liveness)],
      ['startup/load', e => `${e.probes.startup ? e.probes.startup.budgetSeconds + ' s' : e.probes.liveness ? 'none (liveness ' + e.probes.liveness.budgetSeconds + ' s)' : 'none'} / ${e.load.seconds} s`],
      ['grace', e => `${e.terminationGracePeriodSeconds} s${e.preStop ? ' +preStop' : ''}`]]),
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.engine}  ${f.probe}`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
