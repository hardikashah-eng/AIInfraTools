// aiinfra inference nixl-telemetry: is NIXL's KV-transfer telemetry on, exported, scraped and fenced, across a fleet's
// prefill/decode and KV-transfer workloads.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, check } from '../nixl-telemetry.mjs';

export const meta = {
  name: 'nixl-telemetry',
  what: 'check whether NIXL KV-transfer telemetry is on, exported, scraped and fenced across prefill/decode workloads (NIXL_TELEMETRY_* settings, ports, monitors)',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference nixl-telemetry --profile FILE [--profile FILE…] [--fail] [--json]

  --profile   repeatable; - reads stdin once. Kubernetes manifests (YAML or JSON, several documents or a kubectl List):
              workloads of any kind (Deployment, StatefulSet, Pod, LeaderWorkerSet, llm-d DisaggregatedSet…) whose
              containers move KV over NIXL (vLLM --kv-transfer-config with a Nixl kv_connector, a --*transfer-backend
              or --*connector flag set to nixl, NIXL_* variables) or set NIXL_TELEMETRY_*; and the Services,
              ServiceMonitors and PodMonitors that might scrape them.
  --fail      exit 3 when telemetry is silently off or cannot be collected (an unaccepted NIXL_TELEMETRY_ENABLE value,
              a port clash in the pod, a bad number, a scrape of an exporter bound to 127.0.0.1)`,
};

export function run(o) {
  need(o, 'profile');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  const inputs = files.map(f => readInputs(readText(f), f));
  const r = check({ pods: inputs.flatMap(i => i.pods), documents: inputs.flatMap(i => i.documents) });
  emit(o, r, x => [
    x.agents.length
      ? `NIXL telemetry: ${x.verdict} (${x.counts.error} errors, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.agents.length} container${x.agents.length === 1 ? '' : 's'} and ${x.documents.length} monitor or Service document${x.documents.length === 1 ? '' : 's'}`
      : 'NIXL telemetry: no container in the input moves KV over NIXL or sets NIXL_TELEMETRY_*; nothing to check.',
    '',
    ...(x.agents.length ? [table(x.agents, [['container', a => a.name], ['role', a => a.role || '-'], ['telemetry', a => a.telemetry.enabled],
      ['exporter', a => a.telemetry.exporter + (a.telemetry.exporter === 'prometheus' ? ' (beta)' : '')],
      ['listens', a => (a.telemetry.port ? `${a.telemetry.bind}:${a.telemetry.port}` : a.telemetry.exporter === 'shared-memory' ? a.telemetry.dir : '-')], ['scrape candidates', a => a.scrapedBy.join(', ') || (a.uncertainScrapers.length ? 'namespace unknown' : '-')]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}`, `        ${f.message}`, `        → ${f.advice}`]),
    ...(x.findings.length ? [`Source: ${x.findings[0].source}`] : []),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
