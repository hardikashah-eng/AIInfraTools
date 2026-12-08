// Local, minimized CloudTrail metadata. A service completion is evidence about
// an API attempt, never a second attempt or a substitute for dispatch evidence.
const operations = new Set(['ConverseStream', 'InvokeModelWithResponseStream']);
const token = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s);
const region = s => typeof s === 'string' && /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(s);
const rows = value => Array.isArray(value) ? value : [];
const identity = (account, request) => token(account) && token(request) ? account + '\0' + request : null;

export function processingEvidence(requests, cloudtrail, policy, matchesRegion) {
  const calls = new Map(), completions = new Map(), bindings = new Map();
  function add(map, key, value) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }
  for (const e of rows(cloudtrail?.Records ?? cloudtrail)) {
    if (e?.eventSource !== 'bedrock.amazonaws.com' || !operations.has(e.eventName)) continue;
    if (e.eventType === 'AwsApiCall') {
      const key = identity(e.recipientAccountId, e.requestID);
      if (key) add(calls, key, e.eventName + ':' + (e.errorCode ? 'failed' : 'accepted'));
    } else if (e.eventType === 'AwsServiceEvent') {
      const details = e.serviceEventDetails;
      const key = identity(e.recipientAccountId, details?.parentRequestId);
      const actual = details?.AdditionalEventData?.additionalEntries?.inferenceRegion;
      if (key) add(completions, key, e.eventName + ':' + (region(actual) ? actual : '?'));
    }
  }
  for (const r of rows(requests)) for (const a of rows(r?.attempts)) {
    const key = identity(a?.bedrock?.account, a?.bedrock?.requestId);
    if (key) bindings.set(key, (bindings.get(key) ?? 0) + 1);
  }
  return rows(requests).map(r => {
    const cls = r?.dataClass;
    const allowed = typeof cls === 'string' && Object.hasOwn(policy?.classes ?? {}, cls)
      ? policy.classes[cls]?.allowedProcessing : undefined;
    const rulesKnown = Array.isArray(allowed) && allowed.every(p => typeof p === 'string' && !!p.trim());
    const attempts = rows(r?.attempts).map(a => {
      const attemptId = token(a?.id) ? a.id : null;
      const key = identity(a?.bedrock?.account, a?.bedrock?.requestId);
      const row = (verdict, why, processingRegion = null) => ({ attemptId, processingRegion, verdict, why });
      if (a?.dispatched === false && !key) return row('not_applicable', 'not_dispatched');
      if (a?.dispatched !== true && typeof a?.region !== 'string') return row('unknown', 'dispatch_unverified');
      if (a?.dispatched === false || !key || bindings.get(key) !== 1) return row('unknown', 'ambiguous_or_missing_attempt_binding');
      const call = [...(calls.get(key) ?? [])], events = [...(completions.get(key) ?? [])];
      if (call.length !== 1 || !call[0].endsWith(':accepted')) return row('unknown', 'missing_or_conflicting_api_call');
      if (events.length !== 1) return row('unknown', 'missing_or_conflicting_completion');
      const [op, actual] = events[0].split(':');
      if (call[0] !== op + ':accepted' || !region(actual)) return row('unknown', 'completion_operation_or_region_unverified');
      if (!rulesKnown) return row('unknown', 'processing_policy_missing', actual);
      return allowed.some(p => matchesRegion(actual, p)) ? row('pass', 'provider_completion', actual)
        : row('violation', 'provider_completion', actual);
    });
    const verdict = attempts.some(a => a.verdict === 'violation') ? 'violation'
      : attempts.some(a => a.verdict === 'unknown') || !attempts.length ? 'unknown'
        : attempts.some(a => a.verdict === 'pass') ? 'pass' : 'not_applicable';
    return { providerAttemptCount: attempts.filter(a => a.verdict !== 'not_applicable').length, attempts, verdict };
  });
}
