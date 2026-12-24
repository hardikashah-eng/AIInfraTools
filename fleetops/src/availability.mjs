// Availability per gateway model against an SLO: how many requests succeeded, how much of the error budget is spent,
// and which days spent it.
//
// Reads `gateway` records. Counts are exact when the records carry `requests` and `failed` (the SwissAI and GenTD26
// importers, and anything else that counts); otherwise they are estimated from rate × window and failRate, and the
// result says so. Availability here is the share of requests that did not fail at the gateway; it says nothing about
// answer quality, and a request that never finished is not a failure unless the source marked it failed.
//
// Three kinds of model are kept apart rather than judged:
//   - never served: every request failed (a misspelled model name, a model that was never deployed). Its "0%" is a
//     client or configuration problem, not an outage of something that worked, so it is listed, not averaged in;
//   - low volume: fewer than `minRequests` requests in the range; too few to hold to an SLO;
//   - the rest are judged against the SLO.
//
// A period (day or hour) whose records counted no requests (an idle hour written as rate 0 or requests 0) spent no
// budget and has no availability: it stays in `periods` with `idle: true` and null availability and burn rate, and is
// never one of the `worst`. A model with no requests at all is low volume, whatever `minRequests` says.
//
// Availabilities are kept to six decimals (0.0001%) and compared with the SLO before rounding: at four, a model with 4
// failures in 100,000 requests read 1 (100%), a breached model read exactly its 99.99% SLO, and a day just below a
// 99.99% SLO rounded up to it and was never one of the `worst`.

const round = (v, d = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const ratio = v => round(v, 6);
const DAY = 86400;

function countsOf(r) {
  if (Number.isFinite(r.requests)) {
    const failed = Number.isFinite(r.failed) ? r.failed : Number.isFinite(r.failRate) ? Math.round(r.failRate * r.requests) : null;
    return failed == null ? null : { n: r.requests, f: failed, exact: Number.isFinite(r.failed) };
  }
  if (Number.isFinite(r.rate) && Number.isFinite(r.failRate)) {
    const n = r.rate * (r.windowS || 60);
    return { n, f: r.failRate * n, exact: false };
  }
  return null;
}

// records: gateway records (any order). slo: target availability (0.995 or 99.5). by: 'day' | 'hour' | null.
export function availability(records, { slo = 0.995, minRequests = 200, by = 'day', gateway } = {}) {
  const target = slo > 1 ? slo / 100 : slo;
  if (!(target > 0 && target < 1)) throw new Error(`the SLO must be between 0 and 1 (or 0 and 100 %), got ${slo}`);
  const bucketS = by === 'hour' ? 3600 : by === 'day' ? DAY : null;
  const pools = new Map();
  let skipped = 0;
  for (const r of records) {
    if (gateway && r.gateway !== gateway) continue;
    const c = countsOf(r);
    if (!c) { skipped++; continue; }
    const key = `${r.gateway}/${r.model}`;
    let p = pools.get(key);
    if (!p) pools.set(key, p = { pool: key, gateway: r.gateway, model: r.model, n: 0, f: 0, exact: true, from: Infinity, to: -Infinity, buckets: new Map() });
    p.n += c.n; p.f += c.f; p.exact = p.exact && c.exact;
    const t0 = r.t - (r.windowS || 60);
    p.from = Math.min(p.from, t0); p.to = Math.max(p.to, r.t);
    if (bucketS) {
      const b = Math.floor(t0 / bucketS) * bucketS, x = p.buckets.get(b) || { n: 0, f: 0 };
      x.n += c.n; x.f += c.f; p.buckets.set(b, x);
    }
  }
  const judged = [], neverServed = [], lowVolume = [];
  for (const p of pools.values()) {
    const base = { pool: p.pool, gateway: p.gateway, model: p.model, requests: round(p.n, 1), failed: round(p.f, 1), exact: p.exact, from: p.from, to: p.to };
    if (p.n > 0 && p.f >= p.n - 1e-9) { neverServed.push(base); continue; }
    if (p.n < minRequests || !(p.n > 0)) { lowVolume.push(Object.assign(base, { availability: ratio(1 - p.f / p.n) })); continue; }
    const avail = 1 - p.f / p.n, allowed = (1 - target) * p.n;
    const buckets = [...p.buckets.entries()].sort((a, b) => a[0] - b[0]);
    const periods = buckets.map(([t, x]) => x.n > 0
      ? { t, requests: round(x.n, 1), failed: round(x.f, 1), availability: ratio(1 - x.f / x.n), budgetSpent: round(x.f / allowed), burnRate: round((x.f / x.n) / (1 - target), 2) }
      : { t, requests: 0, failed: round(x.f, 1), availability: null, budgetSpent: 0, burnRate: null, idle: true });
    // below the SLO before rounding, so a period just under it is not rounded up over it
    const below = periods.filter((x, i) => buckets[i][1].n > 0 && 1 - buckets[i][1].f / buckets[i][1].n < target);
    judged.push(Object.assign(base, { availability: ratio(avail), slo: target, met: avail >= target, errorBudget: round(allowed, 1),
      budgetSpent: round(p.f / allowed, 3), periods,
      worst: below.sort((a, b) => b.failed - a.failed).slice(0, 5) }));
  }
  judged.sort((a, b) => b.requests - a.requests);
  neverServed.sort((a, b) => b.requests - a.requests);
  lowVolume.sort((a, b) => b.requests - a.requests);
  const sum = (xs, k) => xs.reduce((t, x) => t + x[k], 0);
  const n = sum(judged, 'requests'), f = sum(judged, 'failed');
  return {
    slo: target, by: bucketS ? by : null, minRequests,
    fleet: { models: judged.length, requests: round(n, 1), failed: round(f, 1), availability: n ? ratio(1 - f / n) : null, met: judged.filter(x => x.met).length, breached: judged.filter(x => !x.met).length,
      withAll: (() => { const N = n + sum(neverServed, 'requests') + sum(lowVolume, 'requests'), F = f + sum(neverServed, 'failed') + sum(lowVolume, 'failed'); return { requests: round(N, 1), failed: round(F, 1), availability: N ? ratio(1 - F / N) : null }; })() },
    models: judged, neverServed, lowVolume, skipped, exact: judged.every(x => x.exact) && neverServed.every(x => x.exact),
  };
}
