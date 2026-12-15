// What each model's tokens cost, per provider, from FOCUS 1.5 exports.
//
// FOCUS 1.5 (ratified December 2026) adds AI model billing: SkuPriceDetails carries ModelDeveloper, ModelFamily,
// ModelId, ModelVersion, TokenDirection (input or output) and TokenCacheAction (read from cache, written to cache, not
// cached), and a token counts once in ConsumedQuantity even when the provider reports its cached part on a row of its
// own. With those properties, every provider's FOCUS export says what one model's input, output and cached tokens
// cost there. This reads the cloud bills' exports and the AI gateway's (LiteLLM), and gives per model and provider:
// tokens and cost by direction and cache action, the effective price per million tokens of each, the cache-read share
// of input and what cache reads saved; for a model served by more than one provider, the spread and the cheapest; the
// top spenders by provider, principal or allocated service; and what the files leave unattributed.
//
// The file reading is focus-reconcile's (CSV, JSON, JSON lines; ServiceProviderName, else the deprecated ProviderName;
// LiteLLM's provider names mapped onto the bill's). Read-only: nothing calls an API. RequesterDetails, which may hold
// personal data, is never read.
import { parseRows, dayOf, billProvider, gatewayProvider, skuPriceDetails, blank, numOf, round, usd } from './focus-reconcile.mjs';

export { parseRows };
export const COSTS = { billed: 'BilledCost', effective: 'EffectiveCost' };
export const BY = { provider: 'provider', principal: 'PrincipalId', service: 'AllocatedServiceName' };
export const BUCKETS = ['input', 'cacheRead', 'cacheWrite', 'output'];
const ALL = [...BUCKETS, 'unknown'];

// ---- the values read --------------------------------------------------------------------------------------------
const norm = v => String(v).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
const DIRECTION = { input: 'input', inputs: 'input', in: 'input', prompt: 'input', 'input tokens': 'input', 'prompt tokens': 'input',
  output: 'output', outputs: 'output', out: 'output', completion: 'output', 'output tokens': 'output', 'completion tokens': 'output' };
const CACHE = { read: 'read', reads: 'read', 'cache read': 'read', 'read from cache': 'read', 'cached read': 'read', cached: 'read', 'cache hit': 'read', hit: 'read',
  write: 'write', writes: 'write', 'cache write': 'write', 'written to cache': 'write', 'write to cache': 'write', written: 'write', 'cache creation': 'write', creation: 'write',
  none: 'none', 'not cached': 'none', 'no cache': 'none', uncached: 'none', 'cache miss': 'none', miss: 'none' };
// TokenDirection → input | output | null (absent) | undefined (not recognized)
export const tokenDirection = v => (blank(v) ? null : DIRECTION[norm(v)]);
// TokenCacheAction → read | write | none | null (absent) | undefined (not recognized)
export const tokenCacheAction = v => (blank(v) ? null : CACHE[norm(v)]);
// "Tokens", "Token", "1K Tokens", "1000 Tokens", "1M Tokens", "1,000,000 Tokens" → tokens per unit; anything else null
export function tokenUnit(u) {
  if (blank(u)) return null;
  const m = /^(?:(\d[\d,]*(?:\.\d+)?)\s*)?([km])?\s*tokens?$/i.exec(String(u).trim());
  if (!m) return null;
  const n = m[1] ? Number(m[1].replace(/,/g, '')) : 1, k = m[2] ? (m[2].toLowerCase() === 'k' ? 1e3 : 1e6) : 1;
  return n > 0 ? n * k : null;
}
// SkuPriceDetails properties, matched case-insensitively ("ModelId", "modelId", "MODELID")
function props(d) {
  const out = {}; if (!d) return out;
  const want = ['ModelDeveloper', 'ModelFamily', 'ModelId', 'ModelVersion', 'TokenDirection', 'TokenCacheAction'];
  for (const [k, v] of Object.entries(d)) { const w = want.find(x => x.toLowerCase() === k.toLowerCase()); if (w && !blank(v) && typeof v !== 'object') out[w] = String(v).trim(); }
  return out;
}
// the bill services that are model inference (for rows without the 1.5 properties)
const MODEL_SERVICE = /Bedrock|SageMaker|Vertex AI|Gemini|Generative Language|OpenAI|Foundry|Cognitive Services|AI Services|Anthropic|Mistral|Model/i;

// ---- one file ---------------------------------------------------------------------------------------------------
// rows of one file → classified rows. side: bill or gateway. cost: billed or effective. map: gateway provider → bill.
export function normalize(rows, { file = '', side = 'bill', cost = 'billed', map = {} } = {}) {
  if (!COSTS[cost]) throw new Error(`cost: billed or effective (got ${cost})`);
  const col = COSTS[cost], out = [], f = { file, side, rows: 0, skipped: 0, noCost: 0, deprecatedProvider: 0, noCategory: 0, badDetails: 0 };
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') { f.skipped++; continue; }
    f.rows++;
    const c = numOf(r[col]), day = dayOf(r.ChargePeriodStart);
    if (c == null || day == null) { f.skipped++; if (day != null && c == null) f.noCost++; continue; }
    let name = blank(r.ServiceProviderName) ? null : String(r.ServiceProviderName).trim();
    if (!name && !blank(r.ProviderName)) { name = String(r.ProviderName).trim(); f.deprecatedProvider++; }
    const provider = (side === 'gateway' ? gatewayProvider(name, map) : billProvider(name)) || '(no provider)';
    const category = blank(r.ChargeCategory) ? null : String(r.ChargeCategory).trim();
    if (!category) f.noCategory++;
    const sd = skuPriceDetails(r.SkuPriceDetails); if (sd.error) f.badDetails++;
    const p = props(sd.details);
    const cu = tokenUnit(r.ConsumedUnit), pu = tokenUnit(r.PricingUnit), cq = numOf(r.ConsumedQuantity), pq = numOf(r.PricingQuantity);
    // tokens: ConsumedQuantity in ConsumedUnit; with no ConsumedUnit, PricingQuantity in a token PricingUnit
    let tokens = null, unit = blank(r.ConsumedUnit) ? null : String(r.ConsumedUnit).trim();
    const tokenish = !!(cu || (!unit && pu));
    if (cu && cq != null) tokens = cq * cu;
    else if (!unit && pu && pq != null) { tokens = pq * pu; unit = String(r.PricingUnit).trim(); }
    out.push({ file, side, provider, providerName: name, day, cost: c, currency: blank(r.BillingCurrency) ? null : String(r.BillingCurrency).trim().toUpperCase(),
      usage: !category || /^usage$/i.test(category), category: category || 'Usage', service: blank(r.ServiceName) ? '' : String(r.ServiceName),
      principal: blank(r.PrincipalId) ? null : String(r.PrincipalId), allocatedService: blank(r.AllocatedServiceName) ? null : String(r.AllocatedServiceName),
      props: p, model: p.ModelId || null, tokens, unit, tokenish, sku: blank(r.SkuId) ? null : String(r.SkuId) });
  }
  return Object.assign(f, { parsed: out });
}

// ---- the analysis -----------------------------------------------------------------------------------------------
const zero = () => Object.fromEntries(ALL.map(k => [k, 0]));
const key = (...a) => a.map(x => String(x ?? '').toLowerCase()).join('\u0000');
const perM = (cost, tokens) => (tokens > 0 ? round((cost / tokens) * 1e6, 6) : null);

// a token row's bucket, or why it has none
function bucketOf(dir, cache) {
  if (dir === undefined || cache === undefined) return 'unknown';
  if (cache === 'read' || cache === 'write') return dir === 'output' ? 'unknown' : cache === 'read' ? 'cacheRead' : 'cacheWrite';
  return dir === 'input' ? 'input' : dir === 'output' ? 'output' : 'unknown';
}

// files: outputs of normalize(). by: provider | principal | service. top: how many groups. from / to: UTC days
// (ChargePeriodStart from ≤ day < to).
export function analyze(files, { by = 'provider', top = 10, from, to, cost = 'billed' } = {}) {
  if (!BY[by]) throw new Error(`by: provider, principal or service (got ${by})`);
  const day = (v, k) => { if (v == null) return null; const d = dayOf(v); if (!d) throw new Error(`${k}: a UTC day, e.g. 2026-12-01 (got ${v})`); return d; };
  from = day(from, 'from'); to = day(to, 'to');
  const inWindow = r => (from == null || r.day >= from) && (to == null || r.day < to);
  const rows = files.flatMap(f => f.parsed.filter(inWindow));
  const F = { nonUsage: new Map(), unattributed: { rows: 0, cost: 0, partial: 0, byFile: new Map() }, badUnit: { rows: 0, cost: 0, units: new Map() },
    unrecognized: { rows: 0, cost: 0, tokens: 0, direction: new Map(), cacheAction: new Map() }, gatewayDup: { rows: 0, cost: 0, tokens: 0 }, other: 0 };
  const add = (m, k, v = 1) => m.set(k, (m.get(k) || 0) + v);

  // the bill's model rows, per provider-day-model: a gateway row on the same key is the same spend priced again
  const billKeys = new Set(), billUnattributed = new Map();
  for (const r of rows) if (r.side === 'bill' && r.usage) {
    if (r.model) billKeys.add(key(r.provider, r.day, r.model));
    else if (looksLikeModel(r)) add(billUnattributed, key(r.provider, r.day), r.cost);
  }
  const counted = [];
  let gatewayOverUnattributed = 0;
  for (const r of rows) {
    if (!r.usage) { const n = F.nonUsage.get(r.category) || { rows: 0, cost: 0 }; n.rows++; n.cost += r.cost; F.nonUsage.set(r.category, n); continue; }
    if (!r.model) {
      if (looksLikeModel(r)) {
        F.unattributed.rows++; F.unattributed.cost += r.cost; add(F.unattributed.byFile, r.file, r.cost);
        if (Object.keys(r.props).length) F.unattributed.partial++;
      } else F.other += r.cost;
      continue;
    }
    if (r.side === 'gateway' && billKeys.has(key(r.provider, r.day, r.model))) { F.gatewayDup.rows++; F.gatewayDup.cost += r.cost; F.gatewayDup.tokens += r.tokens || 0; continue; }
    if (r.side === 'gateway' && billUnattributed.has(key(r.provider, r.day))) gatewayOverUnattributed += r.cost;
    const dirRaw = r.props.TokenDirection, cacheRaw = r.props.TokenCacheAction;
    const dir = tokenDirection(dirRaw), cache = tokenCacheAction(cacheRaw), tokenRow = dirRaw != null || cacheRaw != null || r.tokenish;
    let bucket = null;
    if (tokenRow && !r.tokenish) { F.badUnit.rows++; F.badUnit.cost += r.cost; add(F.badUnit.units, r.unit || '(none)'); }
    else if (tokenRow) {
      bucket = bucketOf(dir, cache);
      if (bucket === 'unknown') {
        F.unrecognized.rows++; F.unrecognized.cost += r.cost; F.unrecognized.tokens += r.tokens || 0;
        if (dir === undefined) add(F.unrecognized.direction, dirRaw);
        else if (dir === null && cache !== 'read' && cache !== 'write') add(F.unrecognized.direction, '(missing)');
        if (cache === undefined) add(F.unrecognized.cacheAction, cacheRaw);
        else if (dir === 'output' && (cache === 'read' || cache === 'write')) add(F.unrecognized.cacheAction, `${cacheRaw} on an output row`);
      }
    }
    counted.push(Object.assign(r, { bucket, dir, cache, combined: dir === 'input' && cache === null }));
  }

  // per model × provider
  const M = new Map();
  for (const r of counted) {
    const k = key(r.model, r.provider);
    if (!M.has(k)) M.set(k, { modelId: r.model, provider: r.provider, developers: new Set(), families: new Set(), versions: new Set(), providerNames: new Set(), files: new Set(), currencies: new Set(), rows: 0, tokens: zero(), cost: Object.assign(zero(), { other: 0 }) });
    const m = M.get(k);
    m.rows++; m.files.add(r.file); if (r.currency) m.currencies.add(r.currency); if (r.providerName) m.providerNames.add(r.providerName);
    if (r.props.ModelDeveloper) m.developers.add(r.props.ModelDeveloper); if (r.props.ModelFamily) m.families.add(r.props.ModelFamily); if (r.props.ModelVersion) m.versions.add(r.props.ModelVersion);
    if (r.bucket) { m.tokens[r.bucket] += r.tokens || 0; m.cost[r.bucket] += r.cost; } else m.cost.other += r.cost;
  }
  const models = [...M.values()].map(m => modelOut(m)).sort((a, b) => b.cost.total - a.cost.total || a.modelId.localeCompare(b.modelId) || a.provider.localeCompare(b.provider));

  // the count-once rule: a provider-day-model with a combined input row (no TokenCacheAction) and split cache rows
  const G = new Map();
  for (const r of counted) if (r.bucket) {
    const k = key(r.provider, r.day, r.model);
    if (!G.has(k)) G.set(k, { provider: r.provider, day: r.day, modelId: r.model, combined: 0, cached: 0, cachedCost: 0 });
    const g = G.get(k); if (r.combined) g.combined++; if (r.bucket === 'cacheRead' || r.bucket === 'cacheWrite') { g.cached += r.tokens || 0; g.cachedCost += r.cost; }
  }
  const doubles = [...G.values()].filter(g => g.combined && g.cached > 0).map(g => ({ provider: g.provider, day: g.day, modelId: g.modelId, cachedTokens: round(g.cached, 3), cachedCost: round(g.cachedCost) }));

  const comparisons = compare(models);
  const groups = groupsOf(counted, by, top);
  const tokens = zero(), costs = Object.assign(zero(), { other: 0 });
  for (const m of models) { for (const k of ALL) tokens[k] += m.tokens[k]; for (const k of [...ALL, 'other']) costs[k] += m.cost[k]; }
  const currencies = [...new Set(rows.map(r => r.currency).filter(Boolean))].sort();
  const fileOut = files.map(f => {
    const ps = f.parsed.filter(inWindow);
    return { file: f.file, side: f.side, rows: f.rows, skipped: f.skipped, outsideWindow: f.parsed.length - ps.length, withModel: ps.filter(r => r.model).length,
      cost: round(ps.reduce((a, r) => a + r.cost, 0)), deprecatedProvider: f.deprecatedProvider, noCategory: f.noCategory, badDetails: f.badDetails, noCost: f.noCost };
  });
  const R = { cost, costColumn: COSTS[cost], by, from, to, currencies, files: fileOut, models, comparisons, groups,
    totals: { modelSpend: round(costs.input + costs.cacheRead + costs.cacheWrite + costs.output + costs.unknown + costs.other), tokens: roundAll(tokens, 3), cost: roundAll(costs),
      unattributed: round(F.unattributed.cost), nonUsage: round([...F.nonUsage.values()].reduce((a, n) => a + n.cost, 0)), otherSpend: round(F.other), gatewayDuplicate: round(F.gatewayDup.cost) } };
  R.findings = findingsOf(R, F, { files, doubles, gatewayOverUnattributed, cost });
  R.doubleCount = doubles;
  return R;
}
function looksLikeModel(r) { return r.side === 'gateway' || r.tokenish || r.props.TokenDirection != null || r.props.TokenCacheAction != null || MODEL_SERVICE.test(r.service); }
const roundAll = (o, d = 6) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v, d)]));
const one = s => (s.size ? [...s].sort()[0] : null);

function modelOut(m) {
  const curs = [...m.currencies].sort(), t = m.tokens, c = m.cost, inputAll = t.input + t.cacheRead + t.cacheWrite;
  const out = { modelId: m.modelId, modelFamily: one(m.families), modelDeveloper: one(m.developers), modelVersions: [...m.versions].sort(), provider: m.provider,
    providerNames: [...m.providerNames].sort(), files: [...m.files].sort(), currency: curs.length === 1 ? curs[0] : null, rows: m.rows,
    tokens: roundAll(t, 3), cost: Object.assign(roundAll(c), { total: round(ALL.reduce((a, k) => a + c[k], 0) + c.other) }) };
  if (curs.length > 1) { out.error = `more than one currency (${curs.join(', ')}); no rates computed, nothing converted`; out.perMillion = null; out.cacheReadShare = null; out.cacheSavings = { amount: null, reason: 'more than one currency' }; return out; }
  out.perMillion = Object.fromEntries(BUCKETS.map(k => [k, perM(c[k], t[k])]));
  out.cacheReadShare = inputAll > 0 ? round(t.cacheRead / inputAll, 4) : null;
  const pu = out.perMillion.input, pr = out.perMillion.cacheRead;
  if (pu != null && pr != null) out.cacheSavings = { amount: round(t.cacheRead * (pu - pr) / 1e6), tokens: round(t.cacheRead, 3), uncachedPerMillion: pu, cacheReadPerMillion: pr };
  else out.cacheSavings = { amount: null, reason: t.cacheRead > 0 ? `no uncached input tokens from ${m.provider} for this model, so no uncached rate to compare with` : 'no cache reads' };
  return out;
}

// the same ModelId at more than one provider, in one currency: the spread and the cheapest, per direction
function compare(models) {
  const by = new Map();
  for (const m of models) { if (m.error) continue; const k = m.modelId.toLowerCase(); if (!by.has(k)) by.set(k, []); by.get(k).push(m); }
  const out = [];
  for (const ms of by.values()) {
    if (ms.length < 2) continue;
    const curs = [...new Set(ms.map(m => m.currency).filter(Boolean))];
    const base = { modelId: ms[0].modelId, modelFamily: ms.map(m => m.modelFamily).find(Boolean) || null, modelDeveloper: ms.map(m => m.modelDeveloper).find(Boolean) || null, providers: ms.map(m => m.provider).sort() };
    if (curs.length > 1) { out.push(Object.assign(base, { currency: null, error: `the providers bill in different currencies (${curs.sort().join(', ')}); not compared, nothing converted` })); continue; }
    const c = Object.assign(base, { currency: curs[0] || null });
    let switchSavings = 0, any = false;
    for (const b of BUCKETS) {
      const rates = ms.filter(m => m.perMillion[b] != null).map(m => ({ provider: m.provider, perMillion: m.perMillion[b], tokens: m.tokens[b] })).sort((x, y) => x.perMillion - y.perMillion || x.provider.localeCompare(y.provider));
      if (rates.length < 2) { c[b] = rates.length ? { rates, cheapest: null, reason: 'one provider has this rate' } : null; continue; }
      const lo = rates[0], hi = rates[rates.length - 1], save = rates.slice(1).reduce((a, r) => a + r.tokens * (r.perMillion - lo.perMillion) / 1e6, 0);
      c[b] = { rates, cheapest: lo.provider, low: lo.perMillion, high: hi.perMillion, ratio: lo.perMillion > 0 ? round(hi.perMillion / lo.perMillion, 3) : null, atCheapest: round(save) };
      switchSavings += save; any = true;
    }
    c.atCheapest = any ? round(switchSavings) : null;
    out.push(c);
  }
  return out.sort((a, b) => (b.atCheapest || 0) - (a.atCheapest || 0) || a.modelId.localeCompare(b.modelId));
}

function groupsOf(rows, by, top) {
  const pick = r => (by === 'principal' ? r.principal : by === 'service' ? r.allocatedService : r.provider), none = by === 'principal' ? '(no PrincipalId)' : by === 'service' ? '(no AllocatedServiceName)' : '(no provider)';
  const G = new Map();
  for (const r of rows) {
    const g0 = pick(r) || none;
    if (!G.has(g0)) G.set(g0, { group: g0, rows: 0, cost: 0, tokens: zero(), currencies: new Set(), models: new Map() });
    const g = G.get(g0); g.rows++; g.cost += r.cost; if (r.bucket) g.tokens[r.bucket] += r.tokens || 0; if (r.currency) g.currencies.add(r.currency);
    const mk = key(r.model, r.provider); if (!g.models.has(mk)) g.models.set(mk, { model: r.model, provider: r.provider, cost: 0 }); g.models.get(mk).cost += r.cost;
  }
  const all = [...G.values()].sort((a, b) => b.cost - a.cost || a.group.localeCompare(b.group));
  return { by, column: BY[by], count: all.length, top: all.slice(0, top).map(g => ({ group: g.group, rows: g.rows, cost: round(g.cost), currencies: [...g.currencies].sort(), tokens: roundAll(g.tokens, 3),
    models: [...g.models.values()].sort((a, b) => b.cost - a.cost).slice(0, 3).map(x => ({ model: x.model, provider: x.provider, cost: round(x.cost) })) })) };
}

// ---- findings ---------------------------------------------------------------------------------------------------
const SEV = { error: 0, warning: 1, note: 2 };
const list = m => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join(', ');
function findingsOf(R, F, { files, doubles, gatewayOverUnattributed, cost }) {
  const out = [], cur = R.currencies.length === 1 ? R.currencies[0] : undefined, $ = v => usd(v, cur);
  for (const m of R.models) if (m.error) out.push({ kind: 'currency-mismatch', severity: 'error', rows: m.rows, amount: m.cost.total, message: `${m.modelId} on ${m.provider}: ${m.error}.`, action: 'Read that model and provider in a run of its own, or convert the rows to one currency first.' });
  if (F.unattributed.rows) out.push({ kind: 'no-ai-properties', severity: 'warning', rows: F.unattributed.rows, amount: round(F.unattributed.cost),
    message: `${$(F.unattributed.cost)} of model spend in ${F.unattributed.rows} row(s) has no FOCUS 1.5 ModelId in SkuPriceDetails${F.unattributed.partial ? ` (${F.unattributed.partial} with other AI properties but no ModelId)` : ''}: unattributed token spend (${list(new Map([...F.unattributed.byFile].map(([k, v]) => [k, $(v)])))}).`,
    action: 'Export with FOCUS 1.5 (the provider\'s FOCUS 1.5 export, LiteLLM v1.112.0 or later); until the provider fills the AI model properties, this spend has no model or direction.' });
  if (F.badUnit.rows) out.push({ kind: 'non-token-unit', severity: 'warning', rows: F.badUnit.rows, amount: round(F.badUnit.cost),
    message: `${F.badUnit.rows} row(s) with a TokenDirection or TokenCacheAction are metered in ${list(F.badUnit.units)}, not tokens (${$(F.badUnit.cost)}): counted in the model's spend, left out of its tokens and rates.`,
    action: 'Check the export\'s ConsumedUnit: token rows are read in Tokens, "1K Tokens", "1M Tokens" or "<n> Tokens".' });
  if (F.unrecognized.rows) {
    const parts = []; if (F.unrecognized.direction.size) parts.push(`TokenDirection ${list(F.unrecognized.direction)}`); if (F.unrecognized.cacheAction.size) parts.push(`TokenCacheAction ${list(F.unrecognized.cacheAction)}`);
    out.push({ kind: 'unrecognized-token-values', severity: 'warning', rows: F.unrecognized.rows, amount: round(F.unrecognized.cost), tokens: round(F.unrecognized.tokens, 3),
      message: `${F.unrecognized.rows} token row(s) (${$(F.unrecognized.cost)}) have values that are not read: ${parts.join('; ')}. Their tokens are counted as unknown, outside every rate.`,
      action: 'TokenDirection is read as Input or Output, TokenCacheAction as Read, Write or Not Cached (docs/FOCUS-TOKENS.md lists the spellings); ask the provider which one a new value means.' });
  }
  if (doubles.length) {
    const t = doubles.reduce((a, d) => a + d.cachedTokens, 0), c = doubles.reduce((a, d) => a + d.cachedCost, 0);
    out.push({ kind: 'possible-double-count', severity: 'warning', rows: doubles.length, amount: round(c), tokens: round(t, 3),
      message: `${doubles.length} provider-day-model(s) have both an input row with no TokenCacheAction and separate cache rows (${fmtTokens(t)} cached tokens, ${$(c)}): if the input row includes the cached tokens, they are counted twice (${doubles.slice(0, 3).map(d => `${d.modelId} on ${d.provider} ${d.day}`).join(', ')}).`,
      action: 'FOCUS 1.5 counts a cached token once: when cache reads and writes have rows of their own, the input row should carry TokenCacheAction "Not Cached" and exclude them. Check with the provider before trusting that model\'s uncached rate.' });
  }
  if (F.gatewayDup.rows) out.push({ kind: 'gateway-duplicate', severity: 'note', rows: F.gatewayDup.rows, amount: round(F.gatewayDup.cost), tokens: round(F.gatewayDup.tokens, 3),
    message: `${F.gatewayDup.rows} gateway row(s) (${$(F.gatewayDup.cost)}) price provider-day-models that a bill already has: left out, the bill counts.`,
    action: 'Nothing to do; gpu-ledger focus-reconcile compares the gateway\'s prices with the bill\'s.' });
  if (gatewayOverUnattributed > 0) out.push({ kind: 'gateway-over-unattributed-bill', severity: 'note', rows: null, amount: round(gatewayOverUnattributed),
    message: `${$(gatewayOverUnattributed)} of gateway rows fall on provider-days where a bill has model spend without AI properties: the per-model view comes from the gateway, and the two are the same spend seen twice.`,
    action: 'Do not add them; gpu-ledger focus-reconcile allocates the bill to the gateway\'s callers and models.' });
  const nu = [...F.nonUsage.entries()].sort((a, b) => Math.abs(b[1].cost) - Math.abs(a[1].cost));
  if (nu.length) out.push({ kind: 'non-usage', severity: 'note', rows: nu.reduce((a, [, n]) => a + n.rows, 0), amount: R.totals.nonUsage,
    message: `${nu.map(([k, n]) => `${k} ${$(n.cost)} (${n.rows})`).join(', ')}: not token usage, left out of every rate.`, action: 'Nothing to do; listed so the totals add up.' });
  const dep = files.reduce((a, f) => a + f.deprecatedProvider, 0);
  if (dep) out.push({ kind: 'deprecated-provider-column', severity: 'note', rows: dep, amount: null,
    message: `${dep} row(s) in ${files.filter(f => f.deprecatedProvider).map(f => f.file).join(', ')} name the provider only in ProviderName, deprecated in FOCUS 1.3: read as ServiceProviderName.`, action: 'Group on COALESCE(ServiceProviderName, ProviderName) in other reports that read these files.' });
  const noCat = files.reduce((a, f) => a + f.noCategory, 0);
  if (noCat) out.push({ kind: 'no-charge-category', severity: 'note', rows: noCat, amount: null,
    message: `${noCat} row(s) in ${files.filter(f => f.noCategory).map(f => f.file).join(', ')} have no ChargeCategory: read as Usage.`, action: 'FOCUS requires ChargeCategory; a gateway export may leave it out.' });
  const bad = files.reduce((a, f) => a + f.badDetails, 0);
  if (bad) out.push({ kind: 'bad-sku-price-details', severity: 'warning', rows: bad, amount: null, message: `${bad} row(s) have SkuPriceDetails that is not a JSON object: read as having no AI properties.`, action: 'Check the export\'s quoting of SkuPriceDetails.' });
  const sk = files.reduce((a, f) => a + f.skipped, 0), nc = files.reduce((a, f) => a + f.noCost, 0);
  if (sk) out.push({ kind: 'skipped', severity: 'note', rows: sk, amount: null, message: `${sk} row(s) without a ${COSTS[cost]} or a ChargePeriodStart were skipped${nc ? ` (${nc} with no ${COSTS[cost]})` : ''}.`, action: cost === 'effective' && nc ? 'This export does not fill EffectiveCost on every row: use --cost billed.' : 'Check the export.' });
  if (!R.models.length) out.push({ kind: 'nothing-to-report', severity: 'note', rows: 0, amount: 0, message: 'No usage row carries a FOCUS 1.5 ModelId.', action: 'Export with FOCUS 1.5, or check the window (--from/--to).' });
  return out.sort((a, b) => SEV[a.severity] - SEV[b.severity] || Math.abs(b.amount || 0) - Math.abs(a.amount || 0));
}

// ---- text and markdown ------------------------------------------------------------------------------------------
export function fmtTokens(n) {
  const a = Math.abs(n);
  return a >= 1e9 ? `${+(n / 1e9).toFixed(2)}B` : a >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : a >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(Math.round(n));
}
export function fmtRate(v, cur) {
  if (v == null) return '–';
  const s = Math.abs(v) >= 0.1 ? v.toFixed(2) : String(+v.toPrecision(2));
  return `${!cur || cur === 'USD' ? '$' : cur + ' '}${s}`;
}
const NAMES = { input: 'input', cacheRead: 'cache read', cacheWrite: 'cache write', output: 'output' };
const who = m => [m.modelDeveloper, m.modelFamily].filter(Boolean).join(', ');

export function tokensText(R, { md = false } = {}) {
  const L = [], h = s => (md ? `## ${s}` : s), win = R.from || R.to ? `, ChargePeriodStart ${R.from || '…'} to ${R.to || '…'} (exclusive)` : '';
  L.push(md ? `# FOCUS token costs` : 'FOCUS token costs', '', `Cost column: ${R.costColumn}${R.cost === 'billed' ? ' (--cost effective for EffectiveCost)' : ''}${win}.`, '');
  for (const f of R.files) L.push(`${md ? '- ' : '  '}${md ? f.side : f.side.padEnd(7)} ${f.file}: ${f.rows} row(s), ${f.withModel} with a ModelId, ${usd(f.cost, R.currencies.length === 1 ? R.currencies[0] : undefined)}${f.skipped ? `; ${f.skipped} skipped` : ''}${f.outsideWindow ? `; ${f.outsideWindow} outside the window` : ''}`);
  L.push('');
  if (R.models.length) {
    L.push(h('Per model and provider'), '');
    if (md) {
      L.push('| Model | Provider | Input | Cache read | Cache write | Output | Cost | $/M input | $/M cache read | $/M cache write | $/M output | Cache-read share | Cache saved |', '|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|');
      for (const m of R.models) L.push(`| ${m.modelId}${who(m) ? ` (${who(m)})` : ''} | ${m.provider} | ${BUCKETS.map(b => fmtTokens(m.tokens[b])).join(' | ')} | ${usd(m.cost.total, m.currency)} | ${m.perMillion ? BUCKETS.map(b => fmtRate(m.perMillion[b], m.currency)).join(' | ') : '– | – | – | –'} | ${m.cacheReadShare == null ? '–' : Math.round(m.cacheReadShare * 100) + '%'} | ${m.cacheSavings.amount == null ? '–' : usd(m.cacheSavings.amount, m.currency)} |`);
    } else for (const m of R.models) {
      const t = m.tokens;
      L.push(`  ${m.modelId}${who(m) ? ` (${who(m)})` : ''} on ${m.provider}: ${usd(m.cost.total, m.currency)}; ${fmtTokens(t.input + t.cacheRead + t.cacheWrite)} input${t.cacheRead + t.cacheWrite ? ` (${[t.cacheRead ? `${fmtTokens(t.cacheRead)} cache read` : '', t.cacheWrite ? `${fmtTokens(t.cacheWrite)} cache write` : ''].filter(Boolean).join(', ')})` : ''}, ${fmtTokens(t.output)} output${t.unknown ? `, ${fmtTokens(t.unknown)} unknown` : ''}`);
      if (m.error) { L.push(`      ${m.error}`); continue; }
      L.push(`      $/M tokens: ${BUCKETS.map(b => `${NAMES[b]} ${fmtRate(m.perMillion[b], m.currency)}`).join(' · ')}${t.cacheRead > 0 ? `; cache reads ${Math.round(m.cacheReadShare * 100)}% of input` : ''}`);
      if (m.cacheSavings.amount != null) L.push(`      cache reads saved ${usd(m.cacheSavings.amount, m.currency)} against ${m.provider}'s uncached input rate`);
      else if (t.cacheRead > 0) L.push(`      cache savings not computed: ${m.cacheSavings.reason}`);
      if (m.cost.other) L.push(`      ${usd(m.cost.other, m.currency)} not metered in tokens (in the cost, not in the rates)`);
    }
    L.push('');
  }
  L.push(h('Same model, different provider'), '');
  if (!R.comparisons.length) L.push(`${md ? '' : '  '}No ModelId is served by more than one provider: nothing to compare.`);
  for (const c of R.comparisons) {
    if (c.error) { L.push(`${md ? '- ' : '  '}${c.modelId} (${c.providers.join(', ')}): ${c.error}`); continue; }
    const say = b => { const x = c[b]; if (!x || !x.cheapest) return null; return `${NAMES[b]} ${x.rates.map(r => `${fmtRate(r.perMillion, c.currency)}/M on ${r.provider}`).join(' vs ')}${x.ratio ? ` (${x.ratio}x)` : ''}`; };
    const parts = ['output', 'input', 'cacheRead', 'cacheWrite'].map(say).filter(Boolean);
    const cheap = ['output', 'input'].filter(b => c[b] && c[b].cheapest).map(b => `${c[b].cheapest} for ${NAMES[b]}`);
    L.push(`${md ? '- **' : '  '}${c.modelId}${md ? '**' : ''}${c.modelFamily ? ` (${[c.modelDeveloper, c.modelFamily].filter(Boolean).join(', ')})` : ''}: ${parts.join('; ') || 'no rate observed at two providers'}`);
    if (cheap.length) L.push(`${md ? '  ' : '      '}cheapest: ${cheap.join(', ')}${c.atCheapest ? `; the same tokens at the cheapest observed rates would have cost ${usd(c.atCheapest, c.currency)} less` : ''}`);
  }
  L.push('');
  if (R.groups.top.length) {
    L.push(h(`Top spenders by ${R.by}${R.by !== 'provider' ? ` (${R.groups.column})` : ''}`), '');
    for (const g of R.groups.top) L.push(`${md ? '- ' : '  '}${g.group}: ${usd(g.cost, g.currencies.length === 1 ? g.currencies[0] : undefined)}, ${fmtTokens(BUCKETS.reduce((a, b) => a + g.tokens[b], 0))} tokens; ${g.models.map(x => `${x.model}${R.by === 'provider' ? '' : ` on ${x.provider}`} ${usd(x.cost, g.currencies[0])}`).join(', ')}`);
    if (R.groups.count > R.groups.top.length) L.push(`${md ? '' : '  '}… and ${R.groups.count - R.groups.top.length} more (--top)`);
    L.push('');
  }
  const t = R.totals, cur = R.currencies.length === 1 ? R.currencies[0] : undefined;
  L.push(`${md ? '' : '  '}model spend ${usd(t.modelSpend, cur)} attributed to a model; ${usd(t.unattributed, cur)} unattributed (no ModelId); ${usd(t.nonUsage, cur)} not usage; ${usd(t.otherSpend, cur)} other services${t.gatewayDuplicate ? `; ${usd(t.gatewayDuplicate, cur)} of gateway rows left out (the bill has them)` : ''}`);
  if (R.currencies.length > 1) L.push(`${md ? '' : '  '}the totals add ${R.currencies.join(' and ')} together: read them per model`);
  L.push('');
  if (R.findings.length) { L.push(h('Findings, worst first')); if (md) L.push(''); for (const f of R.findings) L.push(`${md ? '- ' : '  '}[${f.severity}] ${f.message}`, `${md ? '  ' : '      '}→ ${f.action}`); } else L.push('No data-quality findings.');
  return L.join('\n');
}
