// Failure domains: if a site, a zone (a row, a power feed, an availability zone) or a provider goes away, can what is
// left carry each model's peak demand at its SLO? And the cheapest replicas to add so that it can.
//
// A model is served by deployments; each has a site, a zone, a provider, replicas and the requests per second one
// replica carries at the SLO (from `aiinfra fleetops serving capacity`, or measured), or a rate limit for an API.
// The scenarios are every site, every zone and every provider down on its own, plus any listed ones (two zones that
// share a feed, a region and its API endpoint). Capacity left = the sum over surviving deployments; shortfall =
// peak demand − that.
//
// Repair: while some (model, scenario) falls short, add one replica to the deployment with the lowest cost per req/s
// among those that survive that scenario, then look again. Adding where the worst scenario hits nothing helps the
// most scenarios at once, which is why the cheapest surviving deployment is the pick.

export function normalize(fleet) {
  const models = fleet && fleet.models;
  if (!models || typeof models !== 'object' || !Object.keys(models).length) throw new Error('the fleet has no models');
  const out = [];
  for (const [name, m] of Object.entries(models)) {
    const demand = Number(m.demand_rps ?? m.demand);
    if (!(demand >= 0)) throw new Error(`${name}: demand_rps must be a number`);
    const deps = (m.deployments || []).map((d, i) => {
      const x = { name: String(d.name || `${name}-${i}`), site: String(d.site || d.provider || 'unknown'), zone: d.zone ? String(d.zone) : null, provider: String(d.provider || 'self'),
        replicas: Number(d.replicas ?? 1), rps: Number(d.rps ?? d.rps_per_replica), costPerHour: d.cost_per_hour != null ? Number(d.cost_per_hour) : null, scalable: d.scalable !== false && d.kind !== 'api' };
      if (!(x.rps > 0) || !(x.replicas >= 0)) throw new Error(`${name}/${x.name}: rps must be positive and replicas a number`);
      return x;
    });
    if (!deps.length) throw new Error(`${name}: no deployments`);
    out.push({ name, demand, deployments: deps });
  }
  return out;
}

export function scenarios(models, extra = []) {
  const all = models.flatMap(m => m.deployments);
  const uniq = k => [...new Set(all.map(d => d[k]).filter(Boolean))].sort();
  const s = [{ name: 'all up', down: [] }];
  for (const v of uniq('site')) s.push({ name: `site ${v} down`, down: [`site:${v}`] });
  for (const v of uniq('zone')) s.push({ name: `zone ${v} down`, down: [`zone:${v}`] });
  for (const v of uniq('provider').filter(p => p !== 'self')) s.push({ name: `provider ${v} down`, down: [`provider:${v}`] });
  for (const e of extra) {
    if (!e || !e.down) throw new Error('a listed scenario needs down: [site:X | zone:Y | provider:Z, …]');
    s.push({ name: e.name || [].concat(e.down).join(' + '), down: [].concat(e.down) });
  }
  // the same deployments down under two names (an API's site and its provider) is one scenario. A deployment is told
  // apart by its place in the fleet, not its name: two models may each have a deployment called "primary" or "api".
  const seen = new Set();
  return s.filter(sc => { const k = all.flatMap((d, i) => (isDown(d, sc) ? [i] : [])).join(','); if (seen.has(k)) return false; seen.add(k); return true; });
}

// A term is `kind:value`, split at the first colon only: the value may hold colons of its own (`site:aws:us-east-1`).
const isDown = (d, sc) => sc.down.some(t => { const s = String(t), i = s.indexOf(':'); return i > 0 && d[s.slice(0, i)] === s.slice(i + 1); });

export function evaluate(models, scs) {
  const rows = [];
  for (const sc of scs) for (const m of models) {
    const left = m.deployments.filter(d => !isDown(d, sc)).reduce((a, d) => a + d.replicas * d.rps, 0);
    rows.push({ scenario: sc.name, model: m.name, demand: m.demand, capacity: left, shortfall: Math.max(0, m.demand - left), ok: left >= m.demand - 1e-9 });
  }
  return rows;
}

export function repair(models, scs, maxAdds = 500) {
  const ms = models.map(m => Object.assign({}, m, { deployments: m.deployments.map(d => Object.assign({}, d)) }));
  const adds = new Map(), unfixable = [];
  for (let i = 0; i < maxAdds; i++) {
    const rows = evaluate(ms, scs).filter(r => !r.ok && !unfixable.some(u => u.model === r.model && u.scenario === r.scenario));
    if (!rows.length) break;
    const worst = rows.sort((a, b) => b.shortfall - a.shortfall)[0];
    const m = ms.find(x => x.name === worst.model), sc = scs.find(x => x.name === worst.scenario);
    const cand = m.deployments.filter(d => d.scalable && !isDown(d, sc)).sort((a, b) => (a.costPerHour ?? Infinity) / a.rps - (b.costPerHour ?? Infinity) / b.rps || b.rps - a.rps);
    if (!cand.length) { unfixable.push({ model: worst.model, scenario: worst.scenario, shortfall: worst.shortfall }); continue; }
    const d = cand[0];
    d.replicas += 1;
    // keyed by the deployment itself, not its name: one model may list two deployments with the same name at two sites
    if (!adds.has(d)) adds.set(d, { model: m.name, deployment: d.name, site: d.site, replicas: 0, costPerHour: 0 });
    const a = adds.get(d);
    a.replicas += 1; a.costPerHour += d.costPerHour || 0;
  }
  return { adds: [...adds.values()], unfixable, after: evaluate(ms, scs) };
}

export function analyse(fleet) {
  const models = normalize(fleet), scs = scenarios(models, fleet.scenarios || []);
  const rows = evaluate(models, scs), fix = repair(models, scs);
  const worst = models.map(m => {
    const r = rows.filter(x => x.model === m.name).sort((a, b) => b.shortfall - a.shortfall || a.capacity - b.capacity)[0];
    return { model: m.name, demand: m.demand, worstScenario: r.scenario, capacityLeft: r.capacity, shortfall: r.shortfall };
  });
  return { scenarios: scs.map(s => s.name), rows, worst, failing: rows.filter(r => !r.ok).length, repair: fix, addedPerMonth: fix.adds.reduce((a, x) => a + x.costPerHour, 0) * 730 };
}
