// Read-only consolidation of native ledger exports. All scope and billing claims are caller attestations.
const number = (v, label) => {
  if (!Number.isFinite(v) || v < 0) throw new Error('invalid nonnegative number: ' + label);
  return v;
};
const ratio = (a, b) => b > 0 ? a / b : null;
const sum = (a, f) => a.reduce((n, x) => n + f(x), 0);
function count(v, label) {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error('invalid count: ' + label);
  return v;
}
function windowOf(x) {
  if (!Number.isFinite(x.from) || !Number.isFinite(x.to) || x.to <= x.from) throw new Error('invalid epoch-second window');
}
export function economics(input) {
  windowOf(input);
  if (input.currency !== 'USD') throw new Error('USD only; no implicit currency conversion');
  if (!Array.isArray(input.scopes) || !input.scopes.length) throw new Error('at least one scope required');
  if (input.disjointScopes !== true) throw new Error('attest scopes do not overlap in costs or outcomes');
  const ids = new Set();
  const rows = input.scopes.map(s => {
    if (typeof s.id !== 'string' || !s.id.trim() || ids.has(s.id)) throw new Error('missing/duplicate scope id');
    ids.add(s.id);
    if (!s.gpu && !s.api) throw new Error('scope requires GPU or API report');
    let gpuCost = 0, apiCost = 0, capacityCost = 0, gpuWaste = 0, apiWaste = 0;
    let alloc = 0, useful = 0, idle = 0, lost = 0, coverage = true;
    const warnings = [];
    if (s.gpu) {
      const g = s.gpu, t = g.totals;
      if (g.from !== input.from || g.to !== input.to || g.currency !== input.currency) throw new Error(s.id + ': GPU report period/currency mismatch');
      gpuCost = number(t.cost, 'gpu cost');
      gpuWaste = number(t.wasted, 'gpu waste');
      alloc = number(t.alloc, 'alloc') / 3600;
      useful = number(t.useful, 'useful') / 3600;
      idle = number(t.idle, 'idle') / 3600;
      lost = number(t.lost, 'lost') / 3600;
      if (Math.abs(alloc - useful - idle - lost) > Math.max(1e-6, alloc * 1e-6)) throw new Error(s.id + ': GPU seconds do not reconcile');
      if (gpuWaste > gpuCost + 1e-6) throw new Error(s.id + ': waste exceeds GPU cost');
      if (!g.coverage || g.coverage.priced !== 1 || g.coverage.utilization !== 1) {
        coverage = false; warnings.push('GPU price or utilization coverage incomplete');
      }
      if (!Array.isArray(g.unallocated) || s.capacityComplete !== true) {
        coverage = false; warnings.push('capacity completeness not attested');
      }
      const capacity = g.unallocated || [];
      for (const u of capacity) {
        if (u.cost == null || u.overcommitted) { coverage = false; warnings.push('unpriced or overcommitted capacity'); }
        else capacityCost += number(u.cost, 'capacity cost');
      }
    }
    if (s.api) {
      const a = s.api, t = a.totals;
      if (s.apiOnly !== true || a.gpu != null) throw new Error(s.id + ': API-only spend must exclude self-host/GPU-priced calls');
      if (s.apiFrom !== input.from || s.apiTo !== input.to || !a.pricing || a.pricing.currency !== input.currency) throw new Error(s.id + ': API report period/currency mismatch');
      apiCost = number(t.cost, 'API cost');
      apiWaste = Math.min(apiCost, number(t.avoidableCost, 'API modeled waste'));
      if (t.unpricedCalls !== 0 || !Number.isSafeInteger(t.calls) || t.pricedCalls !== t.calls) {
        coverage = false; warnings.push('API pricing coverage incomplete');
      }
    }
    const o = s.outcomes;
    if (!o) throw new Error(s.id + ': explicit outcome counts required (deduplicated across GPU/API)');
    const successes = count(o.successes, 'successes'), failures = count(o.failures, 'failures'), unknown = count(o.unknown, 'unknown');
    const attempts = successes + failures + unknown, cost = gpuCost + capacityCost + apiCost;
    if (unknown || !attempts) warnings.push('outcome coverage incomplete; outcome economics withheld');
    const outcomeUnit = s.outcomeUnit || s.workload || null;
    const budget = s.budgetUsd == null ? null : number(s.budgetUsd, 'budget');
    const invoice = s.invoiceUsd == null ? null : number(s.invoiceUsd, 'invoice');
    const variance = invoice == null ? null : cost - invoice;
    const reconciliation = invoice == null ? 'NOT_EVALUATED' : !coverage ? 'INCOMPLETE' :
      Math.abs(variance) <= invoice * .05 + 1e-8 ? 'PASS' : 'FAIL';
    return { id: s.id, team: s.team || null, workload: s.workload || null, outcomeUnit,
      costUsd: cost, gpuCostUsd: gpuCost, unallocatedCostUsd: capacityCost, apiCostUsd: apiCost,
      gpuHours: { allocated: alloc, useful, idle, lost }, usefulShare: ratio(useful, alloc),
      modeledOpportunities: { gpuWasteUsd: gpuWaste, unallocatedUsd: capacityCost, apiWasteUsd: apiWaste,
        totalUpperBoundUsd: coverage ? Math.min(cost, gpuWaste + capacityCost + apiWaste) : null },
      outcomes: { successes, failures, unknown, attempts }, successRate: unknown ? null : ratio(successes, attempts),
      costPerSuccessUsd: coverage && !unknown ? ratio(cost, successes) : null,
      costPerAttemptUsd: coverage && !unknown ? ratio(cost, attempts) : null,
      invoiceUsd: invoice, varianceUsd: variance, reconciliation, budgetUsd: budget,
      budgetVarianceUsd: budget == null || !coverage ? null : cost - budget,
      costPerUsefulGpuHourUsd: coverage ? ratio(gpuCost + capacityCost, useful) : null,
      coverageComplete: coverage, warnings };
  });
  const totalCostUsd = sum(rows, r => r.costUsd), allComplete = rows.every(r => r.coverageComplete),
    outcomesComplete = rows.every(r => r.outcomes.unknown === 0 && r.outcomes.attempts > 0);
  const successes = sum(rows, r => r.outcomes.successes);
  const comparableUnits = rows.length === 1 || (rows[0].outcomeUnit != null && rows.every(r => r.outcomeUnit === rows[0].outcomeUnit));
  return { schema: 'aiinfra.finops.v1', from: input.from, to: input.to, currency: input.currency,
    costBasis: 'ledger estimates; invoice reconciliation is not proof of realized savings',
    totalCostUsd, coverageComplete: allComplete, outcomesComplete, successes,
    outcomeUnit: comparableUnits ? rows[0].outcomeUnit : null, comparableOutcomeUnits: comparableUnits,
    costPerSuccessUsd: allComplete && outcomesComplete && comparableUnits ? ratio(totalCostUsd, successes) : null,
    modeledOpportunityUpperBoundUsd: allComplete ? sum(rows, r => r.modeledOpportunities.totalUpperBoundUsd) : null,
    realizedSavingsUsd: null, scopes: rows };
}

// Matched experiments: not a cash saving. Require both complete ledgers, same explicit scope and matched cohort.
export function compareEconomics(baseline, candidate, { matchedCohort = false, qualityLossMaxPp = 1, sloPassed = false } = {}) {
  number(qualityLossMaxPp, 'quality loss threshold');
  if (baseline.currency !== candidate.currency || baseline.to - baseline.from !== candidate.to - candidate.from ||
      JSON.stringify(baseline.scopes.map(s => [s.id, s.team, s.workload, s.outcomeUnit]).sort()) !== JSON.stringify(candidate.scopes.map(s => [s.id, s.team, s.workload, s.outcomeUnit]).sort())) throw new Error('comparison scope, currency or duration mismatch');
  const totals = r => ({ attempts: sum(r.scopes, s => s.outcomes.attempts), successes: r.successes });
  const b = totals(baseline), c = totals(candidate);
  const qualityLossPp = b.attempts && c.attempts ? 100 * (b.successes / b.attempts - c.successes / c.attempts) : null;
  const scopeComparisons = candidate.scopes.map(s => {
    const old = baseline.scopes.find(x => x.id === s.id);
    const loss = old.successRate == null || s.successRate == null ? null : 100 * (old.successRate - s.successRate);
    const comparable = matchedCohort === true && sloPassed === true && old.outcomes.attempts === s.outcomes.attempts &&
      old.costPerSuccessUsd != null && s.costPerSuccessUsd != null && loss != null && loss <= qualityLossMaxPp;
    return { id: s.id, comparable, qualityLossPp: loss,
      costPerSuccessReductionPct: comparable && old.costPerSuccessUsd > 0 ? 100 * (1 - s.costPerSuccessUsd / old.costPerSuccessUsd) : null,
      normalizedCostReductionUsd: comparable ? (old.costPerSuccessUsd - s.costPerSuccessUsd) * s.outcomes.successes : null,
      observedInvoiceDeltaUsd: comparable && old.reconciliation === 'PASS' && s.reconciliation === 'PASS' &&
        old.outcomes.successes === s.outcomes.successes ? old.invoiceUsd - s.invoiceUsd : null };
  });
  const eligible = scopeComparisons.every(s => s.comparable) && matchedCohort === true && sloPassed === true && b.attempts === c.attempts && b.attempts > 0 &&
    baseline.costPerSuccessUsd != null && candidate.costPerSuccessUsd != null && qualityLossPp != null && qualityLossPp <= qualityLossMaxPp;
  return { verdict: eligible ? 'COMPARABLE' : scopeComparisons.every(s => s.comparable) ? 'SCOPES_COMPARABLE' : 'NOT_VERIFIED', qualityLossPp, scopeComparisons,
    costPerSuccessReductionPct: eligible && baseline.costPerSuccessUsd > 0 ? 100 * (1 - candidate.costPerSuccessUsd / baseline.costPerSuccessUsd) : null,
    normalizedCostReductionUsd: eligible ? (baseline.costPerSuccessUsd - candidate.costPerSuccessUsd) * c.successes : null,
    observedInvoiceDeltaUsd: scopeComparisons.every(s => s.observedInvoiceDeltaUsd != null) ? sum(scopeComparisons, s => s.observedInvoiceDeltaUsd) : null,
    realizedSavingsUsd: null, note: 'Matched experiment evidence, not invoice-verified cash savings; no statistical confidence claimed.' };
}
