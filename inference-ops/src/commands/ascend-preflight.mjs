// aiinfra inference ascend-preflight: vllm-ascend's own deprecation and configuration changes (v0.30.0.post1 to
// v0.35.0rc1) against a fleet's Huawei Ascend engines, before an upgrade.
import { emit, need, readText, table, UsageError } from '../cli.mjs';
import { readEngines, preflight } from '../ascend-preflight.mjs';

export const meta = {
  name: 'ascend-preflight',
  what: 'check vllm-ascend engines on Huawei Ascend NPUs for vllm-ascend\'s own v0.30.0.post2 to v0.35.0rc1 changes (Model Runner V1 removal, AscendStore keys, Mooncake connectors and the P/D lease, removed and deprecated settings)',
  multi: ['manifest', 'profile'],
  bool: ['fail'],
  usage: `
aiinfra inference ascend-preflight (--manifest FILE… | --profile FILE…) --target 0.30.0.post2|0.32|0.34|0.35 [--from 0.30.0] [--fail] [--json]

  --manifest  repeatable; - reads stdin once. Kubernetes workloads (any kind, a kubectl List). Every container on a
              vllm-ascend image (quay.io/ascend/vllm-ascend) or running vllm serve with huawei.com/Ascend* NPUs.
  --profile   repeatable. JSON/YAML {name?, namespace?, image?, model?, args: [...], env: {...}, config: {...}}, or a
              vllm serve command line (leading NAME=value words are its environment).
  --target    the vllm-ascend version to upgrade to: 0.32, 0.34 or 0.35 (an rc such as 0.35.0rc1 is fine; their
              findings are marked candidate), or 0.30.0.post2 for engines staying on the 0.30 line.
  --from      the version every engine runs today (default: per container from its vllm-ascend image tag; unknown
              means every release up to the target, and the finding is marked assumed).
  --fail      exit 3 when a known change blocks the upgrade (fails at startup, or prefill and decode disagree)

Only vllm-ascend's changes are checked; run vllm-preflight for vLLM's own.`,
};

export function run(o) {
  need(o, 'target');
  const files = [...[].concat(o.manifest ?? []), ...[].concat(o.profile ?? [])];
  if (files.some(f => f === true)) throw new UsageError('--manifest and --profile take a file');
  if (!files.length) throw new UsageError('missing --manifest or --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o.from === true) throw new UsageError('--from takes a vllm-ascend version such as 0.30.0');
  const engines = files.flatMap(f => readEngines(readText(f), f));
  if (!engines.length) throw new UsageError('no vllm-ascend engine in the input (a vllm-ascend image, or vllm serve with huawei.com/Ascend* NPUs)');
  const r = preflight(engines, { target: o.target, from: o.from ?? null });
  emit(o, r, x => [
    `vllm-ascend ${x.from ? `${x.from} → ` : ''}${x.target} preflight${x.candidate ? ' (release candidate)' : ''}: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.engines.length} engine${x.engines.length === 1 ? '' : 's'}; checks through ${x.checksThrough}`,
    '',
    table(x.engines, [['engine', e => e.name], ['today', e => (e.version.current ? `${e.version.current} (${e.version.source})` : 'unknown')], ['model', e => e.model || '-'],
      ['kv role', e => e.kvRole || '-'], ['connectors', e => e.connectors.join(' ') || '-'], ['status', e => e.status]]),
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.engine}  ${f.setting}  (${f.since}${f.candidate ? ', candidate' : ''}${f.assumed ? ', version assumed' : ''})`, `        ${f.message}`, `        → ${f.fix}`]),
    ...(x.findings.length ? [`Source: ${x.releases[0].url}`, ''] : []),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
