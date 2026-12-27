// One policy, checked before anything ships: a gateway config (LiteLLM) and the Kubernetes manifests that serve the
// models, against the rules a platform team writes once. It extends the residency policy (classes, regions) with
// `gateway` and `workloads` sections, so one file states where each data class may go, which models are approved and
// how serving workloads must be built. Every finding names the rule, the file and the line, and the fix; findings
// convert to SARIF so CI shows them on the pull request.
import { audit, matches, fallbackEdges } from './residency.mjs';
import { parseYaml } from './cli.mjs';

export const RULES = {
  'residency/leak': ['error', 'A data class can reach a deployment outside its allowed regions (fallbacks included)'],
  'residency/unknown-region': ['warning', 'A data class can reach a deployment whose region cannot be determined'],
  'residency/missing-deployment': ['error', 'A path leads to a model group with no deployment'],
  'gateway/unapproved-model': ['error', 'A deployment serves a model that is not on the approved list'],
  'gateway/wildcard-deployment': ['error', 'A wildcard deployment admits models nobody approved'],
  'gateway/no-limits': ['warning', 'A deployment sets no rpm or tpm limit'],
  'gateway/no-fallback': ['error', 'A model group that must have a fallback has none'],
  'gateway/default-fallbacks': ['error', 'default_fallbacks (or a fallbacks "*" entry) applies to every model group, whatever data it carries'],
  'workload/registry': ['error', 'A container image comes from a registry that is not allowed'],
  'workload/unpinned-image': ['error', 'A container image is not pinned to a digest'],
  'workload/forbidden-arg': ['error', 'A container runs with a forbidden argument'],
  'workload/missing-label': ['warning', 'A workload lacks a required label'],
  'workload/region': ['error', 'A workload carrying a data class is pinned to a region the class does not allow'],
  'workload/region-unpinned': ['warning', 'A workload carrying a data class can be scheduled in any region'],
  'workload/unknown-class': ['error', 'A workload names a data class the policy does not define'],
};

const finding = (rule, o) => Object.assign({ rule, level: RULES[rule][0] }, o);

// 1-based line of the nth line matching re, else 1
export function lineOf(text, re, nth = 0) {
  const lines = String(text || '').split(/\r?\n/);
  let seen = 0;
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i]) && seen++ === nth) return i + 1;
  return 1;
}
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- the gateway config --------------------------------------------------------------------------------------------

export function checkGateway(cfg, policy, { file = 'gateway config', text = '' } = {}) {
  if (!cfg || !Array.isArray(cfg.model_list)) throw new Error(`${file}: no model_list`);
  const out = [];
  const g = policy.gateway || {};
  const depLine = i => lineOf(text, /^\s*-\s*model_name\s*:/, i);
  const groupLine = name => lineOf(text, new RegExp(`model_name\\s*:\\s*["']?${esc(name)}["']?\\s*$`));
  if (policy.classes && Object.keys(policy.classes).length) {
    const r = audit(cfg, policy);
    const seen = new Set();
    for (const row of r.rows.filter(x => x.verdict !== 'ok')) {
      const key = `${row.verdict}|${row.class}|${row.group}|${row.deployment}|${row.path.join('>')}`;
      if (seen.has(key)) continue; seen.add(key);
      const via = row.path.length > 1 ? ` via ${row.path.slice(1).join(', ')}` : '';
      // a leak through a fallback or alias is fixed where that edge is written, so point there
      const hop = row.path.length > 1 ? String(row.path[1]).split('→').pop().trim() : null;
      const line = hop ? lineOf(text, new RegExp(`(fallbacks|alias).*["'\\s\\[{]${esc(hop)}["'\\]},\\s]`), 0) : groupLine(row.group);
      if (row.verdict === 'violation') out.push(finding('residency/leak', { file, line, object: row.group, message: `${row.class}: ${row.group}${via} reaches ${row.deployment} in ${row.region}, outside ${[].concat(policy.classes[row.class].allowed || []).join(', ')}`, fix: row.path.length > 1 ? 'Remove that fallback or point it at an in-region group.' : 'Move the deployment in region or out of the group.' }));
      else if (row.verdict === 'unknown') out.push(finding('residency/unknown-region', { file, line, object: row.group, message: `${row.class}: ${row.group}${via} reaches ${row.deployment}, ${row.why}`, fix: 'Set model_info.region on the deployment or add a host pattern to the policy.' }));
      else out.push(finding('residency/missing-deployment', { file, line, object: row.group, message: `${row.class}: ${row.group}${via}: ${row.why}`, fix: 'Add a deployment or remove the fallback.' }));
    }
  }
  cfg.model_list.forEach((d, i) => {
    const lp = d.litellm_params || {}, name = String(d.model_name), model = String(lp.model || '');
    const where = { file, line: depLine(i), object: `${name} → ${model || '?'}` };
    if (g.models) {
      if (name.includes('*') || model.includes('*')) {
        if (![].concat(g.models).includes(model)) out.push(finding('gateway/wildcard-deployment', Object.assign({}, where, { message: `${name} serves ${model || 'a wildcard'}: any model matching it can be called, approved or not`, fix: 'List the approved models as deployments, or add this exact wildcard to gateway.models if every model behind it is approved.' })));
      } else if (!matches(g.models, model)) out.push(finding('gateway/unapproved-model', Object.assign({}, where, { message: `${model || '(no model)'} is not on the approved list`, fix: 'Remove the deployment, or approve the model in gateway.models.' })));
    }
    if (g.require_limits && lp.rpm == null && lp.tpm == null && !name.includes('*')) out.push(finding('gateway/no-limits', Object.assign({}, where, { message: `${name}: no rpm or tpm limit on ${(d.model_info && d.model_info.id) || model}`, fix: 'Set litellm_params.rpm or tpm to the deployment\'s measured capacity.' })));
  });
  const { edges, dflt } = fallbackEdges(cfg);
  // LiteLLM (v1.60.0 router_utils/fallback_event_handlers.py get_fallback_model_group) looks a failed group up in
  // fallbacks by its own key first, and the first such entry wins, even an empty one; only a group with no entry of its
  // own takes a generic "*" entry. The Router adds default_fallbacks as one more "*" entry (router.py), so a "*" entry
  // is default_fallbacks by another name, for the forbid and for the require.
  const star = edges.filter(e => e.kind === 'fallbacks' && e.from === '*');
  const generic = [...star.flatMap(e => e.to), ...dflt];
  if (g.forbid_default_fallbacks && dflt.length) out.push(finding('gateway/default-fallbacks', { file, line: lineOf(text, /default_fallbacks\s*:/), object: 'default_fallbacks', message: `default_fallbacks → ${dflt.join(', ')} applies to every group, including ones whose data may not go there`, fix: 'Replace it with fallbacks on the groups that need them.' }));
  const starTo = star.flatMap(e => e.to);
  if (g.forbid_default_fallbacks && starTo.length) out.push(finding('gateway/default-fallbacks', { file, line: lineOf(text, /["']\*["']\s*:/), object: 'fallbacks "*"', message: `fallbacks "*" → ${starTo.join(', ')} applies to every group without a fallbacks entry of its own, as default_fallbacks does, including ones whose data may not go there`, fix: 'Replace the "*" entry with fallbacks on the groups that need them.' }));
  const groups = [...new Set(cfg.model_list.map(d => String(d.model_name)).filter(n => !n.includes('*')))];
  for (const want of [].concat(g.require_fallback || [])) for (const grp of groups.filter(x => matches([want], x))) {
    const own = edges.find(e => e.from === grp && e.kind === 'fallbacks');
    if (!(own ? own.to.length : generic.length)) out.push(finding('gateway/no-fallback', { file, line: groupLine(grp), object: grp, message: own ? `${grp} has an empty fallbacks entry, which overrides "*" and default_fallbacks: when its deployments fail, requests fail` : `${grp} has no fallback: when its deployments fail, requests fail`, fix: 'Add a fallbacks entry to an approved group in an allowed region.' }));
  }
  return out;
}

// ---- Kubernetes manifests ------------------------------------------------------------------------------------------

// YAML documents (split on ---) or JSON (an object, a List, or an array), each with the line it starts on
export function parseManifests(text, name = '') {
  const t = String(text).trim();
  if (/\.json$/i.test(name) || t[0] === '{' || t[0] === '[') {
    const v = JSON.parse(t);
    const items = Array.isArray(v) ? v : v.kind === 'List' || Array.isArray(v.items) ? v.items : [v];
    return items.map(doc => ({ doc, start: 1 }));
  }
  const docs = [], lines = String(text).split(/\r?\n/);
  let cur = [], start = 1;
  const flush = () => { const body = cur.join('\n'); if (body.trim() && body.split('\n').some(l => l.trim() && !l.trim().startsWith('#'))) { const doc = parseYaml(body); if (doc && typeof doc === 'object') docs.push({ doc, start, text: body }); } };
  lines.forEach((l, i) => { if (/^---\s*$/.test(l)) { flush(); cur = []; start = i + 2; } else cur.push(l); });
  flush();
  return docs;
}

// the pod spec inside a workload object, with its labels
export function podOf(obj) {
  const s = obj && obj.spec;
  if (!s) return null;
  if (obj.kind === 'Pod') return { spec: s, labels: (obj.metadata && obj.metadata.labels) || {} };
  if (s.jobTemplate && s.jobTemplate.spec && s.jobTemplate.spec.template) return { spec: s.jobTemplate.spec.template.spec || {}, labels: Object.assign({}, (obj.metadata && obj.metadata.labels) || {}, (s.jobTemplate.spec.template.metadata && s.jobTemplate.spec.template.metadata.labels) || {}) };
  // KServe InferenceService: the predictor is a pod spec (containers, nodeSelector, affinity)
  if (s.predictor && typeof s.predictor === 'object') return { spec: s.predictor, labels: Object.assign({}, (obj.metadata && obj.metadata.labels) || {}) };
  for (const t of [s.template, s.leaderWorkerTemplate && s.leaderWorkerTemplate.workerTemplate]) {
    if (t && t.spec) return { spec: t.spec, labels: Object.assign({}, (obj.metadata && obj.metadata.labels) || {}, (t.metadata && t.metadata.labels) || {}) };
  }
  return null;
}

// the region values a pod spec pins through nodeSelector or required node affinity, or null when it pins none.
// Kubernetes ORs nodeSelectorTerms and ANDs the expressions inside one term (docs: "Assigning Pods to Nodes", node
// affinity; a null or empty term matches no node). So the pod is pinned only when every term that can match a node has
// an In on the region key; one term without it (a GPU-model term, an Exists or NotIn on the region) lets the pod
// schedule in any region. Two In expressions on the key in one term pin it to the values both name.
export function pinnedRegions(spec, key) {
  if (spec.nodeSelector && spec.nodeSelector[key] != null) return [String(spec.nodeSelector[key])];
  const req = spec.affinity && spec.affinity.nodeAffinity && spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
  const terms = ((req && req.nodeSelectorTerms) || []).filter(t => t && ((t.matchExpressions || []).length || (t.matchFields || []).length));
  if (!terms.length) return null;
  const vals = [];
  for (const t of terms) {
    let inTerm = null;
    for (const e of t.matchExpressions || []) if (e.key === key && e.operator === 'In') { const v = (e.values || []).map(String); inTerm = inTerm ? inTerm.filter(x => v.includes(x)) : v; }
    if (!inTerm) return null; // this term admits a node in any region
    vals.push(...inTerm);
  }
  return [...new Set(vals)];
}

const registryOf = image => {
  const ref = String(image).split('@')[0];
  const first = ref.split('/')[0];
  return ref.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost') ? ref : `docker.io/${ref.includes('/') ? ref : 'library/' + ref}`;
};

export function checkManifests(docs, policy, { file = 'manifests' } = {}) {
  const w = policy.workloads || {}, out = [];
  const classLabel = w.class_label || 'data-class', regionKey = w.region_label || 'topology.kubernetes.io/region';
  for (const { doc, start, text } of docs) {
    const pod = podOf(doc);
    if (!pod) continue;
    const obj = `${doc.kind || 'object'}/${(doc.metadata && doc.metadata.name) || '?'}`;
    const at = re => start - 1 + lineOf(text || '', re);
    for (const lbl of [].concat(w.require_labels || [])) if (pod.labels[lbl] == null) out.push(finding('workload/missing-label', { file, line: start, object: obj, message: `${obj} has no ${lbl} label`, fix: `Add metadata.labels.${lbl}.` }));
    const cls = pod.labels[classLabel];
    if (cls != null && policy.classes) {
      const c = policy.classes[cls];
      if (!c) out.push(finding('workload/unknown-class', { file, line: at(new RegExp(`${esc(classLabel)}\\s*:`)), object: obj, message: `${obj} is labelled ${classLabel}=${cls}, which the policy does not define`, fix: `Use one of: ${Object.keys(policy.classes).join(', ')}.` }));
      else {
        const pins = pinnedRegions(pod.spec, regionKey), allowed = [].concat(c.allowed || []);
        if (!pins && allowed.includes('*')) { /* a class allowed everywhere needs no pin */ }
        else if (!pins) {
          const req = pod.spec.affinity && pod.spec.affinity.nodeAffinity && pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
          const termed = !!(req && (req.nodeSelectorTerms || []).some(t => t && t.matchExpressions && t.matchExpressions.some(e => e.key === regionKey)));
          out.push(finding('workload/region-unpinned', { file, line: start, object: obj, message: termed ? `${obj} carries ${cls} but one of its required node affinity terms sets no ${regionKey} In, and the terms are alternatives: it can run in any region` : `${obj} carries ${cls} but has no ${regionKey} node selector or required affinity: it can run in any region`, fix: termed ? `Put a ${regionKey} In <allowed regions> in every nodeSelectorTerms entry, or pin it with nodeSelector ${regionKey}: <an allowed region>.` : `Pin it with nodeSelector ${regionKey}: <an allowed region>.` }));
        }
        else for (const r of pins.filter(r => !matches(allowed, r))) out.push(finding('workload/region', { file, line: at(new RegExp(esc(r))), object: obj, message: `${obj} carries ${cls} and may run in ${r}, outside ${allowed.join(', ')}`, fix: 'Pin it to an allowed region.' }));
      }
    }
    const containers = [].concat(pod.spec.initContainers || [], pod.spec.containers || []);
    for (const c of containers) {
      const img = String(c.image || ''), cname = `${obj}:${c.name || '?'}`, iline = at(new RegExp(`image\\s*:\\s*["']?${esc(img)}`));
      if (w.registries && img && !matches(w.registries, registryOf(img)) && !matches(w.registries, img.split('@')[0])) out.push(finding('workload/registry', { file, line: iline, object: cname, message: `${img} is not from an allowed registry (${[].concat(w.registries).join(', ')})`, fix: 'Mirror the image into an allowed registry.' }));
      if (w.require_digest && img && !/@sha256:[0-9a-f]{64}$/i.test(img)) out.push(finding('workload/unpinned-image', { file, line: iline, object: cname, message: `${img} is a tag, not a digest: what runs can change without a change to this file`, fix: 'Reference the image by @sha256 digest.' }));
      const argv = [].concat(c.command || [], c.args || []).map(String);
      for (const bad of [].concat(w.forbid_args || [])) for (const a of argv.filter(a => a === bad || a.startsWith(bad + '=') || a.split(/\s+/).includes(bad))) out.push(finding('workload/forbidden-arg', { file, line: at(new RegExp(esc(bad))), object: cname, message: `${cname} runs with ${a}`, fix: `Remove ${bad}.` }));
    }
  }
  return out;
}

// ---- report and SARIF -----------------------------------------------------------------------------------------------

export function report(findings, checked) {
  const n = lvl => findings.filter(f => f.level === lvl).length;
  const order = { error: 0, warning: 1, note: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level] || a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { kind: 'aiinfra.inference.policy', version: 1, checked, counts: { error: n('error'), warning: n('warning'), note: n('note') }, findings };
}

export function toSarif(r) {
  const used = [...new Set(r.findings.map(f => f.rule))].sort();
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'aiinfra inference policy', informationUri: 'https://github.com/hardikashah-eng/AIInfraTools/blob/main/inference-ops/docs/policy.md',
        rules: used.map(id => ({ id, shortDescription: { text: RULES[id][1] }, defaultConfiguration: { level: RULES[id][0] } })) } },
      results: r.findings.map(f => ({ ruleId: f.rule, ruleIndex: used.indexOf(f.rule), level: f.level, message: { text: f.fix ? `${f.message}. ${f.fix}` : f.message },
        locations: [{ physicalLocation: { artifactLocation: { uri: String(f.file).replace(/\\/g, '/') }, region: { startLine: f.line || 1 } } }] })),
    }],
  };
}
