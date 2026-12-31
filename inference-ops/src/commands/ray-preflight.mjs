// aiinfra inference ray-preflight: Ray 2.59 and 2.61 against a fleet's Ray Serve applications and Ray clusters
// (KubeRay resources, ray start workloads, Serve configs, Python apps, and the scrapes that read their metrics).
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, preflight } from '../ray-preflight.mjs';

export const meta = {
  name: 'ray-preflight',
  what: 'check Ray Serve and KubeRay clusters, Serve configs, Python apps and their scrapes for the known Ray 2.59 and 2.61 changes (token auth on every cluster, metrics behind the token, removed Serve APIs)',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference ray-preflight --profile FILE [--profile FILE…] --target 2.61 [--from 2.58.0] [--fail] [--json]

  --profile   repeatable; - reads stdin once. KubeRay RayCluster, RayService (with its serveConfigV2) and RayJob
              resources; workloads whose containers run ray start or use a rayproject/ray* image; Serve config files
              (applications: …) as files or in a ConfigMap; Python Serve applications (.py, scanned as text);
              Services, ServiceMonitors and PodMonitors; a Prometheus config (scrape_configs); or a command line
              (ray start --head …).
  --target    the Ray version to upgrade to: 2.59 or later (the 2.59.0 and 2.61.0 notes are checked).
  --from      the version everything runs today (default: per cluster from spec.rayVersion, else a rayproject/ray*
              image tag; Serve configs in a RayService take its cluster's; unknown means every release up to the
              target).
  --fail      exit 3 when a known change blocks the upgrade (a head that does not start, a config or app Serve
              refuses, a scrape that is refused)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes a Ray version such as 2.58.0');
  const inputs = files.map(f => readInputs(readText(f), f));
  const all = k => inputs.flatMap(i => i[k]);
  const r = preflight({ clusters: all('clusters'), serve: all('serve'), python: all('python'), documents: all('documents'), scrapeJobs: all('scrapeJobs') }, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `Ray ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.components.length} component${x.components.length === 1 ? '' : 's'} and ${x.documents.length} scrape or Service document${x.documents.length === 1 ? '' : 's'}`,
    '',
    ...(x.components.length ? [table(x.components, [['component', c => c.name], ['role', c => c.role], ['today', c => (c.version.current ? `${c.version.current} (${c.version.source})` : 'unknown')],
      ['detail', c => (c.role === 'cluster' ? `${c.heads} head, ${c.workers} worker container${c.workers === 1 ? '' : 's'}${c.serveConfigs ? `, ${c.serveConfigs} Serve config` : ''}` : c.role === 'serve-config' ? `${c.deployments} deployment${c.deployments === 1 ? '' : 's'}` : 'scanned as text')]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}  (${f.kind} in ${f.since})`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    ...x.releaseCoverage.map(c => `Coverage ${c.version}: ${c.status} — ${c.detail}`),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
