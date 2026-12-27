// Spillover: how a hybrid fleet should carry the demand its own GPUs can't. On-prem replicas take traffic up to their
// SLO capacity; the overflow goes to cloud GPU replicas (always-on reserved ones, and on-demand ones that take time
// to start and bill for a minimum run) or to an API provider by the token. The plan is the mix with the lowest cost
// over the demand series, and the gateway config (LiteLLM: order-based priority with rpm limits) that routes that way.
//
// Per interval of dt hours, with overflow o = max(0, demand − on-prem capacity × (1 − headroom)):
//   R reserved replicas serve min(o, R·r) and bill every hour at the reserved price;
//   on-demand replicas: n = the count that minimises n·replica-hour + the API cost of what n replicas leave; a
//     started replica runs (and bills) for at least min-hours, and serves nothing during its startup;
//   the API serves the rest at its token prices.
// R is chosen by trying every count from 0 to the peak need.

export function normalizeDemand(rows) {
  const pts = rows.map((r, i) => {
    const t = r.t ?? r.time ?? r.timestamp ?? r.hour ?? i;
    const ts = typeof t === 'number' ? t : Date.parse(t);
    return { t: Number.isFinite(ts) ? ts : i, rps: Number(r.rps ?? r.requests_per_s ?? r.value) };
  }).filter(p => Number.isFinite(p.rps) && p.rps >= 0).sort((a, b) => a.t - b.t);
  if (pts.length < 2) throw new Error('the demand series needs at least two points with rps');
  // the interval: the median spacing, in hours. Times are epoch milliseconds from 1e11 up (ISO dates parse to them;
  // 1e11 ms is March 1973), epoch seconds above 1e6 (a Prometheus export's timestamps; 1e11 s is past the year 5000,
  // the same cut as hybrid-tracing/src/token-limits.mjs), and hours below
  const gaps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const g = gaps[Math.floor(gaps.length / 2)], perHour = pts[0].t >= 1e11 ? 3.6e6 : pts[0].t > 1e6 ? 3600 : 1, dt = g / perHour;
  if (!(dt > 0)) throw new Error('the demand series has duplicate times');
  return { dt, rps: pts.map(p => p.rps) };
}

export const apiCostPerRequest = (api, isl, osl) => (isl * api.inPerMtok + osl * api.outPerMtok) / 1e6;

// the on-demand count for a load: whole replicas when a replica-hour costs less than the API for its load, and one
// more for the remainder when that remainder alone is worth a replica
export function onDemandCount(load, r, repHour, perReqHour) {
  if (!(r > 0) || load <= 0) return 0;
  let n = r * perReqHour > repHour ? Math.floor(load / r) : 0;
  const part = Math.min(r, load - n * r);
  if (part > 0 && part * perReqHour > repHour) n++;
  return n;
}

export function simulate({ demand, dt, onpremRps, gpu = null, reserved = 0, api, isl, osl, headroom = 0 }) {
  const cap = onpremRps * (1 - headroom), perReq = apiCostPerRequest(api, isl, osl), perReqHour = perReq * 3600;
  const r = gpu ? gpu.rpsPerReplica : 0;
  const odHour = gpu ? gpu.pricePerGpuHour * gpu.gpusPerReplica : 0;
  const resHour = gpu ? (gpu.reservedPricePerGpuHour ?? gpu.pricePerGpuHour) * gpu.gpusPerReplica : 0;
  const startH = gpu ? (gpu.startupMin || 0) / 60 : 0, minH = gpu ? Math.max(dt, gpu.minHours ?? 1) : 0;
  const o = { reservedCost: 0, onDemandCost: 0, apiCost: 0, onpremReq: 0, reservedReq: 0, onDemandReq: 0, apiReq: 0, peakOverflow: 0, peakOnDemand: 0, overflowHours: 0, replicaStarts: 0 };
  // per running on-demand replica: when it started and when its minimum run ends
  let up = [];
  demand.forEach((d, i) => {
    const now = i * dt, over = Math.max(0, d - cap);
    o.peakOverflow = Math.max(o.peakOverflow, over);
    if (over > 0) o.overflowHours += dt;
    o.onpremReq += Math.min(d, cap) * 3600 * dt;
    const viaRes = Math.min(over, reserved * r);
    o.reservedReq += viaRes * 3600 * dt; o.reservedCost += reserved * resHour * dt;
    let rest = over - viaRes;
    if (gpu) {
      let want = onDemandCount(rest, r, odHour, perReqHour);
      if (gpu.maxReplicas != null) want = Math.min(want, gpu.maxReplicas);
      // a replica inside its minimum run keeps running (and billing); one past it keeps running while still wanted,
      // rather than being stopped and started again with a fresh startup
      const inRun = up.filter(u => u.until > now + 1e-9), past = up.filter(u => u.until <= now + 1e-9);
      up = inRun.concat(past.slice(0, Math.max(0, want - inRun.length)));
      const fresh = Math.max(0, want - up.length);
      for (let k = 0; k < fresh; k++) up.push({ start: now, until: now + minH });
      o.replicaStarts += fresh;
      const running = up.length;
      o.peakOnDemand = Math.max(o.peakOnDemand, running);
      // a replica serves the part of the interval after its startup ends: a startup longer than the interval (an
      // 8-minute startup at 5-minute points) also takes from the intervals after the one it began in
      const capacity = up.reduce((a, u) => a + r * Math.min(1, Math.max(0, (now + dt - (u.start + startH)) / dt)), 0);
      const served = Math.min(rest, capacity);
      o.onDemandReq += served * 3600 * dt; o.onDemandCost += running * odHour * dt;
      rest -= served;
    }
    o.apiReq += rest * 3600 * dt; o.apiCost += rest * 3600 * dt * perReq;
  });
  o.total = o.reservedCost + o.onDemandCost + o.apiCost;
  return o;
}

// every strategy at its best reserved count, cheapest first
export function strategies({ demand, dt, onpremRps, gpus, api, isl, osl, headroom }) {
  const runs = [Object.assign({ strategy: `overflow to ${api.name}`, gpu: null, reserved: 0 }, simulate({ demand, dt, onpremRps, api, isl, osl, headroom }))];
  const peak = Math.max(...demand.map(d => Math.max(0, d - onpremRps * (1 - headroom))));
  for (const g of gpus) {
    let best = null;
    for (let R = 0; R <= Math.ceil(peak / g.rpsPerReplica); R++) {
      const s = simulate({ demand, dt, onpremRps, gpu: g, reserved: R, api, isl, osl, headroom });
      if (!best || s.total < best.total - 1e-9) best = Object.assign({ strategy: `${R ? `${R} reserved + ` : ''}on-demand ${g.name}, rest to ${api.name}`, gpu: g.name, reserved: R }, s);
    }
    runs.push(best);
  }
  return runs.sort((a, b) => a.total - b.total);
}

export function plan({ demand, dt, onpremRps, gpus = [], apis = [], isl, osl, headroom = 0.1, onpremReplicaHour = null, onpremRpsPerReplica = null }) {
  if (!apis.length) throw new Error('give at least one API to spill to (it also covers on-demand startups)');
  for (const g of gpus) for (const k of ['rpsPerReplica', 'pricePerGpuHour', 'gpusPerReplica']) if (!(g[k] > 0)) throw new Error(`GPU option ${g.name || '?'}: ${k} must be a positive number`);
  const year = 8760 / (demand.length * dt);
  const api = apis.reduce((a, b) => (apiCostPerRequest(b, isl, osl) < apiCostPerRequest(a, isl, osl) ? b : a));
  const runs = strategies({ demand, dt, onpremRps, gpus, api, isl, osl, headroom });
  for (const x of runs) for (const k of ['reservedCost', 'onDemandCost', 'apiCost', 'total']) x[k + 'PerYear'] = x[k] * year;
  const best = runs[0], all = demand.reduce((a, d) => a + d, 0) * 3600 * dt;
  const res = { hours: demand.length * dt, intervalHours: dt, api: api.name, apiCostPerRequest: apiCostPerRequest(api, isl, osl), capacityRps: onpremRps * (1 - headroom), runs, best, spilledShare: all ? (all - best.onpremReq) / all : 0 };
  if (onpremReplicaHour != null && onpremRpsPerReplica > 0) {
    const more = strategies({ demand, dt, onpremRps: onpremRps + onpremRpsPerReplica, gpus, api, isl, osl, headroom })[0];
    const saved = (best.total - more.total) * year, cost = onpremReplicaHour * 8760;
    res.oneMoreOnprem = { savedPerYear: saved, costPerYear: cost, worthIt: saved > cost };
  }
  return res;
}

// the LiteLLM model group (options in camelCase, as the command reads them): on-prem at order 1 with rpm limits at its SLO capacity, the cloud GPU replicas at order 2,
// the API last. The rpm limits only filter deployments under usage-based routing: with the default simple-shuffle,
// LiteLLM sends everything to order 1 whatever its rpm (measured in validation/hybrid-lab). Under usage-based-v2, a
// deployment over its rpm for the minute is skipped, the order filter falls through to the next order, and the limits
// are the spillover.
export function litellmConfig({ group, onprem, capacityRps, best, gpus, apis }) {
  const rpm = x => Math.max(1, Math.floor(x * 60));
  const sites = onprem.length ? onprem : [{ name: 'onprem', model: 'hosted_vllm/MODEL', apiBase: 'http://onprem-gateway/v1' }];
  const weight = sites.map(s => s.share ?? 1), wsum = weight.reduce((a, b) => a + b, 0);
  const list = sites.map((d, i) => ({ model_name: group, litellm_params: { model: d.model || 'hosted_vllm/MODEL', api_base: d.apiBase || `http://${d.name}/v1`, rpm: rpm(capacityRps * weight[i] / wsum), order: 1 }, model_info: { id: `${group}-${d.name}` } }));
  const g = best.gpu ? gpus.find(x => x.name === best.gpu) : null;
  if (g) list.push({ model_name: group, litellm_params: { model: g.model || 'hosted_vllm/MODEL', api_base: g.apiBase || `http://${g.name}/v1`, rpm: rpm(g.rpsPerReplica * Math.max(1, best.reserved + best.peakOnDemand)), order: 2 }, model_info: { id: `${group}-${g.name}` } });
  const api = apis.find(a => a.name === best.api) || apis[0];
  list.push({ model_name: group, litellm_params: Object.assign({ model: api.model || `openai/${group}` }, api.apiBase ? { api_base: api.apiBase } : {}, { api_key: api.apiKey || `os.environ/${api.name.toUpperCase().replace(/\W+/g, '_')}_API_KEY`, order: g ? 3 : 2 }), model_info: { id: `${group}-${api.name}` } });
  return { model_list: list, router_settings: { routing_strategy: 'usage-based-routing-v2', enable_pre_call_checks: true } };
}
