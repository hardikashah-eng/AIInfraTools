// aiinfra inference ngc-preflight: which vLLM or SGLang each NGC container release ships, the upstream preflight to run
// next, and the target release's own known issues against a fleet's manifests.
import { emit, readText, table, UsageError } from '../cli.mjs';
import { readManifests, containersOf, imageContainer, check, parseTarget, LATEST, TARGETS } from '../ngc.mjs';

export const meta = {
  name: 'ngc-preflight',
  what: 'resolve NGC vLLM/SGLang container releases (nvcr.io/nvidia/vllm:26.12-py3) to the engine they ship, and check the target release\'s known issues (Python 3.14, memory defaults, NVFP4 MoE, MTP) across a fleet',
  multi: ['manifest', 'image'],
  bool: ['fail'],
  usage: `
aiinfra inference ngc-preflight (--manifest FILE [--manifest FILE…] | --image IMAGE) [--target ${LATEST}] [--fail] [--json]

  --manifest  repeatable; - reads stdin once. Kubernetes YAML/JSON (several documents or a kubectl List). Every
              container running nvcr.io/nvidia/vllm or nvcr.io/nvidia/sglang (or a mirror keeping NGC's YY.MM-py3
              tag) is read with its args, env, volume mounts, init containers and the pod's node targeting.
  --image     repeatable; an image reference alone (no arguments or node targeting to check).
  --target    the NGC release to move to: ${TARGETS.join(', ')} (default ${LATEST}; SGLang notes are recorded for 26.12).
  --fail      exit 3 when a known issue stops the target release from serving a container as configured`,
};

export function run(o) {
  const files = [].concat(o.manifest ?? []).filter(f => f !== true), images = [].concat(o.image ?? []);
  if (o.manifest === true || images.includes(true)) throw new UsageError(o.manifest === true ? '--manifest takes a file' : '--image takes an image reference');
  if (!files.length && !images.length) throw new UsageError('missing --manifest or --image');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  const target = parseTarget(o.target);
  const containers = [...files.flatMap(f => containersOf(readManifests(readText(f), f))), ...images.map(imageContainer)];
  const r = check(containers, { target });
  emit(o, r, x => [
    x.containers.length
      ? `NGC preflight to ${x.target}: ${x.verdict} (${x.counts.error} errors, ${x.counts.warning} warnings, ${x.counts.info} info) across ${x.containers.length} NGC container${x.containers.length === 1 ? '' : 's'}`
      : 'NGC preflight: no container runs an NGC vLLM or SGLang image (nvcr.io/nvidia/vllm, nvcr.io/nvidia/sglang); nothing to check.',
    '',
    ...(x.containers.length ? [table(x.containers, [['container', c => `${c.workload}/${c.container}`], ['engine', c => c.engine], ['release', c => c.release || '?'],
      ['ships', c => c.engineVersion || 'unknown'], [`at ${x.target}`, c => c.targetEngineVersion || 'unknown'], ['status', c => c.status]]), ''] : []),
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.rule}  ${f.workload ? `${f.workload}/${f.container}` : '(fleet)'}  ${f.setting}`, `        ${f.message}`, `        → ${f.fix}`]),
    ...(x.findings.length ? [''] : []),
    ...[...new Set(x.containers.map(c => c.followUp).filter(Boolean))].map((c, i) => `${i ? '' : 'Next, the engine\'s own changes:\n'}  ${c}`),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
