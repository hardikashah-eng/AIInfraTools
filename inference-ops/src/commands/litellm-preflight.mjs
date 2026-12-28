// aiinfra inference litellm-preflight: LiteLLM v1.114.0's breaking changes, and v1.116.0-rc.1's billing changes and
// removals, against a gateway's proxy config, the workloads and images that run it, its install files, its alert
// rules and its admin exports, before an upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, preflight } from '../litellm-preflight.mjs';

export const meta = {
  name: 'litellm-preflight',
  what: 'check a LiteLLM proxy (config.yaml, workloads, install files, alert rules, key/team/user exports) for known v1.114 and v1.116 upgrade changes',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference litellm-preflight --profile FILE [--profile FILE…] --target 1.114|1.116 [--from 1.113.2] [--fail] [--json]

  --profile   repeatable; - reads stdin once. The proxy's config.yaml (model_list, litellm_settings, general_settings,
              mcp_servers), as a file or in a ConfigMap; Kubernetes workloads on a LiteLLM image (ghcr.io/berriai/
              litellm…) or running litellm --config, or a kubectl List of them; a Dockerfile, requirements file or
              install script that installs litellm; a PrometheusRule or Prometheus rule file (thresholds on
              litellm_overhead_latency_metric); or a JSON export from the admin API (/key/list, /team/list,
              /user/list, /customer/list, or one object with keys, teams, users and customers arrays).
  --target    the LiteLLM version to upgrade to: 1.114 or later (the v1.114.0 notes are checked; from 1.116, the
              v1.116.0-rc.1 notes too, marked release candidate; v1.115 stable coverage is partial).
  --from      the version the proxy runs today, for every component (default: per workload from its image tag, per
              install file from its litellm==X pin; unknown means it is checked).
  --fail      exit 3 when a known change blocks the upgrade (the proxy stops at startup or callers are refused)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes a LiteLLM version such as 1.113.2');
  if (o.target === true) throw new UsageError('--target takes a LiteLLM version such as 1.114');
  const inputs = files.map(f => readInputs(readText(f), f));
  const all = k => inputs.flatMap(i => i[k]);
  const r = preflight({ workloads: all('workloads'), configs: all('configs'), installs: all('installs'), exports: all('exports'), rules: all('rules') }, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `LiteLLM ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.components.length} component${x.components.length === 1 ? '' : 's'}`,
    '',
    table(x.components, [['component', c => c.name], ['kind', c => c.kind], ['today', c => (c.version ? (c.version.current ? `${c.version.current} (${c.version.source})` : 'unknown') : '-')],
      ['detail', c => (c.kind === 'workload' ? `${c.image || 'command'}${c.replicas !== null ? `, ${c.replicas} replicas` : ''}` : c.kind === 'config' ? `${c.models} models${c.linkedTo ? `, ${c.linkedTo}` : ''}` : c.kind === 'install' ? c.requirements.join(' ') || 'runs the proxy' : c.kind === 'rules' ? `${c.rules} rule${c.rules === 1 ? '' : 's'}` : Object.entries(c.rows).filter(([, n]) => n).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', '))]]),
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}${f.candidate ? `  (${f.kind} in ${f.since}, release candidate)` : ''}`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    ...x.releaseCoverage.map(c => `Coverage ${c.version}: ${c.status} — ${c.detail}`),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
