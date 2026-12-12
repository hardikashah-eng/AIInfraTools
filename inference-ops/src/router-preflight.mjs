// Endpoint picker migration preflight: from the Gateway API Inference Extension's EPP (and its inferencepool Helm
// chart) to llm-d-router v1.0.
//
// GIE v1.6.0 moved the Endpoint Picker (EPP), Body-Based Routing and the latency predictor to the llm-d org and
// removed InferenceObjective, InferenceModelRewrite and the EndpointPickerConfig API from the SIG repo; the SIG keeps
// InferencePool (inference.networking.k8s.io/v1), the EPP protocol and a lightweight EPP (lwepp). llm-d-router's
// charts reject the old chart's top-level keys at render time, v1.0 registers EndpointPickerConfig only under
// llm-d.ai (an old apiVersion crash-loops the EPP), the EPP image was renamed in llm-d v0.8.0 with the old package
// removed, and v1.0 stops exporting the inference_extension_*, inference_objective_* and inference_pool_* series.
// None of that shows up until the pod restarts or a panel goes blank.
//
// This reads what a fleet already has (Helm values for either chart, Kubernetes manifests incl. ConfigMaps that
// carry an EndpointPickerConfig, InferencePools, InferenceObjectives, RBAC, Grafana dashboards and Prometheus rule
// files) and reports each change with its source. It can write the old chart's values rewritten for the new charts
// (a proposal to diff, never applied). Read-only otherwise; nothing is installed or queried.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';

export const SOURCES = {
  gie160: 'https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/tag/v1.6.0',
  blog: 'https://www.matthewswong.com/en/blog/gateway-api-inference-extension-epp-moves-to-llm-d/',
  llmd2538: 'https://github.com/llm-d/llm-d/pull/2538',
  artifacts: 'https://llm-d.ai/docs/api-reference/artifacts',
  kaito287: 'https://github.com/kaito-project/production-stack/pull/287',
  kserve021: 'https://github.com/kserve/kserve/releases/tag/v0.21.0',
};
export const SCOPE = 'Known changes from the GIE v1.6.0 release notes, llm-d\'s artifact list, llm-d PR #2538 and the llm-d-router v1.0 bump in kaito-project/production-stack#287 (and, for two sidecar and EPP flags, KServe v0.21.0): not a render, install or cluster check. The values rewrite is a proposal: diff it against helm template of the llm-d-router chart before you use it.';

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const OLD_GROUP = 'inference.networking.x-k8s.io';
const NEW_EPC = ['llm-d.ai/v1', 'llm-d.ai/v1alpha1'];

// ---- values: the old inferencepool chart's top-level keys and where llm-d-router's charts take them ------------------
// inferenceExtension.{tracing,monitoring,latencyPredictor} → router.*; the rest of inferenceExtension → router.epp;
// inferencePool.modelServers → router.modelServers, the rest of inferencePool → router.inferencePool;
// inferenceObjectives → router.inferenceObjectives; experimentalHttpRoute → httpRoute (llm-d-router-gateway only).
const SPLIT = { tracing: 'router.tracing', monitoring: 'router.monitoring', latencyPredictor: 'router.latencyPredictor' };
const merge = (a, b) => {
  if (!record(a) || !record(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
  return out;
};
export const LEGACY_KEYS = ['inferenceExtension', 'inferencePool', 'inferenceObjectives', 'experimentalHttpRoute'];

export function mapValues(input) {
  const values = structuredClone(input), out = {}, moves = []; // never change the document the rules read
  const put = (dotted, v) => {
    const keys = dotted.split('.');
    let at = out;
    for (const k of keys.slice(0, -1)) { if (!record(at[k])) at[k] = {}; at = at[k]; }
    const last = keys.at(-1);
    at[last] = merge(at[last], v);
  };
  for (const [k, v] of Object.entries(values)) {
    if (k === 'inferenceExtension' && record(v)) {
      for (const [sk, sv] of Object.entries(v)) {
        const to = SPLIT[sk] ?? `router.epp.${sk}`;
        put(to, sv); moves.push({ from: `${k}.${sk}`, to });
      }
    } else if (k === 'inferencePool' && record(v)) {
      for (const [sk, sv] of Object.entries(v)) {
        const to = sk === 'modelServers' ? 'router.modelServers' : `router.inferencePool.${sk}`;
        put(to, sv); moves.push({ from: `${k}.${sk}`, to });
      }
    } else if (k === 'inferenceObjectives') { put('router.inferenceObjectives', v); moves.push({ from: k, to: 'router.inferenceObjectives' }); }
    else if (k === 'experimentalHttpRoute') { put('httpRoute', v); moves.push({ from: k, to: 'httpRoute', note: 'llm-d-router-gateway chart only' }); }
    else if (LEGACY_KEYS.includes(k)) { put(k === 'inferenceExtension' ? 'router.epp' : 'router.inferencePool', v); moves.push({ from: k, to: k === 'inferenceExtension' ? 'router.epp' : 'router.inferencePool' }); }
    else put(k, v);
  }
  // the EPP image was renamed in llm-d v0.8.0: point the rewrite at the new repository, keep the tag for review
  const img = record(out.router) && record(out.router.epp) && record(out.router.epp.image) ? out.router.epp.image : null;
  for (const key of ['name', 'repository']) {
    if (img && typeof img[key] === 'string' && /(^|\/)llm-d-inference-scheduler$/.test(img[key])) {
      img[key] = img[key].replace(/llm-d-inference-scheduler$/, 'llm-d-router-endpoint-picker');
      moves.push({ from: `router.epp.image.${key}`, to: img[key], note: 'renamed in llm-d v0.8.0; set a tag the new repository publishes' });
    }
  }
  return { values: out, moves };
}

// ---- inputs ----------------------------------------------------------------------------------------------------------
export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = String(text).trim();
  if (!t) throw new UsageError(`${file}: empty`);
  let docs;
  if (t[0] === '{' || t[0] === '[') {
    try { const v = JSON.parse(t); docs = Array.isArray(v) ? v : [v]; } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); }
  } else {
    try { docs = t.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); } catch (e) { throw new UsageError(`${file}: not valid YAML (${e.message})`); }
  }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : [d])).filter(record);
  if (!items.length) throw new UsageError(`${file}: no manifest, Helm values, dashboard or rule file`);
  return items.map(doc => ({ file: name, kind: classify(doc), name: record(doc.metadata) && typeof doc.metadata.name === 'string' ? doc.metadata.name : (typeof doc.title === 'string' ? doc.title : name), doc }));
}
const isGrafana = d => Array.isArray(d.panels) || Array.isArray(d.rows) || (record(d.dashboard) && (Array.isArray(d.dashboard.panels) || Array.isArray(d.dashboard.rows)));
const ruleGroups = d => (Array.isArray(d.groups) ? d.groups : record(d.spec) && Array.isArray(d.spec.groups) ? d.spec.groups : null);
function classify(d) {
  if (typeof d.kind === 'string' && typeof d.apiVersion === 'string') return d.kind;
  if (isGrafana(d)) return 'GrafanaDashboard';
  if (ruleGroups(d)) return 'PrometheusRules';
  return 'values';
}

// every dotted path and value of a document
const flatten = (x, at = '', out = []) => {
  if (record(x)) { for (const [k, v] of Object.entries(x)) flatten(v, at ? `${at}.${k}` : k, out); return out; }
  if (Array.isArray(x)) { x.forEach((v, i) => flatten(v, `${at}[${i}]`, out)); return out; }
  out.push([at, x]); return out;
};

// EndpointPickerConfigs: whole documents, or YAML embedded in a string (a ConfigMap's data, a Helm value)
function endpointPickerConfigs(d) {
  if (d.kind === 'EndpointPickerConfig') return [{ at: '(document)', apiVersion: d.doc.apiVersion, cfg: d.doc }];
  const out = [];
  for (const [p, v] of flatten(d.doc)) {
    if (typeof v !== 'string' || !/^\s*kind:\s*EndpointPickerConfig\s*$/m.test(v)) continue;
    for (const part of v.split(/^---\s*$/m)) {
      if (!/^\s*kind:\s*EndpointPickerConfig\s*$/m.test(part)) continue;
      let cfg = null;
      try { cfg = parseYaml(part); } catch { cfg = null; }
      const apiVersion = record(cfg) && typeof cfg.apiVersion === 'string' ? cfg.apiVersion : (/^\s*apiVersion:\s*(\S+)\s*$/m.exec(part) || [])[1] ?? null;
      out.push({ at: p, apiVersion, cfg });
    }
  }
  return out;
}

// container images (manifests: containers[].image; values: image.{hub,name,repository,tag})
function images(doc) {
  const out = [];
  const visit = (x, at) => {
    if (Array.isArray(x)) { x.forEach((v, i) => visit(v, `${at}[${i}]`)); return; }
    if (!record(x)) return;
    for (const [k, v] of Object.entries(x)) {
      const here = at ? `${at}.${k}` : k;
      if (k === 'image' && typeof v === 'string') out.push({ at: here, image: v });
      else if (k === 'image' && record(v)) {
        const repo = typeof v.repository === 'string' ? v.repository : [v.hub ?? v.registry, v.name].filter(s => typeof s === 'string' && s).join('/');
        if (repo) out.push({ at: here, image: repo + (typeof v.tag === 'string' || typeof v.tag === 'number' ? `:${v.tag}` : '') });
      } else visit(v, here);
    }
  };
  visit(doc, '');
  return out;
}

// containers of any workload: name, argv
function containers(doc) {
  const out = [];
  const visit = x => {
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (!record(x)) return;
    if (Array.isArray(x.containers)) for (const c of x.containers.filter(record)) {
      const argv = [].concat(c.command || [], c.args || []).map(String).flatMap(w => (/\s/.test(w.trim()) && !/^--[\w.-]+=/.test(w.trim()) ? words(w) : [w]));
      out.push({ name: typeof c.name === 'string' ? c.name : 'container', image: typeof c.image === 'string' ? c.image : '', argv });
    }
    for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'metadata') visit(v);
  };
  visit(doc.spec);
  return out;
}
const flagNames = argv => argv.filter(w => w.startsWith('--') && w !== '--').map(w => w.slice(2).split('=')[0]);
const flagValue = (argv, name) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) return i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : true;
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return undefined;
};

// PromQL expressions of a dashboard or rule file, with where they are
function queries(d) {
  const out = [];
  if (d.kind === 'GrafanaDashboard') {
    const dash = record(d.doc.dashboard) ? d.doc.dashboard : d.doc;
    const panel = p => {
      if (!record(p)) return;
      const name = `panel "${typeof p.title === 'string' && p.title ? p.title : p.id ?? '?'}"`;
      for (const t of (Array.isArray(p.targets) ? p.targets : []).filter(record)) if (typeof t.expr === 'string') out.push({ where: name, expr: t.expr });
      for (const c of Array.isArray(p.panels) ? p.panels : []) panel(c);
    };
    for (const p of Array.isArray(dash.panels) ? dash.panels : []) panel(p);
    for (const r of (Array.isArray(dash.rows) ? dash.rows : []).filter(record)) for (const p of Array.isArray(r.panels) ? r.panels : []) panel(p);
    for (const v of (record(dash.templating) && Array.isArray(dash.templating.list) ? dash.templating.list : []).filter(record)) {
      const q = typeof v.query === 'string' ? v.query : record(v.query) && typeof v.query.query === 'string' ? v.query.query : null;
      if (q) out.push({ where: `variable ${v.name ?? '?'}`, expr: q });
    }
  } else if (d.kind === 'PrometheusRules' || d.kind === 'PrometheusRule') {
    for (const g of ruleGroups(d.doc) || []) for (const r of (record(g) && Array.isArray(g.rules) ? g.rules : []).filter(record)) {
      if (r.expr == null) continue;
      out.push({ where: `${r.alert ? 'alert' : 'record'} ${r.alert || r.record || '?'}${g.name ? ` (group ${g.name})` : ''}`, expr: String(r.expr) });
    }
  }
  return out;
}

// metric renames llm-d-router v1.0 makes (production-stack#287): two with a stated replacement; every other series of
// the three old families is gone with no one-to-one name given
export const METRIC_RENAMES = {
  inference_extension_scheduler_attempts_total: 'llm_d_epp_scheduler_attempts_total',
  inference_objective_request_total: 'llm_d_epp_request_total',
};
const OLD_METRIC = /\b(inference_(?:extension|objective|pool)_[A-Za-z0-9_:]+)/g;
const baseName = m => m.replace(/_(bucket|sum|count)$/, '');

// ---- rules -----------------------------------------------------------------------------------------------------------
function rules(d) {
  const out = [];
  const add = (id, severity, setting, message, advice, source) => out.push({ id, severity, setting, message, advice, source });
  const doc = d.doc;

  // EndpointPickerConfig apiVersion
  for (const e of endpointPickerConfigs(d)) {
    if (e.apiVersion === null) add('epp-config-apiversion', 'warning', `${e.at}: EndpointPickerConfig`, 'An EndpointPickerConfig with no apiVersion: llm-d-router v1.0 decodes it only as llm-d.ai/v1 or llm-d.ai/v1alpha1.', 'Set apiVersion: llm-d.ai/v1.', SOURCES.kaito287);
    else if (!NEW_EPC.includes(e.apiVersion)) add('epp-config-apiversion', 'error', `${e.at}: apiVersion ${e.apiVersion}`,
      `llm-d-router v1.0 registers EndpointPickerConfig only under llm-d.ai/v1 and llm-d.ai/v1alpha1; with ${e.apiVersion} the EPP crash-loops (no kind "EndpointPickerConfig" is registered for version "${e.apiVersion}"). GIE v1.6.0 removed this API from the SIG repo.`,
      'Change apiVersion to llm-d.ai/v1 (plugin names and parameters carry over; check them against the llm-d-router release you install).', `${SOURCES.kaito287} ${SOURCES.gie160}`);
  }

  // Helm values written for the old inferencepool chart
  if (d.kind === 'values') {
    const legacy = LEGACY_KEYS.filter(k => Object.hasOwn(doc, k));
    if (legacy.length) {
      const moves = mapValues(doc).moves.filter(m => !m.from.startsWith('router.'));
      add('legacy-values-keys', Object.hasOwn(doc, 'inferenceExtension') ? 'error' : 'warning', legacy.join(', '),
        `Values for the GIE inferencepool chart: llm-d-router's charts (llm-d-router-standalone, llm-d-router-gateway) reject the top-level inferenceExtension key at render time and read the rest under router.*. ${moves.length} key${moves.length === 1 ? '' : 's'} move: ${moves.slice(0, 6).map(m => `${m.from} → ${m.to}`).join(', ')}${moves.length > 6 ? ', …' : ''}.`,
        'Move the keys (--values-out writes the rewrite), install from oci://ghcr.io/llm-d/charts/llm-d-router-standalone or -gateway, and diff helm template before and after.', `${SOURCES.llmd2538} ${SOURCES.blog} ${SOURCES.artifacts}`);
    }
    const tracing = flatten(doc).find(([p]) => /^inferenceExtension\.tracing(\.|$)/.test(p));
    if (tracing) add('tracing-values-key', 'warning', 'inferenceExtension.tracing', 'Tracing set under inferenceExtension.tracing is not read by llm-d-router\'s charts (and the legacy key fails the render): EPP traces stop.', 'Use router.tracing.enabled (it renders --tracing=true and the OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_TRACES_SAMPLER_ARG variables on the EPP).', SOURCES.llmd2538);
  }

  // images
  for (const { at, image } of images(doc)) {
    if (/(^|\/)llm-d-inference-scheduler(:|@|$)/.test(image)) add('epp-image-renamed', 'error', `${at}: ${image}`,
      'llm-d v0.8.0 renamed the EPP image ghcr.io/llm-d/llm-d-inference-scheduler to ghcr.io/llm-d/llm-d-router-endpoint-picker and removed the old package: new tags are not published there.', 'Change the repository as well as the tag: ghcr.io/llm-d/llm-d-router-endpoint-picker.', SOURCES.artifacts);
    else if (/(^|\/)llm-d-routing-sidecar(:|@|$)/.test(image)) add('sidecar-image-renamed', 'error', `${at}: ${image}`,
      'llm-d v0.8.0 renamed llm-d-routing-sidecar to llm-d-router-disagg-sidecar.', 'Use ghcr.io/llm-d/llm-d-router-disagg-sidecar.', SOURCES.artifacts);
    else if (/gateway-api-inference-extension\/epp(:|@|$)/.test(image)) add('gie-epp-image', 'warning', `${at}: ${image}`,
      'The GIE EPP image: GIE v1.6.0 moved the EPP to llm-d (llm-d-router) and accepts no new code for it; the SIG repo now ships only the lightweight lwepp for conformance.', 'Move to ghcr.io/llm-d/llm-d-router-endpoint-picker with the llm-d-router charts, or to lwepp if a minimal picker is all you need.', `${SOURCES.gie160} ${SOURCES.blog}`);
  }

  // EPP and sidecar flags (KServe v0.21.0 migration notes)
  for (const c of containers(doc)) {
    const f = flagNames(c.argv);
    const epp = /endpoint-picker|inference-scheduler|\/epp(:|@|$)/.test(c.image) || f.includes('pool-name') || (f.includes('config-file') && f.includes('grpc-port'));
    if (epp) for (const k of ['model-server-metrics-port', 'model-server-metrics-scheme', 'model-server-metrics-path'].filter(k => f.includes(k)))
      add('epp-metrics-flags', 'warning', `${c.name}: --${k}`, `Newer EPP releases move the --model-server-metrics-* flags into the metrics-data-source plugin; KServe v0.21.0 strips --model-server-metrics-port for llm-d-router v0.10.0 and later.`, 'Configure the model-server metrics endpoint in the metrics-data-source plugin of the EndpointPickerConfig instead of the flag.', SOURCES.kserve021);
    for (const role of ['decoder', 'prefiller']) {
      const v = flagValue(c.argv, `${role}-use-tls`);
      if (v !== undefined) add('sidecar-tls-flags', 'warning', `${c.name}: --${role}-use-tls`, `disagg-sidecar 0.8.0 and later replace --${role}-use-tls with --enable-tls=${role} (KServe v0.21.0 migration).`, `Use --enable-tls=${role}${v === 'false' ? ' (or drop it: the value here is false)' : ''}.`, SOURCES.kserve021);
    }
  }

  // InferenceObjective / InferenceModelRewrite under the old group
  if (['InferenceObjective', 'InferenceModelRewrite'].includes(d.kind) && String(doc.apiVersion).startsWith(OLD_GROUP + '/'))
    add('objective-api-group', 'error', `apiVersion ${doc.apiVersion}`, `GIE v1.6.0 removed ${d.kind} (${doc.apiVersion}) from the SIG repo; llm-d-router v1.0 serves it under the llm-d.ai group, so this object is not read once the old CRD is gone.`,
      `Recreate it under llm-d.ai (kubectl get crd | grep llm-d.ai shows the version your llm-d-router installs) and delete the ${OLD_GROUP} copy.`, `${SOURCES.gie160} ${SOURCES.kaito287}`);
  // InferencePool still on the alpha API
  if (d.kind === 'InferencePool' && String(doc.apiVersion).startsWith(OLD_GROUP + '/')) {
    const spec = record(doc.spec) ? doc.spec : {};
    add('inferencepool-alpha', 'warning', `apiVersion ${doc.apiVersion}${Object.hasOwn(spec, 'extensionRef') ? ', spec.extensionRef' : ''}`, `InferencePool ${doc.apiVersion} is the pre-GA API; the GA API is inference.networking.k8s.io/v1 (it stays in the SIG repo), where the EPP reference is spec.endpointPickerRef.`,
      'Recreate the pool as inference.networking.k8s.io/v1 (spec.endpointPickerRef, spec.targetPorts) and point the HTTPRoute backendRefs at the v1 group.', `${SOURCES.gie160} ${SOURCES.blog}`);
  }
  // RBAC that grants the objective resources only under the old group
  if (['Role', 'ClusterRole'].includes(d.kind) && Array.isArray(doc.rules)) {
    const res = new Set(['inferenceobjectives', 'inferencemodelrewrites']);
    const grants = g => doc.rules.filter(record).some(r => (r.apiGroups || []).includes(g) && (r.resources || []).some(x => res.has(x) || x === '*'));
    if (grants(OLD_GROUP) && !grants('llm-d.ai')) add('rbac-api-group', 'error', `${d.kind} ${d.name}: apiGroups ${OLD_GROUP}`,
      'This role grants inferenceobjectives / inferencemodelrewrites only under inference.networking.x-k8s.io; llm-d-router v1.0 reads them under llm-d.ai, so its list and watch calls are forbidden.', 'Add a rule for apiGroups [llm-d.ai] with the same resources and verbs (the llm-d-router charts render one).', SOURCES.kaito287);
  }

  // dashboards and rules on the series v1.0 no longer exports
  for (const q of queries(d)) {
    const names = [...new Set([...q.expr.matchAll(OLD_METRIC)].map(m => m[1]))];
    for (const n of names) {
      const to = METRIC_RENAMES[baseName(n)];
      add('epp-metrics-renamed', d.kind === 'GrafanaDashboard' ? 'warning' : 'error', `${q.where}: ${n}`,
        `llm-d-router v1.0 no longer exports the inference_extension_*, inference_objective_* and inference_pool_* series: ${d.kind === 'GrafanaDashboard' ? 'this panel goes blank' : 'this rule stops matching (an alert on it never fires)'}.`,
        to ? `Use ${to}${n !== baseName(n) ? n.slice(baseName(n).length) : ''} (same labels).` : 'No one-to-one replacement is documented: find the llm_d_epp_* series that carries it in the EPP\'s /metrics, and run gpu-health metrics-lint --scrape on that text to confirm.', SOURCES.kaito287);
    }
  }
  return out;
}

// ---- the preflight ---------------------------------------------------------------------------------------------------
const RANK = { error: 0, warning: 1, info: 2 };
export function preflight(documents) {
  if (!Array.isArray(documents) || !documents.length) throw new UsageError('nothing to check');
  const findings = [];
  for (const d of documents) for (const f of rules(d)) findings.push({ ...f, file: d.file, document: d.kind === 'values' ? 'values' : `${d.kind} ${d.name}` });
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.file.localeCompare(b.file));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const legacyValues = documents.filter(d => d.kind === 'values' && LEGACY_KEYS.some(k => Object.hasOwn(d.doc, k)));
  return {
    kind: 'aiinfra.inference.router-preflight', version: 1, target: 'llm-d-router v1.0',
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    documents: documents.map(d => ({ file: d.file, kind: d.kind, name: d.name })),
    findings, legacyValues: legacyValues.map(d => d.file), scope: SCOPE,
  };
}
