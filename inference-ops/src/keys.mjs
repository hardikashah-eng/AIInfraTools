// Gateway access governance: who holds a LiteLLM virtual key, what it can call, what caps it, and whether it can send
// a data class to model groups its team is not cleared for. Reads exports of /key/list (return_full_object=true) and
// /team/list; never the keys themselves (LiteLLM stores and lists a hash).
//
// A key's effective models: its own `models` list; when empty or holding `all-team-models`, its team's list; when that
// is empty too (or the key has no team), every model on the gateway. `all-proxy-models` counts as every model.
// (LiteLLM's key auth: "Both an empty key `models` list and `all-team-models` let the team check determine access when
// a team is attached", https://docs.litellm.ai/docs/proxy/key_auth_arch) The data-class check resolves
// those names against the class's model groups (patterns), with the gateway config's aliases when one is given.
import { matches } from './residency.mjs';

const DAY = 86400e3;
const ALL = new Set(['all-proxy-models', '*']);
const TEAM = 'all-team-models';

export const label = k => k.key_alias || k.key_name || (k.token ? `…${String(k.token).slice(-6)}` : '(unnamed key)');
// A time in an export or --now, as epoch ms (null when absent or unreadable). A date-time with no zone
// ("2026-12-06 01:00:00", "2026-12-06T01:00:00.766000") is UTC, as a date alone already is: Date.parse would read it in
// the machine's local time, so an expiry or a last use moved by hours with where the tool ran. LiteLLM keeps these in
// Prisma DateTime columns, which hold UTC (from memory), so an export that drops the zone still means UTC.
const NO_ZONE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
export function parseTime(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim(), m = NO_ZONE.exec(s);
  const t = Date.parse(m ? `${m[1]}T${m[2]}Z` : s);
  return Number.isFinite(t) ? t : null;
}
const time = parseTime;

// the arrays inside an export: an array, { keys | teams | data | items }, or a /key/info { key, info }
export function listOf(v, field) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  for (const k of [field, 'data', 'items']) if (Array.isArray(v[k])) return v[k];
  if (v.info && typeof v.info === 'object') return [Object.assign({ token: v.key }, v.info)];
  throw new Error(`expected a list of ${field}`);
}

export function effectiveModels(key, team) {
  const own = [].concat(key.models || []);
  if (own.length && !own.includes(TEAM)) return own.some(m => ALL.has(m)) ? null : own;
  const t = [].concat((team && team.models) || []);
  if (team && t.length) return t.some(m => ALL.has(m)) ? null : t;
  return null; // every model
}

// groups a set of names can reach: the names themselves and the groups their aliases point to
const viaAliases = (names, cfg) => {
  const alias = (cfg && cfg.router_settings && cfg.router_settings.model_group_alias) || {};
  return names.flatMap(n => [n, typeof alias[n] === 'string' ? alias[n] : alias[n] && alias[n].model].filter(Boolean));
};

export function auditKeys(keys, teams, policy = {}, { cfg = null, now = Date.now() } = {}) {
  const p = policy.keys || {}, classes = policy.classes || {};
  const teamOf = new Map(teams.map(t => [t.team_id, t]));
  const groups = cfg && Array.isArray(cfg.model_list) ? [...new Set(cfg.model_list.map(d => String(d.model_name)).filter(n => !n.includes('*')))] : null;
  const rows = [], findings = [];
  const add = (k, rule, level, message, fix) => findings.push({ rule, level, key: label(k), team: k.team_id || null, message, fix });
  for (const k of keys) {
    const team = teamOf.get(k.team_id) || null;
    const models = effectiveModels(k, team);
    const created = time(k.created_at), expires = time(k.expires), active = time(k.last_active);
    const blocked = k.blocked === true || (team && team.blocked === true);
    const expired = expires != null && expires <= now;
    const row = { key: label(k), team: k.team_id || null, user: k.user_id || null, models: models || 'all', maxBudget: k.max_budget ?? null, teamBudget: team ? team.max_budget ?? null : null,
      spend: k.spend ?? null, expires: k.expires || null, blocked: !!blocked, expired, classes: [] };
    rows.push(row);
    if (blocked || expired) continue; // it cannot call anything: nothing more to say
    if (p.require_owner && !k.team_id && !k.user_id) add(k, 'keys/no-owner', 'warning', `${label(k)} belongs to no team and no user: nobody answers for its spend or its access`, 'Assign it to a team or a user, or delete it.');
    if (models == null) add(k, 'keys/all-models', 'warning', `${label(k)} can call every model on the gateway${k.team_id && !team ? ` (its team ${k.team_id} is not in the team export)` : ''}`, 'Give the key or its team an explicit models list.');
    if (p.require_budget && k.max_budget == null) {
      if (team && team.max_budget != null) add(k, 'keys/team-budget-only', 'note', `${label(k)} has no budget of its own; only team ${team.team_alias || team.team_id}'s budget caps it`, 'Set max_budget on the key if one client can exhaust the team budget.');
      else add(k, 'keys/no-budget', 'warning', `${label(k)} has no max_budget and no team budget: its spend is uncapped`, 'Set max_budget (and budget_duration) on the key or its team.');
    }
    if (p.require_expiry && expires == null) add(k, 'keys/no-expiry', 'warning', `${label(k)} never expires`, 'Set expires (key/update duration) and rotate it.');
    else if (p.max_lifetime_days != null && expires != null && created != null && (expires - created) / DAY > p.max_lifetime_days) add(k, 'keys/long-lived', 'warning', `${label(k)} lives ${Math.round((expires - created) / DAY)} days, past the ${p.max_lifetime_days}-day limit`, 'Shorten its duration and rotate it.');
    if (p.stale_after_days != null) {
      const age = d => Math.round((now - d) / DAY);
      if (active != null && (now - active) / DAY > p.stale_after_days) add(k, 'keys/stale', 'warning', `${label(k)} last used ${age(active)} days ago`, 'Block or delete it if nothing needs it.');
      else if (active == null && created != null && (now - created) / DAY > p.stale_after_days && !(Number(k.spend) > 0)) add(k, 'keys/unused', 'warning', `${label(k)} was created ${age(created)} days ago and has no spend`, 'Block or delete it if nothing needs it.');
    }
    // data classes: can this key reach a class's groups, and is its team cleared for the class?
    for (const [cls, c] of Object.entries(classes)) {
      if (!c.teams) continue;
      const pats = [].concat(c.groups || []);
      const reach = models == null ? (groups ? groups.filter(g => matches(pats, g)) : pats) : viaAliases(models, cfg).filter(m => matches(pats, m));
      if (!reach.length) continue;
      row.classes.push(cls);
      if (!k.team_id || ![].concat(c.teams).includes(k.team_id)) add(k, 'keys/class-access', 'error', `${label(k)}${k.team_id ? ` (team ${k.team_id})` : ' (no team)'} can send ${cls} data to ${reach.join(', ')}; only ${[].concat(c.teams).join(', ')} are cleared for it`, models == null ? 'Restrict the key to the models it needs.' : `Remove ${reach.join(', ')} from its models, or clear its team for ${cls}.`);
    }
  }
  const order = { error: 0, warning: 1, note: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level] || a.key.localeCompare(b.key) || a.rule.localeCompare(b.rule));
  const n = lvl => findings.filter(f => f.level === lvl).length;
  return { kind: 'aiinfra.inference.keys', version: 1, keys: rows.length, active: rows.filter(r => !r.blocked && !r.expired).length, counts: { error: n('error'), warning: n('warning'), note: n('note') }, findings, rows };
}
