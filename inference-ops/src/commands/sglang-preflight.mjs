// Cross-version static compatibility checks from SGLang v1.0.0 and #51074.
import { emit, need, readRecords, UsageError } from '../cli.mjs';

export const meta = {
  name: 'sglang-preflight',
  what: 'check SGLang 0.5 profiles for known 1.0 compatibility changes without launching an engine',
  bool: ['fail'],
  usage: 'aiinfra inference sglang-preflight --profile FILE --target 0.5|1.0 [--fail] [--json]\n'
    + '  FILE: JSON/YAML {args: ["--flag", "value"], config: {flag: value}}; both fields are optional.\n'
    + '  --fail: exit 3 for known blocking changes; 0.5 findings are advisory only.',
};
const removed = new Map(Object.entries({
  'disable-cuda-graph': 'Use --disable-decode-cuda-graph and --disable-prefill-cuda-graph.',
  'enable-dp-attention': 'Use --attn-dp-size with the prior attention DP size.',
  'monokernel-backend': 'Use --enable-amd-monokernel or --enable-nvidia-megakernel as applicable.',
  'enable-flashinfer-allreduce-fusion': 'Use --flashinfer-allreduce-fusion-backend auto.',
  'disable-fast-image-processor': 'Use --image-processor-backend pil.',
  'disable-outlines-disk-cache': 'Drop this no-op option.',
  'show-time-cost': 'Drop this no-op option.',
  'triton-attention-reduce-in-fp32': 'Drop this no-op option.',
}));
const attention = new Map(Object.entries({nsa:'dsa', tokenspeed_mla:'cutedsl_mla', compressed:'dsv4'}));
const choices = new Map([
  ...['attention-backend','prefill-attention-backend','decode-attention-backend','speculative-draft-attention-backend'].map(k => [k, attention]),
  ...['moe-a2a-backend','speculative-moe-a2a-backend'].map(k => [k, new Map([['flashinfer','flashinfer_nvlink_one_sided']])]),
  ['tool-call-parser', new Map([['qwen25','qwen'],['glm45','glm']])],
]);
const record = x => x && typeof x === 'object' && !Array.isArray(x);

export function checkProfile(profile, target) {
  if (typeof target !== 'string' || !/^0\.5(?:\.\d+)?$|^1\.0(?:\.\d+)?$/.test(target)) throw new UsageError('target must be 0.5.x or 1.0.x');
  if (!record(profile) || (profile.args !== undefined && (!Array.isArray(profile.args) || !profile.args.every(a => typeof a === 'string')))
      || (profile.config !== undefined && !record(profile.config))) throw new UsageError('profile requires an args string array and/or a config mapping');
  const severity = target.startsWith('1.') ? 'error' : 'warning';
  const findings = [];
  const check = (name, value, source) => {
    const flag = name.replaceAll('_', '-');
    const replacement = choices.get(flag)?.get(value);
    const advice = removed.get(flag) ?? (replacement ? 'Use ' + replacement + '.' : null);
    if (advice) findings.push({flag, source, severity, advice});
  };
  const args = profile.args ?? [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    const match = /^--([a-z0-9_-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match) continue;
    check(match[1], match[2] ?? args[i + 1], 'args');
  }
  for (const [name, value] of Object.entries(profile.config ?? {})) check(name, value, 'config');
  const blocking = findings.filter(f => f.severity === 'error').length;
  return {target, verdict: blocking ? 'blocked' : findings.length ? 'warnings' : 'no_known_incompatibilities',
    blocking, findings, scope: 'Known removed flags and choice values only; not startup or hardware validation.'};
}

export function run(o) {
  need(o, 'profile', 'target');
  const result = checkProfile(readRecords(o.profile), o.target);
  emit(o, result, r => [`SGLang ${r.target}: ${r.verdict}`,
    ...r.findings.map(f => `  ${f.severity} ${f.source} --${f.flag}: ${f.advice}`), r.scope].join('\n'));
  return o.fail === true && result.blocking ? 3 : 0;
}
