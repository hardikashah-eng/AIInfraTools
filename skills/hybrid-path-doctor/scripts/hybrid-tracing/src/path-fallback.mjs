import { processingEvidence } from './path-processing.mjs';

// Runtime validation of already recorded destinations, retry work, network charges, and proxy admission.
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const present = s => typeof s === 'string' && s.trim().length > 0;
const label = v => present(v) ? v : null;
const list = v => Array.isArray(v) ? v : [];
const field = (record, key) => record && Object.hasOwn(record, key) ? record[key] : undefined;
const sum = values => values.reduce((total, value) => total + value, 0);
const completeSum = values => values.every(finite) && finite(sum(values)) ? sum(values) : null;
const units = 1e9; // one decimal GB; rate cards denominated in GiB must be converted by the caller

// Literal matching except for a '*' wildcard. Reserve exact names for policy boundaries where practical.
function regionMatches(region, pattern) {
  const parts = pattern.split('*');
  if (parts.length === 1) return region === pattern;
  if (!region.startsWith(parts[0]) || !region.endsWith(parts.at(-1))) return false;
  const end = region.length - parts.at(-1).length;
  let next = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const at = region.indexOf(part, next);
    if (at < 0) return false;
    next = at + part.length;
  }
  return next <= end;
}

function residency(request, attempts, policy) {
  const allowed = field(policy?.classes, request?.dataClass)?.allowed;
  const rulesKnown = Array.isArray(allowed) && allowed.every(present);
  const routes = attempts.map(a => {
    // Selection alone (for example, a preflight reject) does not establish that payload left the proxy.
    const site = label(a?.site);
    const inferred = site === null ? null : label(field(policy?.sites, site));
    const explicit = label(a?.region);
    const region = explicit ?? inferred;
    const regionConflict = explicit !== null && inferred !== null && explicit !== inferred;
    const regionSource = explicit ? 'observed' : region ? 'site_mapping' : null;
    const evidence = a?.dispatched === false
      ? 'not_dispatched'
      : a?.dispatched === true || explicit ? 'dispatched' : 'unknown';
    const verdict = evidence === 'not_dispatched' ? 'not_applicable'
      : evidence !== 'dispatched' || !region || !rulesKnown ? 'unknown'
      : allowed.some(pattern => regionMatches(region, pattern)) ? regionConflict ? 'unknown' : 'pass' : 'violation';
    return { attemptId: label(a?.id), site, region, regionSource, dispatch: evidence, verdict,
      ...(regionConflict ? { regionConflict: { expected: inferred, observed: explicit } } : {}) };
  });
  const verdict = routes.some(r => r.verdict === 'violation') ? 'violation'
    : !rulesKnown || routes.length === 0 || routes.some(r => r.verdict === 'unknown') ? 'unknown'
    : routes.some(r => r.verdict === 'pass') ? 'pass' : 'not_applicable';
  return { verdict, routes };
}

function retryWork(request, attempts) {
  const successes = attempts.filter(a => a?.dispatched !== false
    && (a?.outcome === 'succeeded' || a?.outcome === 'success'));
  const ids = attempts.map(a => a?.id);
  const reliableIds = ids.every(present) && new Set(ids).size === ids.length;
  const explicit = request?.winnerAttemptId;
  const winner = reliableIds ? (explicit == null
    ? successes.length === 1 ? successes[0] : null
    : successes.find(a => a.id === explicit) ?? null) : null;
  const duplicate = winner ? attempts.filter(a => a !== winner && a?.dispatched !== false) : [];
  const gpuMs = winner ? completeSum(duplicate.map(a => a?.computeGpuMs)) : null;
  // This counts work on non-winning attempts, not queue time or an estimate of redundant token count.
  return { winnerAttemptId: winner?.id ?? null, nonWinningAttemptIds: duplicate.map(a => a.id),
    duplicateGpuMs: gpuMs, verdict: gpuMs !== null ? 'observed' : 'unknown' };
}

function network(attempts, pricing) {
  const rows = attempts.filter(a => a?.dispatched !== false);
  const transfers = rows.flatMap(a => list(a?.networkTransfers));
  const complete = attempts.length > 0 && rows.every(a => Array.isArray(a?.networkTransfers));
  const bytes = complete ? completeSum(transfers.map(t => t?.bytes)) : null;
  const costs = transfers.map(t => {
    if (finite(t?.billedUsd)) return { amount: t.billedUsd, source: 'observed' };
    if (t?.billedUsd != null) return { amount: null, source: 'unknown' };
    if (t?.bytes === 0) return { amount: 0, source: 'observed' };
    if (pricing?.currency !== 'USD' || !finite(t?.bytes) || !present(t.fromSite) || !present(t.toSite)) {
      return { amount: null, source: 'unknown' };
    }
    const rates = list(pricing.rates).filter(r => r?.fromSite === t.fromSite && r?.toSite === t.toSite);
    const amount = rates.length === 1 && finite(rates[0].perGb) ? t.bytes / units * rates[0].perGb : null;
    return { amount: finite(amount) ? amount : null, source: finite(amount) ? 'estimated' : 'unknown' };
  });
  const costUsd = complete ? completeSum(costs.map(c => c.amount)) : null;
  const estimated = costs.filter(c => c.source === 'estimated').length;
  return {
    bytes, costUsd,
    costBasis: costUsd === null ? 'unknown' : estimated === 0 ? 'observed' : estimated === costs.length ? 'estimated' : 'mixed',
    meteredTransfers: costs.filter(c => c.source === 'observed').length, estimatedTransfers: estimated,
    unknownTransfers: costs.filter(c => c.source === 'unknown').length,
  };
}

function admission(window, tolerance) {
  const { scope = null, startMs, windowMs, limitRpm, expectFullUse, expectedProxies, proxies } = window ?? {};
  const base = { scope: label(scope), startMs: count(startMs) ? startMs : null, limitRpm: count(limitRpm) ? limitRpm : null };
  if (!count(startMs) || startMs % 60000 || windowMs !== 60000 || !count(limitRpm)
      || !Array.isArray(expectedProxies) || expectedProxies.length < 2 || !expectedProxies.every(present)
      || new Set(expectedProxies).size !== expectedProxies.length || !Array.isArray(proxies)
      || proxies.length !== expectedProxies.length || new Set(proxies.map(p => p?.id)).size !== proxies.length
      || !proxies.every(p => expectedProxies.includes(p?.id) && count(p.offered) && count(p.primaryAdmitted) && p.primaryAdmitted <= p.offered)) {
    return { ...base, verdict: 'unknown', why: 'requires a complete aligned minute with unique expected proxies and comparable attempt counts' };
  }
  const offered = sum(proxies.map(p => p.offered));
  const primaryAdmitted = sum(proxies.map(p => p.primaryAdmitted));
  if (!count(offered) || !count(primaryAdmitted)) return { ...base, verdict: 'unknown', why: 'combined counts exceed numeric precision' };
  const excess = Math.max(0, primaryAdmitted - limitRpm);
  const unused = Math.max(0, Math.min(offered, limitRpm) - primaryAdmitted);
  // Under-admission is actionable only when the controlled test has made quota the sole gating factor.
  const verdict = excess > tolerance ? 'over_limit'
    : expectFullUse === true && offered >= limitRpm && unused > tolerance ? 'under_used'
    : offered < limitRpm ? 'not_exercised' : 'within_limit';
  return { ...base, verdict, offered, primaryAdmitted, excess, unused, proxyCount: proxies.length };
}

export function analyzeFallback(input = {}, { rpmTolerance = 0 } = {}) {
  if (!count(rpmTolerance)) throw new TypeError('rpmTolerance must be a non-negative integer');
  const processing = input?.cloudtrail === undefined ? null : processingEvidence(input.requests, input.cloudtrail, input.policy, regionMatches);
  const requests = list(input?.requests).map((request, index) => {
    const attempts = list(request?.attempts);
    const dispatch = residency(request, attempts, input?.policy);
    const processingRegion = processing?.[index];
    return { requestId: label(request?.id), dataClass: label(request?.dataClass),
      residency: dispatch, ...(processingRegion ? {
        processing: processingRegion,
        placementGate: dispatch.verdict === 'pass' && processingRegion.verdict === 'pass' ? 'policy_pass' : 'withhold',
      } : {}), work: retryWork(request, attempts),
      network: network(attempts, input?.pricing) };
  });
  const proxyWindows = list(input?.proxyWindows).map(window => admission(window, rpmTolerance));
  const residencyCounts = { pass: 0, violation: 0, unknown: 0, not_applicable: 0 };
  for (const r of requests) residencyCounts[r.residency.verdict] += 1;
  const risk = residencyCounts.violation || requests.some(r => r.processing?.verdict === 'violation') || proxyWindows.some(w => w.verdict === 'over_limit' || w.verdict === 'under_used');
  return { requests, proxyWindows, residencyCounts, findings: risk ? 'violations' : 'none_observed',
    limitations: [
      'Observed destination checks do not certify a provider’s downstream storage or processing.',
      'Egress cost requires complete transfer coverage; do not submit overlapping meter records.',
      'Only a complete aligned test window can assess combined admission; this does not establish Redis configuration or causality.',
    ] };
}
