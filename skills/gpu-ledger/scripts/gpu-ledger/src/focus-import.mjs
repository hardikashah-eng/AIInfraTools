// Any provider's FOCUS cost-and-usage export → GPU usage records, priced at what the bill says (rateBasis 'bill').
//
// gpu-ledger already reads AWS CUR and Google Cloud's billing export (cloud.mjs). Every other place GPUs are rented
// (Azure, OCI, a neocloud, a FinOps platform's normalized table) can export FOCUS, the FinOps Foundation's open
// billing format, so one reader covers them all and their GPU-hours land in the same ledger as on-prem and
// Kubernetes usage.
//
// Which rows: ChargeCategory "Usage" and ServiceCategory "Compute", whatever the ServiceSubcategory. FOCUS 1.5
// (ratified 2026-12-03) moves bare-metal servers out of "Virtual Machines" into their own "Bare Metal" subcategory,
// so a filter on "Virtual Machines" (fine through FOCUS 1.4) now drops bare-metal GPU servers; GPU-hours are reported
// per subcategory so that gap shows.
//
// Which GPU: the instance type in SkuPriceDetails.InstanceType (a FOCUS-defined property), looked up in the shared
// accelerator registry (inference-sizer/src/accelerators.js, the same one the AWS and GCP readers use). When that
// is missing or unknown, any other string value the registry recognises as an instance type: in SkuPriceDetails, in
// Azure's x_SkuDetails (its precursor of SkuPriceDetails; no key name inside it is assumed), ResourceType, SkuMeter
// or x_SkuMeterName. SkuPriceDetails.GpuCount (FOCUS-defined) gives the count when the registry doesn't know the
// type (a neocloud's own instance names); the type is then --gpu-type (one type, or INSTANCE=TYPE pairs), or unknown
// (counted, and the record carries no gpuType). The provider is the registry's cloud name (aws, gcp, azure) when it
// knows the instance type, else ServiceProviderName lowercased.
//
// How many hours: ConsumedQuantity when ConsumedUnit is an hour unit ("Hours", "Hour", "Hrs", "Hr", optionally
// "1 Hour"): instance-hours, or GPU-hours when the unit says GPU ("GPU-Hours", as gpu-ledger's own FOCUS export
// writes it). Any other unit: one instance over the charge period (counted, so the assumption is visible).
//
// Cost: EffectiveCost (amortized commitments, after discounts) by default, or BilledCost.
// How it was bought: a CommitmentDiscountId, or PricingCategory "Committed" → committed; PricingCategory "Dynamic"
// → spot; otherwise on-demand. Read-only; reads CSV, JSON and JSON lines.
import { createRequire } from 'node:module';
import { parseRows, skuPriceDetails, blank, numOf } from './focus-reconcile.mjs';
import { gpuKey } from './core.mjs';

const REG = createRequire(import.meta.url)('../../inference-sizer/src/accelerators.js');
export const COSTS = { effective: 'EffectiveCost', billed: 'BilledCost' };
// "Hours", "hour", "Hrs", "hr", "1 Hour", "GPU-Hours", "GPU Hours" → { gpu: whether the hours are GPU-hours }
const HOUR = /^(?:1\s+)?(gpu[- ]?)?(?:hours?|hrs?)$/i;
export const hourUnit = u => { if (blank(u)) return null; const m = HOUR.exec(String(u).trim()); return m ? { gpu: !!m[1] } : null; };

// "2026-12-01T00:00:00Z", "2026-12-01 00:00:00 UTC", "2026-12-01T00:00:00" (read as UTC), epoch seconds → epoch s
export function epochOf(v) {
  if (blank(v)) return null;
  if (typeof v === 'number' || /^\d{9,11}(\.\d+)?$/.test(String(v).trim())) return Math.floor(Number(v));
  let s = String(v).trim().replace(/\s+UTC$/i, 'Z');
  if (/^\d{4}-\d\d-\d\d \d/.test(s)) s = s.replace(' ', 'T');
  if (/^\d{4}-\d\d-\d\d$/.test(s)) s += 'T00:00:00Z';
  else if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s += 'Z';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
const obj = v => { if (v && typeof v === 'object' && !Array.isArray(v)) return v; if (typeof v !== 'string' || !v.trim()) return {}; try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
const str = v => (blank(v) ? null : String(v).trim());
// every string in a value, nested objects and arrays included
const strings = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(x => strings(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach(x => strings(x, out)); return out; };
// --gpu-type: "H100" for every row the registry can't type, or "gpu-h100-sxm-8x=H100,gpu-b200-8x=B200" per instance type
export function gpuTypeOption(v) {
  if (v == null || v === '') return { all: null, byInstance: {} };
  const parts = String(v).split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.some(x => x.includes('='))) { if (parts.length !== 1) throw new Error(`--gpu-type takes one GPU type, or INSTANCE=TYPE pairs (got ${v})`); return { all: parts[0], byInstance: {} }; }
  const byInstance = {};
  for (const x of parts) { const i = x.indexOf('='); if (i < 1 || i === x.length - 1) throw new Error(`--gpu-type INSTANCE=TYPE[,INSTANCE=TYPE] (got ${x})`); byInstance[x.slice(0, i).trim().toLowerCase()] = x.slice(i + 1).trim(); }
  return { all: null, byInstance };
}
const known = s => (typeof s === 'string' && s.trim() ? REG.instanceOf(s.trim()) : null);

// the GPU of one row: { instanceType, inst (registry entry) | null, from: where the type came from, gpuCount }
export function gpuOf(r) {
  const spd = skuPriceDetails(r.SkuPriceDetails), d = spd.details || {};
  const declared = str(d.InstanceType), count = numOf(d.GpuCount);
  if (declared && known(declared)) return { instanceType: declared, inst: known(declared), from: 'SkuPriceDetails.InstanceType', gpuCount: count, badDetails: spd.error };
  const places = [['SkuPriceDetails', strings(d)], ['x_SkuDetails', strings(obj(r.x_SkuDetails))], ['ResourceType', [r.ResourceType]], ['SkuMeter', [r.SkuMeter]], ['x_SkuMeterName', [r.x_SkuMeterName]]];
  for (const [from, vals] of places) for (const v of vals) if (known(v)) return { instanceType: v.trim(), inst: known(v), from, gpuCount: count, badDetails: spd.error };
  return { instanceType: declared, inst: null, from: null, gpuCount: count, badDetails: spd.error };
}
const purchaseOf = r => (!blank(r.CommitmentDiscountId) || /^committed$/i.test(str(r.PricingCategory) || '') ? 'committed' : /^dynamic$/i.test(str(r.PricingCategory) || '') ? 'spot' : 'on-demand');
const providerOf = r => str(r.ServiceProviderName) || str(r.ProviderName) || str(r.HostProviderName) || str(r.PublisherName);

// rows (from parseRows, one or more files) → usage records with .summary
export function focusUsage(rows, { cluster = null, cost = 'effective', gpuType = null, file = null } = {}) {
  if (!COSTS[cost]) throw new Error(`--cost billed or effective (got ${cost})`);
  const types = typeof gpuType === 'object' && gpuType ? gpuType : gpuTypeOption(gpuType);
  const out = [], seen = new Map();
  const S = { rows: 0, records: 0, gpuHours: 0, skipped: { notUsage: 0, notCompute: 0, notGpu: 0, noPeriod: 0, noHours: 0 },
    bySubcategory: {}, unknownGpuType: 0, assumedOneInstance: 0, badSkuPriceDetails: 0, negativeCost: 0, noCost: 0, currencies: [], typesFrom: {} };
  const cur = new Set();
  for (const r0 of rows) {
    S.rows++;
    const r = r0 && typeof r0 === 'object' ? r0 : {};
    if (!/^usage$/i.test(str(r.ChargeCategory) || '')) { S.skipped.notUsage++; continue; }
    if (!/^compute$/i.test(str(r.ServiceCategory) || '')) { S.skipped.notCompute++; continue; }
    const g = gpuOf(r);
    if (g.badDetails) S.badSkuPriceDetails++;
    const gpusPer = g.inst ? g.inst.gpus : g.gpuCount > 0 ? g.gpuCount : null;
    const unit = hourUnit(r.ConsumedUnit), qty = numOf(r.ConsumedQuantity);
    if (!gpusPer && !(unit && unit.gpu)) { S.skipped.notGpu++; continue; }
    const start = epochOf(r.ChargePeriodStart), end = epochOf(r.ChargePeriodEnd);
    if (start == null || end == null || !(end > start)) { S.skipped.noPeriod++; continue; }
    const periodH = (end - start) / 3600;
    let gpuHours;
    if (unit && unit.gpu) gpuHours = qty;
    else if (unit) gpuHours = qty == null ? null : qty * gpusPer;
    else { gpuHours = periodH * gpusPer; S.assumedOneInstance++; }
    if (!(gpuHours > 0)) { S.skipped.noHours++; continue; }
    const given = g.instanceType ? types.byInstance[g.instanceType.toLowerCase()] : null;
    const type = g.inst ? gpuKey(g.inst.chip) : given ? gpuKey(given) : types.all ? gpuKey(types.all) : null;
    if (!type) S.unknownGpuType++;
    if (g.from) S.typesFrom[g.from] = (S.typesFrom[g.from] || 0) + 1;
    const sub = str(r.ServiceSubcategory) || '(none)', c = numOf(r[COSTS[cost]]);
    S.bySubcategory[sub] = (S.bySubcategory[sub] || 0) + gpuHours;
    if (c == null) S.noCost++; else if (c < 0) S.negativeCost++;
    const currency = str(r.BillingCurrency); if (currency) cur.add(currency.toUpperCase());
    const tags = Object.fromEntries(Object.entries(obj(r.Tags)).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
    const resource = str(r.ResourceId), provider = providerOf(r);
    let id = `${resource || g.instanceType || str(r.SkuId) || 'focus'}@${start}`;
    const n = (seen.get(id) || 0) + 1; seen.set(id, n); if (n > 1) id += `#${n}`;
    const rec = { id, start, end, gpus: gpuHours / periodH, gpuType: type || undefined, kind: 'instance', cluster: tags.cluster || cluster || undefined,
      provider: g.inst ? g.inst.cloud : provider ? provider.toLowerCase() : undefined, region: str(r.RegionId) || str(r.RegionName) || undefined, node: resource || undefined,
      name: str(r.ResourceName) || tags.Name || tags.name || resource || g.instanceType || undefined, labels: tags, group: resource || g.instanceType || undefined,
      instanceType: g.instanceType || undefined, purchase: purchaseOf(r), account: str(r.SubAccountId) || undefined, serviceSubcategory: sub,
      ...(c != null && c >= 0 ? { rate: c / gpuHours, billed: c } : c != null ? { billed: c } : {}), ...(file ? { file } : {}), source: 'focus' };
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    out.push(rec);
    S.records++; S.gpuHours += gpuHours;
  }
  S.currencies = [...cur].sort();
  S.gpuHours = Math.round(S.gpuHours * 1000) / 1000;
  for (const k of Object.keys(S.bySubcategory)) S.bySubcategory[k] = Math.round(S.bySubcategory[k] * 1000) / 1000;
  out.summary = S;
  return out;
}

// files' texts → records and one summary
export function importFocus(files, opts = {}) {
  if (!COSTS[opts.cost || 'effective']) throw new Error(`--cost billed or effective (got ${opts.cost})`);
  opts = { ...opts, gpuType: gpuTypeOption(opts.gpuType) };
  const all = [], sums = [];
  for (const { name, text } of files) {
    const recs = focusUsage(parseRows(text.replace(/^\uFEFF/, ''), name), { ...opts, file: name });
    all.push(...recs); sums.push(recs.summary);
  }
  // one id per record across files: a second export of the same hour keeps its own id, so nothing is silently merged
  const ids = new Map();
  for (const r of all) { const n = (ids.get(r.id) || 0) + 1; ids.set(r.id, n); if (n > 1) r.id += `~${n}`; }
  const S = { files: files.map(f => f.name), rows: 0, records: 0, gpuHours: 0, skipped: {}, bySubcategory: {}, unknownGpuType: 0, assumedOneInstance: 0, badSkuPriceDetails: 0, negativeCost: 0, noCost: 0, currencies: [], typesFrom: {} };
  for (const s of sums) {
    for (const k of ['rows', 'records', 'gpuHours', 'unknownGpuType', 'assumedOneInstance', 'badSkuPriceDetails', 'negativeCost', 'noCost']) S[k] += s[k];
    for (const [k, v] of Object.entries(s.skipped)) S.skipped[k] = (S.skipped[k] || 0) + v;
    for (const [k, v] of Object.entries(s.bySubcategory)) S.bySubcategory[k] = (S.bySubcategory[k] || 0) + v;
    for (const [k, v] of Object.entries(s.typesFrom)) S.typesFrom[k] = (S.typesFrom[k] || 0) + v;
    S.currencies = [...new Set([...S.currencies, ...s.currencies])].sort();
  }
  S.gpuHours = Math.round(S.gpuHours * 1000) / 1000;
  for (const k of Object.keys(S.bySubcategory)) S.bySubcategory[k] = Math.round(S.bySubcategory[k] * 1000) / 1000;
  all.summary = S;
  return all;
}

export function summaryText(S) {
  const subs = Object.entries(S.bySubcategory).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v.toLocaleString('en-US', { maximumFractionDigits: 1 })} GPU-h`).join(', ');
  const lines = [`focus: ${S.records} GPU usage record(s) from ${S.rows} row(s) in ${S.files.length} file(s); skipped ${JSON.stringify(S.skipped)}`];
  if (subs) lines.push(`  by ServiceSubcategory: ${subs}`);
  if (S.bySubcategory['Bare Metal'] && !S.bySubcategory['Virtual Machines']) lines.push('  every GPU-hour here is Bare Metal (FOCUS 1.5): a query filtered on "Virtual Machines" sees none of it');
  else if (S.bySubcategory['Bare Metal']) lines.push('  Bare Metal GPU-hours (FOCUS 1.5) are not in "Virtual Machines": a query filtered on it misses them');
  if (S.unknownGpuType) lines.push(`  ${S.unknownGpuType} record(s) with a GPU count but no GPU type the registry knows (--gpu-type sets one)`);
  if (S.assumedOneInstance) lines.push(`  ${S.assumedOneInstance} row(s) with no hour unit: read as one instance over the charge period`);
  if (S.badSkuPriceDetails) lines.push(`  ${S.badSkuPriceDetails} row(s) whose SkuPriceDetails is not a JSON object`);
  if (S.negativeCost) lines.push(`  ${S.negativeCost} usage row(s) with a negative cost: kept as billed, not used as a rate`);
  if (S.noCost) lines.push(`  ${S.noCost} row(s) with no cost: priced by the rate card`);
  if (S.currencies.length > 1) lines.push(`  more than one billing currency (${S.currencies.join(', ')}): rates are in each row's own currency`);
  return lines.join('\n');
}
