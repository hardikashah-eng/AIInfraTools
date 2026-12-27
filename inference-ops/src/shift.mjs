// Shifting deferrable inference (batch inference, evals, embedding backfills, synthetic data) in time and across
// sites, to where GPU-hours are cheapest, cleanest, or both, before each job's deadline.
//
// Each site-hour has free GPUs, a price per GPU-hour, a grid carbon intensity, a PUE and a speed (work per GPU-hour
// relative to the reference GPU the jobs are measured on). A job needs W reference GPU-hours between its release and
// its deadline, on the sites it is allowed (residency), with at most `max_gpus` at a time. Cost of a slot per unit of
// work:
//   $      = price / speed
//   kgCO2  = gpu_kw × PUE × carbon(g/kWh) / 1000 / speed
//   blend  = $ + carbon price ($/t) × kgCO2 / 1000
// Jobs are scheduled least-slack first; each takes its cheapest slots by the objective until its work is done. It is a
// greedy heuristic (the exact answer is a min-cost flow), and it reports what it could not fit by the deadline.
// The baseline runs every job as soon as it is released, at its first allowed site, as wide as it may.

// A blank CSV cell is a column left out for that row, as an absent key or null is: the default applies, not 0 or "".
// The first of the named columns the row gives a value for, else `dflt`.
const cell = (r, names, dflt) => {
  for (const n of names) { const v = r[n]; if (v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) return v; }
  return dflt;
};

export function normalizeSlots(rows) {
  const slots = rows.map(r => ({
    site: String(cell(r, ['site'], '')), hour: Number(cell(r, ['hour', 't'])), free: Number(cell(r, ['free_gpus', 'free'], 0)), price: Number(cell(r, ['price_per_gpu_hour', 'price'], 0)),
    carbon: Number(cell(r, ['carbon_g_per_kwh', 'carbon'], 0)), pue: Number(cell(r, ['pue'], 1.2)), speed: Number(cell(r, ['speed'], 1)),
  }));
  const bad = slots.find(s => !s.site || !Number.isFinite(s.hour) || !(s.free >= 0) || !(s.speed > 0) || !(s.price >= 0) || !(s.carbon >= 0));
  if (bad) throw new Error(`bad slot row: ${JSON.stringify(bad)} (need site, hour, free_gpus, price_per_gpu_hour, carbon_g_per_kwh; speed > 0)`);
  return slots;
}

// A job's allowed site patterns: one string separated by |, ; or spaces (a CSV cell), or a list of them (JSON, YAML).
// A list is read item by item, so ["dc1", "neocloud-*"] is two patterns, not the one pattern "dc1,neocloud-*" that
// String() would make of it and no site would match. An empty list, or an item that is not a name, is an error:
// running a residency-limited job on every site, or on none, without a word is worse than stopping.
function sitePatterns(r) {
  const v = cell(r, ['sites', 'allowed_sites'], '*');
  const items = Array.isArray(v) ? v : [v];
  if (!items.length || items.some(x => !(typeof x === 'string' || Number.isFinite(x)))) return null;
  const out = items.flatMap(x => String(x).split(/[|;\s]+/)).filter(Boolean);
  return out.length ? out : null;
}

export function normalizeJobs(rows) {
  return rows.map(r => {
    const j = { name: String(cell(r, ['name'], '')), work: Number(cell(r, ['gpu_hours', 'work'])), release: Number(cell(r, ['release'], 0)), deadline: Number(cell(r, ['deadline'])),
      maxGpus: Number(cell(r, ['max_gpus'], Infinity)), sites: sitePatterns(r) };
    if (!j.name || !(j.work > 0) || !(j.deadline > j.release) || !(j.maxGpus > 0) || !j.sites) {
      throw new Error(`bad job ${JSON.stringify(r)} (need name, gpu_hours > 0, deadline > release, max_gpus > 0; sites: site patterns, |-separated or a list, or left out for every site)`);
    }
    return j;
  });
}

const glob = p => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
const allowed = (j, site) => j.sites.some(p => glob(p).test(site));

export const slotCost = (s, objective, gpuKw, carbonPrice) => {
  const usd = s.price / s.speed, kg = gpuKw * s.pue * s.carbon / 1000 / s.speed;
  return objective === 'cost' ? usd : objective === 'carbon' ? kg : usd + carbonPrice * kg / 1000;
};

function account(assign, gpuKw) {
  let usd = 0, kg = 0, gpuHours = 0;
  for (const a of assign) { usd += a.gpus * a.slot.price; kg += a.gpus * gpuKw * a.slot.pue * a.slot.carbon / 1000; gpuHours += a.gpus; }
  return { usd, kgCO2: kg, gpuHours };
}

// schedule jobs on slots; `order` picks the slot order for a job (cheapest first, or the baseline's)
function schedule(jobs, slots, rank) {
  const free = new Map(slots.map(s => [s, s.free]));
  const out = [];
  const bySlack = jobs.slice().sort((a, b) => {
    const cap = j => slots.filter(s => s.hour >= j.release && s.hour < j.deadline && allowed(j, s.site)).reduce((x, s) => x + Math.min(s.free, j.maxGpus) * s.speed, 0);
    return (cap(a) - a.work) - (cap(b) - b.work) || a.deadline - b.deadline || a.name.localeCompare(b.name);
  });
  for (const j of bySlack) {
    const cand = rank(j, slots.filter(s => s.hour >= j.release && s.hour < j.deadline && allowed(j, s.site)));
    let left = j.work;
    const used = new Map(); // hour → GPUs this job holds then
    const assign = [];
    for (const s of cand) {
      if (left <= 1e-9) break;
      const room = Math.min(free.get(s), j.maxGpus - (used.get(s.hour) || 0));
      if (room <= 0) continue;
      const gpus = Math.min(room, left / s.speed);
      free.set(s, free.get(s) - gpus); used.set(s.hour, (used.get(s.hour) || 0) + gpus);
      assign.push({ slot: s, gpus }); left -= gpus * s.speed;
    }
    out.push({ job: j, assign, shortfall: Math.max(0, left) });
  }
  return out;
}

export function plan({ slots, jobs, objective = 'blend', gpuKw = 1.0, carbonPrice = 100 }) {
  if (!['cost', 'carbon', 'blend'].includes(objective)) throw new Error('objective: cost, carbon or blend');
  const c = s => slotCost(s, objective, gpuKw, carbonPrice);
  const best = schedule(jobs, slots, (j, cand) => cand.slice().sort((a, b) => c(a) - c(b) || a.hour - b.hour || a.site.localeCompare(b.site)));
  // baseline: as soon as released, at the first allowed site in the list, then the next, as wide as allowed
  const siteOrder = [...new Set(slots.map(s => s.site))];
  const base = schedule(jobs, slots, (j, cand) => cand.slice().sort((a, b) => a.hour - b.hour || siteOrder.indexOf(a.site) - siteOrder.indexOf(b.site)));
  const sum = runs => runs.reduce((t, r) => { const a = account(r.assign, gpuKw); return { usd: t.usd + a.usd, kgCO2: t.kgCO2 + a.kgCO2, gpuHours: t.gpuHours + a.gpuHours, shortfall: t.shortfall + r.shortfall }; }, { usd: 0, kgCO2: 0, gpuHours: 0, shortfall: 0 });
  const B = sum(best), A = sum(base);
  const perJob = best.map(r => {
    const a = account(r.assign, gpuKw), hours = r.assign.map(x => x.slot.hour);
    const bySite = {};
    for (const x of r.assign) bySite[x.slot.site] = (bySite[x.slot.site] || 0) + x.gpus;
    const b = base.find(y => y.job === r.job), ab = account(b.assign, gpuKw);
    return { job: r.job.name, work: r.job.work, release: r.job.release, deadline: r.job.deadline, usd: a.usd, kgCO2: a.kgCO2, gpuHours: a.gpuHours, sites: bySite,
      firstHour: hours.length ? Math.min(...hours) : null, lastHour: hours.length ? Math.max(...hours) : null, shortfall: r.shortfall, baselineUsd: ab.usd, baselineKgCO2: ab.kgCO2 };
  });
  const rows = best.flatMap(r => r.assign.map(x => ({ job: r.job.name, site: x.slot.site, hour: x.slot.hour, gpus: +x.gpus.toFixed(3) }))).sort((a, b) => a.hour - b.hour || a.site.localeCompare(b.site) || a.job.localeCompare(b.job));
  return { objective, gpuKw, carbonPrice, total: B, baseline: A, savedUsd: A.usd - B.usd, savedKgCO2: A.kgCO2 - B.kgCO2, perJob, schedule: rows };
}
