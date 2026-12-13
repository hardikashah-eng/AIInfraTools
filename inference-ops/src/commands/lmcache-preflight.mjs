// aiinfra inference lmcache-preflight: LMCache's v0.5.7.post1 and v0.5.9 changes against a fleet's LMCache servers,
// coordinators, engines and monitors, before an upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, preflight } from '../lmcache-preflight.mjs';

export const meta = {
  name: 'lmcache-preflight',
  what: 'check LMCache servers, coordinators, engines and monitors for the known v0.5.7.post1 and v0.5.9 changes (gRPC default, URL schemes, chunk sizes, keyed /metrics, non-root images)',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference lmcache-preflight --profile FILE [--profile FILE…] --target 0.5.9 [--from 0.5.8] [--fail] [--json]

  --profile   repeatable; - reads stdin once. Kubernetes workloads (any kind, a kubectl List) whose containers run
              lmcache server, lmcache coordinator, or an engine with an LMCache MP connector (vLLM --kv-transfer-config
              with lmcache.mp.* keys, SGLang extra config), or use an lmcache/* image; Services, ServiceMonitors and
              PodMonitors (which scrape reaches the coordinator); LMCache operator resources; or a command line
              (lmcache server --chunk-size 256 …, vllm serve … --kv-transfer-config '{…}').
  --target    the LMCache version to upgrade to: 0.5.7.post1 or later (v0.5.7.post1 and v0.5.9 are checked).
  --from      the version everything runs today (default: per container from an lmcache/* image tag such as
              lmcache/vllm-openai:v0.5.8; unknown means every release up to the target).
  --fail      exit 3 when a known change blocks the upgrade (a server engines cannot reach, a flag that stops startup,
              a scrape or probe that gets 401, a cache mounted where the image no longer looks)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes an LMCache version such as 0.5.8');
  const inputs = files.map(f => readInputs(readText(f), f));
  const r = preflight({ units: inputs.flatMap(i => i.units), documents: inputs.flatMap(i => i.documents) }, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `LMCache ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.components.length} container${x.components.length === 1 ? '' : 's'} and ${x.documents.length} document${x.documents.length === 1 ? '' : 's'}`,
    '',
    ...(x.components.length ? [table(x.components, [['container', c => c.name], ['role', c => c.role], ['today', c => (c.version.current ? `${c.version.current} (${c.version.source})` : 'unknown')],
      ['reaches', c => c.urls.join(' ') || '-'], ['model × world', c => (c.model ? `${c.model} × ${c.worldSize}` : '-')]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}  (${f.kind} in ${f.since})`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
