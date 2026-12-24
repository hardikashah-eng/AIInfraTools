// Per-tenant SLA and goodput report: one page per tenant that a GPU cluster operator can send as is.
//
// Each tenant's numbers come from the store seen through that tenant's scope (query/scoped-store.mjs, the same filter
// the read API applies to a scoped token), so a tenant's page can only be built from the records that tenant may see.
// Goodput and lost GPU-hours come from goodput.mjs. A failed attempt's lost work (and the restart after it) is put on
// whoever its job record names: `device` and `infra` are the provider's, `app` the tenant's, anything else unknown.
// Availability is the share of allocated GPU-hours not lost to the provider's failures; the report also gives it with
// unknown causes counted as the provider's, as the floor. Fleet incidents are listed when they overlap one of the
// tenant's failed attempts, by id, symptom, severity and cause category only: their titles name other tenants.
// Credits are worked out only from what the tenant file states (tiers, and a price or a bill); nothing is assumed.
import { goodput } from './goodput.mjs';
import { scopedStore } from './query/scoped-store.mjs';
import { severityOf } from './incidents.mjs';

const KEYS = ['namespaces', 'owners', 'pools', 'clusters'];
const PROVIDER = new Set(['device', 'infra']), TENANT = new Set(['app']);
const r4 = v => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null), r1 = v => Math.round(v * 10) / 10;
// Availability is reported to 6 decimals (0.0001 %), finer than any SLA target's two decimals of a percent, and the
// target and credit tiers are compared with the unrounded value: rounded to 4 decimals first, 99.9451 % read as
// 99.95 % and met a 99.95 % target, so the credit owed was 0.
// A value under 1 is never rounded up to 1: a tenant that lost 0.02 of 72,000 GPU-hours to the provider is at 0.999999,
// not a perfect 1.
const r6 = v => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null);
const avail6 = v => (v < 1 && r6(v) === 1 ? 0.999999 : r6(v));
const whose = c => (PROVIDER.has(c) ? 'provider' : TENANT.has(c) ? 'tenant' : 'unknown');

// A tenants file (JSON array or JSON lines): { name, scope | tenant, sla?, pricePerGpuHour?, bill?, currency? }.
// `tenant` lets a --tokens file be read as is; '*' (everything) is not a tenant and is skipped.
export function parseTenants(text) {
  const t = String(text).trim();
  const list = !t ? [] : t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
  const out = [], seen = new Set();
  for (const e of list) {
    const scope = e.scope ?? e.tenant;
    if (scope === '*') continue;
    if (!e.name || !scope || !KEYS.some(k => Array.isArray(scope[k]) && scope[k].length)) throw new Error(`a tenant needs a name and a scope with ${KEYS.join(', ')} (${JSON.stringify(e).slice(0, 80)})`);
    if (seen.has(e.name)) throw new Error(`tenant ${e.name} is listed twice`);
    seen.add(e.name);
    const sla = e.sla ? checkSla(e.name, e.sla) : null;
    out.push({ name: String(e.name), scope: Object.fromEntries(KEYS.filter(k => scope[k]).map(k => [k, scope[k].map(String)])), sla,
      pricePerGpuHour: num(e.pricePerGpuHour), bill: num(e.bill), currency: e.currency || 'USD' });
  }
  return out;
}
const num = v => (v == null ? null : Number.isFinite(+v) && +v >= 0 ? +v : (() => { throw new Error(`not a price: ${v}`); })());
function checkSla(name, s) {
  const target = +s.target, credits = (s.credits || []).map(c => ({ below: +c.below, percent: +c.percent }));
  if (!(target > 0 && target <= 100)) throw new Error(`${name}: sla.target is a percentage such as 99.5`);
  for (const c of credits) if (!(c.below > 0 && c.below <= 100) || !(c.percent >= 0 && c.percent <= 100)) throw new Error(`${name}: each credit is { below: 99.5, percent: 10 }`);
  return { target, credits: credits.sort((a, b) => b.below - a.below) };
}

// Without a tenants file: one tenant per namespace that holds a placement in the window.
export function tenantsByNamespace(store, { from, to }) {
  const ns = new Set();
  for (const p of store.query('placement', { to, where: p => (p.end == null || p.end > from) && p.namespace })) ns.add(String(p.namespace));
  return [...ns].sort().map(n => ({ name: n, scope: { namespaces: [n] }, sla: null, pricePerGpuHour: null, bill: null, currency: 'USD' }));
}

export function tenantReport(store, { from, to, now = to, tenants }) {
  const incidents = store.query('incident', { where: d => d.incident && d.incident.from < to && d.incident.to > from });
  return { window: { from, to }, tenants: tenants.map(t => one(store, t, { from, to, now, incidents })) };
}

function one(store, t, { from, to, now, incidents }) {
  const g = goodput(scopedStore(store, t.scope), { from, to, now, serving: false });
  const lost = { provider: 0, tenant: 0, unknown: 0 }, failed = { provider: 0, tenant: 0, unknown: 0 }, fails = [], jobs = [];
  for (const j of g.jobs) {
    const atts = [...j.attemptsList].sort((a, b) => a.n - b.n);
    let jl = 0;
    atts.forEach((a, i) => {
      const prev = atts[i - 1];
      if (prev && prev.failed) { lost[whose(prev.cause)] += a.gpuHours.restart; jl += a.gpuHours.restart; }
      if (!a.failed) return;
      const w = whose(a.cause);
      failed[w]++; lost[w] += a.gpuHours['lost-work']; jl += a.gpuHours['lost-work'];
      fails.push(a.end ?? now);
    });
    if (jl > 0) jobs.push({ job: j.job, gpus: j.gpus, attempts: j.attempts, failures: j.failures, lostGpuHours: r1(jl) });
  }
  const alloc = g.fleet.totalGpuHours;
  const exact = alloc ? 1 - lost.provider / alloc : null;
  const availability = avail6(exact), floor = alloc ? avail6(1 - (lost.provider + lost.unknown) / alloc) : null;
  const hit = incidents.map(d => ({ d, n: fails.filter(e => e >= d.incident.from && e <= d.incident.to).length })).filter(x => x.n)
    .map(({ d, n }) => ({ id: d.id, symptom: d.incident.symptom, severity: severityOf(d), from: d.incident.from, to: d.incident.to, cause: (d.hypotheses && d.hypotheses[0] && d.hypotheses[0].cause) || 'unknown', failedAttempts: n }));
  const caveats = [];
  if (failed.unknown) caveats.push(`${n0(failed.unknown)} failed attempt(s) have no recorded cause in the job records, so they are not counted against the provider or the credit.`);
  if (g.fleet.attemptResolution) caveats.push(`${n0(g.fleet.attemptResolution)} job(s) have no step records: each failed attempt counts as lost whole, an upper bound on lost work.`);
  if (g.fleet.openGpuHours > 1) caveats.push(`${n0(g.fleet.openGpuHours)} GPU-hours of allocations with no end and no step records are left out.`);
  return { name: t.name, scope: t.scope,
    gpuHours: { allocated: r1(alloc), productive: r1(g.fleet.gpuHours.productive), lost: { provider: r1(lost.provider), tenant: r1(lost.tenant), unknown: r1(lost.unknown) } },
    goodput: r4(g.fleet.goodput), biggestLoss: g.fleet.biggest[0] && g.fleet.biggest[0].gpuHours > 0 ? { category: g.fleet.biggest[0].category, gpuHours: r1(g.fleet.biggest[0].gpuHours) } : null,
    jobs: g.jobs.length, attempts: g.jobs.reduce((s, j) => s + j.attempts, 0), failedAttempts: failed,
    availability, availabilityIfUnknownIsProvider: floor, sla: sla(t, exact, alloc),
    incidents: hit, topLosses: jobs.sort((a, b) => b.lostGpuHours - a.lostGpuHours).slice(0, 5), caveats };
}

// availability: unrounded, so a value just under a target or a credit tier is not rounded up over it
function sla(t, availability, alloc) {
  if (!t.sla) return null;
  const s = { target: t.sla.target, met: availability == null ? null : availability * 100 >= t.sla.target - 1e-9, creditPercent: 0, bill: null, credit: null, currency: t.currency, basis: null };
  if (availability == null) return Object.assign(s, { basis: 'no allocations in the window' });
  for (const c of t.sla.credits) if (availability * 100 < c.below - 1e-9) s.creditPercent = Math.max(s.creditPercent, c.percent);
  s.bill = t.bill ?? (t.pricePerGpuHour != null ? Math.round(alloc * t.pricePerGpuHour * 100) / 100 : null);
  s.basis = t.bill != null ? 'the bill in the tenants file' : t.pricePerGpuHour != null ? 'allocated GPU-hours × pricePerGpuHour' : 'no price or bill in the tenants file';
  if (s.bill != null) s.credit = Math.round(s.bill * s.creditPercent) / 100;
  return s;
}

// To `min` decimals (at most the 4 availability keeps) or the usual 3 at 99.9 % and up, 2 below. A value is rounded
// down, not up, where rounding up would put it on 100 % or on a target it is under: 99.9997 % prints 99.999 %, not
// 100.000 % beside GPU-hours lost to us, and 99.8996 % against a 99.9 % target prints 99.89 %, not 99.90 % and
// missed. Every other value rounds as before. With the target's own decimals as `min`, a met target never prints
// above the availability (99.9999 % is read against 99.9999 %, not 100.000 % or 99.999 %).
const pct = (v, { min = 0, under = null } = {}) => {
  if (v == null) return '–';
  const d = Math.min(4, Math.max(min, v >= 0.999 ? 3 : 2)), near = (v * 100).toFixed(d);
  const up = (v < 1 && +near >= 100) || (under != null && v * 100 < under - 1e-9 && +near >= under);
  return `${up ? (Math.floor(v * 100 * 10 ** d) / 10 ** d).toFixed(d) : near}%`;
};
const decimals = x => (String(x).split('.')[1] || '').length;
const day = x => new Date(x * 1000).toISOString().slice(0, 16).replace('T', ' ');
const n0 = v => Math.round(v).toLocaleString('en-US');

export function tenantMarkdown(t, w) {
  const L = [`# ${t.name}: GPU service report, ${day(w.from).slice(0, 10)} to ${day(w.to).slice(0, 10)} (UTC)`, ''];
  if (!t.gpuHours.allocated) return L.concat('No GPU allocations in this window.', '').join('\n');
  const g = t.gpuHours, s = t.sla, at = s ? { min: decimals(s.target), under: s.target } : {};
  const unk = t.failedAttempts.unknown ? ` (${pct(t.availabilityIfUnknownIsProvider, at)} if the ${n0(t.failedAttempts.unknown)} failed attempts with no recorded cause were ours)` : '';
  L.push(`**Availability ${pct(t.availability, at)}**${unk}${s ? ` against a ${s.target}% target: ${s.met ? 'met' : 'missed'}` : ''}. ${n0(g.allocated)} GPU-hours allocated over ${n0(t.jobs)} job(s) and ${n0(t.attempts)} attempt(s); ${pct(t.goodput)} of them went to kept training progress.`, '');
  L.push('| GPU-hours | |', '|---|---:|', `| Allocated | ${n0(g.allocated)} |`, `| Kept progress (goodput) | ${n0(g.productive)} |`,
    `| Lost to failures on our side (device, infrastructure) | ${n0(g.lost.provider)} |`, `| Lost to failures in your jobs (application) | ${n0(g.lost.tenant)} |`, `| Lost to failures with no recorded cause | ${n0(g.lost.unknown)} |`, '');
  if (s) L.push(s.creditPercent ? `**Service credit: ${s.creditPercent}%**${s.credit != null ? ` of ${s.currency} ${s.bill.toFixed(2)} = **${s.currency} ${s.credit.toFixed(2)}**` : ''} (${s.basis}).` : `No service credit is owed${s.met ? '' : ' at the tiers in the agreement'}.`, '');
  if (t.incidents.length) {
    L.push('| Incident | Severity | From | To | Cause category | Your failed attempts in it |', '|---|---|---|---|---|---:|');
    for (const i of t.incidents) L.push(`| ${i.id} | ${i.severity} | ${day(i.from)} | ${day(i.to)} | ${i.cause} | ${i.failedAttempts} |`);
    L.push('');
  }
  if (t.topLosses.length) {
    L.push('| Job | GPUs | Attempts | Failed | Lost GPU-hours |', '|---|---:|---:|---:|---:|');
    for (const j of t.topLosses) L.push(`| ${j.job} | ${j.gpus} | ${j.attempts} | ${j.failures} | ${n0(j.lostGpuHours)} |`);
    L.push('');
  }
  for (const c of t.caveats) L.push(`> ${c}`, '');
  return L.join('\n');
}
