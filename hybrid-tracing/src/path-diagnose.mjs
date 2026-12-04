const nonnegative = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const ms = x => nonnegative(x) ? x : null;
const numeric = x => typeof x === 'number' || (typeof x === 'string' && x.trim()) ? ms(Number(x)) : null;
const str = x => typeof x === 'string' && x.length ? x : null;

function attributes(items) {
  return Object.fromEntries((items ?? []).map(({ key, value }) =>
    [key, value?.stringValue ?? value?.doubleValue ?? value?.intValue]));
}
function interval(start, end) {
  if (typeof start !== 'string' || typeof end !== 'string' || !/^\d+$/.test(start) || !/^\d+$/.test(end)) return null;
  return ms(Number(BigInt(end) - BigInt(start)) / 1e6);
}
function eventTime(span, name) {
  return span.events?.find(e => e.name === name)?.timeUnixNano;
}

// Walk span ancestry rather than merging all attributes in a trace. Timing differences below use
// timestamps from the same span/host. Delivery needs an explicit measurement, not a residual.
export function requestsFromPathOtlp(batches) {
  if (!Array.isArray(batches)) throw new Error('otlp must be an array of OTLP/JSON envelopes');
  const traces = new Map();
  for (const batch of batches) for (const resource of batch?.resourceSpans ?? []) for (const scope of resource.scopeSpans ?? []) {
    const tags = attributes(resource.resource?.attributes);
    for (const span of scope.spans ?? []) {
      if (!str(span.traceId) || !str(span.spanId)) continue;
      if (!traces.has(span.traceId)) traces.set(span.traceId, new Map());
      traces.get(span.traceId).set(span.spanId, { span, tags, attrs: attributes(span.attributes) });
    }
  }

  const requests = [];
  const role = entry => entry.attrs['aiinfra.path.role'];
  for (const [traceId, index] of traces) {
    const entries = [...index.values()];
    const roots = entries.filter(e => role(e) === 'request');
    if (roots.length !== 1) continue;
    const root = roots[0].span;
    const descends = (entry, ancestor, stopAtAttempt = false) => {
      const seen = new Set();
      for (let id = entry.span.parentSpanId; id && !seen.has(id);) {
        if (id === ancestor) return true;
        seen.add(id);
        const parent = index.get(id);
        if (!parent || (stopAtAttempt && role(parent) === 'attempt')) return false;
        id = parent.span.parentSpanId;
      }
      return false;
    };
    const attempts = entries.filter(e => role(e) === 'attempt' && descends(e, root.spanId, true)).map(e => {
      const span = e.span;
      const engines = entries.filter(x => role(x) === 'engine' && descends(x, span.spanId, true));
      const engine = engines.length === 1 ? engines[0] : null;
      return {
        id: span.spanId,
        order: numeric(e.attrs['aiinfra.path.attempt_order']),
        site: e.attrs['aiinfra.path.site'] ?? engine?.tags['site'] ?? null,
        replica: engine?.tags['k8s.pod.name'] ?? engine?.attrs['k8s.pod.name'] ?? null,
        outcome: e.attrs['aiinfra.path.outcome'],
        elapsedMs: interval(span.startTimeUnixNano, span.endTimeUnixNano),
        engineFirstContentMs: engine ? interval(engine.span.startTimeUnixNano, eventTime(engine.span, 'aiinfra.first_content')) : null,
        queueMs: numeric(engine?.attrs['aiinfra.path.queue_ms']),
        deliveryMs: numeric(e.attrs['aiinfra.path.delivery_ms']),
        transport: {
          pathId: e.attrs['aiinfra.path.transport.path_id'],
          rttMs: numeric(e.attrs['aiinfra.path.transport.rtt_ms']),
          retransmits: numeric(e.attrs['aiinfra.path.transport.retransmits']),
          source: e.attrs['aiinfra.path.transport.source'],
        },
      };
    });
    const ordered = attempts.every(a => Number.isSafeInteger(a.order) && a.order >= 0)
      && new Set(attempts.map(a => a.order)).size === attempts.length;
    if (ordered) attempts.sort((a, b) => a.order - b.order);
    requests.push({
      id: traceId, ordered: ordered || attempts.length <= 1,
      clientFirstContentMs: interval(root.startTimeUnixNano, eventTime(root, 'aiinfra.first_content')),
      attempts,
    });
  }
  return requests;
}

// No request or response bodies. Unknown is deliberate when critical evidence is absent.
export function diagnosePaths(requests, { thresholdMs = 100, sloMs = null } = {}) {
  if (!Array.isArray(requests)) throw new Error('requests must be an array');
  if (!nonnegative(thresholdMs) || thresholdMs === 0 || (sloMs !== null && (!nonnegative(sloMs) || sloMs === 0))) {
    throw new Error('thresholdMs and sloMs must be positive numbers');
  }
  const ids = new Set();
  return requests.map(r => {
    if (!str(r?.id) || ids.has(r.id)) throw new Error('request IDs must be nonempty and unique');
    ids.add(r.id);
    const attempts = (Array.isArray(r.attempts) ? r.attempts : []).map(a => ({
      id: str(a?.id), site: str(a?.site), replica: str(a?.replica),
      outcome: ['failed', 'succeeded', 'canceled'].includes(a?.outcome) ? a.outcome : 'unknown',
      elapsedMs: ms(a?.elapsedMs), engineFirstContentMs: ms(a?.engineFirstContentMs), deliveryMs: ms(a?.deliveryMs),
      queueMs: ms(a?.queueMs),
      transport: a?.transport ? {
        pathId: str(a.transport.pathId), source: str(a.transport.source),
        rttMs: ms(a.transport.rttMs), retransmits: ms(a.transport.retransmits),
      } : null,
    }));
    const clientFirstContentMs = ms(r.clientFirstContentMs);
    const successes = attempts.filter(a => a.outcome === 'succeeded');
    const valid = attempts.length > 0 && attempts.every(a => a.id && a.site)
      && new Set(attempts.map(a => a.id)).size === attempts.length && r.ordered !== false;
    const winner = valid && successes.length === 1 && attempts.at(-1) === successes[0] ? successes[0] : null;
    const failed = winner && attempts.slice(0, -1).every(a => a.outcome === 'failed' && a.elapsedMs !== null)
      ? attempts.slice(0, -1).reduce((sum, a) => sum + a.elapsedMs, 0) : null;
    const candidates = [];
    const gaps = [];
    if (clientFirstContentMs === null) gaps.push('missing client first-content observation');
    if (!winner) gaps.push('missing, ambiguous or unordered serving attempt evidence');
    if (winner && winner.engineFirstContentMs === null) gaps.push('missing engine first-content observation');
    if (winner && winner.deliveryMs === null) gaps.push('missing independently measured delivery timing');
    if (winner && failed === null) gaps.push('missing ordered failed-attempt timing');
    const known = winner && failed !== null && winner.engineFirstContentMs !== null && winner.deliveryMs !== null;
    if (known && clientFirstContentMs !== null) {
      const measuredMs = failed + winner.engineFirstContentMs + winner.deliveryMs;
      if (measuredMs > clientFirstContentMs + 5) gaps.push('timings overlap or disagree with the client clock');
      else {
        if (winner.engineFirstContentMs >= thresholdMs) candidates.push({ layer: 'engine', ms: winner.engineFirstContentMs });
        if (winner.deliveryMs >= thresholdMs) candidates.push({ layer: 'delivery', ms: winner.deliveryMs });
        if (failed >= thresholdMs) candidates.push({ layer: 'fallback', ms: failed });
        if (clientFirstContentMs - measuredMs >= thresholdMs) gaps.push('unexplained time before client first content');
      }
    }
    candidates.sort((a, b) => b.ms - a.ms);
    return {
      id: r.id, clientFirstContentMs,
      slo: sloMs === null || clientFirstContentMs === null ? 'unknown' : clientFirstContentMs <= sloMs ? 'met' : 'missed',
      diagnosis: gaps.length ? 'unknown' : candidates.length > 1 ? 'multiple' : candidates[0]?.layer ?? 'no-large-component',
      candidates, gaps, attempts, failedAttemptMs: failed,
    };
  });
}
