// NVIDIA's NGC framework containers for vLLM and SGLang (nvcr.io/nvidia/vllm:26.12-py3, nvcr.io/nvidia/sglang:26.12-py3)
// are tagged by their monthly release, not by the engine they ship. A fleet on NGC images therefore cannot tell from its
// own manifests which vLLM or SGLang it runs, so the upstream upgrade preflights (vllm-preflight, sglang-preflight) and
// advisory matching (bom) see "unknown". NGC's release notes also carry their own known issues and platform changes
// (26.12 moves to Ubuntu 26.04 and Python 3.14) that no upstream changelog mentions.
//
// This reads the manifests a fleet already has, resolves each NGC container's release to the engine version NVIDIA's
// release notes list for it, says which upstream preflight to run next and with which versions, and checks the target
// release's documented known issues against each container's arguments, environment and node targeting. Read-only.
//
// Only releases whose notes were read are in the table; any other release is "unknown" (look it up in NGC's support
// matrix). Sources:
//   vLLM 26.09  https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-09.html
//   vLLM 26.10  https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-10.html
//   vLLM 26.12  https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-12.html
//   SGLang 26.12 https://docs.nvidia.com/deeplearning/frameworks/sglang-release-notes/rel-26-12.html
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';
import { flagsOf } from './dynamo-preflight.mjs';

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

export const SOURCES = {
  vllm: {
    '26.09': 'https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-09.html',
    '26.10': 'https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-10.html',
    '26.12': 'https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-12.html',
  },
  sglang: { '26.12': 'https://docs.nvidia.com/deeplearning/frameworks/sglang-release-notes/rel-26-12.html' },
  matrix: 'https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html',
};

// What each release's notes list. python/ubuntu with `inferred` were read from the install path the notes give
// (/usr/local/lib/python3.12/dist-packages/…), not stated; 26.12 states Ubuntu 26.04 and Python 3.14 in its
// announcements (while its Contents section still shows a python3.12 path).
export const RELEASES = {
  vllm: {
    '26.09': { engineVersion: '0.29.0', cuda: '13.4.1', torch: '2.14.0a0+b2c75dd062', python: '3.12', pythonInferred: true, ubuntu: null },
    '26.10': { engineVersion: '0.31.0', cuda: '13.4.3', torch: '2.15.0a0+875d815502', python: '3.12', pythonInferred: true, ubuntu: null },
    '26.12': { engineVersion: '0.35.0', build: '0.35.0+5f81e324', cuda: '13.5.1', torch: '2.16.0a0+cba4a42aa4', python: '3.14', pythonInferred: false, ubuntu: '26.04' },
  },
  sglang: {
    '26.12': { engineVersion: '1.0.0', cuda: '13.5.1', torch: '2.16.0a0+cba4a42aa4', python: '3.14', pythonInferred: false, ubuntu: '26.04' },
  },
};
export const TARGETS = ['26.09', '26.10', '26.12'];
export const LATEST = '26.12';

export const SCOPE = 'NGC vLLM and SGLang container releases whose release notes were read (vLLM 26.09, 26.10, 26.12; SGLang 26.12), and the known issues and platform changes those notes list, checked against what the manifests show: not the engines\' upstream changes (run the follow-up preflight for those), not a startup or hardware test. Model families (MoE, NVFP4) and unified-memory nodes are inferred from names and node labels.';

// ---- releases ----------------------------------------------------------------------------------------------------
const RELEASE = /^(\d{2})\.(0[1-9]|1[0-2])$/;
export const rcmp = (a, b) => (a === b ? 0 : a < b ? -1 : 1); // YY.MM compares as text
export function parseTarget(t) {
  if (t === undefined || t === null) return LATEST;
  if (t === true || !RELEASE.test(String(t).trim())) throw new UsageError(`--target takes an NGC release such as ${LATEST} (got ${t === true ? 'nothing' : t})`);
  const r = String(t).trim();
  if (!TARGETS.includes(r)) throw new UsageError(`--target ${r}: no release notes are recorded for it; known: ${TARGETS.join(', ')} (SGLang: 26.12)`);
  return r;
}

// image → { engine: vllm|sglang, release (YY.MM) | null, tag | null, digest: bool } for an NGC vLLM or SGLang
// framework container, else null. NGC's own registry (nvcr.io/nvidia/…), or a mirror that keeps NGC's YY.MM-py3 tag.
export function ngcImage(image) {
  const s = String(image || '').trim();
  if (!s) return null;
  const digest = /@sha256:/.test(s);
  const ref = s.replace(/@sha256:.*$/, '');
  const slash = ref.lastIndexOf('/'), colon = ref.lastIndexOf(':');
  const repo = colon > slash ? ref.slice(0, colon) : ref, tag = colon > slash ? ref.slice(colon + 1) : null;
  const m = /(?:^|\/)nvidia\/(vllm|sglang)$/i.exec(repo);
  if (!m) return null;
  const nvcr = /^nvcr\.io\//i.test(repo), ngcTag = tag && /^\d{2}\.\d{2}-py3\b/i.test(tag);
  if (!nvcr && !ngcTag) return null;
  const r = tag && /^(\d{2}\.(?:0[1-9]|1[0-2]))(?![\d.])/.exec(tag);
  return { engine: m[1].toLowerCase(), release: r ? r[1] : null, tag, digest };
}
export const releaseInfo = (engine, release) => (release && RELEASES[engine]?.[release]) || null;

// ---- inputs ------------------------------------------------------------------------------------------------------
export function readManifests(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = String(text).trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') { try { docs = [JSON.parse(t)]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); } }
  else { try { docs = text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); } catch (e) { throw new UsageError(`${file}: not valid YAML (${e.message})`); } }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : Array.isArray(d) ? d : [d])).filter(record);
  if (!items.some(d => typeof d.kind === 'string')) throw new UsageError(`${file}: no Kubernetes object (kind) found`);
  return { file: name, path: file, docs: items };
}

// the words of a container's command and args; a whole shell string (sh -c "pip install … && vllm serve …") is split
const argvOf = c => [].concat(c.command || [], c.args || []).map(String).flatMap(w => {
  const t = w.trim();
  return !/\s/.test(t) || /^--[\w.-]+=/.test(t) ? [w] : words(t);
});
// env: name → { value (literal or null), ref }
const envOf = e => Object.fromEntries((Array.isArray(e) ? e : []).filter(x => record(x) && typeof x.name === 'string').map(x => {
  const vf = record(x.valueFrom) ? x.valueFrom : null;
  const sk = vf && record(vf.secretKeyRef) ? vf.secretKeyRef : null, ck = vf && record(vf.configMapKeyRef) ? vf.configMapKeyRef : null;
  return [x.name, { value: 'value' in x && x.value !== null && !record(x.value) ? String(x.value) : null,
    ref: sk ? `secret:${sk.name}/${sk.key}` : ck ? `configmap:${ck.name}/${ck.key}` : vf ? 'valueFrom' : null }];
}));
// a pod's node targeting, as text: nodeSelector keys and values, and required node affinity expressions
function targetingOf(pod) {
  const out = [];
  if (record(pod.nodeSelector)) for (const [k, v] of Object.entries(pod.nodeSelector)) out.push(`${k}=${v}`);
  const terms = pod.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms;
  for (const term of Array.isArray(terms) ? terms : []) {
    for (const e of [].concat(term?.matchExpressions || [], term?.matchFields || []).filter(record)) {
      if (String(e.operator) === 'In') for (const v of [].concat(e.values || [])) out.push(`${e.key}=${v}`);
    }
  }
  return out;
}

// every NGC vLLM/SGLang container (and the pod around it) in one file's documents
export function containersOf({ file, path: input = file, docs }) {
  const out = [];
  for (const doc of docs) {
    const owner = `${doc.kind}/${record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : file}`;
    const visit = x => {
      if (Array.isArray(x)) { for (const v of x) visit(v); return; }
      if (!record(x)) return;
      if (Array.isArray(x.containers)) {
        const inits = (Array.isArray(x.initContainers) ? x.initContainers : []).filter(record);
        const targeting = targetingOf(x);
        for (const c of x.containers.filter(record)) {
          const image = typeof c.image === 'string' ? c.image : '';
          const ngc = ngcImage(image);
          if (!ngc) continue;
          out.push({ file, input, workload: owner, container: c.name || 'container', image, ...ngc, argv: argvOf(c), env: envOf(c.env),
            envFrom: Array.isArray(c.envFrom) && c.envFrom.length > 0,
            mounts: (Array.isArray(c.volumeMounts) ? c.volumeMounts : []).filter(record).map(m => String(m.mountPath || '')),
            inits: inits.map(i => ({ name: i.name || 'init', image: typeof i.image === 'string' ? i.image : '', argv: argvOf(i) })),
            targeting });
        }
      }
      for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'initContainers' && k !== 'metadata') visit(v);
    };
    visit(doc.spec ?? doc);
  }
  return out;
}

// --image IMAGE: one container with no arguments or node targeting
export function imageContainer(image) {
  const ngc = ngcImage(image);
  if (!ngc) throw new UsageError(`--image ${image}: not an NGC vLLM or SGLang container (nvcr.io/nvidia/vllm or nvcr.io/nvidia/sglang)`);
  return { file: 'image', input: null, workload: '--image', container: ngc.engine, image, ...ngc, argv: [], env: {}, envFrom: false, mounts: [], inits: [], targeting: [] };
}

// ---- what the manifests say ---------------------------------------------------------------------------------------
const UNIFIED = /(^|[^a-z0-9])(gb10|dgx[-_ ]?spark|spark|jetson|thor)([^a-z0-9]|$)/i;
const X86_BLACKWELL = /(^|[^a-z0-9])b[23]00([^a-z0-9]|$)/i; // B200, B300; not GB200/GB300 (Grace, arm64)
const ARM = /kubernetes\.io\/arch=arm64/i;
const modelOf = (argv, f) => {
  for (const k of ['model', 'model-path']) if (typeof f[k] === 'string') return f[k];
  const i = argv.findIndex((w, j) => w === 'serve' && j > 0 && /(^|\/)vllm$/.test(argv[j - 1]));
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const PIP = /(^|[\s;&|(])((uv\s+)?pip3?|python3?(\.\d+)?\s+-m\s+pip)\s+install\b/;
const PY312 = /python3\.12/;

// ---- the checks --------------------------------------------------------------------------------------------------
const followUp = (c, target) => {
  const now = releaseInfo(c.engine, c.release), next = releaseInfo(c.engine, target);
  if (!next) return null;
  const mm = v => v.split('.').slice(0, 2).join('.');
  const from = c.input || 'FILE';
  if (c.engine === 'vllm') {
    if (Number(next.engineVersion.split('.')[1]) < 34 && next.engineVersion.startsWith('0.')) return null;
    return `aiinfra inference vllm-preflight --profile ${from}${now ? ` --from ${mm(now.engineVersion)}` : ''} --target ${mm(next.engineVersion)}`;
  }
  return `aiinfra inference sglang-preflight --manifest ${from} --target ${mm(next.engineVersion)}`;
};

export function check(containers, { target = LATEST } = {}) {
  const findings = [];
  const add = (severity, rule, c, setting, message, fix, source) =>
    findings.push({ rule, severity, container: c ? c.container : null, workload: c ? c.workload : null, file: c ? c.file : null, setting, message, fix, source });
  const rows = [];
  let unsetMemCount = 0, crossedAutotune = null;
  for (const c of containers) {
    const now = releaseInfo(c.engine, c.release);
    const status = !c.release ? 'unknown' : rcmp(c.release, target) < 0 ? 'older' : rcmp(c.release, target) === 0 ? 'at-target' : 'newer';
    const next = releaseInfo(c.engine, target);
    rows.push({ file: c.file, workload: c.workload, container: c.container, image: c.image, engine: c.engine, release: c.release,
      engineVersion: now ? now.engineVersion : null, python: now ? now.python : null, status,
      targetEngineVersion: next ? next.engineVersion : null, followUp: status === 'newer' ? null : followUp(c, target) });
    const src = SOURCES[c.engine][target] || SOURCES.matrix;
    if (!c.release) {
      if (c.digest && !c.tag) add('warning', 'release-unknown', c, c.image, 'The image is pinned by digest only, so its NGC release (and the engine version inside) cannot be read from the manifest.', 'Keep the release tag next to the digest (nvcr.io/nvidia/vllm:26.12-py3@sha256:…) so the release stays readable.', SOURCES.matrix);
      else add('warning', 'unpinned-ngc-tag', c, c.image, `The tag ${c.tag ? `"${c.tag}"` : '(none)'} is not an NGC YY.MM release, so the engine version inside can change under the same name and cannot be read.`, 'Pin an NGC release tag (YY.MM-py3), with its digest.', SOURCES.matrix);
    } else if (!now) {
      add('info', 'engine-version-unknown', c, c.image, `No release notes are recorded here for ${c.engine} ${c.release}, so the ${c.engine === 'vllm' ? 'vLLM' : 'SGLang'} version it ships is unknown.`, `Look up the ${c.release} release in NGC's support matrix; pass that version to the upstream preflight with --from.`, SOURCES.matrix);
    }
    if (status === 'newer') continue;
    if (!next) {
      add('info', 'target-not-recorded', c, c.image, `No ${c.engine === 'vllm' ? 'vLLM' : 'SGLang'} ${target} release notes are recorded here, so its known issues are not checked for this container.`, `Check NGC's ${c.engine} ${target} release notes, or use --target 26.12.`, SOURCES.matrix);
      continue;
    }
    const f = flagsOf(c.argv), model = modelOf(c.argv, f) || '', line = c.argv.join(' ');
    const targeting = c.targeting.join(' ');
    const crosses = status !== 'at-target';
    // Ubuntu 26.04 and Python 3.14 (26.12): extensions built for 3.12 do not load
    if (crosses && next.python === '3.14' && (!now || now.python !== '3.14')) {
      const where = [];
      let hard = false;
      const scan = (text, label) => {
        if (PIP.test(text)) { where.push(`${label} runs pip install`); if (/cp312|\.whl\b.*python3\.12|--no-binary|setup\.py|build_ext/.test(text)) hard = true; }
        if (/cp312[^\s]*\.whl/.test(text)) { where.push(`${label} names a CPython 3.12 wheel`); hard = true; }
      };
      scan(line, 'the start command');
      for (const i of c.inits) if (ngcImage(i.image)) scan(i.argv.join(' '), `init container ${i.name}`);
      for (const [k, e] of Object.entries(c.env)) if (e.value && PY312.test(e.value)) { where.push(`env ${k} points at ${e.value}`); hard = true; }
      for (const m of c.mounts) if (PY312.test(m)) { where.push(`a volume mounted at ${m}`); hard = true; }
      if (where.length) add(hard ? 'error' : 'warning', 'python-314', c, where.join('; '),
        `${c.engine === 'vllm' ? 'vLLM' : 'SGLang'} ${target} moves to Ubuntu 26.04 and Python 3.14. ${hard ? 'This container adds Python 3.12 code or paths, which Python 3.14 will not load.' : 'This container installs Python packages at start; any with native extensions need a Python 3.14 build.'}`,
        'Install wheels built for Python 3.14 (cp314) or rebuild the extensions in the new container; move python3.12 paths to the 3.14 site-packages.', src);
    }
    if (c.engine === 'vllm') {
      // aggressive default memory use on shared/unified memory systems
      if (!('gpu-memory-utilization' in f)) {
        if (UNIFIED.test(targeting)) add('warning', 'unified-memory-gpu-util', c, `node targeting ${c.targeting.filter(t => UNIFIED.test(t)).join(', ')}`,
          `vLLM ${target} on shared or unified memory systems (DGX Spark, Jetson) allocates GPU memory aggressively by default, about --gpu-memory-utilization 1.0 (a known issue in the release notes), and this container leaves it unset.`,
          'Start with a lower value, as the notes suggest: --gpu-memory-utilization 0.7.', src);
        else unsetMemCount++;
      }
      // Nemotron Nano V3 / Super V3 NVFP4 on Spark
      if (/nemotron[-_ ]?(3[-_ ]?)?(nano|super)[-_ ]?(v?3)?/i.test(model) && /nvfp4/i.test(model) && /(^|[^a-z0-9])(gb10|dgx[-_ ]?spark|spark)([^a-z0-9]|$)/i.test(targeting)) {
        const n = Number(f['max-num-seqs']);
        if (!('max-num-seqs' in f) || !(n <= 4)) add('warning', 'spark-nemotron-max-num-seqs', c, `${model}${'max-num-seqs' in f ? ` --max-num-seqs ${f['max-num-seqs']}` : ''}`,
          `vLLM ${target}'s known issues limit Nemotron Nano V3 and Super V3 NVFP4 models on DGX Spark to 4 sequences.`, 'Add --max-num-seqs 4.', src);
      }
      // NVFP4 MoE on x86 Blackwell
      const nvfp4 = /nvfp4|fp4/i.test(model) || /^(modelopt_fp4|nvfp4)$/i.test(String(f.quantization || ''));
      if (nvfp4 && X86_BLACKWELL.test(targeting) && !ARM.test(targeting) && !('moe-backend' in f)) add('warning', 'nvfp4-moe-backend', c,
        `${model || 'model'} on ${c.targeting.filter(t => X86_BLACKWELL.test(t)).join(', ')}`,
        `vLLM ${target}'s known issues say NVFP4 MoE models on x86 Blackwell (B200/B300) need the CUTLASS MoE backend forced. The model looks NVFP4 and the pod targets B200/B300; whether the model is a mixture of experts cannot be read from a manifest.`,
        'If the model is MoE, add --moe-backend flashinfer_cutlass.', src);
      if (crosses && c.release && rcmp(c.release, '26.09') < 0 && rcmp(target, '26.09') >= 0) crossedAutotune ??= c;
    }
    if (c.engine === 'sglang' && /nemotron[-_]?3[-_]?super/i.test(model) && f['speculative-algorithm'] !== undefined && f['speculative-algorithm'] !== true) {
      add('error', 'sglang-mtp-nemotron-3-super', c, `${model} --speculative-algorithm ${f['speculative-algorithm']}`,
        `SGLang ${target}'s known issues: MTP is not supported for NVIDIA-Nemotron-3-Super models, and this server turns speculative decoding on for one.`,
        'Drop the --speculative-* flags for this model on this release, or stay on the current image.', src);
    }
  }
  if (unsetMemCount) add('info', 'unified-memory-gpu-util', null, `${unsetMemCount} vLLM container${unsetMemCount === 1 ? '' : 's'}`,
    `${unsetMemCount} vLLM container${unsetMemCount === 1 ? ' leaves' : 's leave'} --gpu-memory-utilization unset. NGC's notes list aggressive default memory use (about 1.0) as a known issue on shared or unified memory systems; nothing in the node targeting points at one.`,
    'Nothing to do on discrete-memory GPUs. On DGX Spark or Jetson, set --gpu-memory-utilization 0.7.', SOURCES.vllm[target] || SOURCES.matrix);
  if (crossedAutotune) add('info', 'flashinfer-autotune', null, `from ${crossedAutotune.release} to ${target}`,
    'FlashInfer autotune is on by default from the 26.09 vLLM container, so the first start after the move can take longer.',
    'Check startup probe budgets before rollout: aiinfra inference probes.', SOURCES.vllm['26.09']);
  const RANK = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || String(a.workload).localeCompare(String(b.workload)));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const verdict = !rows.length ? 'nothing_to_check' : counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_issues';
  return { kind: 'aiinfra.inference.ngc-preflight', version: 1, target, verdict, blocking: counts.error, counts, containers: rows, findings, scope: SCOPE };
}
