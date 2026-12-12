import { isDeepStrictEqual } from 'node:util';

// Metadata-only adapter for the documented LiteLLM OTel v2 gateway span tree.
const ROUTES = /^POST \/(?:v1\/)?(?:chat\/completions|completions|responses)(?:\/)?$/;
const OP = new Set(['chat', 'text_completion', 'generate_content', 'responses']);
const text = x => typeof x === 'string' && x.length > 0;
const attrs = a => Object.fromEntries((a ?? []).map(({key, value}) =>
  [key, value?.stringValue ?? value?.intValue ?? value?.doubleValue]));
const nano = x => typeof x === 'string' && /^\d{1,21}$/.test(x) ? BigInt(x) : null;
const duration = (a,b) => a !== null && b !== null && b >= a ? Number(b-a)/1e6 : null;
const role = e => e.a['aiinfra.path.role'];
const marker = (e, name) => nano(e.s.events?.find(event => event.name === name)?.timeUnixNano);
const timing = x => (typeof x === 'number' || (text(x) && x.trim())) && Number.isFinite(Number(x)) && Number(x) >= 0
  ? Number(x) : null;
const failed = e => [2, '2', 'STATUS_CODE_ERROR'].includes(e.s.status?.code) || text(e.a['error.type']);
const ok = e => [1, '1', 'STATUS_CODE_OK'].includes(e.s.status?.code);
const finished = e => e.s.attributes?.some(a => a.key === 'gen_ai.response.finish_reasons' &&
  a.value?.arrayValue?.values?.some(v => ['stop','length','tool_calls','content_filter','function_call'].includes(v.stringValue)));

export function importLiteLLM(batches, { service = 'litellm', sites = {} } = {}) {
  if (!Array.isArray(batches) || !text(service) || !sites || typeof sites !== 'object' || Array.isArray(sites) ||
      !Object.values(sites).every(text)) throw new Error('expected OTLP envelopes, gateway service name and destination-to-site map');
  const traces = new Map(), conflictingTraces = new Set();
  for (const b of batches) for (const resource of b?.resourceSpans ?? []) for (const scope of resource.scopeSpans ?? []) {
    const tags = attrs(resource.resource?.attributes);
    for (const s of scope.spans ?? []) {
      if (!text(s.traceId) || !text(s.spanId)) continue;
      if (!traces.has(s.traceId)) traces.set(s.traceId, new Map());
      const index = traces.get(s.traceId), prior = index.get(s.spanId);
      if (prior) {
        // Retransmission is harmless; contradictory evidence makes the entire trace unsafe to attribute.
        if (!isDeepStrictEqual(prior.s, s) || !isDeepStrictEqual(prior.tags, tags)) conflictingTraces.add(s.traceId);
        continue;
      }
      index.set(s.spanId, { s, tags, a: attrs(s.attributes), start: nano(s.startTimeUnixNano), end: nano(s.endTimeUnixNano) });
    }
  }
  const requests = [];
  let ambiguousTraces = 0, ignoredTraces = 0;
  for (const [id,index] of traces) {
    if (conflictingTraces.has(id)) { ambiguousTraces++; continue; }
    const entries = [...index.values()];
    const roots = entries.filter(e => e.tags['service.name'] === service &&
      [2, '2', 'SPAN_KIND_SERVER'].includes(e.s.kind) && ROUTES.test(e.s.name));
    if (!roots.length) { ignoredTraces++; continue; }
    if (roots.length > 1) { ambiguousTraces++; continue; }
    const root = roots[0];
    const below = (e, ancestor, stop = new Set()) => {
      const seen = new Set();
      for (let p=e.s.parentSpanId; p && !seen.has(p); p=index.get(p)?.s.parentSpanId) {
        if (p === ancestor.s.spanId) return true;
        if (stop.has(p)) return false;
        seen.add(p);
      }
      return false;
    };
    const isCall = e => e.tags['service.name'] === service &&
      (OP.has(e.a['gen_ai.operation.name']) || /^(chat|text_completion|generate_content|responses) /.test(e.s.name));
    // Do not duplicate nested provider SDK spans as separate attempts.
    const calls = entries.filter(e => isCall(e) && below(e,root))
      .filter((e,_,all) => !all.some(other => other !== e && below(e,other)))
      .sort((a,b) => a.start === b.start ? 0 : a.start === null ? 1 : b.start === null || a.start < b.start ? -1 : 1);
    const callIds = new Set(calls.map(e => e.s.spanId));
    const sequential = calls.every((e,i) => duration(e.start,e.end) !== null &&
      (i === 0 || calls[i-1].end <= e.start && calls[i-1].start < e.start));
    // Client timing exists only if its own span actually observed first content.
    const clients = entries.filter(e => role(e) === 'request' && below(root,e));
    const client = clients.length === 1 ? clients[0] : null;
    const attempts = calls.map(e => {
      const host = e.a['server.address'];
      const endpoint = text(host) && e.a['server.port'] != null ? host + ':' + e.a['server.port'] : null;
      const site = e.a['aiinfra.path.site'] ??
        (endpoint && Object.hasOwn(sites,endpoint) ? sites[endpoint] : null) ??
        (text(host) && Object.hasOwn(sites,host) ? sites[host] : null);
      const engines = entries.filter(x => role(x) === 'engine' && below(x,e,callIds));
      const engine = engines.length === 1 ? engines[0] : null;
      return {
        id: e.s.spanId, site, outcome: failed(e) ? 'failed' : ok(e) || finished(e) ? 'succeeded' : 'unknown',
        elapsedMs: duration(e.start,e.end), gatewayFirstContentMs: duration(e.start,marker(e,'aiinfra.first_content')),
        engineFirstContentMs: engine ? duration(engine.start,marker(engine,'aiinfra.first_content')) : null,
        queueMs: timing(engine?.a['aiinfra.path.queue_ms']), deliveryMs: timing(e.a['aiinfra.path.delivery_ms']),
      };
    });
    requests.push({id, ordered: sequential, clientFirstContentMs: client ? duration(client.start,marker(client,'aiinfra.first_content')) : null, attempts});
  }
  const attempts = requests.flatMap(r => r.attempts);
  const checks = {
    gatewayRequests: requests.length, attempts: attempts.length, unmappedAttempts: attempts.filter(a=>!a.site).length,
    knownAttemptOutcomes: attempts.filter(a=>a.outcome !== 'unknown').length,
    orderedFallbacks: requests.filter(r=>r.ordered && r.attempts.length > 1 && r.attempts.at(-1).outcome === 'succeeded' &&
      r.attempts.slice(0,-1).every(a=>a.outcome === 'failed')).length,
    clientFirstContent: requests.filter(r=>r.clientFirstContentMs !== null).length,
    engineFirstContent: attempts.filter(a=>a.engineFirstContentMs !== null).length,
    deliveryTiming: attempts.filter(a=>a.deliveryMs !== null).length,
    ignoredTraces, ambiguousTraces,
  };
  const next = [];
  if (!checks.gatewayRequests) next.push('Check gateway service.name, OTel v2 setting and OTLP/JSON export.');
  if (checks.gatewayRequests && !checks.attempts) next.push('Check that the export includes provider-call descendants.');
  if (checks.unmappedAttempts) next.push('Add missing gateway destinations to the local --sites map.');
  if (checks.attempts > checks.knownAttemptOutcomes) next.push('Export explicit attempt status or finish reasons; do not infer success from missing errors.');
  if (checks.ambiguousTraces) next.push('Export a single gateway request per trace and remove conflicting records for repeated span IDs.');
  if (!checks.clientFirstContent) next.push('Capture client first-content timing; gateway request duration is not client TTFT.');
  if (!checks.engineFirstContent) next.push('Capture engine first-content timing; provider-call duration is not engine TTFT.');
  if (!checks.deliveryTiming) next.push('Capture delivery timing independently; a trace cannot prove WAN delay by subtraction.');
  return {requests, checks, next};
}
