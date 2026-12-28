// Cross-version static compatibility checks from SGLang v1.0.0 and #51074: one profile (--profile), or a fleet's
// Kubernetes manifests (--manifest, see ../sglang-fleet.mjs).
import { emit, readRecords, readText, UsageError } from '../cli.mjs';
import { checkFleet, readManifests, NOTES } from '../sglang-fleet.mjs';
import { checkFleet101, profileIssues101, reaches101, NOTES_101 } from '../sglang-101.mjs';

export const meta = {
  name: 'sglang-preflight',
  what: 'check SGLang 0.5 profiles or a fleet\'s manifests for known 1.0 and 1.0.1 changes (removed flags, admin key, SGL_ env, sgl-model-gateway, image repositories) without launching an engine',
  bool: ['fail'],
  multi: ['manifest'],
  usage: 'aiinfra inference sglang-preflight (--profile FILE | --manifest FILE [--manifest FILE…]) --target 0.5|1.0|1.0.1 [--fail] [--json]\n'
    + '  --profile FILE: JSON/YAML {args: ["--flag", "value"], config: {flag: value}}; both fields are optional.\n'
    + '  --manifest FILE: repeatable; Kubernetes YAML/JSON (several documents or a kubectl List; - reads stdin once).\n'
    + '    Every SGLang server container (sglang.launch_server, sglang serve, lmsysorg/sglang images) is checked, and\n'
    + '    anything in its namespace that calls the admin routes 1.0 locks behind --admin-api-key.\n'
    + '  --target 1.0.1 (or later 1.0.x) adds 1.0.1\'s changes for servers and routers on older or unknown images.\n'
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
  'enable-pdmux': 'PD multiplexing is removed in 1.0: drop the option.',
  'pdmux-config-path': 'PD multiplexing is removed in 1.0: drop the option.',
  'sm-group-num': 'PD multiplexing is removed in 1.0: drop the option.',
}));
const attention = new Map(Object.entries({nsa:'dsa', tokenspeed_mla:'cutedsl_mla', compressed:'dsv4'}));
const choices = new Map([
  ...['attention-backend','prefill-attention-backend','decode-attention-backend','speculative-draft-attention-backend'].map(k => [k, attention]),
  ...['moe-a2a-backend','speculative-moe-a2a-backend'].map(k => [k, new Map([['flashinfer','flashinfer_nvlink_one_sided']])]),
  ['tool-call-parser', new Map([['qwen25','qwen'],['glm45','glm']])],
]);
// choice values removed with no one-to-one replacement
const gone = new Map([['moe-runner-backend', new Map([['triton_kernel', 'The triton_kernel MoE runner is removed in 1.0 (sglang-kernel no longer ships triton_kernels): choose another --moe-runner-backend.']])]]);
const record = x => x && typeof x === 'object' && !Array.isArray(x);

// the known removed flags and choice values in launch arguments and resolved config: [{flag, value, source, advice}]
export function flagIssues(args = [], config = {}) {
  const out = [];
  const check = (name, value, source) => {
    const flag = name.replaceAll('_', '-');
    const replacement = choices.get(flag)?.get(value);
    const choice = replacement ?? gone.get(flag)?.get(value);
    const advice = removed.get(flag) ?? (replacement ? 'Use ' + replacement + '.' : choice ?? null);
    if (advice) out.push({flag, ...(removed.has(flag) ? {} : {value}), source, advice});
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    const match = /^--([a-z0-9_-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match) continue;
    check(match[1], match[2] ?? args[i + 1], 'args');
  }
  for (const [name, value] of Object.entries(config)) check(name, value, 'config');
  return out;
}

const checkTarget = target => {
  if (typeof target !== 'string' || !/^0\.5(?:\.\d+)?$|^1\.0(?:\.\d+)?$/.test(target)) throw new UsageError('target must be 0.5.x or 1.0.x');
};

export function checkProfile(profile, target) {
  checkTarget(target);
  if (!record(profile) || (profile.args !== undefined && (!Array.isArray(profile.args) || !profile.args.every(a => typeof a === 'string')))
      || (profile.config !== undefined && !record(profile.config))) throw new UsageError('profile requires an args string array and/or a config mapping');
  const severity = target.startsWith('1.') ? 'error' : 'warning';
  const findings = [...flagIssues(profile.args ?? [], profile.config ?? {}).map(({flag, source, advice}) => ({flag, source, severity, advice})),
    ...profileIssues101(profile.args ?? [], profile.config ?? {}, target).map(({flag, severity: s, advice}) => ({flag, source: 'args', severity: s, advice, since: '1.0.1'}))];
  const blocking = findings.filter(f => f.severity === 'error').length;
  return {target, verdict: blocking ? 'blocked' : findings.length ? 'warnings' : 'no_known_incompatibilities',
    blocking, findings, scope: 'Known removed flags and choice values only' + (reaches101(target) ? ', through 1.0.1' : '') + '; not startup or hardware validation.'};
}

const RANK = { error: 0, warning: 1, info: 2 };
export const FLEET_SCOPE = 'Known SGLang 1.0 changes from the release notes and docs: removed flags and choice values, the legacy SGL_ prefix and renamed variables, settings 1.0 rejects at startup, the admin key for admin routes, sgl-model-gateway\'s removal and data_parallel_rank. Admin callers are matched by namespace from text in the manifests; a caller outside them is not seen. Not a startup, request API or hardware check: stage the upgrade before rollout.';

// a fleet: manifests read with readManifests, plus an optional profile
export function checkManifests(inputs, target, profile = null) {
  checkTarget(target);
  if (!inputs.length) throw new UsageError('nothing to check');
  const fleet = checkFleet(inputs, { target, removedFlags: argv => flagIssues(argv) });
  const findings = [...(profile ? checkProfile(profile, target).findings.map(f => ({ ...f, id: 'removed-flag', component: 'profile', setting: `--${f.flag}`,
    message: `SGLang ${target} ${f.severity === 'error' ? 'rejects' : 'deprecates'} --${f.flag}.`, from: f.source, source: f.since ? NOTES_101 : NOTES })) : []), ...fleet.findings, ...checkFleet101(inputs, target)]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { kind: 'aiinfra.inference.sglang-preflight', version: 1, target,
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    servers: fleet.servers, findings,
    scope: FLEET_SCOPE + (reaches101(target) ? ` Also 1.0.1's changes (${NOTES_101}) for servers and routers on older or unknown images.` : '') + (fleet.servers.length ? '' : ' No SGLang server container was found in the manifests.') };
}

export function run(o) {
  if (o.target === undefined || o.target === true || o.target === '') throw new UsageError('missing --target');
  const manifests = [].concat(o.manifest ?? []).filter(f => f !== true);
  const hasProfile = o.profile !== undefined && o.profile !== true && o.profile !== '';
  if (!hasProfile && !manifests.length) throw new UsageError('missing --profile or --manifest');
  if ([o.profile, ...manifests].filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (!manifests.length) {
    const result = checkProfile(readRecords(o.profile), o.target);
    emit(o, result, r => [`SGLang ${r.target}: ${r.verdict}`,
      ...r.findings.map(f => `  ${f.severity} ${f.source} --${f.flag}: ${f.advice}`), r.scope].join('\n'));
    return o.fail === true && result.blocking ? 3 : 0;
  }
  checkTarget(o.target);
  const result = checkManifests(manifests.map(f => readManifests(readText(f), f)), o.target, hasProfile ? readRecords(o.profile) : null);
  emit(o, result, r => [`SGLang ${r.target} preflight: ${r.verdict} (${r.counts.error} blocking, ${r.counts.warning} warnings, ${r.counts.info} info) across ${r.servers.length} server${r.servers.length === 1 ? '' : 's'}`,
    ...r.servers.map(s => `  ${s.component}  admin key: ${s.adminKey}${s.adminKeyFrom ? ` (${s.adminKeyFrom})` : ''}${s.adminCallers.length ? `, ${s.adminCallers.length} admin caller(s)` : ''}`),
    '',
    ...r.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.component}  ${f.setting}`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    r.scope].join('\n'));
  return o.fail === true && result.blocking ? 3 : 0;
}
