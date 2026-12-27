// Which gateway model groups survive their models' retirement? A provider retires a model on a date; a LiteLLM model
// group (model_name) is served by one or more deployments, and by the groups its fallbacks lead to. When a deployment's
// model retires, the group loses capacity, survives only on its fallbacks, or stops answering. A fallback target that
// retires silently removes the failover path of every group that points at it, while the primaries look fine.
//
// A deployment's retirement date, first found wins:
//   model_info.deprecation_date        LiteLLM's own per-deployment override
//   --retire CSV (model,date,source[,replacement])   provider lifecycle notices the cost map doesn't carry; model
//                                       matches litellm_params.model exactly or as a glob
//   the cost map's deprecation_date    for litellm_params.model, then that key without its first provider segment
// No date is "unknown": reported and counted, never taken as safe. Wildcard deployments are "unchecked".
//
// Read-only: reads config files, prints a report.
import path from 'node:path';
import { UsageError } from './cli.mjs';
import { cell } from './cells.mjs';
import { matches, resolve, reach, fallbackEdges } from './residency.mjs';

export const SOURCES = {
  alerts: 'https://docs.litellm.ai/docs/proxy/alerts/model-deprecations',
  costMap: 'https://docs.litellm.ai/docs/provider_registration/add_model_pricing',
};
export const SCOPE = 'Dates from model_info.deprecation_date, the --retire notices and the cost map you give; a deployment with no date is unknown, not safe. '
  + 'Reads the gateway config, not traffic routing state: tag routing, per-key model access and models added through the proxy database are not seen.';

const DAY = 86400000;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const STATUS_RANK = { 'retired-now': 0, dead: 1, 'fallback-only': 2, degraded: 3, ok: 4 };

// ---- dates ---------------------------------------------------------------------------------------------------------
export function parseDate(s, what = 'date') {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim()) : null;
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new UsageError(`${what} takes YYYY-MM-DD (got ${s})`);
  return d;
}
const iso = d => d.toISOString().slice(0, 10);
export const today = () => iso(new Date());

// ---- inputs --------------------------------------------------------------------------------------------------------
// the cost map: {model key: {litellm_provider, mode, deprecation_date?, ...}}; sample_spec is the documentation entry
export function readCatalog(obj, file = 'catalog') {
  if (!record(obj)) throw new UsageError(`${file}: the cost map is a JSON object of model → {deprecation_date, …}`);
  const out = new Map();
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'sample_spec' || !record(v)) continue;
    // a replacement only when the entry names one (any key containing "replacement" with a string value)
    const rk = Object.keys(v).find(x => /replacement/i.test(x) && typeof v[x] === 'string' && v[x]);
    out.set(k, { date: typeof v.deprecation_date === 'string' && v.deprecation_date ? v.deprecation_date : null, replacement: rk ? v[rk] : null });
  }
  return out;
}

// --retire rows: {model, date, source?, replacement?}
export function readNotices(rows, file = 'retire') {
  if (!Array.isArray(rows)) throw new UsageError(`${file}: expected rows with model,date[,source,replacement]`);
  return rows.map((r, i) => {
    if (!record(r) || !r.model || !r.date) throw new UsageError(`${file} row ${i + 1}: needs model and date`);
    parseDate(String(r.date), `${file} row ${i + 1} date`);
    return { model: String(r.model), date: String(r.date), source: r.source ? String(r.source) : path.basename(file), replacement: r.replacement ? String(r.replacement) : null };
  });
}

// A usage figure: a JSON number, or a string that reads as a plain decimal ("1200", "8400.50", "1e3"). A currency sign
// or a thousands separator ("$12", "1,200") is refused, not stripped: the comma is the thousands separator in en-US
// and the decimal mark in de-DE, so "1,200" is 1200 or 1.2, and a sign says nothing about which currency the rest is in.
const PLAIN = /^\+?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const figure = v => (typeof v === 'number' ? v : typeof v === 'string' && PLAIN.test(v.trim()) ? Number(v.trim()) : NaN);
const REQUESTS = ['requests', 'count', 'request_count'];

// usage rows → group → {requests, spend}; a row with site applies to that site only. Every row states its request
// count: a row without one would mark its group as one nobody calls (low priority), which only a 0 may say. spend is
// optional (blank or left out: unknown), but a spend given must be readable, or the group's total leaves it out.
export function readUsage(rows, file = 'usage') {
  if (!Array.isArray(rows)) throw new UsageError(`${file}: expected rows with model_group and requests`);
  const out = [];
  rows.forEach((r, i) => {
    if (!record(r)) return;
    const group = cell(r, ['model_group', 'model_name', 'model']);
    if (group === undefined) throw new UsageError(`${file} row ${i + 1}: needs model_group (or model_name, model)`);
    const where = `${file} row ${i + 1} (${group})`;
    const col = REQUESTS.find(n => cell(r, [n]) !== undefined);
    if (col === undefined) throw new UsageError(`${where}: needs requests (or count, request_count); write 0 for a group nobody called`);
    const req = figure(r[col]);
    if (!Number.isFinite(req) || req < 0) throw new UsageError(`${where}: ${col} must be a number, 0 or more, with no thousands separators (got ${JSON.stringify(r[col])})`);
    const sv = cell(r, ['spend']), spend = sv === undefined ? null : figure(sv);
    if (spend !== null && (!Number.isFinite(spend) || spend < 0)) throw new UsageError(`${where}: spend must be a number, 0 or more, with no currency sign or thousands separators (got ${JSON.stringify(sv)})`);
    out.push({ group: String(group), site: r.site ? String(r.site) : null, requests: req, spend });
  });
  return out;
}

// ---- a deployment's retirement ---------------------------------------------------------------------------------------
const stripProvider = m => (m.includes('/') ? m.slice(m.indexOf('/') + 1) : null);
const isWild = d => String(d.model_name).includes('*') || String((d.litellm_params || {}).model || '').includes('*');

export function dateOf(dep, { catalog = new Map(), notices = [] } = {}) {
  const lp = dep.litellm_params || {}, mi = dep.model_info || {};
  const model = String(lp.model || '');
  if (mi.deprecation_date) return { date: String(mi.deprecation_date), source: 'model_info.deprecation_date', replacement: null };
  const n = notices.find(x => x.model === model) || notices.find(x => x.model.includes('*') && matches([x.model], model));
  if (n) return { date: n.date, source: n.source, replacement: n.replacement };
  for (const key of [model, stripProvider(model)]) {
    if (!key || !catalog.has(key)) continue;
    const c = catalog.get(key);
    if (c.date) return { date: c.date, source: `cost map ${key}`, replacement: c.replacement };
    return { date: null, source: `cost map ${key} (no deprecation_date)`, replacement: null };
  }
  return { date: null, source: model ? 'not in the cost map or notices' : 'no model', replacement: null };
}

// state at asOf and at the horizon: retired (date ≤ asOf), retiring (date ≤ horizon), live (later), unknown (no date)
export function stateOf(dep, ctx, asOf, horizon) {
  const lp = dep.litellm_params || {};
  const id = (dep.model_info && dep.model_info.id) || `${dep.model_name}:${lp.model}`;
  if (isWild(dep)) return { id, model: lp.model || null, state: 'unchecked', date: null, source: 'wildcard deployment', replacement: null, rpm: null, tpm: null };
  const d = dateOf(dep, ctx);
  let state = 'unknown', t = null;
  if (d.date) {
    t = parseDate(d.date, `${id} deprecation_date`);
    state = t <= asOf ? 'retired' : t <= horizon ? 'retiring' : 'live';
  }
  const n = k => (Number.isFinite(Number(lp[k])) && lp[k] !== null && lp[k] !== '' ? Number(lp[k]) : null);
  return { id, model: lp.model || null, state, date: d.date, source: d.source, replacement: d.replacement, rpm: n('rpm'), tpm: n('tpm') };
}

const gone = s => s.state === 'retired' || s.state === 'retiring';
const serving = s => s.state === 'live' || s.state === 'unknown';

// share of a capacity field lost, when every deployment states it
function shareLost(states, k) {
  if (!states.length || states.some(s => s[k] === null)) return null;
  const tot = states.reduce((a, s) => a + s[k], 0);
  return tot > 0 ? states.filter(gone).reduce((a, s) => a + s[k], 0) / tot : null;
}

// ---- one gateway -----------------------------------------------------------------------------------------------------
export function auditConfig(cfg, site, ctx, asOf, horizon) {
  if (!record(cfg) || !Array.isArray(cfg.model_list)) throw new UsageError(`${site}: the gateway config has no model_list`);
  const memo = new Map();
  const st = d => { if (!memo.has(d)) memo.set(d, stateOf(d, ctx, asOf, horizon)); return memo.get(d); };
  const names = [...new Set(cfg.model_list.map(d => String(d.model_name)).filter(n => !n.includes('*')))];
  const days = d => Math.round((parseDate(d) - asOf) / DAY);
  const groups = [], findings = [];

  for (const g of names) {
    const deps = resolve(cfg, g).deployments, states = deps.map(st);
    const out = states.filter(gone), keep = states.filter(serving);
    const row = { site, group: g, status: 'ok', deployments: states.length, retiring: out.length, unknown: states.filter(s => s.state === 'unknown').length,
      date: null, daysLeft: null, firstRetires: null, lastRetires: null, rpmLost: null, tpmLost: null, fallbacks: [], retired: out.filter(s => s.state === 'retired').map(s => s.id),
      deps: states.map(s => ({ id: s.id, model: s.model, state: s.state, date: s.date, source: s.source })), requests: null, spend: null, priority: null };
    if (out.length) {
      const dates = out.map(s => s.date).sort();
      row.firstRetires = dates[0]; row.lastRetires = dates.at(-1);
      row.rpmLost = shareLost(states, 'rpm'); row.tpmLost = shareLost(states, 'tpm');
      if (keep.length) {
        row.status = 'degraded'; row.date = row.firstRetires;
      } else {
        // every deployment retires: who still answers through the fallbacks, at the horizon?
        const via = reach(cfg, g).filter(x => !x.missing && x.group !== g && x.dep && serving(st(x.dep)));
        row.fallbacks = [...new Map(via.map(x => [x.group, { group: x.group, path: x.path, deployment: x.deployment, unknownDate: st(x.dep).state === 'unknown' }])).values()];
        const allRetired = out.every(s => s.state === 'retired');
        row.status = row.fallbacks.length ? 'fallback-only' : allRetired ? 'retired-now' : 'dead';
        row.date = row.lastRetires;
      }
      row.daysLeft = days(row.date);
    }
    groups.push(row);
    if (row.status === 'ok') continue;
    const share = `${out.length} of ${states.length} deployment${states.length === 1 ? '' : 's'}`;
    const cap = [row.rpmLost !== null ? `${Math.round(row.rpmLost * 100)}% of its rpm` : null, row.tpmLost !== null ? `${Math.round(row.tpmLost * 100)}% of its tpm` : null].filter(Boolean).join(' and ');
    const when = d => (days(d) <= 0 ? `retired ${d}` : `retires ${d} (${days(d)} day${days(d) === 1 ? '' : 's'})`);
    if (row.status === 'degraded') {
      findings.push({ severity: 'warning', id: 'degraded', site, group: g, date: row.date,
        message: `${share} ${row.retired.length ? `${row.retired.length === out.length ? 'have' : 'have or will have'} retired` : 'retire'}, the first ${when(row.firstRetires)}${cap ? `: the group loses ${cap}` : ''}; ${keep.length} keep${keep.length === 1 ? 's' : ''} serving${keep.some(s => s.state === 'unknown') ? ` (${keep.every(s => s.state === 'unknown') ? 'with no known retirement date' : 'some with no known retirement date'})` : ''}.`,
        advice: row.retired.length ? `Remove ${row.retired.join(', ')} from the group now: until then the router keeps sending it requests that fail and cool it down.` : 'Add a replacement deployment before the date, or check the remaining ones carry the load.' });
    } else if (row.status === 'fallback-only') {
      findings.push({ severity: 'warning', id: 'fallback-only', site, group: g, date: row.date,
        message: `every deployment ${when(row.lastRetires)}; only fallbacks answer after that: ${row.fallbacks.map(f => `${f.group} (${f.path.slice(1).join(', ')})`).join('; ')}.`,
        advice: 'A fallback answers after a failed attempt, with another model and its latency and price: add a deployment of a current model to the group.' });
    } else {
      findings.push({ severity: 'error', id: row.status, site, group: g, date: row.date,
        message: row.status === 'retired-now' ? `every deployment has retired (${row.lastRetires}) and no fallback reaches a live one: requests for ${g} fail today.` : `every deployment ${when(row.lastRetires)} and no fallback reaches a live deployment: requests for ${g} will fail.`,
        advice: 'Point the group at a current model, or add a fallback to a group that will still serve.' });
    }
  }

  // fallback targets that stop serving: the failover of every group pointing there dies with them
  const { edges, dflt } = fallbackEdges(cfg);
  const targets = new Map();
  for (const e of edges) for (const t of e.to) (targets.get(t) || targets.set(t, new Set()).get(t)).add(`${e.from} (${e.kind})`);
  for (const t of dflt) (targets.get(t) || targets.set(t, new Set()).get(t)).add('every group (default_fallbacks)');
  for (const [t, from] of targets) {
    const deps = resolve(cfg, t).deployments.map(st);
    if (!deps.length || !deps.every(gone)) continue;
    const last = deps.map(s => s.date).sort().at(-1);
    findings.push({ severity: 'error', id: 'dead-fallback', site, group: t, date: last,
      message: `fallback target ${t}: every deployment ${days(last) <= 0 ? `retired ${last}` : `retires by ${last}`}, so the failover of ${[...from].join(', ')} stops working while the primaries look healthy.`,
      advice: `Point those fallbacks at a group that will still serve, or give ${t} a current deployment.` });
  }

  // replacements a notice or the cost map names: is one already served here?
  const served = m => cfg.model_list.some(d => { const lm = String((d.litellm_params || {}).model || ''); return d.model_name === m || lm === m || lm.endsWith('/' + m); });
  const seen = new Set();
  for (const s of memo.values()) {
    if (!gone(s) || !s.replacement || seen.has(s.model)) continue;
    seen.add(s.model);
    const have = served(s.replacement);
    findings.push({ severity: 'info', id: 'replacement', site, group: null, date: s.date,
      message: `${s.model} names ${s.replacement} as its replacement; ${have ? 'this gateway already serves it' : 'this gateway does not serve it yet'}.`,
      advice: have ? `Move the groups on ${s.model} to the deployments of ${s.replacement}.` : `Add a deployment of ${s.replacement}, check it on your evaluations, then move the groups.` });
  }

  const all = [...memo.values()];
  return { site, groups, findings,
    unknown: all.filter(s => s.state === 'unknown').map(s => ({ site, deployment: s.id, model: s.model, why: s.source })),
    unchecked: cfg.model_list.filter(isWild).map(d => ({ site, deployment: (d.model_info && d.model_info.id) || `${d.model_name}:${(d.litellm_params || {}).model}`, model: (d.litellm_params || {}).model || null })) };
}

// ---- several gateways ------------------------------------------------------------------------------------------------
export function audit(configs, { catalog = new Map(), notices = [], usage = null, date = today(), days = 30 } = {}) {
  if (!configs.length) throw new UsageError('give at least one --config');
  if (!Number.isFinite(days) || days < 0) throw new UsageError(`--days takes a number of days, 0 or more (got ${days})`);
  const asOf = parseDate(date, '--date'), horizon = new Date(asOf.getTime() + days * DAY);
  const ctx = { catalog, notices };
  const per = configs.map(c => auditConfig(c.config, c.site, ctx, asOf, horizon));
  const groups = per.flatMap(p => p.groups), findings = per.flatMap(p => p.findings);

  if (usage) {
    for (const g of groups) {
      const rows = usage.filter(u => u.group === g.group && (!u.site || u.site === g.site));
      g.requests = rows.reduce((a, u) => a + u.requests, 0);
      g.spend = rows.some(u => u.spend !== null) ? rows.reduce((a, u) => a + (u.spend || 0), 0) : null;
      g.priority = g.status === 'ok' ? null : g.requests > 0 ? 'high' : 'low';
    }
  }

  // the same group fine on one site and not answering on another
  const sites = [...new Set(configs.map(c => c.site))];
  if (sites.length > 1) {
    const byName = new Map();
    for (const g of groups) (byName.get(g.group) || byName.set(g.group, []).get(g.group)).push(g);
    for (const [name, gs] of byName) {
      const fine = gs.filter(g => g.status === 'ok' || g.status === 'degraded'), down = gs.filter(g => g.status === 'dead' || g.status === 'retired-now' || g.status === 'fallback-only');
      if (!fine.length || !down.length) continue;
      findings.push({ severity: 'warning', id: 'cross-site', site: down.map(g => g.site).join(', '), group: name, date: down.map(g => g.date).sort()[0],
        message: `${name} keeps serving on ${fine.map(g => g.site).join(', ')} but is ${down.map(g => `${g.status} on ${g.site}`).join(', ')}.`,
        advice: `Copy the current deployment from ${fine[0].site}, or route ${name} there.` });
    }
  }

  const sev = { error: 0, warning: 1, info: 2 };
  const affected = groups.filter(g => g.status !== 'ok').sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]
    || (usage ? (b.requests || 0) - (a.requests || 0) : b.retiring - a.retiring) || String(a.date).localeCompare(String(b.date)) || a.group.localeCompare(b.group));
  findings.sort((a, b) => sev[a.severity] - sev[b.severity] || String(a.date).localeCompare(String(b.date)) || String(a.group).localeCompare(String(b.group)));
  const n = s => groups.filter(g => g.status === s).length;
  const unknown = per.flatMap(p => p.unknown), unchecked = per.flatMap(p => p.unchecked);
  const counts = { groups: groups.length, ok: n('ok'), degraded: n('degraded'), 'fallback-only': n('fallback-only'), dead: n('dead'), 'retired-now': n('retired-now'),
    deadFallbacks: findings.filter(f => f.id === 'dead-fallback').length, unknown: unknown.length, unchecked: unchecked.length };
  return { asOf: iso(asOf), days, horizon: iso(horizon), sites, groups: [...affected, ...groups.filter(g => g.status === 'ok')], affected: affected.length,
    ranking: usage ? 'traffic (--usage)' : 'deployments retiring (no --usage)', findings, counts, unknown, unchecked,
    failing: counts.dead + counts['retired-now'] + counts.deadFallbacks > 0, scope: SCOPE };
}
