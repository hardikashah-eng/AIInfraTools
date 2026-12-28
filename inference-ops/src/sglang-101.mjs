// SGLang 1.0.1 for sglang-preflight. 1.0.1 is a patch release under the v1.x compatibility policy (a documented flag,
// variable, route or Engine API is removed or renamed only after an earlier v1.x release deprecated it with a warning),
// but it still changes what a fleet runs: it drops the unimplemented `priority` choice of --schedule-policy, removes the
// sglang.runtime.v1 gRPC bridge and delayed sampling, deprecates --enable-shared-experts-attn-tp, renames the LoRA
// capacity flags and KDA DWDP, stops auto-enabling FlashInfer AllReduce Fusion on Hopper (SM90), changes two sgl-router
// defaults (chat routing reorg, one retry), needs PyTorch 2.15 on CUDA 13.4, and moves every non-NVIDIA platform and the
// nightlies to their own Docker Hub repositories.
//
// These checks apply to a server or router when --target is 1.0.1 or later and its image is older than 1.0.1 (or of
// unknown version). Source: the 1.0.1 release notes, read from the release mirror; each finding names its pull request.
import { containersOf, isServer, strings } from './sglang-fleet.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

export const NOTES_101 = 'https://newreleases.io/project/github/sgl-project/sglang/release/v1.0.1';
export const BLOG_V1 = 'https://www.lmsys.org/blog/2026-12-04-sglang-v1/';
const PR = n => `https://github.com/sgl-project/sglang/pull/${n}`;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

const VERSION = /^(\d+)\.(\d+)(?:\.(\d+))?/;
const vparse = t => { const m = VERSION.exec(String(t ?? '')); return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
export const reaches101 = target => vparse(target) !== null && vcmp(target, '1.0.1') >= 0;

// any lmsysorg SGLang image (lmsysorg/sglang, -rocm, -xpu, -cpu, -nightly…) → { repo, tag, version }
export function sglangImage(image) {
  const m = /(?:^|\/)lmsysorg\/(sglang(?:-[a-z0-9]+)*)(?::([^@\s]+))?/.exec(image || '');
  if (!m) return null;
  const tag = m[2] ?? null, v = tag ? /^v?(\d+\.\d+(?:\.\d+)?)/.exec(tag) : null;
  return { repo: `lmsysorg/${m[1]}`, tag, version: v ? v[1] : null };
}
// the platform a tag on the shared lmsysorg/sglang repository was built for, and where 1.0.1 publishes it
const PLATFORM_REPO = [[/rocm|mi3\d+x/i, 'AMD ROCm', 'lmsysorg/sglang-rocm', 'v1.0.1-rocm10-mi35x or v1.0.1-rocm10-mi30x'],
  [/xpu/i, 'Intel GPU', 'lmsysorg/sglang-xpu', 'v1.0.1'], [/(^|[-_.])(cpu|xeon)([-_.]|$)/i, 'CPU', 'lmsysorg/sglang-cpu', 'v1.0.1-xeon or v1.0.1-arm64']];
const NIGHTLY = /nightly|dev/i;

const tp = f => Number(f['tp-size'] ?? f['tensor-parallel-size'] ?? f.tp ?? 1);
const isRouter = (argv, image) => /(^|[\s/])(sgl-router|sglang_router)\b|lmsysorg\/sgl-router/.test(`${argv.join(' ')} ${image}`);

// the 1.0.1 checks for --manifest inputs → findings
export function checkFleet101(inputs, target) {
  if (!reaches101(target)) return [];
  const findings = [];
  const add = (severity, id, component, setting, message, advice, source) => findings.push({ id, component, severity, setting, message, advice, source, since: '1.0.1' });
  const containers = inputs.flatMap(i => i.docs.flatMap(d => containersOf(d, i.file)));
  const older = c => { const v = sglangImage(c.image)?.version; return v === null || v === undefined || vcmp(v, '1.0.1') < 0; };
  const fusion = [], cuda = [];

  for (const c of containers) {
    if (isRouter(c.argv, c.image) && !isServer(c.argv, c.image)) {
      const f = flagsOf(c.argv);
      if (!('chat-routing' in f)) add('info', 'router-chat-routing-default', c.component, '--chat-routing (default)', 'SGLang 1.0.1\'s sgl-router defaults --chat-routing to reorg. This router leaves it to the default, so its chat routing changes with the upgrade.',
        'Pin --chat-routing to the mode you run today if you rely on it, or compare routing and cache hit rates on a staged router.', PR(55467));
      add('info', 'router-retry-default', c.component, 'retries (default)', 'SGLang 1.0.1\'s sgl-router retries a failed request once by default. Under overload a retry adds load to the workers, and a request with side effects (a tool call, a write) can run twice.',
        'Check the retry settings in the 1.0.1 sgl-router --help and pin them if you rely on no retries; make sure clients or the gateway in front do not retry the same failure too.', PR(55696));
      continue;
    }
    if (!isServer(c.argv, c.image) || !older(c)) continue;
    const f = flagsOf(c.argv);
    if (String(f['schedule-policy'] ?? '').toLowerCase() === 'priority')
      add('error', 'schedule-policy-priority', c.component, '--schedule-policy priority', 'SGLang 1.0.1 drops the priority choice of --schedule-policy, which was never implemented: the argument parser no longer accepts it, so the server does not start.',
        'Use another --schedule-policy (fcfs, lpm, …). For request priorities, 1.0.1 supports priority scheduling with the shortest-prefill-first policy (#54313): check its switch in the 1.0.1 --help.', `${PR(56827)} ${PR(54313)}`);
    if ('enable-shared-experts-attn-tp' in f)
      add('warning', 'shared-experts-attn-tp', c.component, '--enable-shared-experts-attn-tp', 'SGLang 1.0.1 deprecates --enable-shared-experts-attn-tp in favor of --shared-experts-tp-size. Under the v1.x policy it still works with a warning, and a later 1.x release may remove it.',
        'Move to --shared-experts-tp-size with the shared-experts TP size you run today.', PR(57640));
    const kda = Object.keys(f).find(k => /^kda-dwdp/.test(k));
    if (kda) add('info', 'kda-dwdp-renamed', c.component, `--${kda}`, `SGLang 1.0.1 renames KDA DWDP to dense DWDP (rename only, no behavior change); the flag is now --dense-dwdp-size.`,
      `Switch to --dense-dwdp-size before a later 1.x release drops --${kda}.`, PR(57134));
    const lora = ['max-loaded-loras', 'max-loras-per-batch', 'lora-eviction-policy'].filter(k => k in f);
    if (lora.length) add('info', 'lora-capacity-flags', c.component, lora.map(k => `--${k}`).join(' '), 'SGLang 1.0.1 renames the LoRA capacity flags after host and device memory. Under the v1.x policy the old names keep working with a deprecation warning.',
      'Read the new names in the 1.0.1 --help and switch to them, so the warning does not hide a later removal.', PR(58025));
    if ('SGLANG_ENABLE_DELAY_SAMPLE' in c.env)
      add('info', 'delayed-sampling-removed', c.component, 'env SGLANG_ENABLE_DELAY_SAMPLE', 'SGLang 1.0.1 removes delayed sampling: this variable no longer changes anything.', 'Drop the variable.', PR(54849));

    const img = sglangImage(c.image);
    const platform = img && img.repo === 'lmsysorg/sglang' && img.tag ? PLATFORM_REPO.find(([re]) => re.test(img.tag)) : null;
    if (platform) add('warning', 'image-repository', c.component, `image ${c.image}`, `From 1.0.1 each platform has its own Docker Hub repository: ${platform[1]} builds are published at ${platform[2]} (${platform[3]}), not as tags of lmsysorg/sglang.`,
      `Point the image at ${platform[2]} for the upgrade; mirror that repository too if you pull through a private registry.`, NOTES_101);
    else if (img && img.repo === 'lmsysorg/sglang' && NIGHTLY.test(img.tag ?? '')) add('info', 'image-repository', c.component, `image ${c.image}`, 'From 1.0.1 nightlies are no longer mixed with releases: they are published at lmsysorg/sglang-nightly (NVIDIA) and lmsysorg/sglang-rocm-nightly (AMD).',
      'Point nightly pulls at the nightly repository.', NOTES_101);
    // NVIDIA: the shared repository with no other platform in the tag, or an image that is not SGLang's (in-house)
    const nvidia = !platform && (!img || (img.repo === 'lmsysorg/sglang' && !/rocm|xpu|cpu|xeon|npu|mi3\d+x/i.test(img.tag ?? '')));
    if (nvidia) cuda.push(c.component);
    if (nvidia && tp(f) > 1 && !('flashinfer-allreduce-fusion-backend' in f)) fusion.push(c.component);
  }

  // anything in the manifests that imports the removed gRPC bridge (a client script in a ConfigMap, a command line)
  for (const i of inputs) for (const d of i.docs) {
    const where = `${i.file}: ${d.kind}/${record(d.metadata) && d.metadata.name ? d.metadata.name : '?'}`;
    const hit = strings(d).find(([, v]) => /\bsglang\.runtime\.v1\b/.test(v));
    if (hit) add('error', 'runtime-v1-bridge', where, hit[0], 'SGLang 1.0.1 removes the deprecated sglang.runtime.v1 gRPC bridge: code that imports it fails after the upgrade.',
      'Move the client to the gRPC API the 1.0.1 release notes and docs name as its replacement, and test it against a staged 1.0.1 server.', PR(52996));
  }

  if (fusion.length) add('info', 'allreduce-fusion-sm90', fusion.join(', '), '--flashinfer-allreduce-fusion-backend (default)', 'SGLang 1.0.1 stops auto-enabling FlashInfer AllReduce Fusion on Hopper (SM90). These tensor-parallel servers leave the backend to the default: on H100, H200 or H20 nodes they run without the fusion after the upgrade, which can change decode latency.',
    'On Hopper, compare decode latency on a staged 1.0.1 server, and set --flashinfer-allreduce-fusion-backend explicitly if the fusion helped.', PR(51146));
  if (cuda.length) add('info', 'cuda134-pytorch', cuda.join(', '), 'CUDA 13.4', 'SGLang 1.0.1 needs PyTorch 2.15 for CUDA 13.4; the NVIDIA image lmsysorg/sglang:v1.0.1 is a CUDA 13.4 build, so nodes need a driver that runs CUDA 13.4 (1.0.0 asked for CUDA 13.0).',
    'Run aiinfra inference cuda-preflight with these manifests and kubectl get nodes to see which nodes can start the 1.0.1 image.', NOTES_101);
  return findings;
}

// the 1.0.1 checks for --profile (launch arguments and resolved config) → [{flag, value?, source, advice, severity}]
export function profileIssues101(args = [], config = {}, target) {
  if (!reaches101(target)) return [];
  const f = { ...flagsOf(args.slice(0, args.includes('--') ? args.indexOf('--') : args.length)), ...Object.fromEntries(Object.entries(config).map(([k, v]) => [k.replaceAll('_', '-'), v])) };
  const out = [];
  if (String(f['schedule-policy'] ?? '').toLowerCase() === 'priority') out.push({ flag: 'schedule-policy', value: 'priority', severity: 'error', advice: 'SGLang 1.0.1 drops the unimplemented priority choice (#56827): use another --schedule-policy.' });
  if ('enable-shared-experts-attn-tp' in f) out.push({ flag: 'enable-shared-experts-attn-tp', severity: 'warning', advice: 'Deprecated in 1.0.1 (#57640): use --shared-experts-tp-size.' });
  return out;
}
