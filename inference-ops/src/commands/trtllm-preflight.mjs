// aiinfra inference trtllm-preflight: TensorRT-LLM's 1.3 and 1.4 release notes against a fleet's trtllm-serve
// servers, their configs, probes and scrapes, before an upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readInputs, preflight } from '../trtllm-preflight.mjs';

export const meta = {
  name: 'trtllm-preflight',
  what: 'check trtllm-serve deployments (manifests, --config YAML, disaggregated configs, scrapes) for known TensorRT-LLM 1.3-1.4 upgrade changes',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference trtllm-preflight --profile FILE [--profile FILE…] --target 1.4 [--from 1.3] [--fail] [--json]

  --profile   repeatable; - reads stdin once. Kubernetes workloads whose containers run trtllm-serve (or use a
              tensorrt-llm image), or a kubectl List of them; ConfigMaps holding the YAML passed as --config or
              --extra_llm_api_options; that YAML as a file of its own; a disaggregated config (context_servers,
              generation_servers); a LoRA adapter_config.json; ServiceMonitors, PodMonitors or scrape configs; or a
              command line (TRTLLM_X=1 trtllm-serve MODEL --config extra.yaml …).
  --target    the TensorRT-LLM version to upgrade to: 1.3 or later. 1.4 is a release candidate: its findings are
              marked candidate.
  --from      the version the servers run today, for all of them (default: per server from a tensorrt-llm image tag
              such as nvcr.io/nvidia/tensorrt-llm/release:1.3.0; unknown means every release up to the target).
              Deprecations apply whatever the version; removals and changes only past it.
  --fail      exit 3 when a known change blocks the upgrade (the server fails at startup, refuses requests, or a
              setting is gone)`,
};

export function run(o) {
  need(o, 'profile', 'target');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes a TensorRT-LLM version such as 1.3');
  const inputs = files.map(f => readInputs(readText(f), f));
  const r = preflight({ servers: inputs.flatMap(i => i.servers), configs: inputs.flatMap(i => i.configs), documents: inputs.flatMap(i => i.documents) }, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `TensorRT-LLM ${x.from ? `${x.from} → ` : ''}${x.target} preflight: ${x.verdict} (${x.counts.error} blocking${x.blocking !== x.blockingReleased ? `, ${x.blockingReleased} in released versions` : ''}, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.servers.length} server${x.servers.length === 1 ? '' : 's'}, ${x.configs.length} config${x.configs.length === 1 ? '' : 's'} and ${x.documents.length} document${x.documents.length === 1 ? '' : 's'}`,
    '',
    ...(x.servers.length ? [table(x.servers, [['server', s => s.name], ['runs', s => s.subcommand], ['role', s => s.role || '-'], ['config', s => s.config || '-'],
      ['today', s => (s.version.current ? `${s.version.current} (${s.version.source})` : 'unknown')]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}  (${f.kind} in ${f.since}${f.candidate ? ', release candidate' : ''})`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
