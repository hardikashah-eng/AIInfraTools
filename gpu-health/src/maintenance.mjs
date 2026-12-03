// Historical, read-only screening. No score is a failure probability or an automated remediation decision.
const HOUR = 3600;
const finite = Number.isFinite;
const valid = (v, lo, hi) => finite(v) && v >= lo && v <= hi;
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2 : null; };
const keyOf = s => JSON.stringify([s.site || '', s.uuid || [s.node, String(s.gpu)]]);
const DEFAULTS = { hours: 24, maxGapS: 900, minSamples: 3, minHourCoverage: .5, eccPerHour: 10,
  tempOverPeersC: 8, tempRiseC: 5, memoryFraction: .95, ncclRepeat: 2, persistence: 3 };
const pressure = s => valid(s.memUsedGB, 0, 100000) && valid(s.memTotalGB, .01, 100000) && s.memUsedGB <= s.memTotalGB
  ? s.memUsedGB / s.memTotalGB : null;
function counter(samples, field, maxGap) {
  let delta = 0, seconds = 0, resets = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i], dt = b.t - a.t;
    if (dt <= 0 || dt > maxGap || !Number.isSafeInteger(a[field]) || !Number.isSafeInteger(b[field]) || a[field] < 0 || b[field] < 0) continue;
    if (b[field] < a[field]) { resets++; continue; }
    delta += b[field] - a[field]; seconds += dt;
  }
  return { delta: seconds ? delta : null, rate: seconds ? delta * HOUR / seconds : null, observedSeconds: seconds, resets };
}
const sameLoad = (a, b) => a.sku && a.sku === b.sku && valid(a.powerW, 1, 5000) && valid(b.powerW, 1, 5000) &&
  Math.abs(a.powerW - b.powerW) <= .15 * a.powerW && pressure(a) != null && pressure(b) != null && Math.abs(pressure(a) - pressure(b)) <= .15;
const recentPersistent = (windows, field, n) => windows.slice(-4).filter(w => w[field] === true).length >= n;
export function maintenance(samples, events = [], options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const now = cfg.now;
  if (!finite(now) || !Number.isInteger(cfg.hours) || cfg.hours < 4 || cfg.hours > 720 ||
      !valid(cfg.maxGapS, 1, HOUR) || !Number.isInteger(cfg.minSamples) || cfg.minSamples < 2 ||
      !valid(cfg.minHourCoverage, .1, 1) || !valid(cfg.eccPerHour, .01, 1e9) ||
      !valid(cfg.tempOverPeersC, .1, 100) || !valid(cfg.tempRiseC, .1, 100) ||
      !valid(cfg.memoryFraction, .01, 1) || !Number.isInteger(cfg.ncclRepeat) || cfg.ncclRepeat < 2 ||
      !Number.isInteger(cfg.persistence) || cfg.persistence < 1 || cfg.persistence > 4) throw new Error('invalid maintenance options (explicit epoch-second now required)');
  const from = Math.floor(now / HOUR) * HOUR - cfg.hours * HOUR, end = Math.floor(now / HOUR) * HOUR;
  const groups = new Map(), duplicates = new Set();
  for (const s of samples) {
    if (!finite(s.t) || typeof s.node !== 'string' || !s.node || s.gpu == null) throw new Error('sample needs t, node, gpu');
    if (s.t < from || s.t >= end) continue;
    const k = keyOf(s), d = JSON.stringify([k, s.t]);
    if (duplicates.has(d)) throw new Error('duplicate GPU timestamp; normalize repeated exporter labels before analysis');
    duplicates.add(d);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const ids = new Set(), faults = new Map(), ambiguous = [];
  for (const e of events) {
    if (typeof e.id !== 'string' || !e.id || !finite(e.t) || typeof e.kind !== 'string') throw new Error('NCCL event needs id, t, kind');
    if (ids.has(e.id)) throw new Error('duplicate NCCL event id: ' + e.id);
    ids.add(e.id);
    if (e.t < from || e.t >= end) continue;
    // A failing rank or collective is not a failed GPU. Only caller-supplied direct device evidence can correlate.
    if (e.attribution !== 'device-evidence' || !e.evidenceRef || !e.node || e.gpu == null || !groups.has(keyOf(e))) {
      ambiguous.push({ id: e.id, t: e.t, kind: e.kind, node: e.node || null, reason: 'unattributed collective/network/software/device fault' });
      continue;
    }
    const k = keyOf(e); if (!faults.has(k)) faults.set(k, []); faults.get(k).push(e);
  }
  const buckets = new Map(), cohortIndex = new Map();
  const cohortKey = s => JSON.stringify([s.site || '', s.node, s.job || '', s.sku || '', Math.floor(s.t / HOUR) * HOUR]);
  for (const [k, ss] of groups) {
    ss.sort((a, b) => a.t - b.t);
    const byHour = new Map();
    for (const s of ss) { const h = Math.floor(s.t / HOUR) * HOUR; if (!byHour.has(h)) byHour.set(h, []); byHour.get(h).push(s);
      if (s.job && s.sku) { const ck = cohortKey(s); if (!cohortIndex.has(ck)) cohortIndex.set(ck, new Map()); const peers = cohortIndex.get(ck); if (!peers.has(k)) peers.set(k, []); peers.get(k).push(s); }
    }
    buckets.set(k, byHour);
  }
  const rows = [];
  for (const [k, ss] of groups) {
    const windows = [], last = ss.at(-1), stale = now - last.t > cfg.maxGapS + (now - end);
    const byHour = buckets.get(k);
    // One representative per completed historical hour limits the cost of self-comparison.
    const historical = [...byHour.values()].filter(a => a.length >= cfg.minSamples && a.at(-1).t - a[0].t >= HOUR * cfg.minHourCoverage)
      .map(a => a[Math.floor(a.length / 2)]);
    for (let h = from; h < end; h += HOUR) {
      const a = byHour.get(h) || [];
      const observed = a.length >= cfg.minSamples && a.at(-1).t - a[0].t >= HOUR * cfg.minHourCoverage &&
        a.slice(1).every((s, i) => s.t - a[i].t <= cfg.maxGapS);
      if (!observed) { windows.push({ from: h, observed: false }); continue; }
      const ecc = counter(a, 'eccSbeTotal', cfg.maxGapS);
      const db = counter(a, 'eccDbeTotal', cfg.maxGapS);
      const eccObserved = ecc.observedSeconds >= HOUR * cfg.minHourCoverage;
      const temp = median(a.filter(s => valid(s.tempC, 0, 150)).map(s => s.tempC));
      const hbm = median(a.filter(s => valid(s.memTempC, 0, 150)).map(s => s.memTempC));
      const mem = median(a.map(pressure).filter(v => v != null));
      const peerDelta = [], hbmDelta = [], selfDelta = [];
      for (const s of a) {
        const peers = [];
        for (const [pk, ps] of cohortIndex.get(cohortKey(s)) || []) {
          if (pk === k) continue;
          // Same node, site, workload, SKU and comparable power/memory. Never compare unrelated peers.
          const p = ps.filter(x => x.site === s.site && x.node === s.node && s.job && x.job === s.job &&
            sameLoad(s, x) && Math.abs(x.t - s.t) <= cfg.maxGapS / 2)
            .sort((x, y) => Math.abs(x.t - s.t) - Math.abs(y.t - s.t))[0];
          if (p) peers.push(p);
        }
        const pt = peers.filter(p => valid(p.tempC, 0, 150)).map(p => p.tempC);
        const ph = peers.filter(p => valid(p.memTempC, 0, 150)).map(p => p.memTempC);
        if (pt.length >= 2 && valid(s.tempC, 0, 150)) peerDelta.push(s.tempC - median(pt));
        if (ph.length >= 2 && valid(s.memTempC, 0, 150)) hbmDelta.push(s.memTempC - median(ph));
        // Historical comparison uses earlier complete hours only, at similar power/memory and same workload.
        const past = historical.filter(p => p.t < h - 4 * HOUR && p.job && p.job === s.job && sameLoad(s, p) && valid(p.tempC, 0, 150));
        if (past.length >= cfg.minSamples && valid(s.tempC, 0, 150)) selfDelta.push(s.tempC - median(past.map(p => p.tempC)));
      }
      const peer = median(peerDelta), hbmPeer = median(hbmDelta), rise = median(selfDelta);
      windows.push({ from: h, observed: true, samples: a.length, tempC: temp, memTempC: hbm, memoryFraction: mem,
        correctedEcc: ecc, uncorrectedEcc: db, tempOverPeersC: peer, hbmOverPeersC: hbmPeer, tempRiseC: rise,
        eccHigh: eccObserved ? ecc.rate >= cfg.eccPerHour : null,
        thermalHigh: peerDelta.length >= cfg.minSamples || hbmDelta.length >= cfg.minSamples || selfDelta.length >= cfg.minSamples ?
          (peerDelta.length >= cfg.minSamples && peer >= cfg.tempOverPeersC || hbmDelta.length >= cfg.minSamples && hbmPeer >= cfg.tempOverPeersC || selfDelta.length >= cfg.minSamples && rise >= cfg.tempRiseC) : null,
        memoryHigh: a.filter(s => pressure(s) != null).length >= cfg.minSamples ? mem >= cfg.memoryFraction : null });
    }
    const recent = windows.slice(-4), observedHours = windows.filter(w => w.observed).length;
    const ecc = recentPersistent(windows, 'eccHigh', cfg.persistence);
    const thermal = recentPersistent(windows, 'thermalHigh', cfg.persistence);
    const memory = recentPersistent(windows, 'memoryHigh', cfg.persistence);
    const nccl = faults.get(k) || [];
    const uncorrected = counter(ss, 'eccDbeTotal', cfg.maxGapS);
    const sbe = counter(ss, 'eccSbeTotal', cfg.maxGapS);
    const signals = [ecc && 'persistent corrected ECC rate', thermal && 'persistent load-matched thermal anomaly',
      nccl.length >= cfg.ncclRepeat && 'repeated device-correlated NCCL events'].filter(Boolean);
    const confirmed = uncorrected.delta > 0;
    const signalEpisodes = field => { let n = 0, active = false; for (const w of windows) { if (w[field] === true && !active) { n++; active = true; } else if (w[field] === false) active = false; } return n; };
    const recurrence = { correctedEccEpisodes: signalEpisodes('eccHigh'), thermalEpisodes: signalEpisodes('thermalHigh'), deviceCorrelatedNcclIncidents: nccl.length };
    const recurringWarnings = recurrence.correctedEccEpisodes >= 2 || recurrence.thermalEpisodes >= 2 || nccl.length >= cfg.ncclRepeat;
    const coverage = { correctedEccHours: windows.filter(w => typeof w.eccHigh === 'boolean').length,
      thermalComparisonHours: windows.filter(w => typeof w.thermalHigh === 'boolean').length,
      memoryHours: windows.filter(w => typeof w.memoryHigh === 'boolean').length };
    const historicalWatch = nccl.length >= cfg.ncclRepeat;
    const ready = !stale && recent.filter(w => w.observed).length >= cfg.persistence;
    const score = (ecc ? 35 : 0) + (thermal ? 30 : 0) + (historicalWatch ? 25 : 0);
    const sufficientSignals = recent.filter(w => typeof w.eccHigh === 'boolean').length >= cfg.persistence && recent.filter(w => typeof w.thermalHigh === 'boolean').length >= cfg.persistence;
    const risk = confirmed ? 'confirmed-hardware-fault-signal' : !ready ? 'insufficient-telemetry' :
      score >= 60 ? 'high' : score >= 25 || recurringWarnings ? 'watch' : !sufficientSignals ? 'partial-telemetry' : 'no-persistent-signal';
    rows.push({ key: k, site: last.site || null, node: last.node, gpu: String(last.gpu), uuid: last.uuid || null,
      identityBasis: last.uuid ? 'device-uuid' : 'node-slot; replacement may alias history', sku: last.sku || null,
      risk, score: confirmed ? 100 : ready && (score > 0 || sufficientSignals) ? score : null, signals, observedHours, expectedHours: cfg.hours, stale,
      metricCoverage: coverage, recurrence, flakinessScreen: recurringWarnings ? 'recurrent-warning-candidate' : 'no-observed-recurrence',
      correctedEcc: sbe, uncorrectedEcc: uncorrected, ncclCorrelatedEvents: nccl.map(e => ({ id: e.id, t: e.t, kind: e.kind, evidenceRef: e.evidenceRef })),
      memoryPressure: memory, memoryInterpretation: memory ? 'capacity/workload pressure; not hardware-failure evidence' : 'no persistent observed pressure',
      recommendation: confirmed ? 'operator review of uncorrectable ECC; follow vendor diagnostic policy' :
        risk === 'high' || risk === 'watch' ? 'schedule diagnostic and inspect cooling/fabric/job evidence; no automatic drain' :
        !ready || risk === 'partial-telemetry' ? 'restore or enrich telemetry before interpreting risk' : memory ? 'inspect KV cache, allocator and OOM events' : 'continue observation',
      windows });
  }
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.key.localeCompare(b.key));
  return { schema: 'aiinfra.maintenance.v1', from, to: end, generatedAt: now,
    scoreBasis: 'heuristic screening score, not calibrated failure probability; no automatic actions',
    thresholds: cfg, devices: rows, ambiguousNcclEvents: ambiguous,
    totals: { devices: rows.length, confirmedFaultSignals: rows.filter(r => r.risk === 'confirmed-hardware-fault-signal').length,
      high: rows.filter(r => r.risk === 'high').length, watch: rows.filter(r => r.risk === 'watch').length,
      insufficientTelemetry: rows.filter(r => ['insufficient-telemetry', 'partial-telemetry'].includes(r.risk)).length,
      recurrentWarningCandidates: rows.filter(r => r.flakinessScreen === 'recurrent-warning-candidate').length, memoryPressure: rows.filter(r => r.memoryPressure).length,
      ambiguousNccl: ambiguous.length } };
}
