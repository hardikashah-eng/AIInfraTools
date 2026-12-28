// LiteLLM proxy upgrade preflight. LiteLLM v1.114.0 lists 23 breaking changes in one block of its release notes: the
// proxy extra installs meteorjson (a plain `pip install litellm==1.114.0` fails at startup), provider "latest" aliases
// resolve to the versioned model before auth, spend and limits, gpt-sol-latest and gpt-astra-latest bill as GPT-6.2,
// Claude Code's adaptive thinking defaults to high effort, /fal_ai needs allowed_passthrough_routes, model_max_budget
// on users and customers needs an enterprise license, /audit is for proxy admins, spend goes back to the spend queues,
// exact cache entries are per caller, pass-through auth values and stdio MCP servers now require a key, and custom auth
// keys get their model allowlists enforced. After the rc.1 cut it adds a destructive migration of
// LiteLLM_DailyTeamSpend and a proxy that refuses to start when its database pool cannot connect.
//
// Some of these stop a pod at startup; others quietly change who may call what, or what a request costs. This reads
// what a gateway team already has (the proxy config.yaml, as a file or a ConfigMap; the Kubernetes workloads that run
// the proxy; the Dockerfile, requirements or install script that builds it; and, optionally, exports of keys, teams,
// users and customers from the admin API) and reports, per component, the entries it will hit between the version it
// runs (--from, else its image tag or pin) and the target. Read-only: nothing is contacted.
//
// v1.116.0-rc.1 (23 Dec 2026, a release candidate: findings carry candidate: true) changes what a request is billed at
// without an error: custom-priced deployments bill the provider's returned total cost, a partial custom price bills its
// unset token rates at cost-map rates instead of $0, and base_model deployments bill the provider's usage block total.
// It also removes mode: evaluation, the public_mcp_hub_strict_whitelist hub mode and the supabase logging integration,
// honours a fractional LANGSMITH_SAMPLING_RATE, and fixes the help text of litellm_overhead_latency_metric (seconds,
// not milliseconds), which alert rules (PrometheusRule or a rule file) may have been written against. v1.115.0's own
// breaking changes are not checked.
import path from 'node:path';
import { parseYaml, UsageError } from './cli.mjs';
import { words } from './drift.mjs';

export const NOTES = 'https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0';
export const NOTES_116 = 'https://docs.litellm.ai/release_notes/v1.116.0rc1/v1-116-0-rc-1';
export const RELEASES = ['1.114.0', '1.115.0', '1.115.1', '1.116.0'];
export const NOTES_115 = 'https://docs.litellm.ai/release_notes/v1.115.0/v1-115-0';
export const NOTES_1151 = 'https://docs.litellm.ai/release_notes/v1.115.1/v1-115-1';
// v1.116.0 is published as a release candidate (v1.116.0-rc.1, 23 Dec 2026); v1.115.0 (22 Dec) is the latest stable
export const CANDIDATE = ['1.116.0'];
export const SCOPE = 'Known LiteLLM proxy changes from the v1.114.0 release notes (its "Breaking changes" block and the entries added after the rc.1 cut) and the v1.116.0-rc.1 notes (billing, removals and metric fixes; a release candidate that may still change): only what a config, workload, install file, alert rule or admin export shows; not traffic, the database, or guardrails registered through the API. Stage the upgrade before rollout.';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const PR = n => `${NOTES} (PR ${n})`;
const PR116 = n => `${NOTES_116} (PR ${n})`;

// ---- versions ----------------------------------------------------------------------------------------------------
const VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-.]?(?:rc|dev|post|stable|nightly)[\w.-]*)?$/i;
export const vparse = t => { const m = typeof t === 'string' ? VERSION.exec(t.trim()) : null; return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null; };
export const vcmp = (a, b) => { const x = vparse(a), y = vparse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };

export function parseTarget(t) {
  const v = typeof t === 'string' ? vparse(t) : null;
  if (!v || /rc|dev/i.test(t)) throw new UsageError(`--target takes a LiteLLM version such as 1.114, 1.114.1 or 1.116 (got ${t})`);
  if (v[0] < 1 || (v[0] === 1 && v[1] < 114)) throw new UsageError(`--target must be 1.114 or later (got ${t}): the release notes checked start at v1.114.0`);
  const version = t.trim().replace(/^v/i, '');
  return { version, through: RELEASES.filter(c => vcmp(c, version) <= 0).pop(), candidate: CANDIDATE.some(c => vcmp(c, version) <= 0), beyond: vcmp(version, '1.116.99999') > 0 };
}
export function parseFrom(f) {
  if (f === null || f === undefined) return null;
  if (typeof f !== 'string' || !vparse(f)) throw new UsageError(`--from takes the LiteLLM version the proxy runs today, such as 1.113.0 (got ${f})`);
  return f.trim().replace(/^v/i, '');
}
// ghcr.io/berriai/litellm:v1.113.2, docker.litellm.ai/berriai/litellm-database:main-v1.113.0, …:v1.113.0-stable →
// 1.113.x; main-latest, main-stable and digests carry no version → null
export const LITELLM_IMAGE = /(^|\/)(berriai\/litellm(-[\w-]+)?|litellm\/litellm(-[\w-]+)?)(:|@|$)/i;
export function imageVersion(image) {
  if (typeof image !== 'string' || !LITELLM_IMAGE.test(image)) return null;
  const at = image.split('@')[0], slash = at.lastIndexOf('/'), colon = at.lastIndexOf(':');
  if (colon <= slash) return null;
  const m = /^(?:main-)?v?(\d+\.\d+\.\d+)(?:$|[-.+])/i.exec(at.slice(colon + 1));
  return m ? m[1] : null;
}

// ---- inputs ------------------------------------------------------------------------------------------------------
const PROXY_KEYS = ['model_list', 'general_settings', 'litellm_settings', 'router_settings', 'mcp_servers', 'guardrails'];
export const isProxyConfig = d => record(d) && PROXY_KEYS.some(k => k in d) && !d.apiVersion;
const EXPORT_KEYS = ['keys', 'teams', 'users', 'customers', 'end_users'];
const SERVE = w => /(^|\/)litellm$/.test(w);
// a command line that runs the proxy: `litellm --config …`, CMD ["litellm", "--port", …], python -m litellm.proxy…
const RUNS_PROXY = /(^|[\s"'[,/])litellm["']?\s*,?\s*["']?--(config|port|num_workers|host|detailed_debug)\b|litellm[._]proxy/m;
const envOf = e => {
  if (Array.isArray(e)) return Object.fromEntries(e.filter(x => record(x) && typeof x.name === 'string').map(x => [x.name, 'value' in x && !record(x.value) ? String(x.value) : null]));
  return {};
};

// a requirement on litellm in pip syntax: litellm, litellm[proxy]==1.114.0, "litellm[proxy,extra_proxy]>=1.113"
const REQ = /^["']?litellm(\[([^\]]*)\])?\s*(?:(==|>=|~=|<=|<|>|!=|===)\s*([0-9][\w.*+-]*))?(?:\s*[,;].*)?["']?$/i;
export function requirement(w) {
  const m = REQ.exec(String(w).trim());
  if (!m) return null;
  const extras = (m[2] || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return { spec: String(w).trim().replace(/^["']|["']$/g, ''), extras, op: m[3] || null, pin: m[3] === '==' || m[3] === '===' ? m[4].replace(/\.\*$/, '') : null };
}

// Dockerfiles, requirements files and install scripts: every litellm requirement and whether the file runs the proxy
export function readInstall(text, file) {
  const reqs = [];
  // logical lines: a trailing backslash continues the line; findings name the line it starts on
  const logical = [];
  text.split(/\r?\n/).forEach((raw, n) => {
    const last = logical[logical.length - 1];
    if (last && last.open) { last.text += ` ${raw}`; } else logical.push({ text: raw, line: n + 1 });
    const cur = logical[logical.length - 1];
    cur.open = /\\\s*$/.test(raw);
    if (cur.open) cur.text = cur.text.replace(/\\\s*$/, '');
  });
  for (const { text: raw, line } of logical) {
    const l = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!l) continue;
    const r = requirement(l);
    if (r) { reqs.push({ ...r, line }); continue; }
    if (!/\b(pip3?|uv|poetry|pipx)\b[^\n]*\b(install|add)\b/.test(l)) continue;
    for (const w of words(l.replace(/^RUN\s+/i, ''))) { const q = requirement(w); if (q) reqs.push({ ...q, line }); }
  }
  return { file, reqs, runsProxy: RUNS_PROXY.test(text) };
}
const looksInstall = (text, file) => /(^|\/)(Dockerfile|Containerfile)([.-][\w.-]*)?$|requirements[\w.-]*\.(txt|in)$|\.(sh|bash)$/i.test(file) ||
  /^\s*(FROM|RUN)\s/im.test(text) || /^\s*(pip3?|uv|poetry)\s+(install|add|pip)\b/m.test(text) ||
  (RUNS_PROXY.test(text) && !/^\s*[\w.-]+:(\s|$)/m.test(text)) ||
  text.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).every(l => /^[A-Za-z0-9_.[\],-]+\s*((==|>=|~=|<=|<|>|!=)\s*[\w.*+-]+)?(\s*[,;].*)?$/.test(l.trim()));

// any workload: every container on a LiteLLM image, or whose command runs the proxy
function fromWorkload(doc, file) {
  const out = [];
  const meta = record(doc.metadata) ? doc.metadata : {};
  const owner = typeof meta.name === 'string' ? meta.name : path.basename(file);
  const namespace = typeof meta.namespace === 'string' ? meta.namespace : '';
  const replicas = record(doc.spec) && Number.isFinite(Number(doc.spec.replicas)) && doc.spec.replicas !== null ? Number(doc.spec.replicas) : null;
  const visit = x => {
    if (Array.isArray(x)) { for (const v of x) visit(v); return; }
    if (!record(x)) return;
    if (Array.isArray(x.containers)) {
      for (const c of x.containers.filter(record)) {
        const argv = [].concat(c.command || [], c.args || []).map(String).flatMap(w => (/\s/.test(w.trim()) && /litellm/.test(w) ? words(w) : [w]));
        const image = typeof c.image === 'string' ? c.image : null;
        if (!(image && LITELLM_IMAGE.test(image)) && !argv.some(SERVE)) continue;
        const ci = argv.findIndex(w => w === '--config' || w.startsWith('--config='));
        const config = ci < 0 ? null : argv[ci].includes('=') ? argv[ci].split('=').slice(1).join('=') : argv[ci + 1] ?? null;
        out.push({ name: `${owner}/${c.name || 'container'}`, kind: 'workload', from: doc.kind, namespace, image, replicas, env: envOf(c.env), config });
      }
    }
    for (const [k, v] of Object.entries(x)) if (k !== 'containers' && k !== 'metadata') visit(v);
  };
  visit(doc.spec);
  return out;
}

// admin exports: /key/list (return_full_object), /team/list, /user/list, /customer/list, or one object of arrays
const rowKind = r => ('token' in r || 'key_alias' in r || 'key_name' in r ? 'key' : 'team_alias' in r || 'members_with_roles' in r ? 'team' : 'user_role' in r || 'user_email' in r ? 'user' : 'user_id' in r ? 'customer' : null);
export function readExport(doc, file) {
  const rows = [];
  const add = (list, kind) => { for (const r of list.filter(record)) { const k = kind || rowKind(r); if (k) rows.push({ kind: k, row: r }); } };
  if (Array.isArray(doc)) add(doc, null);
  else if (record(doc)) {
    for (const k of EXPORT_KEYS) if (Array.isArray(doc[k])) add(doc[k], k === 'end_users' ? 'customer' : k.replace(/s$/, ''));
    if (Array.isArray(doc.data)) add(doc.data, null);
  }
  return rows.length ? { file, rows } : null;
}

const parseConfigText = text => {
  const t = String(text).trim();
  if (!t) return null;
  try { const v = t[0] === '{' ? JSON.parse(t) : parseYaml(t); return isProxyConfig(v) ? v : null; } catch { return null; }
};

// alert and recording rules: a PrometheusRule's spec.groups, or a Prometheus rule file's groups
export function readRules(groups, file) {
  const rules = [];
  for (const g of (Array.isArray(groups) ? groups : []).filter(record)) {
    for (const r of (Array.isArray(g.rules) ? g.rules : []).filter(record)) {
      if (typeof r.expr !== 'string' && typeof r.expr !== 'number') continue;
      rules.push({ group: typeof g.name === 'string' ? g.name : '', name: typeof r.alert === 'string' ? r.alert : typeof r.record === 'string' ? r.record : '', alert: typeof r.alert === 'string', expr: String(r.expr) });
    }
  }
  return { file, rules };
}

// one file (or stdin) → workloads, proxy configs, install files, admin exports and alert rules
export function readInputs(text, file) {
  const name = file === '-' ? 'stdin' : path.basename(file);
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) throw new UsageError(`${file}: empty`);
  const out = { workloads: [], configs: [], installs: [], exports: [], rules: [] };
  if (t[0] === '{' || t[0] === '[') {
    let doc;
    try { doc = JSON.parse(t); } catch (e) { throw new UsageError(`${file}: not valid JSON (${e.message})`); }
    if (isProxyConfig(doc)) { out.configs.push({ file: name, key: name, doc }); return out; }
    const x = readExport(doc, name);
    if (x) { out.exports.push(x); return out; }
    if (!record(doc) || !(doc.kind || doc.items)) throw new UsageError(`${file}: no LiteLLM proxy config, workload or key, team, user or customer export`);
  } else if (looksInstall(t, file)) {
    const i = readInstall(t, name);
    if (!i.reqs.length && !i.runsProxy) throw new UsageError(`${file}: installs no litellm and runs no proxy`);
    out.installs.push(i);
    return out;
  }
  let docs;
  try { docs = t[0] === '{' || t[0] === '[' ? [JSON.parse(t)] : t.split(/^---\s*$/m).filter(d => d.trim()).map(parseYaml); }
  catch (e) { throw new UsageError(`${file}: ${e.message}`); }
  const items = docs.flatMap(d => (record(d) && d.kind === 'List' && Array.isArray(d.items) ? d.items : [d])).filter(record);
  for (const d of items) {
    const kind = typeof d.kind === 'string' ? d.kind : null;
    const dname = record(d.metadata) && typeof d.metadata.name === 'string' ? d.metadata.name : name;
    if (kind === 'ConfigMap' || kind === 'Secret') {
      for (const [k, v] of Object.entries(record(d.data) ? d.data : {})) {
        const c = /\.(ya?ml|json)$/i.test(k) && typeof v === 'string' ? parseConfigText(v) : null;
        if (c) out.configs.push({ file: `${dname}/${k}`, key: k, doc: c });
      }
    } else if (kind === 'PrometheusRule' && record(d.spec)) out.rules.push(readRules(d.spec.groups, `${name} (PrometheusRule ${dname})`));
    else if (kind && record(d.spec)) out.workloads.push(...fromWorkload(d, file));
    else if (!kind && isProxyConfig(d)) out.configs.push({ file: name, key: name, doc: d });
    else if (!kind && Array.isArray(d.groups)) out.rules.push(readRules(d.groups, name));
  }
  if (!out.workloads.length && !out.configs.length && !out.rules.length) throw new UsageError(`${file}: no LiteLLM proxy config, workload, alert rules or key, team, user or customer export`);
  return out;
}

// ---- helpers -----------------------------------------------------------------------------------------------------
const truthy = v => v === true || v === 1 || /^(true|1|yes|on)$/i.test(String(v ?? ''));
const falsy = v => v === false || v === 0 || /^(false|0|no|off)$/i.test(String(v ?? ''));
const settingOf = (c, key) => {
  for (const s of ['general_settings', 'litellm_settings']) if (record(c[s]) && key in c[s]) return { at: `${s}.${key}`, value: c[s][key] };
  return null;
};
const models = c => (Array.isArray(c.model_list) ? c.model_list.filter(record) : []).map((m, i) => ({
  i, name: typeof m.model_name === 'string' ? m.model_name : `model_list[${i}]`,
  model: record(m.litellm_params) && typeof m.litellm_params.model === 'string' ? m.litellm_params.model : '',
  drop: record(m.litellm_params) && 'drop_params' in m.litellm_params ? truthy(m.litellm_params.drop_params) : null,
}));
const short = list => (list.length > 6 ? `${list.slice(0, 6).join(', ')} and ${list.length - 6} more` : list.join(', '));
const rowName = ({ kind, row }) => `${kind} ${row.key_alias || row.key_name || row.team_alias || row.user_email || row.user_id || row.team_id || (typeof row.token === 'string' ? `${row.token.slice(0, 8)}…` : '?')}`;
const asList = v => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map(s => s.trim()) : []);
const keysOf = v => (record(v) ? Object.keys(v) : []);

export const REPRICED_ALIAS = /(^|\/)(gpt-sol-latest|gpt-astra-latest)$/i;
const LATEST = /-latest$/i;
// Claude 5 models that think by default (the notes name Opus 5.5, Fable and Mythos deployments)
export const THINKS_BY_DEFAULT = /claude[-_.]?(opus[-_.]?5[-_.]5|fable|mythos)/i;
const CLAUDE = /claude/i;
const SEMANTIC = /semantic/i;
const ADMIN_ROLES = new Set(['proxy_admin', 'proxy_admin_viewer']);

// ---- rules -------------------------------------------------------------------------------------------------------
const rule = (severity, id, setting, message, advice, pr) => ({ since: '1.114.0', kind: 'changed', severity, id, setting, message, advice, source: PR(pr) });

// install files: a pip requirement without the proxy extra fails at startup from 1.114 (meteorjson)
function installRules(i, { proxyElsewhere, target }) {
  const out = [];
  for (const r of i.reqs.filter(x => !x.extras.includes('proxy'))) {
    const proxy = i.runsProxy || proxyElsewhere;
    out.push(rule(proxy ? 'error' : 'warning', 'proxy-extra', `line ${r.line}: ${r.spec}`,
      `From 1.114 the proxy extra installs meteorjson instead of orjson: a proxy installed from a plain litellm requirement stops at startup with ModuleNotFoundError for meteorjson.${proxy ? '' : ' This file runs no proxy that the tool can see; if only the SDK uses it, nothing changes.'}`,
      `Install litellm[proxy]${r.pin || r.op ? `==${target.split('.').length < 3 ? `${target}.0` : target}` : ''} (the Docker images already include it).`, 57948));
  }
  return out;
}

// the proxy config: models, settings, pass-through endpoints, MCP servers, cache
function configRules(c) {
  const out = [];
  const ms = models(c);
  const gs = record(c.general_settings) ? c.general_settings : {}, ls = record(c.litellm_settings) ? c.litellm_settings : {};
  const dropAll = truthy(ls.drop_params);

  const repriced = ms.filter(m => REPRICED_ALIAS.test(m.model) || REPRICED_ALIAS.test(m.name));
  if (repriced.length) out.push(rule('warning', 'alias-repriced', short(repriced.map(m => `${m.name}: ${m.model || m.name}`)),
    'gpt-sol-latest and gpt-astra-latest now resolve to GPT-6.2 and bill at its rates.', 'To keep the model these deployments call today, call it by its own versioned name.', 56158));
  const latest = ms.filter(m => LATEST.test(m.model) && !REPRICED_ALIAS.test(m.model));
  if (latest.length) out.push(rule('info', 'latest-alias-resolves', short(latest.map(m => `${m.name}: ${m.model}`)),
    'Provider "latest" aliases now resolve to the versioned config model before auth, spend and limits: requests to these aliases are allowed, limited and charged as that versioned model.', 'Set key, team and JWT access, limits and budgets on the versioned model (see the export check for keys and teams that name an alias).', '55226, 55762'));

  const claude = ms.filter(m => CLAUDE.test(m.model));
  if (claude.length) out.push(rule('warning', 'claude-code-effort', short(claude.map(m => m.name)),
    'Claude Code\'s effort is no longer capped by the thinking budget: adaptive thinking with no effort now uses high, which bills more output tokens.', 'Set a default effort for these deployments to keep medium, and watch output tokens per request after the upgrade.', 55707));
  const thinks = ms.filter(m => THINKS_BY_DEFAULT.test(m.model) && !(m.drop ?? dropAll));
  if (thinks.length) out.push(rule('warning', 'reasoning-none-thinks', short(thinks.map(m => `${m.name}: ${m.model}`)),
    'reasoning_effort: none no longer turns thinking off on Claude 5 models that think by default; these deployments do not drop it.', 'Set drop_params on these Opus 5.5, Fable and Mythos deployments (or litellm_settings.drop_params).', 55848));
  const azure = ms.filter(m => /^azure\//i.test(m.model) && !(m.drop ?? dropAll));
  if (azure.length) out.push(rule('info', 'azure-reasoning-objects', short(azure.map(m => `${m.name}: ${m.model}`)),
    'Azure chat now refuses reasoning mode objects it does not support, unless drop_params drops them.', 'Set drop_params on these deployments if clients send reasoning objects Azure does not take.', 56418));

  const pts = Array.isArray(gs.pass_through_endpoints) ? gs.pass_through_endpoints.filter(record) : [];
  const fal = { models: ms.filter(m => /^fal_ai\//i.test(m.model)).map(m => m.name), passthrough: pts.some(p => /^\/?fal_ai\b/i.test(String(p.path || ''))) };
  for (const [i, p] of pts.entries()) {
    if (!(p.auth === 1 || p.auth === '1' || String(p.auth).toLowerCase() === 'true') || p.auth === true) continue;
    out.push(rule('warning', 'passthrough-auth-value', `general_settings.pass_through_endpoints[${i}] ${p.path || ''}: auth: ${JSON.stringify(p.auth)}`,
      `Pass-through endpoints now honor every auth value the management API accepts: auth: ${JSON.stringify(p.auth)} now requires a LiteLLM key, so callers that send none are refused.`, 'Give its callers keys, or set auth: false to keep this endpoint open.', 58928));
  }

  const cache = truthy(ls.cache), cp = record(ls.cache_params) ? ls.cache_params : {};
  if (cache && !SEMANTIC.test(String(cp.type || '')) && !('exact_cache_scope' in cp)) out.push(rule('warning', 'exact-cache-per-caller', `litellm_settings.cache_params${cp.type ? ` (type ${cp.type})` : ''}`,
    'Exact response cache entries are now per caller: identical requests from different keys stop hitting each other\'s entries, so the hit rate and the savings it brings can fall. Semantic caches are unchanged.', 'Set cache_params.exact_cache_scope: team to share entries within a team, after checking the data each team may see.', 57168));

  const ledger = settingOf(c, 'use_spend_logs_ledger');
  if (ledger && truthy(ledger.value)) out.push(rule('info', 'spend-ledger-leader', `${ledger.at}: ${ledger.value}`,
    'Spend ledger deliveries now drain from one leader pod.', 'Leave LITELLM_ACCOUNTING_DELIVERY_ENABLED on for the pods that should drain, or set it to opt a pod out.', 58244));
  else out.push(rule('info', 'spend-queues', ledger ? `${ledger.at}: ${ledger.value}` : 'use_spend_logs_ledger: not set',
    'Spend tracking for Python-served requests goes back to the spend queues unless use_spend_logs_ledger: true.', 'Compare spend per key and team for a day on each side of the upgrade before trusting a budget alert.', 58604));

  if (gs.custom_auth && truthy(gs.custom_auth_run_common_checks) && !falsy(gs.custom_auth_enforce_key_models)) out.push(rule('warning', 'custom-auth-key-models', `general_settings.custom_auth: ${gs.custom_auth}`,
    'With custom_auth_run_common_checks on, key model allowlists now apply to custom auth keys: a key whose models list misses a model is refused for it.', 'Check the models list of the keys your custom auth returns, or set general_settings.custom_auth_enforce_key_models: false.', 57144));

  const mcp = record(c.mcp_servers) ? Object.entries(c.mcp_servers).filter(([, s]) => record(s)) : [];
  const stdio = mcp.filter(([, s]) => String(s.transport || '').toLowerCase() === 'stdio' && JSON.stringify(s).includes('true_passthrough')).map(([n]) => n);
  if (stdio.length && !falsy(gs.mcp_stdio_true_passthrough_key_sign_in)) out.push(rule('warning', 'stdio-mcp-key', `mcp_servers: ${short(stdio)}`,
    'stdio MCP servers with true_passthrough auth now require a LiteLLM key.', 'Give their callers keys, or set general_settings.mcp_stdio_true_passthrough_key_sign_in: false.', 58928));
  return { out, fal };
}

// admin exports: keys and teams that name an alias, lack pass-through routes or reach /audit; budgets that need a license
function exportRules(x, { fal, licensed }) {
  const out = [];
  const aliasRows = [];
  for (const r of x.rows) {
    const names = [...asList(r.row.models), ...['model_max_budget', 'model_rpm_limit', 'model_tpm_limit'].flatMap(k => keysOf(r.row[k]))];
    const hit = [...new Set(names.filter(n => LATEST.test(n)))];
    if (hit.length) aliasRows.push(`${rowName(r)}: ${hit.join(', ')}`);
  }
  if (aliasRows.length) out.push(rule('warning', 'latest-alias-limits', short(aliasRows),
    'Provider "latest" aliases now resolve to the versioned model before auth, spend and limits: access, budgets and rate limits set on an alias name no longer match the model the request is checked against.', 'Set these keys\' and teams\' models, budgets and limits on the versioned model.', '55226, 55762'));
  if (fal.models.length || fal.passthrough) {
    const routes = r => asList(r.row.allowed_passthrough_routes ?? r.row.metadata?.allowed_passthrough_routes).length > 0;
    const teamHas = new Set(x.rows.filter(r => r.kind === 'team' && routes(r)).map(r => r.row.team_id));
    // a key is covered by its own routes or its team's
    // only keys and teams that can reach fal: every model (an empty models list), a fal model, or a declared /fal_ai route
    const reaches = r => fal.passthrough || !asList(r.row.models).length || asList(r.row.models).some(m => fal.models.includes(m));
    const missing = x.rows.filter(r => reaches(r) && ((r.kind === 'key' && !routes(r) && !teamHas.has(r.row.team_id)) || (r.kind === 'team' && !routes(r)))).map(rowName);
    if (missing.length) out.push(rule('error', 'fal-passthrough-routes', short(missing),
      `/fal_ai pass-through now requires allowed_passthrough_routes on the key or team, and this config serves fal (${short([...fal.models, ...(fal.passthrough ? ['a /fal_ai pass-through endpoint'] : [])])}): these keys and teams can reach it and have none, so their /fal_ai calls are refused.`, 'Add the /fal_ai routes they use to allowed_passthrough_routes on each key or its team.', 56050));
  }
  const budgets = x.rows.filter(r => (r.kind === 'user' || r.kind === 'customer') && keysOf(r.row.model_max_budget).length).map(rowName);
  if (budgets.length && !licensed) out.push(rule('warning', 'model-max-budget-license', short(budgets),
    'Setting model_max_budget through /user/update, /user/bulk_update and /customer/new now requires an enterprise license, and no LITELLM_LICENSE is set on a proxy workload given: scripts that keep these budgets up to date will be refused.', 'Add the license before the upgrade, or move these per-model budgets to keys or teams.', 56058));
  const audit = x.rows.filter(r => asList(r.row.allowed_routes).some(p => /^\/?audit\b/.test(p)) && !ADMIN_ROLES.has(String(r.row.user_role || r.row.metadata?.user_role || ''))).map(rowName);
  if (audit.length) out.push(rule('warning', 'audit-admin-only', short(audit),
    '/audit endpoints now require the proxy admin or proxy admin viewer role; other roles get 403 "Only proxy admins can access audit logs."', 'Move audit readers to a proxy_admin_viewer key.', 57202));
  return out;
}

// workloads: the database pool and the daily team spend migration
function workloadRules(w) {
  const out = [];
  if ('DATABASE_URL' in w.env) {
    out.push(rule('info', 'db-pool-fail-fast', 'env DATABASE_URL',
      'The proxy now refuses to start when its Rust database pool cannot connect, instead of serving 503 on key requests: a pod that cannot reach the database crash-loops.', 'Make sure the database is reachable before the rollout, and that the startup probe and rollout budget allow for it.', 56427));
  }
  return out;
}

// ---- v1.116.0-rc.1: billing, removals, metric fixes ---------------------------------------------------------------
const rule116 = (severity, id, kind, setting, message, advice, pr) => ({ since: '1.116.0', kind, severity, id, setting, message, advice, source: PR116(pr) });
// custom token prices, by the names of LiteLLM's cost map (model_prices_and_context_window.json, read by
// scripts/refresh-prices.mjs), set in a deployment's litellm_params or model_info
export const PRICE_KEYS = ['input_cost_per_token', 'output_cost_per_token', 'cache_read_input_token_cost', 'cache_creation_input_token_cost'];
const CORE_PRICES = PRICE_KEYS.slice(0, 2);
const isSet = v => v !== null && v !== undefined && v !== '';
const callbacksOf = ls => ['callbacks', 'success_callback', 'failure_callback'].flatMap(k => asList(ls[k]).map(v => ({ at: `litellm_settings.${k}`, v: v.trim().toLowerCase() })));
// the path of the first key with this name anywhere in a document
export function keyPath(x, key, at = '') {
  if (Array.isArray(x)) { for (const [i, v] of x.entries()) { const f = keyPath(v, key, `${at}[${i}]`); if (f) return f; } return null; }
  if (!record(x)) return null;
  for (const [k, v] of Object.entries(x)) { const here = at ? `${at}.${k}` : k; if (k === key) return here; const f = keyPath(v, key, here); if (f) return f; }
  return null;
}

function configRules116(c) {
  const out = [];
  const ls = record(c.litellm_settings) ? c.litellm_settings : {};
  const entries = (Array.isArray(c.model_list) ? c.model_list : []).map((m, i) => [m, i]).filter(([m]) => record(m)).map(([m, i]) => {
    const lp = record(m.litellm_params) ? m.litellm_params : {}, mi = record(m.model_info) ? m.model_info : {};
    return {
      name: typeof m.model_name === 'string' ? m.model_name : `model_list[${i}]`, mi,
      prices: PRICE_KEYS.filter(k => isSet(lp[k]) || isSet(mi[k])),
      base: [mi.base_model, lp.base_model].find(v => typeof v === 'string' && v) || null,
      nested: record(lp.model_info) ? lp.model_info : null,
    };
  });

  const priced = entries.filter(e => e.prices.length);
  const override = ls.custom_pricing_overrides_provider_returned_cost;
  if (priced.length && !truthy(override)) out.push(rule116('warning', 'custom-price-provider-cost', 'changed',
    `${short(priced.map(e => e.name))}${override !== undefined ? ` (litellm_settings.custom_pricing_overrides_provider_returned_cost: ${JSON.stringify(override)})` : ''}`,
    'Deployments with a custom price now bill the total cost the provider returns, when it returns one, instead of the custom price: spend, budgets and showback for these deployments move from your price to the provider\'s, with no error.',
    'Set litellm_settings.custom_pricing_overrides_provider_returned_cost: true to keep billing your price; otherwise compare a day of spend per key and team on each side of the upgrade before trusting a budget.', 59332));

  const unset = e => PRICE_KEYS.filter(k => !e.prices.includes(k));
  const partialCore = priced.filter(e => CORE_PRICES.some(k => !e.prices.includes(k)));
  const partialCache = priced.filter(e => !partialCore.includes(e) && unset(e).length);
  if (partialCore.length) out.push(rule116('warning', 'partial-custom-price', 'changed', short(partialCore.map(e => `${e.name}: unset ${unset(e).join(', ')}`)),
    'Deployments with a partial custom price now bill the token rates left unset at cost-map rates instead of $0: tokens these deployments billed as free start costing the cost map\'s rate for the model.',
    'Set every rate that should stay free to 0, and the others to your price.', 59503));
  if (partialCache.length) out.push(rule116('info', 'partial-custom-price', 'changed', short(partialCache.map(e => `${e.name}: unset ${unset(e).join(', ')}`)),
    'Deployments with a partial custom price now bill the token rates left unset at cost-map rates instead of $0. Here only cache rates are unset, so it matters when these deployments read or write the prompt cache.',
    'Set the cache rates to 0 to keep them free, or to your price.', 59503));

  const nested = entries.filter(e => e.nested);
  const lost = nested.filter(e => PRICE_KEYS.some(k => isSet(e.nested[k])) || isSet(e.nested.base_model));
  if (nested.length) out.push(rule116(lost.length ? 'warning' : 'info', 'model-info-nested', 'changed', short(nested.map(e => `${e.name}: litellm_params.model_info`)),
    `model_info nested under litellm_params is ignored${lost.length ? `, so the custom pricing in it is lost (${short(lost.map(e => e.name))}), before and after the upgrade` : ''}; 1.116 logs a warning for it.`,
    'Move model_info up to the model_list entry, beside litellm_params.', 59295));

  const based = entries.filter(e => e.base);
  if (based.length) out.push(rule116('warning', 'base-model-usage-total', 'changed', short(based.map(e => `${e.name}: base_model ${e.base}`)),
    'base_model deployments now bill the provider\'s usage block total by default, including on streams: their recorded spend can move with no error.',
    'Compare spend for these deployments on each side of the upgrade before trusting a budget alert.', 59528));

  const evals = entries.filter(e => String(e.mi.mode ?? '').trim().toLowerCase() === 'evaluation');
  if (evals.length) out.push(rule116('warning', 'mode-evaluation-removed', 'removed', short(evals.map(e => `${e.name}: model_info.mode: evaluation`)),
    'mode: evaluation is removed for decision models: the dashboard and Terraform now accept only mode: decisions.',
    'Change these entries, and any Terraform that writes them, to mode: decisions.', 59037));

  const supa = [...new Set(callbacksOf(ls).filter(x => x.v === 'supabase').map(x => `${x.at}: supabase`))];
  if (supa.length) out.push(rule116('warning', 'supabase-logging-removed', 'removed', supa.join(', '),
    'The supabase logging integration is removed: the request logs this proxy sends to Supabase stop.',
    'Move these logs to another logging callback before the upgrade.', 59218));

  const hub = keyPath(c, 'public_mcp_hub_strict_whitelist');
  if (hub) out.push(rule116('warning', 'mcp-hub-strict-whitelist-removed', 'removed', hub,
    'The legacy public_mcp_hub_strict_whitelist hub mode is removed: the public MCP hub follows only the publish list.',
    'Check that every MCP server the public hub should show is on the publish list.', 58719));

  const prom = [...new Set(callbacksOf(ls).filter(x => x.v === 'prometheus').map(x => `${x.at}: prometheus`))];
  if (prom.length) out.push(rule116('info', 'prometheus-fixes', 'fixed', prom.join(', '),
    'GET /metrics no longer answers with a 307 redirect, which lost every series for scrapers that do not follow it (PR 58660); and litellm_overhead_latency_metric is in seconds, though its help text said milliseconds (PR 59340).',
    'A scraper with redirects off gets LiteLLM series again, so alerts that went quiet can fire; give the PrometheusRule or rule file as a --profile to check thresholds on litellm_overhead_latency_metric.', '58660, 59340'));
  return out;
}

function workloadRules116(w) {
  const out = [];
  const v = w.env.LANGSMITH_SAMPLING_RATE;
  const x = isSet(v) && String(v).trim() !== '' ? Number(v) : NaN;
  if (Number.isFinite(x) && x > 0 && x < 1) out.push(rule116('info', 'langsmith-sampling', 'fixed', `env LANGSMITH_SAMPLING_RATE=${v}`,
    `A fractional LANGSMITH_SAMPLING_RATE was ignored and every request traced; from 1.116 it applies, so LangSmith gets about ${+(x * 100).toFixed(2)}% of the traces it gets today.`,
    'Expect trace volume, and what LangSmith bills for it, to drop; dashboards that count traces drop with it.', 59739));
  return out;
}

// alert and recording rules on litellm_overhead_latency_metric with thresholds that read as milliseconds (heuristic)
const OVERHEAD = /litellm_overhead_latency_metric(_bucket|_sum|_count)?(?![\w])/g;
const COMPARE = /(?:>=|<=|==|!=|>|<)\s*(?:bool\s+)?(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?![\w.])/gi;
export function overheadThresholds(expr) {
  const uses = [...String(expr).matchAll(OVERHEAD)];
  if (!uses.length || uses.every(m => m[1] === '_count')) return [];      // a request count, not a latency
  if (/\*\s*1e?3\b|\*\s*1000\b|\b1000\s*\*/.test(expr)) return [];          // converted to milliseconds in the query
  return [...String(expr).matchAll(COMPARE)].map(m => Number(m[1])).filter(n => n >= 1);
}
function ruleRules116(rs) {
  const hits = [];
  for (const r of rs.rules) { const n = overheadThresholds(r.expr); if (n.length) hits.push(`${r.name || r.group || 'rule'}: ${n.join(', ')}`); }
  if (!hits.length) return [];
  return [rule116('warning', 'overhead-latency-units', 'fixed', short(hits),
    'litellm_overhead_latency_metric is in seconds; its help text said milliseconds until 1.116. These rules compare it with 1 or more, which reads like milliseconds: in seconds that is a second or more of proxy overhead, so the rule seldom fires. This is a heuristic on the threshold, not on what the rule meant.',
    'If the threshold was meant in milliseconds, divide it by 1000 (50 → 0.05).', 59340)];
}

// ---- the preflight -----------------------------------------------------------------------------------------------
// The stable release makes configured prompt-cache alerts opt-in through an env flag.
function stableRules(doc, workload) {
  if (doc.general_settings?.prompt_cache_alerts !== true) return [];
  const value = workload?.env?.LITELLM_ENABLE_EXPERIMENTAL_PROMPT_CACHE_ALERTS;
  if (String(value).toLowerCase() === 'true') return [];
  return [{ since: '1.115.0', kind: 'changed', severity: 'warning', id: 'prompt-cache-alert-opt-in',
    setting: 'general_settings.prompt_cache_alerts',
    message: 'Configured prompt-cache alerts require an explicit runtime enable flag in 1.115; the supplied manifests do not establish it is enabled.',
    advice: 'Verify LITELLM_ENABLE_EXPERIMENTAL_PROMPT_CACHE_ALERTS is true on the proxy.',
    source: NOTES_115 }];
}
const coverage = (current, target) => [
  ['1.114.0', NOTES, 'partial', 'Manifest and config rules only'],
  ['1.115.0', NOTES_115, 'partial', 'Prompt-cache opt-in checked; spend reconciliation, MCP, guardrails, provider and runtime changes not checked'],
  ['1.115.1', NOTES_1151, 'uncovered', 'PgBouncer sidecar password requirement and patch fixes not checked'],
  ['1.116.0', NOTES_116, 'partial', 'Candidate-only billing, removal and metric rules; final release not verified'],
].filter(([v]) => vcmp(target, v) >= 0 && (current === null || vcmp(current, v) < 0))
  .map(([version, source, status, detail]) => ({ version, source, status, detail, candidate: CANDIDATE.includes(version) }));
const RANK = { error: 0, warning: 1, info: 2 };
export function preflight({ workloads = [], configs = [], installs = [], exports = [], rules = [] }, { target, from = null } = {}) {
  const t = parseTarget(target);
  const f = parseFrom(from);
  if (f !== null && vcmp(f, t.version) >= 0) throw new UsageError(`--from ${f} is not older than --target ${t.version}`);
  if (!workloads.length && !configs.length && !installs.length && !exports.length && !rules.length) throw new UsageError('nothing to check');
  // a change applies when the upgrade crosses the release that made it
  const applies = (current, since = '1.114.0') => vcmp(t.version, since) >= 0 && (current === null || vcmp(current, since) < 0);
  const findings = [];
  const keep = (list, where, current) => { for (const r of list) if (applies(current, r.since)) findings.push({ component: where, ...r, candidate: CANDIDATE.includes(r.since) }); };
  const seen = new Map();
  const ws = workloads.map(w => {
    const n = (seen.get(w.name) || 0) + 1; seen.set(w.name, n);
    const image = imageVersion(w.image);
    return { ...w, name: n > 1 ? `${w.name}#${n}` : w.name, version: { current: f ?? image, source: f !== null ? 'flag' : image !== null ? 'image' : null } };
  });
  const installsV = installs.map(i => {
    const pins = [...new Set(i.reqs.map(r => r.pin).filter(Boolean))];
    const pin = pins.length === 1 && vparse(pins[0]) ? pins[0] : null;
    return { ...i, version: { current: f ?? pin, source: f !== null ? 'flag' : pin !== null ? 'pin' : null } };
  });
  const licensed = ws.some(w => 'LITELLM_LICENSE' in w.env);
  const proxyElsewhere = configs.length > 0 || ws.length > 0;

  for (const w of ws) keep([...workloadRules(w), ...workloadRules116(w)], w.name, w.version.current);
  const base = p => path.basename(String(p));
  const linked = new Map();
  for (const c of configs) {
    const w = ws.find(x => x.config && (base(x.config) === c.key || base(x.config) === base(c.file)));
    linked.set(c, w || null);
  }
  const fal = { models: [], passthrough: false };
  for (const c of configs) {
    const w = linked.get(c);
    const { out, fal: cf } = configRules(c.doc);
    fal.models.push(...cf.models); fal.passthrough ||= cf.passthrough;
    keep([...out, ...configRules116(c.doc), ...stableRules(c.doc, w)], w ? `${w.name} (${c.file})` : c.file, w ? w.version.current : f);
  }
  for (const rs of rules) keep(ruleRules116(rs), rs.file, f);
  for (const i of installsV) keep(installRules(i, { proxyElsewhere, target: t.version }), i.file, i.version.current);
  for (const x of exports) keep(exportRules(x, { fal, licensed }), x.file, f);

  // across the fleet: the destructive migration waits for every pod, then locks the daily team spend table
  const db = ws.filter(w => 'DATABASE_URL' in w.env && applies(w.version.current));
  if (db.length) findings.push({ component: db.map(w => w.name).join(', '), candidate: false, ...rule('info', 'daily-team-spend-migration', `${db.length} proxy workload${db.length === 1 ? '' : 's'} with a database${db.some(w => (w.replicas ?? 1) > 1) ? `, ${db.reduce((s, w) => s + (w.replicas ?? 1), 0)} replicas` : ''}`,
    'Migrations that drop or swap keys now wait until every pod has run the new version for an hour; one then locks LiteLLM_DailyTeamSpend while it merges and reindexes, so spend writes wait briefly. It changes nothing on a database that never ran v1.114.0-dev.2.', 'Finish the rollout on every replica (old ReplicaSets included) and expect the lock an hour later.', '57621, 57678') });

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || vcmp(a.since, b.since));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const x of findings) counts[x.severity]++;
  const done = [...ws, ...installsV].filter(c => c.version.current !== null && vcmp(c.version.current, t.version) >= 0).map(c => c.file || c.name);
  const missing = ws.filter(w => w.config && ![...linked.values()].includes(w)).map(w => `${w.name} (${w.config})`);
  return {
    kind: 'aiinfra.inference.litellm-preflight', version: 1, target: t.version, from: f, checksThrough: t.through, candidate: t.candidate,
    releaseCoverage: coverage(f, t.version),
    verdict: counts.error ? 'blocked' : counts.warning ? 'warnings' : 'no_known_incompatibilities', blocking: counts.error, counts,
    components: [
      ...ws.map(w => ({ name: w.name, kind: 'workload', from: w.from, image: w.image, replicas: w.replicas, config: w.config, version: w.version })),
      ...configs.map(c => ({ name: c.file, kind: 'config', models: models(c.doc).length, linkedTo: linked.get(c)?.name ?? null })),
      ...installsV.map(i => ({ name: i.file, kind: 'install', requirements: i.reqs.map(r => r.spec), runsProxy: i.runsProxy, version: i.version })),
      ...exports.map(x => ({ name: x.file, kind: 'export', rows: Object.fromEntries(['key', 'team', 'user', 'customer'].map(k => [k, x.rows.filter(r => r.kind === k).length])) })),
      ...rules.map(x => ({ name: x.file, kind: 'rules', rules: x.rules.length })),
    ],
    findings,
    scope: SCOPE + (vcmp(t.version, '1.115.0') >= 0 ? ' The v1.115 stable release coverage is partial; see releaseCoverage for unchecked changes.' : '') + (t.beyond ? ` Changes after 1.116 are not checked (target ${t.version}).` : '') + (done.length ? ` Already at or past ${t.version}, nothing to check: ${done.join(', ')}.` : '') +
      (missing.length ? ` Configs named by --config but not given as a --profile (not checked): ${missing.join(', ')}.` : '') +
      (!exports.length ? ' No key, team, user or customer export given: alias limits, /fal_ai routes, /audit roles and per-user budgets are not checked.' : ''),
  };
}
