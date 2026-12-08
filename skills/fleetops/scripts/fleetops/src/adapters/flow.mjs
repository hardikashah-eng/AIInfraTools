// llm-d / Gateway API Inference Extension flow control (the endpoint picker's multi-tenant QoS) → `flow` records, one per
// pool and priority band over a window, and a QoS check on them.
//
// Flow control holds requests in priority bands (highest number first) and, within a band, shares capacity between
// fairness IDs (tenants). When the pool saturates it queues, then rejects or evicts. Its metrics say what happened per
// band and tenant; nothing joins that to what the fleet should do about it. This reads one /metrics scrape of the EPP
// (two for counter deltas) and says: which band lost requests while a lower band was served, whether shedding happened
// with the pool not saturated (limits, not GPUs), whether the pool had no endpoints (an outage, not backpressure),
// whether one tenant took more than its share of the drops, and whether queue TTLs evict what the wait needs.
//
// Metric names: llm-d router v1.1.0 exports them under llm_d_epp_ (pkg/epp/metrics/llm_d_router_metrics.go); the Gateway
// API Inference Extension docs list them under inference_extension_. Both are read:
//   flow_control_requests_total{outcome, priority, inference_pool}                                  counter
//   flow_control_request_queue_duration_seconds{fairness_id, priority, outcome, inference_pool, …}  histogram
//   flow_control_queue_size{fairness_id, priority, inference_pool, …}                               gauge
//   flow_control_pool_saturation{inference_pool}                                                    gauge (1.0 = gating set point)
// Outcomes (pkg/epp/flowcontrol/types/outcomes.go): Dispatched, RejectedCapacity, RejectedNoEndpoints, RejectedOther,
// EvictedTTL, EvictedNoEndpoints, EvictedContextCancelled, EvictedOther (older releases: Rejected, Evicted).
import { parsePrometheus } from '../../../gpu-health/src/ingest.mjs';

const PREFIXES = ['llm_d_epp_', 'inference_extension_'];
const base = name => { for (const p of PREFIXES) if (name.startsWith(p)) return name.slice(p.length); return null; };

// Outcome → what it means for the requester
export function outcomeClass(o) {
  const s = String(o || '');
  if (s === 'Dispatched') return 'dispatched';
  if (/NoEndpoints/.test(s)) return 'noEndpoints';
  if (/ContextCancelled/.test(s)) return 'cancelled';
  if (/^Evicted/.test(s)) return /TTL/.test(s) ? 'ttl' : 'evicted';
  if (/^Rejected/.test(s)) return /Capacity/.test(s) || s === 'Rejected' ? 'capacity' : 'rejected';
  return 'other';
}
// Requests the system dropped on its own account (not the client cancelling, not a pool with no endpoints)
const SHED = ['capacity', 'rejected', 'ttl', 'evicted'];

function quantile(buckets, q) {
  // buckets: [[le, cumulative count]] sorted by le, the last le = +Inf
  const total = buckets.length ? buckets[buckets.length - 1][1] : 0;
  if (!(total > 0)) return undefined;
  const rank = q * total;
  let prevLe = 0, prevC = 0;
  for (const [le, c] of buckets) {
    if (c >= rank) {
      if (!Number.isFinite(le)) return prevLe;
      return c === prevC ? le : prevLe + (le - prevLe) * (rank - prevC) / (c - prevC);
    }
    prevLe = le; prevC = c;
  }
  return prevLe;
}

// One scrape → the series this module reads, keyed by what they describe
function series(text) {
  const out = { requests: new Map(), qcount: new Map(), qbucket: new Map(), queue: new Map(), saturation: new Map() };
  for (const s of parsePrometheus(text)) {
    const b = base(s.name);
    if (!b || !b.startsWith('flow_control_')) continue;
    const l = s.labels, pool = l.inference_pool || l.name || 'default', pr = l.priority ?? '0';
    if (b === 'flow_control_requests_total') out.requests.set(JSON.stringify([pool, pr, l.outcome]), s.value);
    else if (b === 'flow_control_request_queue_duration_seconds_count') { const k = JSON.stringify([pool, pr, l.outcome, l.fairness_id ?? '']); out.qcount.set(k, (out.qcount.get(k) || 0) + s.value); }
    else if (b === 'flow_control_request_queue_duration_seconds_bucket' && l.outcome === 'Dispatched') { const k = JSON.stringify([pool, pr, l.le]); out.qbucket.set(k, (out.qbucket.get(k) || 0) + s.value); }
    else if (b === 'flow_control_queue_size') { const k = JSON.stringify([pool, pr]); out.queue.set(k, (out.queue.get(k) || 0) + s.value); }
    else if (b === 'flow_control_pool_saturation') out.saturation.set(pool, s.value);
  }
  return out;
}

// counter after - before; a counter that went down was reset: what it counts now is the delta
const delta = (a, b) => (b == null ? a : a >= b ? a - b : a);

// One EPP /metrics scrape (and optionally an earlier one) → flow records, one per pool and priority band.
//   before: the earlier scrape's text, for deltas; without it the counts are since the EPP started and windowS is unset
export function flowSnapshot(text, { before, windowS, t = Math.floor(Date.now() / 1000), pool: only } = {}) {
  const now = series(text), prev = before ? series(before) : null;
  const bands = new Map();
  const band = (pool, pr) => {
    const k = JSON.stringify([pool, pr]);
    if (!bands.has(k)) bands.set(k, { t, pool, priority: Number.isFinite(+pr) ? +pr : pr, byOutcome: {}, tenants: {}, source: 'llm-d-epp' });
    return bands.get(k);
  };
  // arrivals by outcome: the requests counter when it is there, else the queue-duration histogram's count
  const fromRequests = now.requests.size > 0;
  for (const [k, v] of fromRequests ? now.requests : now.qcount) {
    const [pool, pr, outcome] = JSON.parse(k);
    const d = delta(v, prev ? (fromRequests ? prev.requests : prev.qcount).get(k) : undefined);
    const b = band(pool, pr); b.byOutcome[outcome] = (b.byOutcome[outcome] || 0) + d;
  }
  // tenants (fairness IDs) only appear on the histogram
  for (const [k, v] of now.qcount) {
    const [pool, pr, outcome, fid] = JSON.parse(k);
    if (!fid) continue;
    const d = delta(v, prev ? prev.qcount.get(k) : undefined), ts = band(pool, pr).tenants;
    const x = ts[fid] || (ts[fid] = { arrivals: 0, dispatched: 0, shed: 0 });
    x.arrivals += d;
    const c = outcomeClass(outcome);
    if (c === 'dispatched') x.dispatched += d; else if (SHED.includes(c)) x.shed += d;
  }
  // the wait of dispatched requests, from the histogram's buckets over the window
  const buckets = new Map();
  for (const [k, v] of now.qbucket) {
    const [pool, pr, le] = JSON.parse(k), d = delta(v, prev ? prev.qbucket.get(k) : undefined), bk = JSON.stringify([pool, pr]);
    if (!buckets.has(bk)) buckets.set(bk, []);
    buckets.get(bk).push([le === '+Inf' ? Infinity : +le, d]);
  }
  for (const [k, q] of now.queue) { const [pool, pr] = JSON.parse(k); band(pool, pr).queued = q; }
  const out = [];
  for (const [k, b] of bands) {
    if (only && b.pool !== only) continue;
    const by = b.byOutcome, sum = cls => Object.entries(by).filter(([o]) => cls.includes(outcomeClass(o))).reduce((s, [, n]) => s + n, 0);
    b.arrivals = Object.values(by).reduce((s, n) => s + n, 0);
    b.dispatched = sum(['dispatched']); b.shed = sum(SHED); b.noEndpoints = sum(['noEndpoints']); b.cancelled = sum(['cancelled']);
    b.ttlEvicted = sum(['ttl']); b.capacityRejected = sum(['capacity']);
    const bk = buckets.get(k);
    const r4 = v => (v == null ? undefined : +v.toFixed(4));
    if (bk) { const sorted = bk.slice().sort((x, y) => x[0] - y[0]); b.waitP50 = r4(quantile(sorted, 0.5)); b.waitP99 = r4(quantile(sorted, 0.99)); }
    if (now.saturation.has(b.pool)) b.saturation = now.saturation.get(b.pool);
    if (windowS) b.windowS = windowS;
    if (!Object.keys(b.tenants).length) delete b.tenants;
    for (const f of ['waitP50', 'waitP99', 'windowS', 'queued']) if (b[f] === undefined) delete b[f];
    out.push(b);
  }
  return out.sort((a, b) => a.pool.localeCompare(b.pool) || (+b.priority - +a.priority));
}

// The QoS check: findings, worst first, each with the evidence and the action that fits it.
//   flows: flow records of one window (several pools and bands)
export function qosCheck(flows, { headroom = 0.8, ttlShare = 0.05, unfair = 2, minShed = 10 } = {}) {
  const findings = [], pools = new Map();
  for (const f of flows) { if (!pools.has(f.pool)) pools.set(f.pool, []); pools.get(f.pool).push(f); }
  const pct = (a, b) => (b > 0 ? Math.round(100 * a / b) : 0);
  for (const [pool, bands] of pools) {
    bands.sort((a, b) => +b.priority - +a.priority);
    const sat = bands.find(b => b.saturation != null)?.saturation;
    const noEp = bands.reduce((s, b) => s + (b.noEndpoints || 0), 0);
    if (noEp > 0) findings.push({ pool, rule: 'no-endpoints', severity: 'critical', count: noEp,
      summary: `${noEp} request(s) failed because the pool had no ready endpoints (503, not backpressure)`,
      action: 'an availability problem: check why the pool has no ready pods (scaled to zero, crash loop, GPU or node fault) before touching flow-control limits' });
    // a band losing requests while a lower band is served: its own limits are too small for what it is given
    for (let i = 0; i < bands.length; i++) {
      const hi = bands[i];
      if (!(hi.shed > 0)) continue;
      const served = bands.slice(i + 1).filter(lo => lo.dispatched > 0);
      if (served.length) findings.push({ pool, rule: 'priority-inversion', severity: 'high', priority: hi.priority, count: hi.shed,
        summary: `priority ${hi.priority} lost ${hi.shed} request(s) (${pct(hi.shed, hi.arrivals)}% of its arrivals) while lower priorit${served.length > 1 ? 'ies' : 'y'} ${served.map(b => b.priority).join(', ')} had ${served.reduce((s, b) => s + b.dispatched, 0)} dispatched`,
        action: `raise priority ${hi.priority}'s band capacity (or lower the lower bands'): its band limit, not the pool, is shedding it` });
    }
    const shed = bands.reduce((s, b) => s + (b.shed || 0), 0), cap = bands.reduce((s, b) => s + (b.capacityRejected || 0) + (b.ttlEvicted || 0), 0);
    if (cap > 0 && sat != null && sat < headroom) findings.push({ pool, rule: 'shed-with-headroom', severity: 'high', count: cap, saturation: sat,
      summary: `${cap} request(s) rejected at capacity or evicted at TTL while the pool's saturation is ${sat.toFixed(2)} (gating starts at 1.0)`,
      action: 'the queue limits or TTLs are tighter than the GPUs: raise them before adding replicas (saturation is the value at the scrape: confirm over the window)' });
    if (sat != null && sat >= 1 && shed > 0) findings.push({ pool, rule: 'saturated', severity: 'medium', count: shed, saturation: sat,
      summary: `the pool is past its gating point (saturation ${sat.toFixed(2)}) and shed ${shed} request(s)`,
      action: 'capacity, not configuration: add replicas or move a lower band elsewhere; fleetops serving capacity says what fits' });
    for (const b of bands) {
      if (b.arrivals > 0 && b.ttlEvicted / b.arrivals >= ttlShare) findings.push({ pool, rule: 'ttl-evictions', severity: 'medium', priority: b.priority, count: b.ttlEvicted,
        summary: `priority ${b.priority}: ${pct(b.ttlEvicted, b.arrivals)}% of requests waited past their TTL${b.waitP99 != null ? ` (dispatched requests waited up to ${b.waitP99.toFixed(2)} s at p99)` : ''}`,
        action: 'either give this band more capacity or a longer queue TTL; evicting after the wait wastes the wait' });
      if (b.arrivals > 0 && b.cancelled / b.arrivals >= ttlShare) findings.push({ pool, rule: 'client-cancels', severity: 'low', priority: b.priority, count: b.cancelled,
        summary: `priority ${b.priority}: ${pct(b.cancelled, b.arrivals)}% of requests were cancelled by the client while queued`,
        action: 'clients time out before dispatch: their timeout is shorter than the queue wait; align the two or shed sooner' });
      // one tenant taking more than its share of the drops in a band
      const ten = Object.entries(b.tenants || {}), tShed = ten.reduce((s, [, x]) => s + x.shed, 0), tArr = ten.reduce((s, [, x]) => s + x.arrivals, 0);
      if (ten.length >= 2 && tShed >= minShed) for (const [id, x] of ten) {
        const shedShare = x.shed / tShed, arrShare = x.arrivals / tArr;
        if (x.shed >= minShed && arrShare > 0 && shedShare >= unfair * arrShare) findings.push({ pool, rule: 'unfair-shedding', severity: 'medium', priority: b.priority, tenant: id, count: x.shed,
          summary: `priority ${b.priority}: tenant ${id} sent ${pct(x.arrivals, tArr)}% of the requests and took ${pct(x.shed, tShed)}% of the drops`,
          action: `check the band's fairness policy and ${id}'s per-flow limit: it is being shed out of proportion` });
      }
    }
  }
  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}
