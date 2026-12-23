// aiinfra inference dynamo-preflight: NVIDIA Dynamo's breaking-change ledger against a fleet's manifests, values and
// command lines, before an upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, preflight } from '../dynamo-preflight.mjs';

export const meta = {
  name: 'dynamo-preflight',
  what: 'check NVIDIA Dynamo deployments (DynamoGraphDeployments, Helm values, router policies) for known v1.6-v1.9 upgrade changes',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference dynamo-preflight --profile FILE [--profile FILE…] --target 1.7 [--from 1.6] [--fail] [--json]

  --profile   repeatable; - reads stdin once. DynamoGraphDeployment and DynamoGraphDeploymentRequest manifests, any
              Kubernetes workload whose containers run python -m dynamo.<component> (or a kubectl List of them), Helm
              values for the operator or platform chart, Router policy YAML, or a command line
              (DYN_X=1 python3 -m dynamo.frontend --router-mode kv …).
  --target    the Dynamo version to upgrade to: 1.6 or later. v1.6.0, v1.7.0 and v1.8.0 (17 December 2026) are
              released; v1.9.0 entries come from the ledger's Upcoming section and are marked upcoming.
  --from      the version the components run today, for all of them (default: per component from an ai-dynamo
              image tag such as nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.6.2; unknown means every release up to the
              target). Deprecations apply whatever the version; removals and changes only past it.
  --fail      exit 3 when a known change blocks the upgrade (the component fails at startup or the setting is gone)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes a Dynamo version such as 1.6');
  const inputs = files.map(f => readInputs(readText(f), f));
  const r = preflight({ components: inputs.flatMap(i => i.components), documents: inputs.flatMap(i => i.documents) }, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `Dynamo ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking${x.blocking !== x.blockingReleased ? `, ${x.blockingReleased} in released versions` : ''}, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.components.length} component${x.components.length === 1 ? '' : 's'} and ${x.documents.length} document${x.documents.length === 1 ? '' : 's'}`,
    '',
    ...(x.components.length ? [table(x.components, [['component', c => c.name], ['module', c => c.module ? 'dynamo.' + c.module : (c.componentType || '-')], ['role', c => c.subComponentType || c.componentType || '-'],
      ['today', c => (c.version.current ? `${c.version.current} (${c.version.source})` : 'unknown')]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}  (${f.kind} in ${f.since}${f.upcoming ? ', upcoming' : ''})`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
