// Data residency of gateway routing: where can a request for a model group end up, counting every deployment of the
// group and every group its fallbacks lead to, and is each of those places allowed for the data the group carries?
//
// Location-based routing alone does not enforce residency (LiteLLM says as much): the leaks are in the paths taken
// when the first choice fails. A residency-clean primary with an out-of-region fallback, a default_fallbacks or "*"
// entry that applies to every group without fallbacks of its own, a wildcard deployment, or an alias pointing across regions all send data out of region
// only on a bad day, which is when nobody is looking.
//
// A deployment's region, first found wins: model_info.region; the provider's own region parameter (aws_region_name,
// vertex_location, region_name); the api_base host matched against the policy's host patterns; else unknown.
// A Bedrock deployment whose model is a cross-Region inference profile (global., eu., jp.… or an inference-profile
// ARN) is processed where the profile sends it, not in the Region the gateway calls: placeOf reads its destination
// Regions (bedrock-profiles.mjs), and every one of them must be allowed.
import { bedrockModel, profileOf, destinationsOf } from './bedrock-profiles.mjs';

const glob = p => new RegExp('^' + String(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
export const matches = (patterns, v) => [].concat(patterns || []).some(p => glob(p).test(v));

export function regionOf(dep, policy = {}) {
  const lp = dep.litellm_params || {}, mi = dep.model_info || {};
  if (mi.region) return { region: String(mi.region), source: 'model_info.region' };
  for (const k of ['aws_region_name', 'vertex_location', 'region_name']) if (lp[k] && !String(lp[k]).startsWith('os.environ/')) return { region: String(lp[k]), source: `litellm_params.${k}` };
  if (lp.api_base && !String(lp.api_base).startsWith('os.environ/')) {
    let host;
    try { host = new URL(lp.api_base).hostname; } catch { host = String(lp.api_base); }
    for (const [pat, region] of Object.entries((policy.regions && policy.regions.hosts) || {})) if (glob(pat).test(host)) return { region, source: `api_base ${host}` };
    return { region: null, source: `api_base ${host} (no host pattern matches)` };
  }
  const prov = String(lp.model || '').split('/')[0];
  const byProv = (policy.regions && policy.regions.providers) || {};
  if (byProv[prov]) return { region: byProv[prov], source: `provider ${prov}` };
  return { region: null, source: lp.model ? `provider ${prov}: no region set` : 'no model' };
}

// Where a deployment's requests are processed: its region, or for a Bedrock inference profile the profile's
// destination Regions (opts.profiles: readProfiles(...).profiles).
export function placeOf(dep, policy = {}, opts = {}) {
  const r = regionOf(dep, policy), lp = dep.litellm_params || {};
  const prov = String(lp.custom_llm_provider || String(lp.model || '').split('/')[0]);
  if (prov !== 'bedrock') return r;
  const p = profileOf(bedrockModel(lp.model, lp.model_id));
  if (!p) return r;
  const d = destinationsOf(p, r.region, { profiles: opts.profiles || [], policy });
  return { region: d.destinations ? d.destinations.join(',') : p.region || r.region, source: d.source, destinations: d.destinations, sourceRegion: p.region || r.region, profile: { kind: p.kind, id: p.id } };
}

// every fallback edge in the config: group → [groups], with its kind
export function fallbackEdges(cfg) {
  const rs = cfg.router_settings || {}, ls = cfg.litellm_settings || {};
  const edges = [];
  for (const kind of ['fallbacks', 'context_window_fallbacks', 'content_policy_fallbacks']) {
    for (const src of [rs[kind], ls[kind]]) for (const m of [].concat(src || [])) if (m && typeof m === 'object') for (const [from, to] of Object.entries(m)) edges.push({ from, to: [].concat(to || []), kind });
  }
  const dflt = [].concat(rs.default_fallbacks || ls.default_fallbacks || []);
  return { edges, dflt, alias: rs.model_group_alias || {} };
}

// the deployments a requested name resolves to: an alias, the group, or the wildcard deployments that match it
export function resolve(cfg, name) {
  const list = cfg.model_list || [];
  const a = (cfg.router_settings && cfg.router_settings.model_group_alias) || {};
  const target = typeof a[name] === 'string' ? a[name] : a[name] && a[name].model ? a[name].model : name;
  const exact = list.filter(d => d.model_name === target);
  if (exact.length) return { group: target, via: target !== name ? `alias ${name} → ${target}` : null, deployments: exact };
  const wild = list.filter(d => String(d.model_name).includes('*') && glob(d.model_name).test(target));
  return { group: target, via: wild.length ? `wildcard ${wild.map(d => d.model_name).join(', ')}` : null, deployments: wild };
}

const KINDS = ['fallbacks', 'context_window_fallbacks', 'content_policy_fallbacks'];
const hop = (kind, t) => `${kind === 'fallbacks' ? '' : kind.replace('_fallbacks', '') + ' '}fallback → ${t}`;

// every place a request for group g can be served, with the path that gets there.
// LiteLLM looks a failed group's fallbacks up by its own key first; only a group with no entry of its own takes the
// generic ones: a "*" entry, and default_fallbacks (which the Router adds as one more "*" entry). A group's own entry
// overrides them, even an empty one. When both a "*" entry and default_fallbacks are set, LiteLLM v1.60 takes the last
// "*" (default_fallbacks); both are walked here, so a residency gate errs towards reporting a path.
export function reach(cfg, g) {
  const { edges, dflt } = fallbackEdges(cfg);
  const generic = Object.fromEntries(KINDS.map(k => [k, edges.filter(e => e.kind === k && e.from === '*').flatMap(e => e.to.map(t => ({ t, step: `"*" ${hop(k, t)}` })))]));
  generic.fallbacks.push(...dflt.map(t => ({ t, step: `default_fallbacks → ${t}` })));
  const seen = new Map(), queue = [{ name: g, path: [g] }];
  while (queue.length) {
    const { name, path } = queue.shift();
    if (seen.has(name)) continue;
    seen.set(name, path);
    const own = edges.filter(e => e.from === name && e.from !== '*');
    const next = own.flatMap(e => e.to.map(t => ({ name: t, path: path.concat(hop(e.kind, t)) })));
    for (const k of KINDS) if (!own.some(e => e.kind === k)) for (const { t, step } of generic[k]) next.push({ name: t, path: path.concat(step) });
    queue.push(...next);
  }
  const out = [];
  for (const [name, path] of seen) {
    const r = resolve(cfg, name);
    if (!r.deployments.length) { out.push({ group: name, path, missing: true }); continue; }
    for (const d of r.deployments) out.push({ group: name, path: r.via ? path.concat(r.via) : path, deployment: (d.model_info && d.model_info.id) || `${d.model_name}:${(d.litellm_params || {}).model}`, model: (d.litellm_params || {}).model, dep: d });
  }
  return out;
}

// the audit: for every data class, every group it covers, every reachable deployment
export function audit(cfg, policy, opts = {}) {
  if (!cfg || !Array.isArray(cfg.model_list)) throw new Error('the gateway config has no model_list');
  const classes = policy.classes || {};
  if (!Object.keys(classes).length) throw new Error('the policy has no classes: say which groups carry which data and where it may go');
  const groups = [...new Set(cfg.model_list.map(d => d.model_name).filter(n => !String(n).includes('*')))];
  const rows = [], covered = new Set();
  for (const [cls, c] of Object.entries(classes)) {
    const allowed = [].concat(c.allowed || []);
    const gs = groups.filter(g => matches(c.groups || [], g)).concat([].concat(c.groups || []).filter(p => !p.includes('*') && !groups.includes(p)));
    for (const g of gs) {
      covered.add(g);
      for (const x of reach(cfg, g)) {
        if (x.missing) { rows.push({ class: cls, group: g, reachedGroup: x.group, path: x.path, deployment: null, region: null, verdict: 'missing', why: `no deployment serves ${x.group}` }); continue; }
        const r = placeOf(x.dep, policy, opts);
        // a profile's request is sent to (and logged in) the calling Region, then processed in a destination Region:
        // both must be allowed. A class allowed anywhere takes any profile; a disallowed calling Region is a violation
        // even when the destinations are unknown.
        const anywhere = matches(allowed, '*');
        const places = r.destinations ? [...new Set(r.destinations.concat(r.sourceRegion ? [r.sourceRegion] : []))] : null;
        const out = !r.profile ? (r.region == null ? null : matches(allowed, r.region) ? [] : [r.region])
          : anywhere ? [] : places ? places.filter(d => !matches(allowed, d)) : r.sourceRegion && !matches(allowed, r.sourceRegion) ? [r.sourceRegion] : null;
        const verdict = out == null ? 'unknown' : out.length ? 'violation' : 'ok';
        const where = out && out.includes('*') ? 'any commercial AWS Region' : out ? out.join(', ') : null;
        const via = !r.profile ? '' : r.destinations ? ` (${r.profile.kind} inference profile ${r.profile.id}${r.sourceRegion ? ` called from ${r.sourceRegion}` : ''}${out && out.length === 1 && out[0] === r.sourceRegion ? '' : ' is processed there'})`
          : ` (the calling Region of ${r.profile.kind} inference profile ${r.profile.id}; its destination Regions are not known either)`;
        rows.push(Object.assign({ class: cls, group: g, reachedGroup: x.group, path: x.path, deployment: x.deployment, model: x.model, region: r.region, regionSource: r.source, verdict,
          why: verdict === 'violation' ? `${where} ${out.length > 1 ? 'are' : 'is'} not in ${allowed.join(', ')}${via}` : verdict === 'unknown' ? `region unknown (${r.source})` : null },
        r.profile ? { profile: r.profile, sourceRegion: r.sourceRegion, destinations: r.destinations } : {}));
      }
    }
  }
  const uncovered = groups.filter(g => !covered.has(g));
  const n = v => rows.filter(r => r.verdict === v).length;
  return { rows, uncovered, counts: { ok: n('ok'), violation: n('violation'), unknown: n('unknown'), missing: n('missing') } };
}
