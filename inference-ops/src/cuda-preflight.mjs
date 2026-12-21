// Will each engine image start on the GPU nodes it can be scheduled to? Reads the engine manifests a fleet already has
// (Deployment, StatefulSet, LeaderWorkerSet, llm-d's DisaggregatedSet, a `kubectl get -o yaml` List, or a small
// profile) and the nodes (`kubectl get nodes` with GPU Feature Discovery labels, DRA ResourceSlices, or a CSV), works
// out each engine's CUDA version and which nodes its nodeSelector and required node affinity allow, and checks every
// node group against the CUDA rules: the driver floor of the image's CUDA major, the architectures CUDA 13 removed,
// and the toolkit's own driver, below which the image runs only under minor-version compatibility.
//
// Every rule comes from the CUDA Toolkit release notes (tables 2 and 3, and the architecture section of 13.0); every
// image → CUDA entry names where it comes from. Missing evidence is `unknown`, never a pass.
import path from 'node:path';
import { parseCsv, parseYaml, UsageError } from './cli.mjs';

export const NOTES_13_0 = 'https://docs.nvidia.com/cuda/archive/13.0.0/cuda-toolkit-release-notes/index.html';
export const NOTES_13_2 = 'https://docs.nvidia.com/cuda/archive/13.2.1/cuda-toolkit-release-notes/index.html';
export const SCOPE = 'CUDA driver, architecture and vendor compatibility from the CUDA release notes only: not kernel, library, model or ROCm driver validation. Run a staged startup on each node group before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// ---- versions ------------------------------------------------------------------------------------------------------
export const parts = v => String(v ?? '').trim().replace(/^v/i, '').split('.').filter(x => x !== '').map(x => Number(x));
const valid = v => { const p = parts(v); return p.length > 0 && p.every(Number.isFinite) ? p : null; };
// numeric per component, a missing component is 0: 580.95.05 = 580.95.5 < 580.95.10
export function vcmp(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}

// Table 2, "Driver Range for Minor Version Compatibility": an image built with CUDA <major>.x runs on a driver of at
// least this major version (Linux). Below it the CUDA runtime does not initialize.
export const FLOOR = { 13: 580, 12: 525, 11: 450 };
// Table 3, "CUDA Toolkit and Corresponding Driver Versions" (Linux x86_64): the driver each toolkit release ships with.
// Below it, a newer-toolkit image runs only under minor-version compatibility.
export const GA = {
  '12.0': '525.60.13', '12.1': '530.30.02', '12.2': '535.54.03', '12.3': '545.23.06', '12.4': '550.54.14', '12.5': '555.42.02',
  '12.6': '560.28.03', '12.6.3': '560.35.05', '12.8': '570.26', '12.8.1': '570.124.06', '12.9': '575.51.03', '12.9.1': '575.57.08',
  '13.0': '580.65.06', '13.0.1': '580.82.07', '13.0.2': '580.95.05', '13.1': '590.44.01', '13.1.1': '590.48.01',
  '13.2': '595.45.04', '13.2.1': '595.58.03',
};
// the lowest compute capability each CUDA major still builds and ships libraries for. 13.0: "supports all NVIDIA
// architectures from Turing through Grace Blackwell"; Maxwell, Pascal and Volta were removed.
export const MIN_CC = { 13: 7.5, 12: 5.0, 11: 3.5 };

// The toolkit driver for a CUDA version: the exact update row, else the newest row of the same minor at or below it
// (an "at least"), else nothing. A major-only version has no row.
export function gaDriver(cuda) {
  const p = valid(cuda);
  if (!p || p.length < 2) return null;
  const mm = `${p[0]}.${p[1]}`, full = p.slice(0, 3).join('.');
  if (GA[full]) return { version: full, driver: GA[full], exact: true };
  const rows = Object.keys(GA).filter(k => k === mm || k.startsWith(mm + '.')).filter(k => vcmp(k, full) <= 0).sort(vcmp);
  if (!rows.length) return null;
  const k = rows[rows.length - 1];
  return { version: k, driver: GA[k], exact: vcmp(k, full) === 0 };
}

// ---- images --------------------------------------------------------------------------------------------------------
// Images whose CUDA version is not in their tag, from each project's own release notes or compatibility page.
const VLLM_035 = 'https://daily.rclabs.in/i/vllm-v0-35-0-63cc90';
export const KNOWN_IMAGES = [
  { re: /(^|\/)vllm\/vllm-openai$/, when: tag => (valid(tag) && vcmp(tag, '0.35.0') >= 0 ? '13.2.1' : null),
    note: 'vLLM v0.35.0 moved the default CUDA build to 13.2.1', source: VLLM_035 },
  { re: /(^|\/)lmsysorg\/sglang$/, when: tag => (/^v?1\.0(\.|$)/.test(tag) && !/rocm/i.test(tag) ? '13' : null),
    note: 'SGLang 1.0 images need a CUDA 13 driver', source: 'https://www.lmsys.org/blog/2026-12-04-sglang-v1/' },
  { re: /(^|\/)llm-d\/llm-d-cuda$/, when: tag => (/^v?0\.[78](\.|$)/.test(tag) ? '13.0.2' : null),
    note: 'llm-d v0.7 and v0.8 CUDA images are built on CUDA 13.0.2', source: 'https://github.com/llm-d/llm-d/releases' },
  { re: /(^|\/)ai-dynamo\/(vllm|sglang)-runtime$/, when: tag => (/^v?1\.7(\.|$)/.test(tag) ? '13.0' : null),
    note: 'Dynamo 1.7 pins vLLM 0.33.0 and SGLang 0.5.23 on CUDA 13.0', source: 'https://docs.nvidia.com/dynamo/latest/reference/compatibility' },
  { re: /(^|\/)ai-dynamo\/tensorrtllm-runtime$/, when: tag => (/^v?1\.7(\.|$)/.test(tag) ? '13.1' : null),
    note: 'Dynamo 1.7 pins TensorRT-LLM 1.4.0rc2 on CUDA 13.1', source: 'https://docs.nvidia.com/dynamo/latest/reference/compatibility' },
];

// repository and tag of an image reference (a registry port is not a tag; a digest-only image has no tag)
export function splitImage(image) {
  const s = String(image || '').trim(), at = s.indexOf('@'), noDigest = at >= 0 ? s.slice(0, at) : s;
  const slash = noDigest.lastIndexOf('/'), colon = noDigest.lastIndexOf(':');
  return colon > slash ? { repo: noDigest.slice(0, colon), tag: noDigest.slice(colon + 1) } : { repo: noDigest, tag: null };
}

// a CUDA version in an image tag: cu130, cu128, cu12.8, cuda13.0.2, cuda-13.2, -cuda13, and the major alone as in
// SGLang's dev-cu13. Two digits are a major from 10 on (cu12, cu13: there was never a CUDA 1.x image) and a
// major.minor below it (PyTorch's cu92, cu80).
export function cudaFromTag(tag) {
  const t = String(tag || '');
  let m = /(?:^|[^a-z])cu(\d)(\d)(\d?)(?![\d.])/i.exec(t);
  if (m) return m[3] ? `${m[1]}${m[2]}.${m[3]}` : m[1] === '1' ? `${m[1]}${m[2]}` : `${m[1]}.${m[2]}`;
  m = /(?:^|[^a-z])cu(\d{2})\.(\d+)/i.exec(t);
  if (m) return `${m[1]}.${m[2]}`;
  m = /cuda[-_]?(\d{2}(?:\.\d+){0,2})/i.exec(t);
  return m ? m[1] : null;
}

// the CUDA build of an image, in order: --cuda overrides (exact image, then repository), the container's
// CUDA_VERSION / NVIDIA_REQUIRE_CUDA, the tag, the known-image table. ROCm images are AMD's.
export function imageCuda(image, env = {}, overrides = {}) {
  const { repo, tag } = splitImage(image);
  const out = (vendor, cuda, from, extra = {}) => ({ vendor, cuda, from, ...extra });
  const ov = overrides[image] ?? (repo ? overrides[repo] : undefined);
  if (ov !== undefined) return /^rocm/i.test(ov) ? out('amd', null, 'override') : out('nvidia', ov, 'override');
  if (/rocm/i.test(image || '')) return out('amd', null, 'image');
  if (env.CUDA_VERSION) { const v = valid(env.CUDA_VERSION); if (v) return out('nvidia', v.join('.'), 'env CUDA_VERSION'); }
  if (env.NVIDIA_REQUIRE_CUDA) { const m = /cuda>=?(\d+(?:\.\d+)*)/i.exec(env.NVIDIA_REQUIRE_CUDA); if (m) return out('nvidia', m[1], 'env NVIDIA_REQUIRE_CUDA'); }
  const t = cudaFromTag(tag);
  if (t) return out('nvidia', t, 'tag');
  for (const k of KNOWN_IMAGES) {
    if (!k.re.test(repo)) continue;
    const v = tag ? k.when(tag) : null;
    if (v) return out('nvidia', v, 'table', { note: k.note, source: k.source });
  }
  return out(null, null, null);
}

// ---- nodes ---------------------------------------------------------------------------------------------------------
const POOL_LABELS = ['karpenter.sh/nodepool', 'cloud.google.com/gke-nodepool', 'eks.amazonaws.com/nodegroup', 'kubernetes.azure.com/agentpool', 'agentpool', 'node.kubernetes.io/instance-type'];
// lowest compute capability of a GPU Feature Discovery family (nvidia.com/gpu.family)
const FAMILY_CC = { kepler: 3.0, maxwell: 5.0, pascal: 6.0, volta: 7.0, turing: 7.5, ampere: 8.0, 'ada-lovelace': 8.9, ada: 8.9, hopper: 9.0, blackwell: 10.0 };
// compute capability by product name, used only when no compute labels or attributes are published. Order matters.
export const PRODUCT_CC = [
  [/\bGB300\b|\bB300\b/i, 10.3], [/\bGB200\b|\bB200\b/i, 10.0], [/\bGH200\b|\bH200\b|\bH100\b|\bH800\b/i, 9.0],
  [/\bL40S?\b|\bL4\b/i, 8.9], [/\bA100\b|\bA800\b|\bA30\b/i, 8.0], [/\bA10G?\b|\bA40\b|\bA16\b|\bA2\b/i, 8.6],
  [/\bT4\b/i, 7.5], [/\bV100\b/i, 7.0], [/\bP100\b/i, 6.0], [/\bP40\b|\bP4\b/i, 6.1],
];
export function ccOfProduct(product) {
  const p = String(product || '').replace(/[-_]/g, ' ');
  const hit = PRODUCT_CC.find(([re]) => re.test(p));
  return hit ? hit[1] : null;
}
const ccNum = (maj, min) => (maj === undefined || maj === null || maj === '' || !Number.isFinite(Number(maj)) ? null : Number(`${Number(maj)}.${Number(min) || 0}`));

function nodeFromObject(n) {
  const md = n.metadata || {}, labels = Object.fromEntries(Object.entries(md.labels || {}).map(([k, v]) => [k, String(v)]));
  const alloc = { ...((n.status || {}).capacity || {}), ...((n.status || {}).allocatable || {}) };
  const L = k => (labels[k] !== undefined && labels[k] !== '' ? labels[k] : null);
  const gpuAlloc = k => Number(alloc[k]) > 0;
  const nvidia = gpuAlloc('nvidia.com/gpu') || Object.keys(labels).some(k => /^nvidia\.com\/(gpu|cuda)\./.test(k));
  const amd = gpuAlloc('amd.com/gpu') || Object.keys(labels).some(k => /^(beta\.)?amd\.com\/gpu/.test(k));
  const driver = L('nvidia.com/cuda.driver-version.full')
    || (L('nvidia.com/cuda.driver-version.major') && [L('nvidia.com/cuda.driver-version.major'), L('nvidia.com/cuda.driver-version.minor'), L('nvidia.com/cuda.driver-version.revision')].filter(Boolean).join('.'))
    || (L('nvidia.com/cuda.driver.major') && [L('nvidia.com/cuda.driver.major'), L('nvidia.com/cuda.driver.minor'), L('nvidia.com/cuda.driver.rev')].filter(Boolean).join('.')) || null;
  const cudaDriver = L('nvidia.com/cuda.runtime-version.full')
    || (L('nvidia.com/cuda.runtime-version.major') && [L('nvidia.com/cuda.runtime-version.major'), L('nvidia.com/cuda.runtime-version.minor')].filter(Boolean).join('.'))
    || (L('nvidia.com/cuda.runtime.major') && [L('nvidia.com/cuda.runtime.major'), L('nvidia.com/cuda.runtime.minor')].filter(Boolean).join('.')) || null;
  const product = L('nvidia.com/gpu.product') || L('amd.com/gpu.product-name') || L('beta.amd.com/gpu.product-name') || null;
  let cc = ccNum(L('nvidia.com/gpu.compute.major'), L('nvidia.com/gpu.compute.minor')), ccFrom = cc !== null ? 'labels' : null;
  if (cc === null && FAMILY_CC[String(L('nvidia.com/gpu.family') || '').toLowerCase()] !== undefined) { cc = FAMILY_CC[L('nvidia.com/gpu.family').toLowerCase()]; ccFrom = 'family'; }
  if (cc === null && nvidia && ccOfProduct(product) !== null) { cc = ccOfProduct(product); ccFrom = 'product'; }
  return { node: md.name, pool: POOL_LABELS.map(L).find(Boolean) || null, vendor: nvidia ? 'nvidia' : amd ? 'amd' : null,
    driver, cudaDriver, product, cc, ccFrom, labels, from: 'node' };
}

// a DRA device attribute: { string | int | bool | version }, keys possibly qualified with the driver's domain
const attrValue = a => (record(a) ? a.string ?? a.int ?? a.bool ?? a.version : a);
function nodesFromSlices(slices) {
  const out = new Map();
  for (const s of slices) {
    const sp = s.spec || {}, driver = String(sp.driver || '');
    if (!sp.nodeName) continue;
    const vendor = /nvidia\.com$/.test(driver) ? 'nvidia' : /amd\.com$/.test(driver) ? 'amd' : null;
    if (!vendor) continue;
    for (const d of sp.devices || []) {
      const a = {};
      for (const [k, v] of Object.entries(d.attributes || (d.basic && d.basic.attributes) || {})) a[k.startsWith(driver + '/') ? k.slice(driver.length + 1) : k] = attrValue(v);
      if (a.type && !['gpu', 'mig'].includes(a.type)) continue;
      const x = out.get(sp.nodeName) || { node: sp.nodeName, pool: null, vendor, driver: null, cudaDriver: null, product: null, cc: null, ccFrom: null, labels: null, from: 'dra' };
      x.driver = x.driver || (a.driverVersion != null ? String(a.driverVersion) : null);
      x.cudaDriver = x.cudaDriver || (a.cudaDriverVersion != null ? String(a.cudaDriverVersion) : null);
      x.product = x.product || (a.productName != null ? String(a.productName) : null);
      if (x.cc === null && a.cudaComputeCapability != null) { const p = parts(a.cudaComputeCapability); x.cc = ccNum(p[0], p[1]); x.ccFrom = 'dra'; }
      if (x.cc === null && a.architecture != null && FAMILY_CC[String(a.architecture).toLowerCase()] !== undefined) { x.cc = FAMILY_CC[String(a.architecture).toLowerCase()]; x.ccFrom = 'family'; }
      out.set(sp.nodeName, x);
    }
  }
  for (const x of out.values()) if (x.cc === null && x.vendor === 'nvidia' && ccOfProduct(x.product) !== null) { x.cc = ccOfProduct(x.product); x.ccFrom = 'product'; }
  return [...out.values()];
}

function nodesFromCsv(rows, file) {
  return rows.map((r, i) => {
    if (!r.node) throw new UsageError(`${file} row ${i + 2}: a node name is required (columns node,pool,vendor,driver,gpu,computeCapability[,labels])`);
    const vendor = String(r.vendor || '').toLowerCase() || null;
    if (vendor && !['nvidia', 'amd'].includes(vendor)) throw new UsageError(`${file} row ${i + 2}: vendor is nvidia or amd (got ${r.vendor})`);
    let cc = r.computeCapability === '' || r.computeCapability === undefined ? null : Number(r.computeCapability), ccFrom = cc !== null ? 'csv' : null;
    if (cc !== null && !Number.isFinite(cc)) throw new UsageError(`${file} row ${i + 2}: computeCapability is a number such as 9.0 (got ${r.computeCapability})`);
    if (cc === null && vendor === 'nvidia' && ccOfProduct(r.gpu) !== null) { cc = ccOfProduct(r.gpu); ccFrom = 'product'; }
    const labels = r.labels ? Object.fromEntries(String(r.labels).split(';').filter(Boolean).map(kv => { const j = kv.indexOf('='); return j < 0 ? [kv.trim(), ''] : [kv.slice(0, j).trim(), kv.slice(j + 1).trim()]; })) : null;
    return { node: String(r.node), pool: r.pool ? String(r.pool) : null, vendor, driver: r.driver === '' || r.driver === undefined ? null : String(r.driver),
      cudaDriver: null, product: r.gpu ? String(r.gpu) : null, cc, ccFrom, labels, from: 'csv' };
  });
}

const docsOf = (text, file) => {
  const t = text.trim();
  if (/\.json$/i.test(file) || t[0] === '{' || t[0] === '[') {
    try { return [JSON.parse(t)]; } catch { return t.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)); }
  }
  return text.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
};
const flatten = docs => { const out = []; const add = o => { if (Array.isArray(o)) o.forEach(add); else if (record(o) && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (record(o)) out.push(o); }; add(docs); return out; };

// one --nodes file → node records. Node objects and ResourceSlices for the same node are merged: the slices' driver
// attributes fill what the labels lack; the Node's labels are what selectors match.
export function readNodes(text, file) {
  const t = text.trim();
  if (!t) throw new UsageError(`${file}: empty`);
  if (/\.csv$/i.test(file) || /^node\s*,/i.test(t)) return nodesFromCsv(parseCsv(text), file);
  const objs = flatten(docsOf(text, file));
  const nodes = objs.filter(o => o.kind === 'Node').map(nodeFromObject), slices = nodesFromSlices(objs.filter(o => o.kind === 'ResourceSlice'));
  if (!nodes.length && !slices.length) throw new UsageError(`${file}: no Node or ResourceSlice objects, and not a CSV with a node column`);
  return mergeNodes([...nodes, ...slices]);
}

export function mergeNodes(list) {
  const by = new Map();
  for (const n of list) {
    const x = by.get(n.node);
    if (!x) { by.set(n.node, { ...n }); continue; }
    for (const k of ['pool', 'vendor', 'driver', 'cudaDriver', 'product']) if (x[k] == null && n[k] != null) x[k] = n[k];
    if (x.labels == null && n.labels != null) x.labels = n.labels;
    // a measured compute capability beats one guessed from a family or a product name
    const rank = f => ({ labels: 3, dra: 3, csv: 3, family: 1, product: 1 }[f] || 0);
    if (n.cc != null && (x.cc == null || rank(n.ccFrom) > rank(x.ccFrom))) { x.cc = n.cc; x.ccFrom = n.ccFrom; }
    if (x.from !== n.from) x.from = [...new Set([...x.from.split('+'), n.from])].join('+');
  }
  return [...by.values()];
}

// ---- engines -------------------------------------------------------------------------------------------------------
const ENGINE_IMAGE = /vllm|sglang|tensorrt|trtllm|dynamo|llm-d|text-generation-inference|tgi|triton|lmdeploy|nim/i;
const envOf = e => (Array.isArray(e) ? Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && x.value != null ? String(x.value) : null]))
  : record(e) ? Object.fromEntries(Object.entries(e).map(([k, v]) => [k, record(v) || v == null ? null : String(v)])) : {});
const requiredTerms = aff => {
  const r = (((aff || {}).nodeAffinity || {}).requiredDuringSchedulingIgnoredDuringExecution || {}).nodeSelectorTerms;
  return Array.isArray(r) ? r : [];
};

// Kubernetes manifests: every GPU container (it requests nvidia.com/gpu or amd.com/gpu, its pod claims DRA devices, or
// it runs an inference engine image), with its pod's nodeSelector and required node affinity.
export function enginesFromManifest(doc, file) {
  const found = [];
  const visit = (x, ctx) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const v of x) visit(v, ctx); return; }
    let c = ctx;
    if (typeof x.kind === 'string' && x.kind !== 'List' && (record(x.metadata) || record(x.spec))) {
      c = { kind: x.kind, resource: record(x.metadata) && typeof x.metadata.name === 'string' ? x.metadata.name : null, role: null, part: null };
    }
    if (Array.isArray(x.containers)) {
      const pod = { nodeSelector: record(x.nodeSelector) ? Object.fromEntries(Object.entries(x.nodeSelector).map(([k, v]) => [k, String(v)])) : {},
        terms: requiredTerms(x.affinity), claims: Array.isArray(x.resourceClaims) && x.resourceClaims.length > 0 };
      for (const k of x.containers) if (record(k)) found.push({ k, ctx: c, pod });
    }
    for (const [key, v] of Object.entries(x)) {
      if (key === 'containers' || key === 'metadata' || key === 'initContainers') continue;
      if (key === 'roles' && Array.isArray(v) && c.kind === 'DisaggregatedSet') {
        for (const r of v) visit(r, { ...c, role: record(r) && typeof r.name === 'string' ? r.name : null });
        continue;
      }
      visit(v, key === 'leaderTemplate' ? { ...c, part: 'leader' } : key === 'workerTemplate' && x.leaderTemplate ? { ...c, part: 'worker' } : c);
    }
  };
  visit(doc, { kind: null, resource: null, role: null, part: null });
  const engines = found.map(({ k, ctx, pod }) => {
    const res = [k.resources?.limits, k.resources?.requests].filter(record).flatMap(Object.keys);
    const wants = res.includes('nvidia.com/gpu') ? 'nvidia' : res.includes('amd.com/gpu') ? 'amd' : null;
    const image = typeof k.image === 'string' ? k.image : null;
    if (!wants && !pod.claims && !ENGINE_IMAGE.test(image || '')) return null;
    return { name: [ctx.resource, ctx.role, ctx.part, k.name].filter(Boolean).join('/') || path.basename(file), kind: ctx.kind || 'manifest',
      image, env: envOf(k.env), nodeSelector: pod.nodeSelector, terms: pod.terms, wants };
  }).filter(Boolean);
  if (!engines.length) throw new UsageError(`${file}: no GPU container (one requesting nvidia.com/gpu or amd.com/gpu, claiming DRA devices, or running an engine image)`);
  return engines;
}

const PROFILE_KEYS = ['name', 'image', 'env', 'nodeSelector', 'vendor'];
const isProfile = x => record(x) && 'image' in x && !('kind' in x) && !('apiVersion' in x) && !('containers' in x);
export function engineFromProfile(p, name) {
  const extra = Object.keys(p).filter(k => !PROFILE_KEYS.includes(k));
  if (extra.length) throw new UsageError(`${name}: unknown profile field${extra.length > 1 ? 's' : ''} ${extra.join(', ')} (a profile is {name?, image, env?, nodeSelector?, vendor?})`);
  if (typeof p.image !== 'string' || !p.image) throw new UsageError(`${name}: image must be an image reference`);
  if (p.vendor !== undefined && !['nvidia', 'amd'].includes(p.vendor)) throw new UsageError(`${name}: vendor is nvidia or amd (got ${p.vendor})`);
  if (p.nodeSelector !== undefined && !record(p.nodeSelector)) throw new UsageError(`${name}: nodeSelector must be a mapping of labels`);
  return { name: p.name || name, kind: 'profile', image: p.image, env: envOf(p.env), terms: [], wants: p.vendor || null,
    nodeSelector: Object.fromEntries(Object.entries(p.nodeSelector || {}).map(([k, v]) => [k, String(v)])) };
}

// one --profile file → its engines
export function readEngines(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  if (!text.trim()) throw new UsageError(`${file}: empty`);
  const items = flatten(docsOf(text, file));
  const ps = items.filter(isProfile), rest = items.filter(d => !isProfile(d));
  return [...ps.map((d, i) => engineFromProfile(d, ps.length > 1 ? `${name}#${i + 1}` : name)),
    ...(rest.length ? enginesFromManifest(rest, file) : [])];
}

// ---- scheduling ----------------------------------------------------------------------------------------------------
// Which nodes may a pod with this nodeSelector and these required terms land on? Terms are ORed; within a term its
// matchExpressions and matchFields are ANDed. In, NotIn, Exists, DoesNotExist, Gt and Lt are evaluated; any other
// expression operator makes the affinity unevaluable. As the scheduler reads a term (k8s.io/component-helpers
// scheduling/corev1/nodeaffinity): a null or empty term (neither list) matches no node (Kubernetes API reference,
// NodeSelectorTerm: "A null or empty node selector term matches no objects"); matchFields are compared with the node's
// one field, metadata.name, operator In or NotIn with exactly one value, and anything else in them matches nothing.
// A node with no known labels (from DRA or a CSV without labels) matches a term's matchExpressions, and the engine says so.
// Gt and Lt as the scheduler matches them (k8s.io/apimachinery labels.Requirement.Matches): the node's label value and
// the one requirement value are each parsed with strconv.ParseInt(s, 10, 64); a missing label, a value that does not
// parse as a base-10 int64 (580.95, 0x244, out of range) or other than one requirement value is no match.
const INT64_MIN = -(2n ** 63n), INT64_MAX = 2n ** 63n - 1n;
const int64 = s => { if (!/^[+-]?\d+$/.test(s)) return null; const b = BigInt(s); return b < INT64_MIN || b > INT64_MAX ? null : b; };
const compare = (v, vals, gt) => {
  if (v === undefined || vals.length !== 1) return false;
  const a = int64(String(v)), b = int64(vals[0]);
  return a !== null && b !== null && (gt ? a > b : a < b);
};
const EVAL = {
  In: (v, vals) => v !== undefined && vals.includes(v), NotIn: (v, vals) => v === undefined || !vals.includes(v),
  Exists: v => v !== undefined, DoesNotExist: v => v === undefined,
  Gt: (v, vals) => compare(v, vals, true), Lt: (v, vals) => compare(v, vals, false),
};
const exprsOf = t => [].concat((t || {}).matchExpressions || []), fieldsOf = t => [].concat((t || {}).matchFields || []);
const fieldOk = (name, f) => {
  if (!f || f.key !== 'metadata.name' || !Array.isArray(f.values) || f.values.length !== 1) return false;
  return f.operator === 'In' ? name === String(f.values[0]) : f.operator === 'NotIn' ? name !== String(f.values[0]) : false;
};
const termOk = (n, t) => {
  const ex = exprsOf(t), fx = fieldsOf(t);
  if (!ex.length && !fx.length) return false;
  if (!fx.every(f => fieldOk(n.node, f))) return false;
  return n.labels == null || ex.every(e => EVAL[e.operator](n.labels[e.key], [].concat(e.values || []).map(String)));
};
export function schedulable(engine, nodes) {
  const notes = [];
  let terms = engine.terms || [], unevaluable = false;
  for (const t of terms) for (const e of exprsOf(t)) if (!EVAL[e.operator]) unevaluable = true;
  if (unevaluable) { notes.push('its required node affinity uses an operator this check cannot evaluate (only In, NotIn, Exists, DoesNotExist, Gt and Lt): every GPU node is counted'); terms = []; }
  else if (terms.length && terms.every(t => !exprsOf(t).length && !fieldsOf(t).length)) notes.push('its required node affinity has only empty terms (no matchExpressions or matchFields): Kubernetes schedules it on no node');
  const match = n => {
    if (n.labels != null) for (const [k, v] of Object.entries(engine.nodeSelector || {})) if (n.labels[k] !== v) return false;
    return !terms.length || terms.some(t => termOk(n, t));
  };
  let out = nodes.filter(n => n.vendor && match(n));
  if (engine.wants) out = out.filter(n => n.vendor === engine.wants);
  const unlabeled = out.filter(n => n.labels == null).length;
  if (unlabeled && (Object.keys(engine.nodeSelector || {}).length || terms.length)) notes.push(`${unlabeled} node${unlabeled === 1 ? ' has' : 's have'} no labels in the input (DRA or CSV only): counted as schedulable`);
  return { nodes: out, notes };
}

// ---- checks --------------------------------------------------------------------------------------------------------
export const RANK = { blocker: 3, warning: 2, unknown: 1, ok: 0 };
const worst = xs => xs.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

// The checks for one image on one node; each returns { id, severity, message, action, source }.
export function checkNode(img, n) {
  const f = [];
  const add = (id, severity, message, action, source = NOTES_13_0) => f.push({ id, severity, message, action, source });
  if (!img.vendor) {
    add('image-cuda-unknown', 'unknown', 'the image\'s CUDA version is not in its tag, its env or the known-image table', 'Pass --cuda IMAGE=VERSION (the CUDA the image was built with), or set CUDA_VERSION in the container env.', null);
    return f;
  }
  if (img.vendor !== n.vendor) {
    add('vendor-mismatch', 'blocker', `${img.vendor === 'amd' ? 'a ROCm' : 'a CUDA'} image on ${n.vendor === 'amd' ? 'an AMD' : 'an NVIDIA'} node: it cannot use these GPUs`,
      `Run the ${n.vendor === 'amd' ? 'ROCm' : 'CUDA'} build of the engine here, or keep this engine off these nodes (nodeSelector or node affinity on the GPU vendor).`, null);
    return f;
  }
  if (img.vendor === 'amd') {
    add('rocm-not-checked', 'unknown', 'ROCm driver and gfx-target compatibility are not checked', 'Run a staged startup on this node group.', null);
    return f;
  }
  const v = parts(img.cuda), major = v[0], floor = FLOOR[major], minCC = MIN_CC[major];
  // architecture: CUDA 13 dropped Maxwell, Pascal and Volta
  if (minCC === undefined) add('cuda-major-unknown', 'unknown', `CUDA ${major} is not in the compatibility tables`, 'Check the CUDA release notes for this major version.');
  else if (n.cc == null) add('cc-unknown', 'unknown', `the GPU's compute capability is not known (${n.product || 'no product'})`, 'Label nodes with GPU Feature Discovery (nvidia.com/gpu.compute.major/minor) or publish DRA ResourceSlices.');
  else if (n.cc < minCC) {
    add('arch-removed', 'blocker', `compute capability ${n.cc.toFixed(1)}${n.ccFrom === 'family' ? ' (at least, from the GPU family)' : n.ccFrom === 'product' ? ' (from the product name)' : ''} is below CUDA ${major}'s minimum ${minCC.toFixed(1)}${major === 13 ? ': CUDA 13.0 removed Maxwell, Pascal and Volta and supports Turing through Grace Blackwell' : ''}`,
      `Keep this engine off these GPUs (node affinity on nvidia.com/gpu.compute.major), or run a CUDA ${major - 1} build of the engine on them.`);
  }
  const archBlocked = f.some(x => x.id === 'arch-removed');
  if (floor === undefined) return f;
  // the driver floor of the CUDA major (minor-version compatibility), then the toolkit's own driver
  const ga = gaDriver(img.cuda), compat = 'the CUDA forward-compatibility package (cuda-compat) in the image, on data-center GPUs,';
  if (n.driver != null && valid(n.driver)) {
    if (vcmp(n.driver, String(floor)) < 0) {
      add('driver-below-floor', 'blocker', `driver ${n.driver} is below ${floor}, the minimum for any CUDA ${major}.x image: the CUDA runtime will not initialize`,
        `Upgrade the driver to ${ga ? ga.driver : GA[`${major}.0`] || `${floor} or later`}, or add ${compat} or keep this engine off these nodes (node affinity: nvidia.com/cuda.driver.major Gt ${floor - 1}).`);
    } else if (archBlocked) {
      // the image cannot run here whatever the driver: a driver warning would only add noise
    } else if (ga && vcmp(n.driver, ga.driver) < 0) {
      add('minor-version-compat', 'warning', `driver ${n.driver} is below ${ga.driver}, the driver of CUDA ${ga.version}${ga.exact ? '' : ` (the newest row at or below ${img.cuda})`}: the image runs only under minor-version compatibility, and kernels JIT-compiled from PTX built by the newer toolkit (FlashInfer's JIT, Triton) fail to load with CUDA_ERROR_UNSUPPORTED_PTX_VERSION`,
        `Upgrade the driver to ${ga.driver} or later, or confirm in a staged startup that the engine compiles no PTX at runtime on these nodes.`, NOTES_13_2);
    } else if (!ga) {
      const top = Object.keys(GA).filter(k => parts(k)[0] === major).map(k => GA[k]).sort(vcmp).pop();
      if (!top || vcmp(n.driver, top) < 0) {
        add('toolkit-driver-unknown', 'unknown', `no toolkit driver row for CUDA ${img.cuda} (${v.length < 2 ? 'the image names its CUDA major only' : 'not in the table'}); driver ${n.driver} passes the ${floor} floor`,
          `Pass --cuda IMAGE=MAJOR.MINOR[.PATCH], or upgrade the driver to ${top || 'the newest'} or later.`, NOTES_13_2);
      }
    }
  } else if (n.cudaDriver != null && valid(n.cudaDriver)) {
    // only the CUDA version the driver supports is known (DRA cudaDriverVersion, GFD cuda.runtime-version)
    if (parts(n.cudaDriver)[0] < major) {
      add('driver-below-floor', 'blocker', `the driver supports CUDA ${n.cudaDriver}, older than any CUDA ${major}.x image needs: the CUDA runtime will not initialize`,
        `Upgrade the driver to ${ga ? ga.driver : GA[`${major}.0`] || `${floor} or later`}, or add ${compat} or keep this engine off these nodes.`);
    } else if (!archBlocked && v.length >= 2 && vcmp(n.cudaDriver, `${v[0]}.${v[1]}`) < 0) {
      add('minor-version-compat', 'warning', `the driver supports CUDA ${n.cudaDriver}, older than the image's ${img.cuda}: it runs only under minor-version compatibility, and PTX JIT-compiled by the newer toolkit fails to load`,
        `Upgrade the driver to ${ga ? ga.driver : 'the toolkit\'s own driver'} or later, or confirm in a staged startup that the engine compiles no PTX at runtime.`, NOTES_13_2);
    }
  } else {
    add('driver-unknown', 'unknown', 'the node\'s driver version is not known', 'Label nodes with GPU Feature Discovery (nvidia.com/cuda.driver-version.full) or publish DRA ResourceSlices (driverVersion).', null);
  }
  return f;
}

const groupKey = n => [n.vendor, n.driver || n.cudaDriver || '?', n.product || '?', n.cc == null ? '?' : n.cc.toFixed(1)].join('|');

function checkEngine(e, nodes, overrides) {
  const img = imageCuda(e.image, e.env, overrides);
  const s = schedulable(e, nodes), groups = new Map();
  for (const n of s.nodes) {
    const k = groupKey(n);
    if (!groups.has(k)) groups.set(k, { vendor: n.vendor, driver: n.driver, cudaDriver: n.cudaDriver, product: n.product, computeCapability: n.cc, nodes: [], pools: new Set(), findings: checkNode(img, n) });
    const g = groups.get(k); g.nodes.push(n.node); if (n.pool) g.pools.add(n.pool);
  }
  const gs = [...groups.values()].map(g => {
    const status = worst(g.findings.map(x => x.severity));
    return { status, count: g.nodes.length, vendor: g.vendor, driver: g.driver, ...(g.driver ? {} : { cudaDriver: g.cudaDriver }), product: g.product,
      computeCapability: g.computeCapability, pools: [...g.pools].sort(), nodes: g.nodes.sort(), findings: g.findings };
  }).sort((a, b) => RANK[b.status] - RANK[a.status] || b.count - a.count || String(a.product).localeCompare(String(b.product)));
  const notes = [...s.notes];
  if (!s.nodes.length) notes.push('no GPU node in the input matches its nodeSelector, node affinity and GPU resource: nothing to check');
  const count = st => gs.filter(g => g.status === st).reduce((a, g) => a + g.count, 0);
  const status = s.nodes.length ? worst(gs.map(g => g.status)) : 'unknown';
  return {
    name: e.name, kind: e.kind, image: e.image, vendor: img.vendor, cuda: img.cuda, cudaFrom: img.from, ...(img.note ? { cudaNote: img.note } : {}), ...(img.source ? { cudaSource: img.source } : {}),
    status, schedulable: s.nodes.length, starts: count('ok') + count('warning'), blocked: count('blocker'), unknown: count('unknown'),
    split: count('blocker') > 0 && count('ok') + count('warning') > 0, groups: gs, notes,
  };
}

// the driver that clears the driver findings: the floor version that clears every blocker, and the toolkit driver
// that clears every warning too, with the nodes below each
function driverUpgrade(engines, nodes) {
  const need = [];
  for (const e of engines) for (const g of e.groups) for (const f of g.findings) {
    if (f.id !== 'driver-below-floor' && f.id !== 'minor-version-compat') continue;
    const major = parts(e.cuda)[0], ga = gaDriver(e.cuda), floor = GA[`${major}.0`] || String(FLOOR[major]);
    need.push({ engine: e.name, blocker: f.id === 'driver-below-floor', floor, driver: ga ? ga.driver : floor });
  }
  if (!need.length) return null;
  const max = xs => xs.sort(vcmp).pop();
  const below = d => nodes.filter(n => n.vendor === 'nvidia' && n.driver && vcmp(n.driver, d) < 0).map(n => n.node).sort();
  const pick = (list, k) => { const d = max(list.map(x => x[k])); return d ? { driver: d, engines: [...new Set(list.map(x => x.engine))].sort(), nodesBelow: below(d) } : null; };
  // the floor's x.0 toolkit driver clears the blockers; each engine's own toolkit driver clears the warnings too
  return { clearsBlockers: pick(need.filter(x => x.blocker), 'floor'), clearsAll: pick(need, 'driver') };
}

export function parseOverrides(list = []) {
  const out = {};
  for (const s of [].concat(list).filter(x => x !== true && x !== undefined)) {
    const i = String(s).lastIndexOf('=');
    const image = i > 0 ? s.slice(0, i).trim() : '', ver = i > 0 ? s.slice(i + 1).trim() : '';
    if (!image || !(valid(ver) || /^rocm/i.test(ver))) throw new UsageError(`--cuda takes IMAGE=VERSION, e.g. vllm/vllm-openai:v0.35.0=13.2.1 or my/engine=rocm (got ${s})`);
    out[image] = ver;
  }
  return out;
}

export function preflight(engines, nodes, { cuda = {} } = {}) {
  if (!engines.length) throw new UsageError('no engines to check');
  if (!nodes.some(n => n.vendor)) throw new UsageError('no GPU nodes in --nodes (no NVIDIA or AMD GPU labels, resources or DRA devices)');
  const checked = engines.map(e => checkEngine(e, nodes, cuda)).sort((a, b) => RANK[b.status] - RANK[a.status] || a.name.localeCompare(b.name));
  const counts = { blocker: 0, warning: 0, unknown: 0, ok: 0 };
  for (const e of checked) counts[e.status]++;
  const gpu = nodes.filter(n => n.vendor), groups = new Map();
  for (const n of gpu) { const k = groupKey(n); if (!groups.has(k)) groups.set(k, { vendor: n.vendor, driver: n.driver, cudaDriver: n.cudaDriver, product: n.product, computeCapability: n.cc, computeFrom: n.ccFrom, count: 0 }); groups.get(k).count++; }
  return {
    verdict: counts.blocker ? 'blocked' : counts.warning ? 'warnings' : counts.unknown ? 'unknown' : 'ok', blocking: counts.blocker, counts,
    engines: checked,
    fleet: {
      split: checked.filter(e => e.split).map(e => ({ engine: e.name, starts: e.starts, blocked: e.blocked,
        message: `${e.name} starts on ${e.starts} of ${e.schedulable} schedulable nodes and fails on ${e.blocked}: a rollout would half-fail`,
        action: 'Pin it to the nodes it starts on (node affinity on nvidia.com/cuda.driver.major or nvidia.com/gpu.compute.major), or upgrade those drivers first.' })),
      driverUpgrade: driverUpgrade(checked, nodes),
    },
    nodes: { total: nodes.length, gpu: gpu.length, groups: [...groups.values()].sort((a, b) => b.count - a.count) },
    sources: { cuda13_0: NOTES_13_0, cuda13_2: NOTES_13_2 },
    scope: SCOPE,
  };
}
