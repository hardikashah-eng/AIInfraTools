// Evidence-only comparison of matched KV placement experiments. One row per logical
// request per arm; charge all work (including retries) to its logical request row.
const ARMS = Object.freeze(['colocate', 'move', 'recompute']);
const TRANSFER_OUTCOMES = ['hit', 'miss', 'timeout', 'error'];
const measured = value => Number.isFinite(value) && value >= 0;
const identifier = value => typeof value === 'string' && value.trim() !== '';
const fraction = value => Number.isFinite(value) && value > 0 && value <= 1;

function p99(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.99) - 1];
}

function summarize(rows, sloMs) {
  const latencies = [], transfers = [];
  const transferOutcomes = { hit: 0, miss: 0, timeout: 0, error: 0, unknown: 0 };
  let requestsMeetingSlo = 0, knownCosts = 0, costUsd = 0, transferBytes = 0;
  let knownBytes = 0, knownRecompute = 0, recomputed = 0, validOutcomes = 0, missingSuccessfulTtft = 0;
  for (const r of rows) {
    if (r.outcome === 'success') {
      validOutcomes++;
      if (measured(r.ttftMs)) {
        latencies.push(r.ttftMs);
        if (r.ttftMs <= sloMs) requestsMeetingSlo++;
      } else missingSuccessfulTtft++;
    } else if (r.outcome === 'failed') {
      validOutcomes++;
    }
    if (measured(r.costUsd)) { knownCosts++; costUsd += r.costUsd; }
    if (measured(r.transferMs)) transfers.push(r.transferMs);
    if (measured(r.transferBytes)) { knownBytes++; transferBytes += r.transferBytes; }
    transferOutcomes[TRANSFER_OUTCOMES.includes(r.transferOutcome) ? r.transferOutcome : 'unknown']++;
    if (typeof r.recomputed === 'boolean') {
      knownRecompute++;
      if (r.recomputed) recomputed++;
    }
  }
  const outcomeCoverage = rows.length > 0 && validOutcomes === rows.length && missingSuccessfulTtft === 0;
  const costCoverage = rows.length > 0 && knownCosts === rows.length && Number.isFinite(costUsd);
  return {
    requests: rows.length, validOutcomes, missingSuccessfulTtft, requestsMeetingSlo,
    sloAttainment: outcomeCoverage ? requestsMeetingSlo / rows.length : null,
    successfulTtftSamples: latencies.length,
    p99SuccessfulTtftMs: p99(latencies),
    costSamples: knownCosts,
    totalCostUsd: costCoverage ? costUsd : null,
    costPerSloRequestUsd: costCoverage && outcomeCoverage && requestsMeetingSlo ? costUsd / requestsMeetingSlo : null,
    transfer: {
      timeSamples: transfers.length, p99Ms: p99(transfers), byteSamples: knownBytes,
      observedBytes: knownBytes && Number.isFinite(transferBytes) ? transferBytes : null,
      outcomes: transferOutcomes, recomputeSamples: knownRecompute, recomputed,
    },
  };
}

/**
 * Samples: { cohort, pairId, strategy, outcome, ttftMs?, costUsd?, transferMs?,
 * transferBytes?, transferOutcome?, recomputed? }. Use opaque cohort/pair IDs, no
 * request payloads. Cohort must hold revision, prompt shape, load, cache setup,
 * and timing definition fixed. Include failed requests and their full incurred cost.
 * Pairing is checked structurally; the caller must establish experimental controls.
 */
export function analyzeKv(samples, { sloMs, minPairs = 100, minSloRate = 0.99 } = {}) {
  if (!Array.isArray(samples)) throw new TypeError('KV samples must be an array');
  if (!Number.isFinite(sloMs) || sloMs <= 0) throw new RangeError('sloMs must be positive');
  if (!Number.isSafeInteger(minPairs) || minPairs < 1) throw new RangeError('minPairs must be a positive integer');
  if (!fraction(minSloRate)) throw new RangeError('minSloRate must be in (0, 1]');
  const cohorts = new Map();
  for (const [index, row] of samples.entries()) {
    if (!row || !identifier(row.cohort) || !identifier(row.pairId) || !ARMS.includes(row.strategy)) {
      throw new TypeError(`KV sample ${index}: expected cohort, pairId and valid strategy`);
    }
    if (!cohorts.has(row.cohort)) cohorts.set(row.cohort, new Map());
    const pairs = cohorts.get(row.cohort);
    if (!pairs.has(row.pairId)) pairs.set(row.pairId, new Map());
    const arms = pairs.get(row.pairId);
    // Keep duplicates visible as an ambiguity; do not silently replace an observation.
    arms.set(row.strategy, arms.has(row.strategy) ? null : row);
  }

  const reports = [];
  for (const [cohort, pairs] of cohorts) {
    const byArm = Object.fromEntries(ARMS.map(arm => [arm, []]));
    let matchedPairs = 0, incompletePairs = 0, duplicatePairs = 0;
    for (const arms of pairs.values()) {
      if ([...arms.values()].includes(null)) duplicatePairs++;
      else if (arms.size !== ARMS.length) incompletePairs++;
      else {
        matchedPairs++;
        for (const arm of ARMS) byArm[arm].push(arms.get(arm));
      }
    }
    const strategies = Object.fromEntries(ARMS.map(arm => [arm, summarize(byArm[arm], sloMs)]));
    const notes = [];
    if (incompletePairs || duplicatePairs) notes.push('incomplete_or_duplicate_pairs');
    if (matchedPairs < minPairs) notes.push('insufficient_matched_pairs');
    if (matchedPairs && Object.values(strategies).some(s => s.sloAttainment === null)) notes.push('missing_outcome_or_successful_ttft');
    if (matchedPairs && Object.values(strategies).some(s => s.totalCostUsd === null)) notes.push('missing_or_invalid_cost');
    let recommendation = null;
    if (!notes.length) {
      const eligible = ARMS.filter(arm => {
        const s = strategies[arm];
        return s.sloAttainment >= minSloRate && s.p99SuccessfulTtftMs !== null
          && s.p99SuccessfulTtftMs <= sloMs && s.costPerSloRequestUsd !== null;
      });
      eligible.sort((a, b) =>
        strategies[a].costPerSloRequestUsd - strategies[b].costPerSloRequestUsd
        || strategies[a].p99SuccessfulTtftMs - strategies[b].p99SuccessfulTtftMs);
      recommendation = eligible[0] ?? null;
      if (!recommendation) notes.push('no_strategy_meets_slo');
    }
    reports.push({ cohort, matchedPairs, incompletePairs, duplicatePairs, strategies, recommendation, notes });
  }
  return {
    schemaVersion: 1, sloMs, minPairs, minSloRate, cohorts: reports,
    limitations: [
      'Observed matched experiment only; not a forecast, significance test, or routing action.',
      'p99 is nearest-rank over successful requests with TTFT; failures still count against SLO attainment and cost.',
      'Cost requires non-overlapping metered or allocated USD per logical request, including failed work.',
      'Optional transfer evidence has separate coverage and is not required to compare measured outcomes.',
    ],
  };
}
