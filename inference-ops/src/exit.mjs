// Provider exit readiness: if a provider (a neocloud, a cloud, an API vendor) had to be left for good, on its contract's
// notice, could the rest of the fleet carry every model's peak, what would have to be added, and would it be in place
// before the notice runs out? Regulators ask for this as an exit strategy for critical third-party providers (DORA
// Art. 28, the EBA outsourcing guidelines); platform teams want it before the provider's next price change.
//
// It reads the fleet that `survive` reads (models, peak demand, deployments with site, zone, provider, replicas, rps,
// cost), plus, per provider, the notice period, and per deployment the lead time to add capacity there. A model can
// list `alternatives`: deployments it does not have yet (another neocloud, another region's API) with their lead time.
// A model's `allowed_regions` keeps alternatives in the regions its data may go to.
//
// For each provider: the share of each model's capacity it carries, the shortfall when it is gone, the cheapest adds
// among the surviving deployments and allowed alternatives (by cost per req/s, an API alternative once), the longest
// lead time among them against the notice, and a verdict:
//   ready            nothing to add
//   ready-with-adds  adds needed, all in place within the notice
//   at-risk          adds needed and some take longer than the notice: the fleet runs short for the gap
//   not-ready        a model can't be carried without the provider (it is the only path, or the alternatives fall short)
import { normalize } from './survive.mjs';
import { matches } from './residency.mjs';

const MONTH_HOURS = 730; // hours in a month, as survive uses

export function normalizeExit(fleet) {
  const models = normalize(fleet);
  const raw = fleet.models;
  const providers = fleet.providers || {};
  for (const m of models) {
    const r = raw[m.name] || {};
    const allowed = r.allowed_regions ? [].concat(r.allowed_regions) : null;
    m.allowed = allowed;
    m.deployments.forEach((d, i) => {
      const src = (r.deployments || [])[i] || {};
      d.leadTimeDays = src.lead_time_days != null ? Number(src.lead_time_days) : null;
      d.region = src.region != null ? String(src.region) : null;
      d.api = src.kind === 'api';
      d.maxReplicas = src.max_replicas != null ? Number(src.max_replicas) : null;
      d.costPerMonth = src.cost_per_month != null ? Number(src.cost_per_month) : null; // an API's bill
      d.alternative = false;
    });
    m.excluded = [];
    for (const [i, a] of (r.alternatives || []).entries()) {
      const d = { name: String(a.name || `${m.name}-alt-${i}`), site: String(a.site || a.provider || 'unknown'), zone: a.zone ? String(a.zone) : null, provider: String(a.provider || 'self'),
        replicas: 0, rps: Number(a.rps ?? a.rps_per_replica), costPerHour: a.cost_per_hour != null ? Number(a.cost_per_hour) : null, scalable: true,
        leadTimeDays: a.lead_time_days != null ? Number(a.lead_time_days) : null, region: a.region != null ? String(a.region) : null, api: a.kind === 'api',
        maxReplicas: a.kind === 'api' ? 1 : a.max_replicas != null ? Number(a.max_replicas) : null, alternative: true };
      if (!(d.rps > 0)) throw new Error(`${m.name}/${d.name}: rps must be positive`);
      if (allowed && !(d.region && matches(allowed, d.region))) { m.excluded.push({ name: d.name, region: d.region, why: d.region ? `${d.region} is outside ${allowed.join(', ')}` : 'it has no region and the model has allowed_regions' }); continue; }
      m.deployments.push(d);
    }
  }
  for (const [p, v] of Object.entries(providers)) if (v && v.notice_days != null && !(Number(v.notice_days) >= 0)) throw new Error(`providers.${p}.notice_days must be a number of days`);
  return { models, providers };
}

const capacity = ds => ds.reduce((a, d) => a + d.replicas * d.rps, 0);

// the cheapest adds that carry the model without the provider; an API (existing or alternative) adds at most once.
// Adds are kept per deployment entry, not per name: two deployments, or a deployment and an alternative, may share a
// name (`vllm` at two sites) and still differ in site, provider and lead time.
function plan(m, provider) {
  const ds = m.deployments.map(d => Object.assign({}, d));
  const alive = ds.filter(d => d.provider !== provider);
  const adds = new Map();
  let left = capacity(alive);
  for (let guard = 0; left < m.demand - 1e-9 && guard < 1000; guard++) {
    const cand = alive.filter(d => (d.scalable || d.alternative) && (d.maxReplicas == null || d.replicas < d.maxReplicas) && !(d.api && !d.alternative))
      .sort((a, b) => (a.costPerHour ?? Infinity) / a.rps - (b.costPerHour ?? Infinity) / b.rps || (a.leadTimeDays ?? Infinity) - (b.leadTimeDays ?? Infinity) || b.rps - a.rps);
    if (!cand.length) break;
    const d = cand[0];
    d.replicas += 1; left += d.rps;
    if (!adds.has(d)) adds.set(d, { deployment: d.name, site: d.site, provider: d.provider, alternative: d.alternative, replicas: 0, rps: 0, costPerHour: 0, leadTimeDays: d.leadTimeDays });
    const a = adds.get(d);
    a.replicas += 1; a.rps += d.rps; a.costPerHour += d.costPerHour || 0;
  }
  return { adds: [...adds.values()], capacityAfter: left, shortfallAfter: Math.max(0, m.demand - left) };
}

// Herfindahl-Hirschman index of a model's capacity by provider, 0-10000
export const hhi = shares => Math.round(shares.reduce((a, s) => a + (100 * s) ** 2, 0));

export function exitReadiness(fleet, { only = null, defaultNoticeDays = null } = {}) {
  const { models, providers } = normalizeExit(fleet);
  const all = [...new Set(models.flatMap(m => m.deployments.filter(d => !d.alternative && d.replicas * d.rps > 0).map(d => d.provider)))].filter(p => p !== 'self').sort();
  if (only && !all.includes(only)) throw new Error(`no deployment uses provider ${only} (providers: ${all.join(', ') || 'none'})`);
  const spend = ds => ds.reduce((a, d) => a + (d.costPerMonth != null ? d.costPerMonth / MONTH_HOURS : (d.costPerHour || 0) * d.replicas), 0);
  const totalSpend = models.reduce((a, m) => a + spend(m.deployments.filter(d => !d.alternative)), 0);
  const concentration = models.map(m => {
    const cur = m.deployments.filter(d => !d.alternative), total = capacity(cur);
    const by = {};
    for (const d of cur) by[d.provider] = (by[d.provider] || 0) + d.replicas * d.rps;
    const shares = Object.fromEntries(Object.entries(by).map(([p, c]) => [p, total ? c / total : 0]));
    return { model: m.name, capacity: total, shares, hhi: hhi(Object.values(shares)) };
  });
  const out = [];
  for (const p of only ? [only] : all) {
    const conf = providers[p] || {};
    const notice = conf.notice_days != null ? Number(conf.notice_days) : defaultNoticeDays;
    const rows = [];
    for (const m of models) {
      const cur = m.deployments.filter(d => !d.alternative);
      const on = cur.filter(d => d.provider === p);
      if (!on.length || !capacity(on)) continue;
      const total = capacity(cur), without = capacity(cur.filter(d => d.provider !== p));
      const shortfall = Math.max(0, m.demand - without);
      const others = m.deployments.filter(d => d.provider !== p);
      const lockedIn = !others.length;
      const pl = shortfall > 0 ? plan(m, p) : { adds: [], capacityAfter: without, shortfallAfter: 0 };
      const lead = pl.adds.map(a => a.leadTimeDays);
      rows.push({ model: m.name, demand: m.demand, share: total ? capacity(on) / total : 0, capacityWithout: without, shortfall, lockedIn, adds: pl.adds, shortfallAfter: pl.shortfallAfter,
        addedPerMonth: pl.adds.reduce((a, x) => a + x.costPerHour, 0) * MONTH_HOURS, leadTimeDays: lead.some(x => x == null) ? null : lead.length ? Math.max(...lead) : 0, unknownLeadTime: lead.some(x => x == null),
        excluded: m.excluded });
    }
    const reasons = [];
    for (const r of rows) {
      if (r.lockedIn) reasons.push(`${r.model} runs only on ${p}: no other provider, site or allowed alternative serves it`);
      else if (r.shortfallAfter > 0) reasons.push(`${r.model} stays ${fmtNum(r.shortfallAfter)} req/s short of its ${fmtNum(r.demand)} peak even with every allowed addition`);
    }
    const needAdds = rows.some(r => r.adds.length);
    const lead = rows.filter(r => r.adds.length).map(r => r.leadTimeDays);
    const maxLead = lead.some(x => x == null) ? null : lead.length ? Math.max(...lead) : 0;
    let verdict;
    if (reasons.length) verdict = 'not-ready';
    else if (!needAdds) verdict = 'ready';
    else if (notice == null || maxLead == null || maxLead > notice) {
      verdict = 'at-risk';
      if (notice == null) reasons.push(`no notice period is set for ${p} (providers.${p}.notice_days), so the adds can't be checked against it`);
      if (maxLead == null) reasons.push(`the lead time of ${rows.flatMap(r => r.adds.filter(a => a.leadTimeDays == null).map(a => addLabel(a, r.adds))).join(', ')} is unknown (lead_time_days)`);
      else if (notice != null) reasons.push(`the slowest addition takes ${maxLead} days against a ${notice}-day notice: ${maxLead - notice} days short`);
    } else verdict = 'ready-with-adds';
    const pSpend = models.reduce((a, m) => a + spend(m.deployments.filter(d => !d.alternative && d.provider === p)), 0);
    out.push({ provider: p, noticeDays: notice, verdict, reasons, models: rows, spendShare: totalSpend ? pSpend / totalSpend : 0, spendPerMonth: pSpend * MONTH_HOURS,
      addedPerMonth: rows.reduce((a, r) => a + r.addedPerMonth, 0), maxLeadTimeDays: maxLead, gapDays: maxLead != null && notice != null ? Math.max(0, maxLead - notice) : null });
  }
  const order = { 'not-ready': 0, 'at-risk': 1, 'ready-with-adds': 2, ready: 3 };
  out.sort((a, b) => order[a.verdict] - order[b.verdict] || b.spendShare - a.spendShare || a.provider.localeCompare(b.provider));
  const n = v => out.filter(x => x.verdict === v).length;
  return { kind: 'aiinfra.inference.exit', version: 1, providers: out, concentration,
    counts: { providers: out.length, ready: n('ready'), readyWithAdds: n('ready-with-adds'), atRisk: n('at-risk'), notReady: n('not-ready') } };
}

const fmtNum = v => (Math.round(v * 10) / 10).toString();

// an add's name, with its site when another add for the same model has the same name
export const addLabel = (a, adds) => (adds.some(x => x !== a && x.deployment === a.deployment) ? `${a.deployment}@${a.site}` : a.deployment);
