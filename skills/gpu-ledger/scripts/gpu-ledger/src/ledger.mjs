// The ledger: usage records + prices + attribution → classified rows, groups, fleet totals and coverage.
import { attribute, classify, rateCard, priceOf, POLICY, gpuKey } from './core.mjs';

export const UNATTRIBUTED = '(unattributed)';
const DAY = 86400;

// An ISO date or date-time as epoch ms (NaN when it doesn't parse). A date-time with no zone ("2026-11-10 00:00",
// "2026-11-10T00:00:00") is UTC, as a date alone already is (ECMAScript reads a date alone as UTC and a zone-less
// date-time in the machine's local zone; from memory of the spec, and seen under TZ=America/Los_Angeles in
// tests/zoneless-utc.test.mjs). The importers already read zone-less times as UTC (adapters.mjs, cloud.mjs,
// focus-import.mjs) and the report prints its window in UTC, so the window has to mean UTC too. Before, the same
// --from/--to or commitment period billed another 8 hours on a machine in Los Angeles than on one in UTC.
const NO_ZONE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
export function isoMs(s) {
  if (typeof s !== 'string') return NaN;
  const t = s.trim(), m = NO_ZONE.exec(t);
  return Date.parse(m ? `${m[1]}T${m[2]}Z` : t);
}

// A commitment's or a capacity entry's from/to as epoch seconds. A config file is JSON, so it writes them as ISO dates
// ("2026-01-01T00:00:00Z", as examples/ledger.example.json does) or as epoch seconds; both are read. An absent one stays
// absent (the whole window). A date that doesn't parse is an error: left as it was, it made the window NaN and the
// entry was dropped without a word.
export function epochS(v, what) {
  if (v == null) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return +v.trim();
  const ms = isoMs(v);
  if (!Number.isFinite(ms)) throw new Error(`${what}: ${JSON.stringify(v)} is not a date (an ISO date such as 2026-01-01T00:00:00Z, or epoch seconds)`);
  return Math.floor(ms / 1000);
}
const withWindow = (x, what) => (x && (x.from != null || x.to != null) ? Object.assign({}, x, { from: epochS(x.from, `${what} from`), to: epochS(x.to, `${what} to`) }) : x);

// opts: { from, to, now, prices, attribution, capacity: [{ cluster?, gpuType, gpus, provider?, from?, to? }], policy }
export function ledger(records, opts = {}) {
  const p0 = opts.prices || {}, policy = Object.assign({}, POLICY, opts.policy || {});
  const prices = Array.isArray(p0.commitments) ? Object.assign({}, p0, { commitments: p0.commitments.map((c, i) => withWindow(c, `prices.commitments[${i}]`)) }) : p0, card = rateCard(prices);
  const capacity = (opts.capacity || []).map((c, i) => withWindow(c, `capacity[${i}]`));
  let from = opts.from, to = opts.to;
  if (from == null) { let m = Infinity; for (const r of records) if (Number.isFinite(r.start)) m = Math.min(m, r.start); from = m; }
  if (to == null) { let m = -Infinity; for (const r of records) m = Math.max(m, r.end ?? opts.now ?? r.start); to = m; }
  const now = opts.now ?? to, rows = [];
  // a group (a job and its retries) that failed at least policy.neverSucceeded times and never succeeded produced
  // nothing: all of it is lost, not only the tails
  const fails = new Map(), okGroups = new Set();
  for (const r of records) { const g = r.group; if (g == null) continue; if (r.status === 'succeeded' || r.status === 'running' || r.status === 'cancelled') okGroups.add(g); else if (policy.lostOn.includes(r.status)) fails.set(g, (fails.get(g) || 0) + 1); }
  for (const r0 of records) {
    const r = attribute(Object.assign({}, r0, { gpuType: gpuKey(r0.gpuType) }), opts.attribution || {});
    if (policy.neverSucceeded && r.group != null && !okGroups.has(r.group) && (fails.get(r.group) || 0) >= policy.neverSucceeded) r._neverSucceeded = true;
    for (const k of ['org', 'team', 'user', 'project']) if (r[k] == null) r[k] = UNATTRIBUTED;
    const c = classify(r, { from, to, now, policy, card, prices });
    if (c) rows.push(c);
  }
  const totals = sum(rows);
  // capacity nobody was allocated, per cluster and GPU type. Only the GPU-seconds inside the entry's own from–to fill
  // it: a capacity file that says 8 GPUs until the 15th and 16 after counted every allocation of the window against
  // each entry, so the second half showed the first half's work and half its GPUs allocated when nobody used them.
  // A row's span in the window starts at max(start, from) and lasts alloc / gpus seconds.
  const inSpan = (x, s, e) => { const a = Math.max(x.r.start, from), b = a + x.alloc / x.r.gpus; return a >= s && b <= e ? x.alloc : x.r.gpus * Math.max(0, Math.min(b, e) - Math.max(a, s)); };
  const unallocated = [];
  for (const cap of capacity) {
    const t = gpuKey(cap.gpuType), s = Math.max(from, cap.from ?? from), e = Math.min(to, cap.to ?? to);
    if (!(e > s)) continue;
    const have = cap.gpus * (e - s), used = rows.filter(x => x.r.gpuType === t && (cap.cluster == null || x.r.cluster === cap.cluster)).reduce((a, x) => a + inSpan(x, s, e), 0);
    const p = priceOf(card, prices, t, cap.provider), free = Math.max(0, have - used);
    unallocated.push({ cluster: cap.cluster || null, gpuType: t, capacity: have, allocated: Math.min(have, used), unallocated: free, share: have ? free / have : 0, overcommitted: used > have * 1.01 ? used / have : null,
      cost: p ? p.rate * free / 3600 : null, powerCost: p && p.parts ? p.parts.power * free / 3600 : null, rate: p ? p.rate : null, rateBasis: p ? p.basis : null });
  }
  const g = totals.alloc || 1;
  const coverage = {
    attributedOrg: rows.filter(x => x.r.org !== UNATTRIBUTED).reduce((a, x) => a + x.alloc, 0) / g,
    attributedUser: rows.filter(x => x.r.user !== UNATTRIBUTED).reduce((a, x) => a + x.alloc, 0) / g,
    utilization: rows.filter(x => x.measured).reduce((a, x) => a + x.alloc, 0) / g,
    priced: rows.filter(x => x.rate != null).reduce((a, x) => a + x.alloc, 0) / g,
    gpuType: rows.filter(x => x.r.gpuType).reduce((a, x) => a + x.alloc, 0) / g,
    // SM activity measured at all, and busy taken from GPU utilization or a duty cycle (any kernel counts as busy)
    sm: rows.filter(x => x.smBusy != null).reduce((a, x) => a + x.alloc, 0) / g,
    busyFromGpuUtil: rows.filter(x => x.measured && x.r.util.smSource === 'gpu_util').reduce((a, x) => a + x.alloc, 0) / g,
  };
  const lostBases = {};
  for (const x of rows) if (x.lost > 0) lostBases[x.lostBasis] = (lostBases[x.lostBasis] || 0) + x.lost;
  return { from, to, now, days: (to - from) / DAY, currency: prices.currency || 'USD', policy, card, prices, rows, totals, unallocated, coverage, lostBases, attribution: opts.attribution || {} };
}

export function sum(rows) {
  const t = { alloc: 0, useful: 0, idle: 0, lost: 0, cost: 0, wasted: 0, idleLong: 0, smW: 0, smBase: 0, tokensOut: 0, records: 0, priced: 0 };
  for (const x of rows) {
    t.alloc += x.alloc; t.useful += x.useful; t.idle += x.idle; t.lost += x.lost; t.records++;
    if (x.cost != null) { t.cost += x.cost; t.wasted += x.wasted; t.priced += x.alloc; }
    if (x.idleLong) t.idleLong += x.idleLong;
    if (x.smBusy != null) { const busy = x.alloc - x.idle; t.smW += x.smBusy * busy; t.smBase += busy; }
    t.tokensOut += x.tokensOut || 0;
  }
  t.efficiency = t.alloc ? t.useful / t.alloc : null;
  t.sm = t.smBase ? t.smW / t.smBase : null;
  return t;
}

// One grouping field's value on a row: model is the serving model, label:NAME a record label, any other the record's
// own field; '–' when absent. groupBy and budgets both read fields through it, so a budget names what a group shows.
export const fieldOf = k => (k === 'model' ? x => (x.r.serving || {}).model || '–' : k.startsWith('label:') ? x => (x.r.labels || {})[k.slice(6)] ?? '–' : x => x.r[k] ?? '–');

// Group rows by any record fields (org, team, user, project, useCase, gpuType, cluster, model, status, …) or a label
// (label:pdRole), and an
// optional period (day | week | month). A period splits each allocation at the boundaries.
export function groupBy(L, keys = ['org'], period = null) {
  const get = keys.map(fieldOf), keyOf = x => get.map(f => f(x));
  const out = new Map();
  const add = (pk, x) => { const kk = keyOf(x), id = JSON.stringify([pk, ...kk]); if (!out.has(id)) out.set(id, { period: pk, key: Object.fromEntries(keys.map((k, i) => [k, kk[i]])), rows: [] }); out.get(id).rows.push(x); };
  if (!period) for (const x of L.rows) add(null, x);
  else {
    const card = L.card;
    for (const [ps, pe] of periods(L.from, L.to, period)) {
      for (const x of L.rows) { const c = classify(x.r, { from: ps, to: pe, until: L.to, now: L.now ?? L.to, policy: L.policy, card, prices: L.prices }); if (c) add(new Date(ps * 1000).toISOString().slice(0, 10), c); }
    }
  }
  return [...out.values()].map(g => Object.assign({ period: g.period, key: g.key }, sum(g.rows)))
    .sort((a, b) => (a.period || '').localeCompare(b.period || '') || (b.cost - a.cost) || (b.alloc - a.alloc));
}

export function periods(from, to, period) {
  const out = []; let d = new Date(from * 1000);
  const start = { day: () => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), week: () => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)), month: () => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) }[period];
  if (!start) throw new Error(`period must be day, week or month: ${period}`);
  let s = start() / 1000;
  while (s < to) {
    const sd = new Date(s * 1000);
    const e = (period === 'day' ? Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth(), sd.getUTCDate() + 1) : period === 'week' ? Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth(), sd.getUTCDate() + 7) : Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth() + 1, 1)) / 1000;
    out.push([Math.max(s, from), Math.min(e, to)]); s = e; d = new Date(s * 1000);
  }
  return out;
}

// Shared costs (records marked shared, unallocated capacity) spread over the rest in proportion to direct cost.
// A group's direct cost is its cost minus its own shared records' cost: `g.key` holds only the grouping fields, never
// `shared`, so filtering on it kept every shared record's cost in its group and spread it a second time on top.
// `period` is the one the groups were made with (groupBy's third argument), so each group finds its own shared part.
export function loaded(L, groups, period = null) {
  const shared = L.rows.filter(x => x.r.shared).reduce((a, x) => a + (x.cost || 0), 0) + L.unallocated.reduce((a, u) => a + (u.cost || 0), 0);
  const id = g => JSON.stringify([g.period, g.key]), own = new Map();
  if (groups.length && L.rows.some(x => x.r.shared)) for (const g of groupBy({ ...L, rows: L.rows.filter(x => x.r.shared) }, Object.keys(groups[0].key), period)) own.set(id(g), g.cost);
  const dir = groups.map(g => g.cost - (own.get(id(g)) || 0)), direct = dir.reduce((a, c) => a + c, 0) || 1;
  return groups.map((g, i) => Object.assign({}, g, { loadedCost: dir[i] + shared * dir[i] / direct }));
}

// Budgets: { "org:research": 50000, "team:vision": 8000 } per month → spend in the window, run rate, forecast.
export function budgets(L, b = {}) {
  const out = [], monthS = 30 * DAY;
  for (const [k, budget] of Object.entries(b)) {
    const { field, value } = budgetKey(k), get = fieldOf(field);
    const spend = L.rows.filter(x => String(get(x)) === value).reduce((a, x) => a + (x.cost || 0), 0);
    const perMonth = spend * monthS / Math.max(1, L.to - L.from);
    out.push({ key: k, budget, spend, perMonth, share: perMonth / budget, over: perMonth > budget });
  }
  return out.sort((a, b) => b.share - a.share);
}

// A budget key is FIELD:VALUE, or label:NAME:VALUE; the value is everything after that colon, so it may hold colons
// itself. Split on every colon, "label:app:chat" read as field "label", value "app", and "model:x" read r.model where
// groupBy reads the serving model: both budgeted nothing and reported $0 spent. A key that names no field and value
// is an error, not a budget that matches nothing.
function budgetKey(k) {
  const lab = k.startsWith('label:'), j = k.indexOf(':', lab ? 6 : 0);
  if (j < 1 || (lab && j === 6) || j === k.length - 1)
    throw new Error(`budget "${k}": write FIELD:VALUE or label:NAME:VALUE (org:research, model:llama33-70b, label:app:chat)`);
  return { field: k.slice(0, j), value: k.slice(j + 1) };
}
