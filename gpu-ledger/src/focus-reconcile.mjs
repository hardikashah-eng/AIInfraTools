// FOCUS reconciliation: the cloud bill against the AI gateway's own FOCUS export.
//
// Why: a FinOps team that loads both into one table counts managed-model spend (Bedrock, Vertex AI, Azure OpenAI and
// Foundry) twice: once as the provider bills it, once as the gateway (LiteLLM) priced each request. The gateway rows
// carry who called (PrincipalId, CredentialId) and which model; the bill carries what was actually charged. This
// compares them per provider and day, says how much a plain union double counts, how much of the bill never went
// through the gateway, where the gateway's price card is above the bill, and writes one deduplicated allocation: the
// bill stays the cash truth, the gateway only says whom to charge it to.
//
// Columns are read across FOCUS versions: ServiceProviderName and HostProviderName (FOCUS 1.3) or, before them,
// ProviderName and PublisherName (deprecated in 1.3). LiteLLM's export (experimental, "follows the FOCUS 1.5 release
// candidate") stopped writing ProviderName and PublisherName in v1.112.0 and puts its provider name ("bedrock",
// "vertex_ai", "azure", …) in both new columns, so a query grouped on ProviderName silently drops every gateway row.
// Reads CSV, JSON and JSON lines. Read-only: nothing calls an API.
import { parseCsv } from './adapters.mjs';

// The bill providers the gateway's managed-model providers land on, and the bill services that are those models.
const CLOUDS = {
  'AWS': { aliases: ['aws', 'amazon web services', 'amazon', 'amazon web services, inc.'], services: /Bedrock|SageMaker/i },
  'Google Cloud': { aliases: ['google cloud', 'google', 'gcp', 'google cloud platform'], services: /Vertex AI|Gemini|Generative Language/i },
  'Microsoft': { aliases: ['microsoft', 'azure', 'microsoft azure', 'microsoft corporation'], services: /OpenAI|Foundry|Cognitive Services|AI Services/i },
};
// LiteLLM provider names → bill provider. Anything else (openai, anthropic, …) is compared only with a bill from it.
const GATEWAY = [[/^(bedrock|bedrock_converse|sagemaker|sagemaker_chat|aws)/i, 'AWS'], [/^(vertex_ai|vertex|gemini|google|palm)/i, 'Google Cloud'], [/^(azure|azure_ai|azure_openai|azure_text)/i, 'Microsoft']];
const AI_CATEGORY = /^AI and Machine Learning$/i;

// "AWS", "Amazon Web Services" → AWS; an unknown name is itself (case kept for display, compared lowercased)
export function billProvider(name) {
  if (name == null || String(name).trim() === '') return null;
  const s = String(name).trim(), l = s.toLowerCase();
  for (const [k, c] of Object.entries(CLOUDS)) if (l === k.toLowerCase() || c.aliases.includes(l)) return k;
  return s;
}
export function gatewayProvider(name, map = {}) {
  if (name == null || String(name).trim() === '') return null;
  const s = String(name).trim(), over = Object.entries(map).find(([k]) => k.toLowerCase() === s.toLowerCase());
  if (over) return billProvider(over[1]);
  const g = GATEWAY.find(([re]) => re.test(s));
  return g ? g[1] : billProvider(s);
}

// one file's text → rows: a JSON array, an object with rows/items/data, JSON lines, or CSV
export function parseRows(text, name = '') {
  const t = String(text || '').trim();
  if (!t) return [];
  if (!/\.csv$/i.test(name) && (t[0] === '[' || t[0] === '{')) {
    try { const j = JSON.parse(t); return Array.isArray(j) ? j : j.rows || j.items || j.data || [j]; } catch (e) {
      if (t[0] === '[') throw new Error(`${name || 'input'}: ${e.message}`);
      return t.split(/\r?\n/).filter(l => l.trim()).map((l, i) => { try { return JSON.parse(l); } catch (err) { throw new Error(`${name || 'input'} line ${i + 1}: ${err.message}`); } });
    }
  }
  return parseCsv(t);
}

export const blank = v => v == null || (typeof v === 'string' && v.trim() === '');
export const numOf = v => { if (blank(v)) return null; const x = Number(v); return Number.isFinite(x) ? x : null; };
// "2026-12-01T00:00:00Z", "2026-12-01 00:00:00 UTC", "2026-12-01", epoch seconds → "2026-12-01"
export function dayOf(v) {
  if (blank(v)) return null;
  if (typeof v === 'number' || /^\d{9,11}(\.\d+)?$/.test(String(v))) return new Date(Number(v) * 1000).toISOString().slice(0, 10);
  let s = String(v).trim().replace(/\s+UTC$/i, 'Z');
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return s;
  if (/^\d{4}-\d\d-\d\d \d/.test(s)) s = s.replace(' ', 'T');
  if (/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) s += 'Z';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}
// SkuPriceDetails, a JSON string or an object → { details: object | null, error: true when it is not valid JSON }
export function skuPriceDetails(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return { details: v, error: false };
  if (typeof v !== 'string' || !v.trim()) return { details: null, error: false };
  try { const d = JSON.parse(v); return d && typeof d === 'object' && !Array.isArray(d) ? { details: d, error: false } : { details: null, error: true }; } catch { return { details: null, error: true }; }
}
function modelOf(r) {
  const d = skuPriceDetails(r.SkuPriceDetails).details;
  if (d && !blank(d.ModelId)) return String(d.ModelId);
  const sku = blank(r.SkuId) ? '' : String(r.SkuId);
  return sku.includes('/') ? sku.slice(sku.indexOf('/') + 1) : sku || null;
}

const PROVIDER_COLS = ['ServiceProviderName', 'ProviderName', 'HostProviderName', 'PublisherName'];

// rows of one file → normalized rows, and what the file has
export function normalize(rows, { file = '', side = 'bill' } = {}) {
  const cols = new Set(), out = [];
  for (const r of rows) for (const k of Object.keys(r || {})) cols.add(k);
  // a column counts as present when at least one row fills it: a CSV header with an always-empty column is the same
  // drift for a query as no column at all
  const filled = k => rows.some(r => r && !blank(r[k]));
  let skipped = 0;
  for (const r of rows) {
    const cost = numOf(r.BilledCost), day = dayOf(r.ChargePeriodStart);
    if (cost == null || day == null) { skipped++; continue; }
    const provider = blank(r.ServiceProviderName) ? (blank(r.ProviderName) ? null : String(r.ProviderName)) : String(r.ServiceProviderName);
    const host = blank(r.HostProviderName) ? (blank(r.PublisherName) ? null : String(r.PublisherName)) : String(r.HostProviderName);
    out.push({ side, file, raw: r, provider, host, cost, effective: numOf(r.EffectiveCost), day,
      currency: blank(r.BillingCurrency) ? null : String(r.BillingCurrency).toUpperCase(), service: blank(r.ServiceName) ? '' : String(r.ServiceName),
      category: blank(r.ServiceCategory) ? '' : String(r.ServiceCategory), sku: blank(r.SkuId) ? null : String(r.SkuId),
      principal: blank(r.PrincipalId) ? null : String(r.PrincipalId), credential: blank(r.CredentialId) ? null : String(r.CredentialId), model: modelOf(r) });
  }
  return { file, side, rows: out, skipped, columns: Object.fromEntries(PROVIDER_COLS.map(k => [k, cols.has(k) && filled(k)])),
    currencies: [...new Set(out.map(x => x.currency).filter(Boolean))].sort(), billed: round(out.reduce((a, x) => a + x.cost, 0)) };
}

export const round = (v, d = 6) => Math.round(v * 10 ** d) / 10 ** d;
const periodOf = (day, period) => (period === 'month' ? day.slice(0, 7) : day);
const isAiBill = (row, prov) => { const c = CLOUDS[prov]; return c ? c.services.test(row.service) : true; };

// The reconciliation. bills / gateways: outputs of normalize(). tolerance: how far above the bill the gateway may
// price a bucket before it is a finding (relative). period: day or month (month when the two sides cut days in
// different time zones).
export function reconcile(bills, gateways, { map = {}, tolerance = 0.05, period = 'day' } = {}) {
  if (!['day', 'month'].includes(period)) throw new Error(`period: day or month (got ${period})`);
  if (!(tolerance >= 0)) throw new Error(`tolerance: a share, e.g. 0.05 (got ${tolerance})`);
  const prov = new Map(); // bill provider → state
  const P = name => { const k = name.toLowerCase(); if (!prov.has(k)) prov.set(k, { provider: name, billFiles: new Set(), bill: new Map(), gw: new Map(), billCur: new Set(), gwCur: new Set(), otherServices: 0, otherAI: 0, otherAIServices: new Set(), gatewayProviders: new Set() }); return prov.get(k); };
  const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  for (const f of bills) for (const r of f.rows) {
    const name = billProvider(r.provider) || '(no provider)', p = P(name);
    p.billFiles.add(f.file);
    if (r.currency) p.billCur.add(r.currency);
    if (isAiBill(r, name)) { add(p.bill, periodOf(r.day, period), r.cost); r.ai = true; r.billProvider = p.provider; }
    else if (AI_CATEGORY.test(r.category)) { p.otherAI += r.cost; p.otherAIServices.add(r.service || '(unnamed)'); }
    else p.otherServices += r.cost;
  }
  const unmatched = new Map();
  for (const f of gateways) for (const r of f.rows) {
    const name = gatewayProvider(r.provider, map);
    r.billProvider = name;
    const p0 = name && prov.get(name.toLowerCase());
    if (!p0) {
      const k = r.provider || '(no provider)';
      if (!unmatched.has(k)) unmatched.set(k, { gatewayProvider: k, billProvider: name, cost: 0, rows: 0, currencies: new Set() });
      const u = unmatched.get(k); u.cost += r.cost; u.rows++; if (r.currency) u.currencies.add(r.currency);
      r.unmatched = true; continue;
    }
    const p = p0;
    r.billProvider = p.provider;
    p.gatewayProviders.add(r.provider);
    if (r.currency) p.gwCur.add(r.currency);
    add(p.gw, periodOf(r.day, period), r.cost);
  }

  const providers = [], buckets = [];
  for (const p of [...prov.values()].sort((a, b) => a.provider.localeCompare(b.provider))) {
    const curs = [...new Set([...p.billCur, ...p.gwCur])].sort();
    const out = { provider: p.provider, gatewayProviders: [...p.gatewayProviders].sort(), currency: curs.length === 1 ? curs[0] : null,
      bill: { ai: round([...p.bill.values()].reduce((a, v) => a + v, 0)), otherAIServices: round(p.otherAI), otherAIServiceNames: [...p.otherAIServices].sort(), otherServices: round(p.otherServices) },
      gateway: round([...p.gw.values()].reduce((a, v) => a + v, 0)) };
    if (curs.length > 1) {
      out.error = `currency mismatch: bill ${[...p.billCur].sort().join('/') || 'none'}, gateway ${[...p.gwCur].sort().join('/') || 'none'}; no conversion is done`;
      providers.push(out); continue;
    }
    const keys = [...new Set([...p.bill.keys(), ...p.gw.keys()])].sort();
    const cmp = { buckets: 0, bill: 0, gateway: 0, overlap: 0, unattributed: 0, excess: 0, excessOverTolerance: 0, overBuckets: 0 };
    const nc = { billOnly: [], gatewayOnly: [], bill: 0, gateway: 0 };
    for (const k of keys) {
      const b = p.bill.get(k), g = p.gw.get(k);
      if (b == null || g == null) {
        if (b != null) { nc.billOnly.push(k); nc.bill += b; } else { nc.gatewayOnly.push(k); nc.gateway += g; }
        continue;
      }
      const overlap = Math.min(b, g), unattributed = Math.max(0, b - g), excess = Math.max(0, g - b), over = excess > tolerance * b + 1e-9;
      buckets.push({ provider: p.provider, period: k, bill: round(b), gateway: round(g), overlap: round(overlap), unattributed: round(unattributed), excess: round(excess),
        gatewayShare: b > 0 ? round(g / b, 4) : null, withinTolerance: !over });
      cmp.buckets++; cmp.bill += b; cmp.gateway += g; cmp.overlap += overlap; cmp.unattributed += unattributed; cmp.excess += excess; if (over) { cmp.excessOverTolerance += excess; cmp.overBuckets++; }
    }
    for (const k of Object.keys(cmp)) cmp[k] = round(cmp[k]);
    out.compared = cmp;
    out.gatewayShare = cmp.bill > 0 ? round(cmp.gateway / cmp.bill, 4) : null;
    out.notCompared = { billOnly: nc.billOnly, gatewayOnly: nc.gatewayOnly, bill: round(nc.bill), gateway: round(nc.gateway) };
    providers.push(out);
  }

  const files = [...bills, ...gateways].map(f => ({ file: f.file, side: f.side, rows: f.rows.length, skipped: f.skipped, columns: f.columns, currencies: f.currencies, billed: f.billed }));
  const um = [...unmatched.values()].map(u => ({ gatewayProvider: u.gatewayProvider, billProvider: u.billProvider, cost: round(u.cost), rows: u.rows, currencies: [...u.currencies].sort() })).sort((a, b) => b.cost - a.cost);
  const findings = findingsOf({ providers, files, unmatched: um, bills, gateways, tolerance, period });
  const ok = providers.filter(p => !p.error);
  const billAI = round(ok.reduce((a, p) => a + p.bill.ai, 0)), gw = round(gateways.reduce((a, f) => a + f.rows.reduce((s, r) => s + r.cost, 0), 0));
  const doubleCounted = round(ok.reduce((a, p) => a + p.compared.overlap, 0));
  // the bill is the cash; the gateway adds only what no bill covers: periods the bill has not reached and providers
  // without a bill. Its pricing above the bill on compared periods is not spend.
  const gatewayOnly = round(ok.reduce((a, p) => a + p.notCompared.gateway, 0) + um.reduce((a, u) => a + u.cost, 0));
  const currencies = [...new Set([...bills, ...gateways].flatMap(f => f.currencies))].sort();
  return { period, tolerance, files, providers, buckets, unmatched: um, findings,
    totals: { currencies, billAI, gateway: gw, naiveSum: round(billAI + gw), doubleCounted, gatewayAboveBill: round(ok.reduce((a, p) => a + p.compared.excess, 0)), gatewayOnly, deduplicated: round(billAI + gatewayOnly),
      unattributed: round(ok.reduce((a, p) => a + p.compared.unattributed, 0)), gatewayExcess: round(ok.reduce((a, p) => a + p.compared.excessOverTolerance, 0)) } };
}

const SEV = { error: 0, warning: 1, note: 2 };
export const usd = (v, cur) => `${!cur || cur === 'USD' ? '$' : cur + ' '}${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`;

function findingsOf({ providers, files, unmatched, gateways, tolerance, period }) {
  const out = [];
  for (const p of providers) if (p.error) out.push({ kind: 'currency-mismatch', severity: 'error', provider: p.provider, amount: p.bill.ai, message: `${p.provider}: ${p.error}`, action: `Convert one side to the other's currency before comparing ${p.provider}, or compare it in a run of its own.` });
  const ok = providers.filter(p => !p.error && p.compared);
  const dbl = ok.reduce((a, p) => a + p.compared.overlap, 0);
  if (dbl > 0) {
    const cur = ok.find(p => p.compared.overlap > 0).currency;
    out.push({ kind: 'double-count', severity: 'error', amount: round(dbl), message: `Summing the bill and the gateway export counts ${usd(dbl, cur)} twice (${ok.filter(p => p.compared.overlap > 0).map(p => `${p.provider} ${usd(p.compared.overlap, p.currency)}`).join(', ')}).`,
      action: 'Keep the bill as the cost and use the gateway export only to allocate it: gpu-ledger focus-reconcile --emit allocation.csv writes the deduplicated rows.' });
  }
  for (const p of ok) if (p.compared.unattributed > 0) {
    const share = p.compared.bill > 0 ? p.compared.unattributed / p.compared.bill : 0;
    out.push({ kind: 'unattributed', severity: share >= 0.2 ? 'warning' : 'note', provider: p.provider, amount: p.compared.unattributed,
      message: `${p.provider}: ${usd(p.compared.unattributed, p.currency)} (${Math.round(share * 100)}%) of model spend on the ${p.compared.buckets} compared ${period}(s) never went through the gateway.`,
      action: `Find the callers that bypass the gateway (direct SDK or console use, keys the gateway does not hold) in ${p.provider}'s own logs, then route them through the gateway or tag them; until then this spend has no owner.` });
  }
  for (const p of ok) if (p.compared.excessOverTolerance > 0) {
    out.push({ kind: 'gateway-excess', severity: 'warning', provider: p.provider, amount: p.compared.excessOverTolerance,
      message: `${p.provider}: the gateway priced ${usd(p.compared.excessOverTolerance, p.currency)} more than the bill on ${p.compared.overBuckets} of ${p.compared.buckets} compared ${period}(s) (more than ${Math.round(tolerance * 100)}% over).`,
      action: `Update the gateway's price card for ${p.gatewayProviders.join(', ') || p.provider} (private pricing, discounts, batch, provisioned throughput billed as a commitment): until then read its costs as list-price estimates, not spend.` });
  }
  // provider-column drift: a query grouped on one column loses the files that only have the other
  const has = (f, k) => f.columns[k];
  const onlyNew = files.filter(f => f.rows && has(f, 'ServiceProviderName') && !has(f, 'ProviderName')), onlyOld = files.filter(f => f.rows && has(f, 'ProviderName') && !has(f, 'ServiceProviderName'));
  if (onlyNew.length && onlyOld.length) {
    const lost = onlyNew.reduce((a, f) => a + f.billed, 0);
    out.push({ kind: 'provider-column-drift', severity: 'warning', amount: round(lost),
      message: `${onlyNew.map(f => f.file).join(', ')} name the provider only in ServiceProviderName (FOCUS 1.3+), ${onlyOld.map(f => f.file).join(', ')} only in ProviderName (deprecated in 1.3): a query grouped on ProviderName drops ${usd(lost)}.`,
      action: 'Group on COALESCE(ServiceProviderName, ProviderName) (and HostProviderName, PublisherName) in every report that reads these files.' });
  }
  for (const f of files) if (f.side === 'gateway' && f.rows && !has(f, 'ProviderName') && !has(f, 'ServiceProviderName')) {
    out.push({ kind: 'no-provider-column', severity: 'warning', amount: f.billed, message: `${f.file}: no row names a provider (neither ServiceProviderName nor ProviderName).`, action: 'Export with a LiteLLM version that writes ServiceProviderName, or pass the provider with --map.' });
  }
  for (const u of unmatched) {
    out.push({ kind: 'unmatched-provider', severity: 'note', provider: u.gatewayProvider, amount: u.cost,
      message: `gateway provider ${u.gatewayProvider}: ${usd(u.cost, u.currencies[0])} in ${u.rows} row(s) with no bill to check it against${u.billProvider && u.billProvider !== u.gatewayProvider ? ` (it bills as ${u.billProvider})` : ''}.`,
      action: `Add ${u.billProvider || u.gatewayProvider}'s FOCUS export with --bill, or --map ${u.gatewayProvider}=<bill provider> when it bills under another name.` });
  }
  for (const p of ok) {
    const nc = p.notCompared;
    if (nc.billOnly.length || nc.gatewayOnly.length) out.push({ kind: 'not-compared', severity: 'note', provider: p.provider, amount: round(nc.bill + nc.gateway),
      message: `${p.provider}: ${nc.billOnly.length} ${period}(s) only in the bill (${usd(nc.bill, p.currency)}), ${nc.gatewayOnly.length} only in the gateway (${usd(nc.gateway, p.currency)}); not compared, never counted as zero.`,
      action: 'Export both for the same window; a bill posts a day or two late, so leave the last days out or compare with --period month.' });
    if (p.bill.otherAIServices > 0) out.push({ kind: 'other-ai-services', severity: 'note', provider: p.provider, amount: p.bill.otherAIServices,
      message: `${p.provider}: ${usd(p.bill.otherAIServices, p.currency)} of other AI services (${p.bill.otherAIServiceNames.slice(0, 4).join(', ')}) are out of scope: a gateway does not route them.`, action: 'Nothing to reconcile; listed so the totals add up.' });
  }
  if (!gateways.some(f => f.rows.length)) out.push({ kind: 'nothing-to-compare', severity: 'note', amount: 0, message: 'The gateway files have no rows with a cost and a charge period.', action: 'Check the export (LiteLLM: FOCUS_FORMAT=csv) and its window.' });
  return out.sort((a, b) => SEV[a.severity] - SEV[b.severity] || b.amount - a.amount);
}

// ---- the deduplicated allocation ----------------------------------------------------------------------------------
// Each AI bill row's cost is split across the gateway's (principal, credential, model) groups of its provider and
// period, in proportion to their gateway cost, scaled to the bill; what the gateway does not cover is `unattributed`.
// Amounts are split in micro-units with the largest remainder, so the rows of one bill row add up to it exactly.
const MICRO = 1e6;
function split(total, weights) {
  const units = Math.round(total * MICRO), sum = weights.reduce((a, w) => a + w, 0);
  if (!sum) return weights.map(() => 0);
  const raw = weights.map(w => (units * w) / sum), fl = raw.map(Math.floor);
  let left = units - fl.reduce((a, v) => a + v, 0);
  const order = raw.map((v, i) => [v - fl[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let j = 0; left > 0; j = (j + 1) % order.length, left--) fl[order[j][1]]++;
  return fl;
}
export const EMIT_COLUMNS = ['BillingCurrency', 'ChargePeriodStart', 'ChargePeriodEnd', 'ServiceProviderName', 'HostProviderName', 'ServiceName', 'ServiceCategory', 'SkuId',
  'BilledCost', 'EffectiveCost', 'x_AllocationSource', 'x_GatewayProvider', 'x_PrincipalId', 'x_CredentialId', 'x_Model', 'x_AllocationShare', 'x_BillFile'];

export function allocation(bills, gateways, result) {
  const errored = new Set(result.providers.filter(p => p.error).map(p => p.provider)), period = result.period;
  const groups = new Map(); // provider|period → Map(group key → { cost, principal, credential, model, gatewayProvider })
  for (const f of gateways) for (const r of f.rows) {
    if (r.unmatched || !r.billProvider || errored.has(r.billProvider)) continue;
    const k = `${r.billProvider}|${periodOf(r.day, period)}`, gk = [r.principal, r.credential, r.model, r.provider].join('\u0000');
    if (!groups.has(k)) groups.set(k, new Map());
    const g = groups.get(k); if (!g.has(gk)) g.set(gk, { cost: 0, principal: r.principal, credential: r.credential, model: r.model, gatewayProvider: r.provider });
    g.get(gk).cost += r.cost;
  }
  const bucketOf = new Map(result.buckets.map(b => [`${b.provider}|${b.period}`, b]));
  const rows = [];
  for (const f of bills) for (const r of f.rows) {
    if (!r.ai || errored.has(r.billProvider)) continue;
    const k = `${r.billProvider}|${periodOf(r.day, period)}`, b = bucketOf.get(k), base = {
      BillingCurrency: r.currency, ChargePeriodStart: r.raw.ChargePeriodStart, ChargePeriodEnd: r.raw.ChargePeriodEnd, ServiceProviderName: r.provider, HostProviderName: r.host,
      ServiceName: r.service, ServiceCategory: r.category, SkuId: r.sku, x_BillFile: r.file };
    if (!b) { rows.push(Object.assign({}, base, { BilledCost: fmt(r.cost), EffectiveCost: r.effective == null ? null : fmt(r.effective), x_AllocationSource: 'no-gateway-data', x_AllocationShare: 1 })); continue; }
    const gs = [...groups.get(k).values()], covered = Math.max(0, Math.min(b.gateway, b.bill));
    // weights: each group's part of what the gateway covers, then the unattributed rest
    const weights = [...gs.map(g => (b.gateway > 0 ? (g.cost / b.gateway) * covered : 0)), Math.max(0, b.bill - covered)];
    const wsum = weights.reduce((a, w) => a + w, 0);
    if (!(wsum > 0)) { rows.push(Object.assign({}, base, { BilledCost: fmt(r.cost), EffectiveCost: r.effective == null ? null : fmt(r.effective), x_AllocationSource: 'unattributed', x_AllocationShare: 1 })); continue; }
    const parts = split(r.cost, weights), eparts = r.effective == null ? null : split(r.effective, weights);
    gs.forEach((g, i) => { if (parts[i] || (eparts && eparts[i])) rows.push(Object.assign({}, base, { BilledCost: fmt(parts[i] / MICRO), EffectiveCost: eparts ? fmt(eparts[i] / MICRO) : null, x_AllocationSource: 'gateway', x_GatewayProvider: g.gatewayProvider, x_PrincipalId: g.principal, x_CredentialId: g.credential, x_Model: g.model, x_AllocationShare: round(weights[i] / wsum, 6) })); });
    const u = parts.length - 1;
    if (parts[u] || (eparts && eparts[u])) rows.push(Object.assign({}, base, { BilledCost: fmt(parts[u] / MICRO), EffectiveCost: eparts ? fmt(eparts[u] / MICRO) : null, x_AllocationSource: 'unattributed', x_AllocationShare: round(weights[u] / wsum, 6) }));
  }
  return rows;
}
const fmt = v => (Math.round(v * MICRO) / MICRO).toFixed(6).replace(/\.?0+$/, '') || '0';

// ---- text ---------------------------------------------------------------------------------------------------------
export function reconcileText(R) {
  const L = [], t = R.totals;
  L.push(`FOCUS reconciliation, per ${R.period} (gateway over the bill tolerated up to ${Math.round(R.tolerance * 100)}%)`, '');
  for (const f of R.files) L.push(`  ${f.side.padEnd(7)} ${f.file}: ${f.rows} row(s)${f.skipped ? `, ${f.skipped} without a cost or charge period` : ''}, ${usd(f.billed, f.currencies[0])}; provider columns: ${Object.entries(f.columns).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none'}`);
  L.push('');
  for (const p of R.providers) {
    if (p.error) { L.push(`  ${p.provider}: ${p.error}`); continue; }
    const c = p.compared;
    L.push(`  ${p.provider}${p.gatewayProviders.length ? ` (gateway: ${p.gatewayProviders.join(', ')})` : ''}: bill ${usd(p.bill.ai, p.currency)} model spend, gateway ${usd(p.gateway, p.currency)}`);
    if (c.buckets) L.push(`      ${c.buckets} ${R.period}(s) compared: bill ${usd(c.bill, p.currency)}, gateway ${usd(c.gateway, p.currency)} (${p.gatewayShare != null ? Math.round(p.gatewayShare * 100) + '%' : '–'}), unattributed ${usd(c.unattributed, p.currency)}, gateway over the bill ${usd(c.excess, p.currency)}`);
  }
  L.push('', `  a plain union: ${usd(t.naiveSum)}; ${usd(t.doubleCounted)} of it counted twice${t.gatewayAboveBill ? ` and ${usd(t.gatewayAboveBill)} of gateway pricing above the bill` : ''} → ${usd(t.deduplicated)} (the bill, plus ${usd(t.gatewayOnly)} only the gateway saw)`);
  if (t.currencies.length > 1) L.push(`  the totals add ${t.currencies.join(' and ')} together: read them per provider`);
  L.push('');
  if (R.findings.length) { L.push('Findings, worst first:'); for (const f of R.findings) L.push(`  [${f.severity}] ${f.message}`, `      → ${f.action}`); } else L.push('Nothing to reconcile.');
  return L.join('\n');
}
