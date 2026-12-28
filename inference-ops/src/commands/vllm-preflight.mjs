// aiinfra inference vllm-preflight: known vLLM 0.34, 0.35 and 0.36 changes across a fleet's engine configs, before the upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readProfiles, preflight } from '../vllm-preflight.mjs';

export const meta = {
  name: 'vllm-preflight',
  what: 'check vLLM engine configs (command lines, manifests, P/D roles) for known 0.34, 0.35 and 0.36 upgrade changes across a fleet',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference vllm-preflight --profile FILE [--profile FILE…] --target 0.36 [--from 0.35] [--platform cuda|rocm] [--fail] [--json]

  --profile   repeatable; - reads stdin. One of: a command line (VLLM_X=1 vllm serve MODEL --flag v …); Kubernetes
              manifests (Deployment, LeaderWorkerSet, llm-d DisaggregatedSet with prefill/decode roles, a
              \`kubectl get -o yaml\` List): every vLLM container's args, env, image, GPU resources and labels; or a
              JSON/YAML profile {name?, role?, platform?, model?, args: [...], env: {...}, config: {...}}.
  --target    the vLLM version to upgrade to: 0.34 or later (the checks cover changes in 0.34.0, 0.35.0 and 0.36.0)
  --from      the vLLM version the engines run today, for all of them (default: per engine from a vLLM image tag such as
              vllm/vllm-openai:v0.34.1; unknown means every release's changes up to the target are checked)
  --platform  cuda or rocm for every profile (default: per profile from platform, amd.com/gpu, a rocm image, the
              llm-d.ai/accelerator-vendor label; else cuda)
  --fail      exit 3 when a known change blocks the upgrade (the engine would fail to start or load the model)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.platform === true) throw new UsageError('--platform takes cuda or rocm');
  if (o.from === true) throw new UsageError('--from takes a vLLM version such as 0.34');
  const profiles = files.flatMap(f => readProfiles(readText(f), f));
  const r = preflight(profiles, { target: o.target, platform: o.platform ?? null, from: o.from ?? null });
  emit(o, r, x => [
    `vLLM ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.profiles.length} engine${x.profiles.length === 1 ? '' : 's'}`,
    '',
    table(x.profiles, [['engine', p => p.name], ['model', p => p.model || '(unknown)'], ['role', p => p.role || '-'], ['platform', p => p.platform],
      ['today', p => (p.version.current ? `${p.version.current} (${p.version.source})` : 'unknown')], ['block size', p => `${p.blockSize.before} → ${p.blockSize.after}${p.blockSize.explicit !== null ? ' (pinned)' : ''}`],
      ['gpu mem', p => (p.gpuMemoryUtilization ?? 'default')]]),
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.profile}  ${f.setting}  (${f.since})`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    ...(x.ungrouped.length ? [`Not in the fleet checks (no model named): ${x.ungrouped.join(', ')}`] : []),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
