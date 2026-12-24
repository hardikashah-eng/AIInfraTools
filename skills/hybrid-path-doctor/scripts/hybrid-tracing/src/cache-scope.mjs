// LiteLLM's exact response cache, partitioned by caller: what the change costs, replayed on recorded gateway logs.
//
// LiteLLM v1.114.0 keeps exact-match response cache entries per caller: before, two keys that sent the same request
// shared one cached response; now each virtual key reads and writes its own entries, so the release notes say to expect
// fewer cache hits and more provider calls. `exact_cache_scope: team` under `cache_params` shares entries among the keys
// of one team; a request with no team falls back to per-key entries. Semantic caches do not change. The caching docs say
// the partitioning was backported to v1.108.32, v1.112.8 and v1.113.6, so a patch upgrade inside a minor brings it too.
//
// Whether that matters is a property of the traffic, and the gateway's logs already hold it: every exact-cache hit that
// a different key's request had written becomes a provider call. This replays recorded requests (LiteLLM's
// StandardLoggingPayload as a logging callback writes it, spend-log rows, or plain rows) in time order under the shared,
// per-team and per-key scopes and says, per model group and per caller, which hits survive, how many provider calls and
// what spend the lost ones add, and whether `exact_cache_scope: team` keeps them. Reads files; never calls a gateway.

export const KIND = 'aiinfra.hybrid.cache-scope';
export const DEFAULTS = { maxLostPct: 5, top: 10 };
export const SCOPES = ['key', 'team'];
export const BACKPORTS = ['1.108.32', '1.112.8', '1.113.6'];
export const SOURCES = {
  release: 'https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0',
  controls: 'https://docs.litellm.ai/docs/proxy/caching_controls',
  caching: 'https://docs.litellm.ai/docs/proxy/caching',
  payload: 'https://docs.litellm.ai/docs/proxy/logging_spec',
};
// cache_params.type: the exact-match caches key on a hash of the whole request; the *-semantic ones embed the prompt
export const EXACT_TYPES = ['redis', 's3', 'gcs', 'local'];
export const SEMANTIC = /-semantic$/;

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => (typeof x === 'string' && x.trim() !== '' ? x.trim() : typeof x === 'number' && Number.isFinite(x) ? String(x) : null);
const pick = (...vals) => { for (const v of vals) if (v !== undefined && v !== null && v !== '') return v; return undefined; };
const round = (v, d = 4) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// a time: epoch milliseconds, epoch seconds (below 1e11, as StandardLoggingPayload's float startTime), or an ISO date
// (spend logs write UTC without a zone); null when absent or unreadable
export function timeMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return timeMs(Number(t));
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z');
  return Number.isFinite(ms) ? ms : null;
}

// cache_hit: a boolean (StandardLoggingPayload), or "True"/"False" text (spend logs, CSV); null when absent
export function hitValue(v, where) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === 0) return v === 1;
  if (typeof v === 'string' && /^(true|yes|1|hit)$/i.test(v.trim())) return true;
  if (typeof v === 'string' && /^(false|no|0|miss|none)$/i.test(v.trim())) return false;
  throw new Error(`${where}: cache_hit should be true or false, got ${JSON.stringify(v)}`);
}

// a cost in dollars: null when absent, an error when present but not a number ≥ 0
const money = (v, where, field) => {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new Error(`${where}: ${field} should be a cost ≥ 0, got ${JSON.stringify(v)}`);
  return n;
};

// ---- rows ----------------------------------------------------------------------------------------------------------
// rows → requests {row, t, caller, team, cacheKey, hit, cost, saved, group}. StandardLoggingPayload (id, startTime,
// cache_hit, cache_key or hidden_params.cache_key, response_cost, saved_cache_cost, model_group,
// metadata.user_api_key_hash, metadata.user_api_key_team_id), spend-log rows (request_id, startTime, api_key, team_id,
// cache_hit, cache_key, spend, model_group), or plain rows (t, key, team, cacheKey, cacheHit, cost, group)
export function requestsFromRows(rows) {
  if (record(rows)) rows = rows.data ?? rows.logs ?? rows.requests ?? rows.rows;
  if (!Array.isArray(rows)) throw new Error('expected a list of requests (LiteLLM logging payloads, spend logs, or rows)');
  return rows.map((r, i) => {
    const at = `row ${i + 1}`;
    if (!record(r)) throw new Error(`${at}: expected an object`);
    const md = record(r.metadata) ? r.metadata : {}, hidden = record(r.hidden_params) ? r.hidden_params : {};
    return {
      row: i + 1,
      id: text(pick(r.id, r.request_id, r.requestId)),
      t: timeMs(pick(r.startTime, r.start, r.t, r.timestamp, r.startMs)),
      caller: text(pick(r.api_key, r.key, r.caller, r.user_api_key_hash, md.user_api_key_hash, md.user_api_key)),
      team: text(pick(r.team_id, r.team, r.user_api_key_team_id, md.user_api_key_team_id)),
      cacheKey: text(pick(r.cache_key, r.cacheKey, hidden.cache_key)),
      hit: hitValue(pick(r.cache_hit, r.cacheHit, r.hit), at),
      cost: money(pick(r.response_cost, r.spend, r.cost), at, 'cost'),
      saved: money(pick(r.saved_cache_cost, r.savedCost), at, 'saved_cache_cost'),
      group: text(pick(r.model_group, r.modelGroup, r.group, r.model)) ?? '(none)',
    };
  });
}

// ---- config --------------------------------------------------------------------------------------------------------
// the LiteLLM proxy config → { cache, type, kind: exact|semantic, scope, mode }
export function readCacheConfig(cfg) {
  if (!record(cfg)) throw new Error('the config should be a LiteLLM proxy config (YAML or JSON map)');
  const ls = record(cfg.litellm_settings) ? cfg.litellm_settings : {};
  const cp = record(ls.cache_params) ? ls.cache_params : {};
  const type = text(cp.type);
  const scope = cp.exact_cache_scope === undefined || cp.exact_cache_scope === null ? null : text(cp.exact_cache_scope);
  if (scope !== null && !SCOPES.includes(scope)) throw new Error(`cache_params.exact_cache_scope: expected key or team, got ${JSON.stringify(cp.exact_cache_scope)}`);
  const models = Array.isArray(cfg.model_list) ? cfg.model_list.filter(m => record(m) && record(m.litellm_params) && m.litellm_params.cache !== undefined && m.litellm_params.cache !== false).map(m => text(m.model_name)).filter(Boolean) : [];
  return {
    cache: ls.cache === true || ls.cache === 'True' || ls.cache === 'true', type, kind: type && SEMANTIC.test(type) ? 'semantic' : 'exact', scope,
    mode: text(cp.mode), perModel: models,
  };
}

// ---- the replay ------------------------------------------------------------------------------------------------------
// the partition a request reads and writes under a scope: key → its caller; team → its team, else its caller (the docs:
// a request with no team falls back to per-key); null when it has no identity, which shares no partition with anyone
const partition = (q, scope) => (scope === 'key' ? (q.caller === null ? null : `key:${q.caller}`) : q.team !== null ? `team:${q.team}` : q.caller === null ? null : `key:${q.caller}`);

// requests in time order → per request, whether its recorded hit survives under the scope
export function replay(requests, scope) {
  if (!SCOPES.includes(scope)) throw new Error(`scope: expected key or team, got ${scope}`);
  const written = new Set(), lost = [];
  let kept = 0;
  for (const q of requests) {
    const p = partition(q, scope), id = p === null ? null : `${p}\u0000${q.cacheKey}`;
    if (q.hit) {
      if (id !== null && written.has(id)) { kept++; continue; }
      lost.push(q);
    }
    if (id !== null) written.add(id); // a miss writes the entry; a lost hit is now a provider call, which writes it too
  }
  return { kept, lost };
}

const ordered = list => list.slice().sort((a, b) => a.t - b.t || a.row - b.row);

// what a lost hit costs: the saving LiteLLM logged for it, else what the request that wrote the entry cost
function priceOf(q, writers) {
  if (q.saved !== null && q.saved > 0) return { cost: q.saved, from: 'saved_cache_cost' };
  const w = writers.get(q.cacheKey);
  if (w && w.cost !== null && w.cost > 0) return { cost: w.cost, from: 'writer' };
  return { cost: null, from: null };
}

function tally(lost, writers) {
  let cost = 0, unpriced = 0, fromSaved = 0;
  for (const q of lost) { const p = priceOf(q, writers); if (p.cost === null) unpriced++; else { cost += p.cost; if (p.from === 'saved_cache_cost') fromSaved++; } }
  return { lost: lost.length, extraCalls: lost.length, extraCost: round(cost), unpriced, pricedFromSaved: fromSaved };
}

export function replayScopes({ requests, config = null }, opts = {}) {
  const o = { ...DEFAULTS };
  for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== null) o[k] = v;
  if (!Number.isFinite(o.maxLostPct) || o.maxLostPct < 0 || o.maxLostPct > 100) throw new Error(`--max-lost must be a percentage from 0 to 100 (got ${o.maxLostPct})`);
  if (!Number.isInteger(o.top) || o.top < 1) throw new Error(`--top must be a whole number of 1 or more (got ${o.top})`);
  if (o.scope !== undefined && !SCOPES.includes(o.scope)) throw new Error(`--scope takes key or team (got ${o.scope})`);

  const noTime = requests.filter(q => q.t === null).length;
  const timed = ordered(requests.filter(q => q.t !== null));
  const hitsNoKey = timed.filter(q => q.hit && q.cacheKey === null).length;
  const used = timed.filter(q => q.cacheKey !== null);
  const hits = used.filter(q => q.hit);
  const writers = new Map();
  for (const q of used) if (!q.hit && !writers.has(q.cacheKey)) writers.set(q.cacheKey, q);
  const times = timed.map(q => q.t);

  const evaluated = o.scope ?? config?.scope ?? 'key';
  const scopes = SCOPES.map(scope => {
    const r = replay(used, scope);
    return { scope, hits: hits.length, kept: r.kept, ...tally(r.lost, writers), lostPctOfHits: pct(r.lost.length, hits.length), lostPctOfRequests: pct(r.lost.length, used.length), _lost: r.lost };
  });
  const S = Object.fromEntries(scopes.map(s => [s.scope, s]));

  // per model group and per caller
  const groupNames = [...new Set(used.map(q => q.group))];
  const groups = groupNames.map(g => {
    const mine = used.filter(q => q.group === g);
    const side = s => { const l = S[s]._lost.filter(q => q.group === g); return { lost: l.length, extraCost: tally(l, writers).extraCost }; };
    return { group: g, requests: mine.length, hits: mine.filter(q => q.hit).length, key: side('key'), team: side('team') };
  }).sort((a, b) => b.key.lost - a.key.lost || b.hits - a.hits || a.group.localeCompare(b.group));
  const callerOf = q => q.caller ?? '(no identity)';
  const callerNames = [...new Set(used.map(callerOf))];
  const callers = callerNames.map(c => {
    const mine = used.filter(q => callerOf(q) === c);
    const lk = S.key._lost.filter(q => callerOf(q) === c), lt = S.team._lost.filter(q => callerOf(q) === c);
    return { caller: c, team: mine.find(q => q.team !== null)?.team ?? null, requests: mine.length, hits: mine.filter(q => q.hit).length,
      lostKey: lk.length, lostTeam: lt.length, extraCostKey: tally(lk, writers).extraCost };
  }).filter(c => c.hits > 0).sort((a, b) => b.lostKey - a.lostKey || b.hits - a.hits || a.caller.localeCompare(b.caller));

  // findings
  const findings = [];
  const add = (id, severity, message, advice, extra = {}) => findings.push({ id, severity, message, advice, ...extra });
  const applies = !(config && config.kind === 'semantic');
  const E = S[evaluated];
  if (!applies) add('semantic-cache', 'info', `The config's cache is ${config.type}: a semantic cache. The release notes say semantic caches do not change, so exact_cache_scope does not apply to it.`, 'Nothing to do for this cache; the replay below assumes the recorded hits were exact matches.');
  if (config && !config.cache && !config.perModel.length) add('cache-off', 'info', 'The config does not turn the response cache on (litellm_settings.cache), and no model sets litellm_params.cache.', 'If the recorded hits come from another proxy config, replay with that one.');
  if (!hits.length) add('no-hits', 'info', `No recorded cache hit with a cache key among ${used.length} requests: the partitioning changes nothing for this traffic.`, 'Nothing to do.');
  else if (applies && E.lost) {
    const sev = E.lostPctOfRequests > o.maxLostPct ? 'error' : 'warning';
    add('lost-hits', sev, `${E.lost} of ${E.hits} cache hits (${E.lostPctOfHits}%) were served from an entry ${evaluated === 'key' ? 'another key' : 'another team or key'} wrote. Under exact_cache_scope: ${evaluated}${config?.scope ? ' (configured)' : evaluated === 'key' ? ' (the default from v1.114.0, and v' + BACKPORTS.join(', v') + ')' : ''} they become provider calls: +${E.extraCalls} calls (${E.lostPctOfRequests}% of the requests replayed)${E.extraCost ? `, about $${E.extraCost} over the recorded window` : ''}${E.unpriced ? ` (${E.unpriced} not priced)` : ''}.`,
      evaluated === 'key' && S.team.lost < S.key.lost ? 'Set exact_cache_scope: team under litellm_settings.cache_params if keys of one team may read each other\'s cached responses, or budget for the extra calls before upgrading.' : 'Budget for the extra calls and provider rate limits before upgrading, or pin a release without the partitioning.',
      { scope: evaluated });
  }
  if (applies && evaluated === 'key' && S.key.lost && S.team.lost < S.key.lost) add('team-keeps', 'info', `exact_cache_scope: team keeps ${S.key.lost - S.team.lost} of the ${S.key.lost} hits per-key scope loses (${S.team.lost} still lost${S.team.extraCost ? `, about $${S.team.extraCost}` : ''}).`, 'Team scope lets every key of a team read the team\'s cached responses; choose it only where that sharing is acceptable.');
  const noTeam = S.team._lost.filter(q => q.team === null && q.caller !== null);
  if (applies && noTeam.length) add('no-team', 'warning', `${noTeam.length} lost hit(s) come from keys with no team (${[...new Set(noTeam.map(q => q.caller))].length} key(s)): a request with no team falls back to per-key entries, so team scope cannot keep them.`, 'Put the keys that share prompts in one team, or accept the extra calls.');
  const noId = hits.filter(q => q.caller === null).length;
  if (noId) add('no-identity', 'warning', `${noId} hit(s) have no caller identity (no api_key or user_api_key_hash). The docs say callers with no key or user identity do not share a global partition, so they are counted as lost under both scopes.`, 'Log the hashed key (it is in StandardLoggingPayload metadata) or check how unauthenticated callers reach the cache.');
  if (hitsNoKey) add('no-cache-key', 'warning', `${hitsNoKey} cache hit(s) have no cache_key and were not replayed.`, 'Replay logs that keep cache_key (StandardLoggingPayload has it; so does hidden_params.cache_key).');
  if (noTime) add('no-time', 'warning', `${noTime} row(s) have no readable start time and were not replayed.`, 'Give startTime (epoch seconds, milliseconds or an ISO date).');
  if (applies && E && E.unpriced && E.lost) add('unpriced', 'info', `${E.unpriced} of the ${E.lost} lost hits have neither a saved_cache_cost nor a priced request that wrote their entry in the logs: their cost is not in the total.`, 'Replay a longer window, so the request that wrote each entry is in it.');
  if (config?.mode === 'default_off') add('opt-in-cache', 'info', 'cache_params.mode is default_off: only requests that ask for the cache use it, so the recorded hits are all opt-in.', 'Nothing to do; the replay covers what was recorded.');

  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const rec = !hits.length || !applies || !S.key.lost ? { scope: 'key', reason: 'per-key scope loses no recorded hit' }
    : S.team.lost < S.key.lost ? { scope: 'team', reason: `team scope keeps ${S.key.lost - S.team.lost} of ${S.key.lost} hits per-key scope loses, if keys of a team may share cached responses` }
    : { scope: 'key', reason: 'team scope keeps none of the hits per-key scope loses' };
  return {
    kind: KIND, version: 1,
    input: { rows: requests.length, replayed: used.length, noTime, noCacheKey: timed.length - used.length, hits: hits.length, hitsNoKey,
      callers: new Set(used.map(callerOf)).size, teams: new Set(used.map(q => q.team).filter(Boolean)).size,
      from: times.length ? new Date(Math.min(...times)).toISOString() : null, to: times.length ? new Date(Math.max(...times)).toISOString() : null },
    config: config ? { cache: config.cache, type: config.type, kind: config.kind, scope: config.scope, mode: config.mode, perModel: config.perModel } : null,
    settings: { evaluated, maxLostPct: o.maxLostPct, applies },
    scopes: scopes.map(({ _lost, ...s }) => s),
    recommendation: rec,
    groups, callers: callers.slice(0, o.top), callersWithHits: callers.length,
    findings, counts,
    sources: SOURCES,
    scope: 'A replay of recorded exact-cache hits under LiteLLM\'s per-key and per-team partitioning, not the cache itself: TTLs, evictions and per-request namespace or no-store controls are as recorded.',
  };
}
