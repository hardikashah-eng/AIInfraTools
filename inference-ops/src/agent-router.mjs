// Agent Router (formerly Envoy AI Gateway, API group aigateway.envoyproxy.io) for the residency audit: its routes,
// backends and credentials turned into the model groups and deployments residency.mjs already evaluates, and the
// audit's rows read back in Agent Router terms.
//
// Each AIGatewayRoute rule serves the models its x-ai-eg-model header matches (a rule with no model header serves any
// model: a catch-all, like a LiteLLM wildcard deployment). Every backendRef of the rule is a place a request for that
// model can end up. Priority 0 refs share the traffic by weight; a priority 1 ref is used only when priority 0 fails,
// which is the bad-day path where data leaves its region. A backendRef names an AIServiceBackend (whose backendRef
// names an Envoy Gateway Backend, the endpoint host, or with no kind a Service) or an InferencePool (self-hosted, in
// this cluster).
//
// A backend's region, first found wins: the region of the BackendSecurityPolicy that targets it
// (awsCredentials.region, gcpCredentials.region); its Backend's endpoint host (fqdn or ip) matched against the
// policy's regions.hosts; the provider default in regions.providers when no endpoint is known; for an InferencePool
// (or an in-cluster Service) regions.pools; else unknown. A ref that resolves to nothing is a finding and a 'missing'
// row, never a crash.
import { parseYaml } from './cli.mjs';
import { audit, matches } from './residency.mjs';

export const API_GROUP = 'aigateway.envoyproxy.io';
const MODEL_HEADER = 'x-ai-eg-model';
const POOL_GROUPS = ['inference.networking.k8s.io', 'inference.networking.x-k8s.io'];
// AIServiceBackend schema → the provider name the policy's regions.providers uses (the LiteLLM prefix)
const PROVIDER = { OpenAI: 'openai', AWSBedrock: 'bedrock', AWSAnthropic: 'bedrock', AWSOpenAI: 'bedrock', AzureOpenAI: 'azure', AzureAnthropic: 'azure', GCPVertexAI: 'vertex_ai', GCPAnthropic: 'vertex_ai', Anthropic: 'anthropic', Cohere: 'cohere' };

const rec = x => x != null && typeof x === 'object' && !Array.isArray(x);
const arr = x => (Array.isArray(x) ? x : []);
const nsOf = d => (rec(d.metadata) && d.metadata.namespace ? String(d.metadata.namespace) : 'default');
const nameOf = d => (rec(d.metadata) && d.metadata.name != null ? String(d.metadata.name) : '');
export const isAgentRouter = d => rec(d) && String(d.apiVersion || '').startsWith(API_GROUP + '/');

// documents → objects: a kubectl List (or any object with items), an array, or the documents themselves
export function flatten(docs) {
  const out = [];
  const walk = d => {
    if (Array.isArray(d)) d.forEach(walk);
    else if (rec(d) && Array.isArray(d.items) && (d.kind === 'List' || /List$/.test(String(d.kind || '')) || !d.kind)) d.items.forEach(walk);
    else if (rec(d)) out.push(d);
  };
  walk(docs);
  return out;
}

// the text of a --config file → its objects when it holds Agent Router resources, else null (a LiteLLM config)
export function readAgentRouter(text, name = '') {
  if (!String(text).includes(API_GROUP + '/')) return null;
  const t = String(text).trim();
  let docs;
  try {
    docs = /\.json$/i.test(name) || t[0] === '{' || t[0] === '[' ? [JSON.parse(t)] : String(text).split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml);
  } catch (e) {
    if (/apiVersion["']?\s*:\s*["']?aigateway\.envoyproxy\.io\//.test(text)) throw new Error(`${name || 'input'}: not valid YAML or JSON (${e.message})`);
    return null;
  }
  const items = flatten(docs);
  return items.some(isAgentRouter) ? items : null;
}

// a header regex → the glob residency matches names with: .* and .+ become *, \. a dot; anything else regex-only
// makes it a catch-all (an over-approximation, reported)
export function globOfRegex(re) {
  const s = String(re).replace(/^\^/, '').replace(/\$$/, '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (c === '.' && (n === '*' || n === '+')) { out += '*'; i++; }
    else if (c === '\\' && n === '.') { out += '.'; i++; }
    else if ('\\[](){}|+?*^$'.includes(c)) return '*';
    else out += c;
  }
  return out;
}

// the model names one rule serves: [{ name, how: exact | regex | catch-all, regex? }]
export function ruleModels(rule) {
  const ms = arr(rule && rule.matches).length ? rule.matches : [{}];
  const out = [];
  for (const m of ms) {
    const h = arr(rec(m) ? m.headers : null).find(x => rec(x) && String(x.name || '').toLowerCase() === MODEL_HEADER);
    const x = !h ? { name: '*', how: 'catch-all' } : (h.type || 'Exact') === 'Exact' ? { name: String(h.value), how: 'exact' } : { name: globOfRegex(h.value), how: 'regex', regex: String(h.value) };
    if (!out.some(y => y.name === x.name)) out.push(x);
  }
  return out;
}

const hostRegion = (host, policy) => {
  for (const [pat, region] of Object.entries((policy.regions && policy.regions.hosts) || {})) if (matches(pat, host)) return region;
  return null;
};
const poolRegion = (ns, name, policy) => {
  for (const [pat, region] of Object.entries((policy.regions && policy.regions.pools) || {})) if (matches(pat, `${ns}/${name}`) || matches(pat, name)) return { region, pat };
  return null;
};

// turn the resources into { cfg: a LiteLLM-shaped model_list, deps: id → what it stands for, findings }
export function translate(items, policy = {}) {
  const by = new Map(), findings = [];
  const note = (kind, at, message) => { if (!findings.some(f => f.message === message)) findings.push({ kind, at, message }); };
  for (const d of items) if (rec(d) && typeof d.kind === 'string') by.set(`${d.kind}|${nsOf(d)}|${nameOf(d)}`, d);
  const get = (kind, ns, name) => by.get(`${kind}|${ns}|${name}`);
  const of = kind => items.filter(d => rec(d) && d.kind === kind);
  const routes = of('AIGatewayRoute').filter(isAgentRouter);
  if (!routes.length) throw new Error('no AIGatewayRoute in the Agent Router input: give the routes with their AIServiceBackends, BackendSecurityPolicies and Backends');
  const haveBackends = of('Backend').length > 0;

  // BackendSecurityPolicy → the AIServiceBackends it targets (targetRefs; the older AIServiceBackend.spec.backendSecurityPolicyRef)
  const bsps = new Map();
  const addBsp = (ns, asb, bsp) => { const k = `${ns}|${asb}`; if (!bsps.has(k)) bsps.set(k, []); if (!bsps.get(k).includes(bsp)) bsps.get(k).push(bsp); };
  for (const p of of('BackendSecurityPolicy')) {
    for (const t of arr(rec(p.spec) ? p.spec.targetRefs : null)) {
      if (!rec(t) || (t.kind && t.kind !== 'AIServiceBackend')) continue;
      if (!get('AIServiceBackend', nsOf(p), String(t.name))) note('dangling-policy', `BackendSecurityPolicy ${nsOf(p)}/${nameOf(p)}`, `BackendSecurityPolicy ${nameOf(p)} targets AIServiceBackend ${nsOf(p)}/${t.name}, which is not in the input`);
      addBsp(nsOf(p), String(t.name), p);
    }
  }
  for (const a of of('AIServiceBackend')) {
    const ref = rec(a.spec) && rec(a.spec.backendSecurityPolicyRef) ? a.spec.backendSecurityPolicyRef : null;
    if (ref && ref.name) { const p = get('BackendSecurityPolicy', nsOf(a), String(ref.name)); if (p) addBsp(nsOf(a), nameOf(a), p); }
  }

  const credsRegion = (ns, asb) => {
    for (const p of bsps.get(`${ns}|${asb}`) || []) {
      const s = rec(p.spec) ? p.spec : {};
      for (const k of ['awsCredentials', 'gcpCredentials']) {
        if (rec(s[k]) && s[k].region) return { region: String(s[k].region), source: `BackendSecurityPolicy ${nameOf(p)} ${k}.region${k === 'gcpCredentials' && s[k].projectName ? ` (project ${s[k].projectName})` : ''}` };
      }
    }
    return null;
  };

  // one backendRef → the places it can send a request: [{ label, kind, schema, region, source, dangling? }]
  const targets = (ref, routeNs, at) => {
    const name = String(ref.name || ''), ns = ref.namespace ? String(ref.namespace) : routeNs;
    const label = ns === routeNs ? name : `${ns}/${name}`;
    const kind = ref.kind || 'AIServiceBackend';
    if (kind === 'InferencePool' || POOL_GROUPS.includes(ref.group)) {
      const p = poolRegion(ns, name, policy);
      return [{ label, kind: 'InferencePool', schema: null, region: p ? p.region : null, source: p ? `InferencePool ${name}: regions.pools "${p.pat}"` : `InferencePool ${ns}/${name} (no regions.pools entry)` }];
    }
    if (kind !== 'AIServiceBackend') {
      note('unsupported-ref', at, `${at}: backendRef ${label} is a ${kind}, which this audit does not read`);
      return [{ label, kind, schema: null, region: null, source: `${kind} ${label} (not read)` }];
    }
    const asb = get('AIServiceBackend', ns, name);
    if (!asb) {
      const msg = `AIServiceBackend ${ns}/${name} not found`;
      note('dangling-ref', at, `${at}: ${msg}`);
      return [{ label, kind, schema: null, region: null, source: msg, dangling: msg }];
    }
    const spec = rec(asb.spec) ? asb.spec : {};
    const schema = rec(spec.schema) && spec.schema.name ? String(spec.schema.name) : null;
    const creds = credsRegion(ns, name);
    const br = rec(spec.backendRef) ? spec.backendRef : null;
    let endpoints = null; // null: not known
    if (!br) note('no-backend', `AIServiceBackend ${ns}/${name}`, `AIServiceBackend ${ns}/${name} has no backendRef`);
    else {
      const bns = br.namespace ? String(br.namespace) : ns, bk = br.kind || 'Service'; // a Gateway API BackendObjectReference: kind defaults to Service
      if (bk === 'Backend') {
        const b = get('Backend', bns, String(br.name));
        if (!b && haveBackends) {
          const msg = `Backend ${bns}/${br.name} not found (AIServiceBackend ${name})`;
          note('dangling-ref', at, `${at}: ${msg}`);
          return [{ label, kind, schema, region: creds ? creds.region : null, source: creds ? creds.source : msg, dangling: msg }];
        }
        if (!b) note('no-backends', 'input', 'no Envoy Gateway Backend in the input: endpoint hosts are not checked, regions come from BackendSecurityPolicies and regions.providers only');
        else endpoints = arr(rec(b.spec) ? b.spec.endpoints : null).filter(rec).map(e => (rec(e.fqdn) ? { host: String(e.fqdn.hostname), what: `Backend ${br.name} fqdn` } : rec(e.ip) ? { host: String(e.ip.address), what: `Backend ${br.name} ip` } : rec(e.unix) ? { host: String(e.unix.path), what: `Backend ${br.name} unix` } : null)).filter(Boolean);
      } else if (bk === 'Service') endpoints = [{ host: `${br.name}.${bns}.svc.cluster.local`, what: `Service ${br.name}`, pool: [bns, String(br.name)] }];
      else note('unsupported-ref', `AIServiceBackend ${ns}/${name}`, `AIServiceBackend ${ns}/${name}: backendRef kind ${bk} is not read`);
    }
    const found = (endpoints || []).map(e => {
      const h = hostRegion(e.host, policy);
      if (h) return { host: e.host, region: h, source: `${e.what} ${e.host}` };
      const p = e.pool && poolRegion(e.pool[0], e.pool[1], policy);
      return p ? { host: e.host, region: p.region, source: `${e.what}: regions.pools "${p.pat}"` } : { host: e.host, region: null, source: `${e.what} ${e.host} (no host pattern matches)` };
    });
    if (creds) {
      for (const f of found) if (f.region && f.region !== creds.region) note('region-mismatch', `AIServiceBackend ${ns}/${name}`, `AIServiceBackend ${ns}/${name}: ${creds.source} says ${creds.region} but ${f.source} is in ${f.region}`);
      return [{ label, kind, schema, region: creds.region, source: creds.source }];
    }
    if (found.length > 1 && new Set(found.map(f => `${f.region}`)).size > 1) return found.map(f => ({ label: `${label} [${f.host}]`, kind, schema, region: f.region, source: f.source }));
    if (found.length) return [{ label, kind, schema, region: found[0].region, source: found[0].source }];
    const prov = schema ? PROVIDER[schema] || schema.toLowerCase() : null;
    const byProv = (policy.regions && policy.regions.providers) || {};
    if (endpoints == null && prov && byProv[prov]) return [{ label, kind, schema, region: byProv[prov], source: `schema ${schema}: regions.providers.${prov}` }];
    return [{ label, kind, schema, region: null, source: endpoints ? `Backend ${br.name} has no endpoints` : `no region in a BackendSecurityPolicy, no Backend${schema ? `, no regions.providers.${prov}` : ''}` }];
  };

  const model_list = [], deps = new Map(), seen = new Map();
  for (const route of routes) {
    const rns = nsOf(route), rname = `${rns}/${nameOf(route)}`;
    arr(rec(route.spec) ? route.spec.rules : null).forEach((rule, ri) => {
      if (!rec(rule)) return;
      const at = `AIGatewayRoute ${rname} rule ${ri + 1}`;
      const models = ruleModels(rule), refs = arr(rule.backendRefs).filter(rec);
      if (!refs.length) note('no-backend-refs', at, `${at} has no backendRefs`);
      for (const m of models) {
        if (m.how === 'regex') note('regex-approximated', at, `${at}: model regex ${m.regex} is read as ${m.name === '*' ? 'a catch-all' : `the pattern ${m.name}`}`);
        if (m.how === 'exact') {
          if (seen.has(m.name) && seen.get(m.name) !== at) note('duplicate-model', at, `model ${m.name} is matched by ${seen.get(m.name)} and ${at}: the backends of both are counted`);
          else seen.set(m.name, at);
        }
      }
      const weightOf = r => (r.weight == null ? 1 : Number(r.weight) || 0), prioOf = r => Number(r.priority) || 0;
      for (const ref of refs) {
        const priority = prioOf(ref), weight = weightOf(ref);
        const pool = ref.kind === 'InferencePool' || POOL_GROUPS.includes(ref.group), override = !pool && ref.modelNameOverride != null ? String(ref.modelNameOverride) : null; // ignored on an InferencePool
        const sum = refs.filter(r => prioOf(r) === priority).reduce((s, r) => s + weightOf(r), 0);
        for (const t of targets(ref, rns, at)) {
          for (const m of models) {
            const id = `ar${model_list.length}`;
            const sent = override != null ? override : m.how === 'exact' ? m.name : null; // the model Bedrock gets: an inference profile is read by placeOf
            model_list.push({ model_name: m.name, litellm_params: t.schema === 'AWSBedrock' && sent != null ? { model: `bedrock/${sent}` } : {}, model_info: Object.assign({ id }, t.region != null ? { region: t.region } : {}) });
            deps.set(id, { route: rname, rule: ri + 1, how: m.how, regex: m.regex, backend: t.label, backendKind: t.kind, schema: t.schema, priority, weight, share: sum ? weight / sum : 0,
              modelNameOverride: override, model: override != null ? override : m.how === 'exact' ? m.name : null,
              region: t.region, regionSource: t.source, dangling: t.dangling || null });
          }
        }
      }
    });
  }
  return { cfg: { model_list }, deps, findings };
}

// what to change for a row that is not ok
function fixFor(r, d) {
  const where = `AIGatewayRoute ${d.route} rule ${d.rule}`;
  if (r.verdict === 'missing') return d.dangling.startsWith('Backend') ? `Create the Backend or fix the AIServiceBackend's backendRef; until then ${where} fails over or errors.` : `Create the AIServiceBackend or remove the backendRef from ${where}.`;
  if (r.verdict === 'violation') {
    if (d.priority > 0) return `Remove the priority ${d.priority} backendRef ${d.backend} from ${where} or point it at an in-region AIServiceBackend.`;
    if (d.how !== 'exact') return `The ${d.how === 'regex' ? 'regex' : 'catch-all'} rule (${where}) serves it: add a rule for ${r.group} with in-region backends, or move ${d.backend} in region.`;
    return `Move ${d.backend} in region or out of ${where}.`;
  }
  return d.backendKind === 'InferencePool' ? 'Map the pool to its region in the policy\'s regions.pools.' : 'Add a host pattern for its Backend to the policy\'s regions.hosts, or set the region in its BackendSecurityPolicy.';
}

// what to change for a Bedrock inference profile that is not ok
function profileFix(r, d) {
  const where = `AIGatewayRoute ${d.route} rule ${d.rule}`;
  if (r.verdict === 'unknown') return `Save \`aws bedrock get-inference-profile --inference-profile-identifier ${r.profile.id}${r.sourceRegion ? ` --region ${r.sourceRegion}` : ''}\` and pass it with --bedrock-profiles, or name its Regions in the policy's regions.bedrockProfiles.`;
  return `Set ${d.backend}'s model (modelNameOverride in ${where}) to an in-Region model ID or to an inference profile whose destination Regions are all allowed${d.priority > 0 ? `, or remove the priority ${d.priority} backendRef` : ''}.`;
}

// the audit on Agent Router resources: residency's audit, its rows read back as routes, rules and backendRefs
export function auditAgentRouter(items, policy, opts = {}) {
  const { cfg, deps, findings } = translate(items, policy);
  const a = audit(cfg, policy, opts);
  const rows = a.rows.map(r => {
    const d = r.deployment != null ? deps.get(r.deployment) : null;
    if (!d) return Object.assign({}, r, { why: `no rule matches ${MODEL_HEADER}: ${r.reachedGroup} and no catch-all rule serves it`, fix: `Add a rule for ${r.reachedGroup} or remove it from the class.` });
    const path = [r.path[0]];
    if (d.how === 'catch-all') path.push(`catch-all rule (${d.route} rule ${d.rule})`);
    else if (d.how === 'regex') path.push(`model regex ${d.regex} (${d.route} rule ${d.rule})`);
    if (d.priority > 0) path.push(`priority ${d.priority} fallback`);
    const verdict = d.dangling ? 'missing' : r.verdict;
    const why = d.dangling ? d.dangling : verdict === 'unknown' ? `region unknown (${d.regionSource})` : r.why;
    const p = r.profile && !d.dangling; // an inference profile: processed in its destination Regions, not the credentials' Region
    const row = { class: r.class, group: r.group, reachedGroup: r.reachedGroup, path, deployment: d.backend, model: d.model, region: p ? r.region : d.region, regionSource: p ? r.regionSource : d.regionSource,
      verdict, why: p && verdict === 'unknown' ? r.why : why,
      route: d.route, rule: d.rule, backendKind: d.backendKind, schema: d.schema, priority: d.priority, weight: d.weight, share: d.share, modelNameOverride: d.modelNameOverride };
    if (p) Object.assign(row, { profile: r.profile, sourceRegion: r.sourceRegion, destinations: r.destinations });
    if (verdict !== 'ok') row.fix = p ? profileFix(row, d) : fixFor(row, d);
    return row;
  });
  const n = v => rows.filter(r => r.verdict === v).length;
  return { gateway: 'agent-router', rows, uncovered: a.uncovered, counts: { ok: n('ok'), violation: n('violation'), unknown: n('unknown'), missing: n('missing') }, findings };
}
