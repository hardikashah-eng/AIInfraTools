// Produce observed brackets, not an interpolated latency model or a router policy.
import { analyzeKv } from './path-kv.mjs';
const key = (route, bytes, split) => JSON.stringify([route,bytes,split]);
const id = x => typeof x === 'string' && x.trim().length > 0;
const arms = ['move','recompute'];

function readPoint(report, options) {
  if (!report) return { winner: null, gaps: ['missing_split'], strategies: null, pairs: 0 };
  const {strategies,notes,matchedPairs} = report;
  const gaps = notes.filter(n=>n !== 'no_strategy_meets_slo');
  const compatible = arms.filter(arm => {
    const s=strategies[arm];
    return s.sloAttainment >= options.minSloRate && s.p99SuccessfulTtftMs !== null &&
      s.p99SuccessfulTtftMs <= options.sloMs && s.costPerSloRequestUsd !== null;
  });
  compatible.sort((a,b)=>strategies[a].costPerSloRequestUsd - strategies[b].costPerSloRequestUsd
    || strategies[a].p99SuccessfulTtftMs - strategies[b].p99SuccessfulTtftMs);
  const tied = compatible.length === 2 &&
    strategies.move.costPerSloRequestUsd === strategies.recompute.costPerSloRequestUsd &&
    strategies.move.p99SuccessfulTtftMs === strategies.recompute.p99SuccessfulTtftMs;
  if (tied) gaps.push('equal_cost_and_latency');
  if (compatible.length === 0) gaps.push('neither_strategy_meets_slo');
  return {winner:gaps.length ? null : compatible[0],pairs:matchedPairs,gaps,strategies};
}

export function analyzeKvCurves(samples, options={}) {
  const config={minSloRate:0.99,...options};
  if (!Array.isArray(samples)) throw new TypeError('KV curve samples must be an array');
  const routeBins=new Map(), pairCohort=new Map();
  const rows=samples.map(r=>{
    if (!id(r?.route) || !Number.isSafeInteger(r.bytes) || r.bytes < 0 ||
      !['discovery','heldout'].includes(r.split) || !id(r.pairId) || !id(r.cohort)) {
      throw new Error('KV curve rows require route, nonnegative bytes, discovery|heldout, pairId, and cohort');
    }
    const group=key(r.route,r.bytes,r.split);
    // Keep discovery and held-out samples truly disjoint; require globally unique logical pair IDs.
    const fingerprint=JSON.stringify([group,r.cohort]);
    if (pairCohort.has(r.pairId) && pairCohort.get(r.pairId)!==fingerprint) {
      throw new Error('KV curve pairId reused across cohorts, routes, bins or splits');
    }
    pairCohort.set(r.pairId,fingerprint);
    if (!routeBins.has(r.route)) routeBins.set(r.route,new Map());
    const bins=routeBins.get(r.route);
    if (!bins.has(r.bytes)) bins.set(r.bytes,new Map());
    const split=bins.get(r.bytes);
    if (split.has(r.split) && split.get(r.split)!==r.cohort) {
      throw new Error('KV curve bin has multiple input cohorts for the same split; keep workload conditions fixed');
    }
    split.set(r.split,r.cohort);
    return {...r,cohort:group};
  });
  const observed=analyzeKv(rows, config);
  const byGroup=new Map(observed.cohorts.map(c=>[c.cohort,c]));
  const curves=[...routeBins].map(([route,bins])=>{
    const points=[...bins.keys()].sort((a,b)=>a-b).map(bytes=>{
      const discovery=readPoint(byGroup.get(key(route,bytes,'discovery')),config);
      const heldout=readPoint(byGroup.get(key(route,bytes,'heldout')),config);
      const agrees=discovery.winner!==null && discovery.winner===heldout.winner;
      return {bytes, discovery, heldout, confirmedWinner: agrees ? discovery.winner : null,
        note:agrees ? null : discovery.winner && heldout.winner ? 'heldout_disagrees' : 'incomplete_or_no_eligible_winner'};
    });
    const switches=[];
    for (let i=1;i<points.length;i++) {
      const lower=points[i-1], upper=points[i];
      if (lower.confirmedWinner && upper.confirmedWinner && lower.confirmedWinner!==upper.confirmedWinner) {
        switches.push({lowerBytes:lower.bytes,upperBytes:upper.bytes,lowerWinner:lower.confirmedWinner,upperWinner:upper.confirmedWinner});
      }
    }
    const bracket=points.every(p=>p.confirmedWinner) && switches.length===1 &&
      switches[0].lowerWinner==='move' && switches[0].upperWinner==='recompute' ? switches[0] : null;
    return {route,points,bracket,verdict: bracket ? 'confirmed_observed_bracket' :
      points.some(p=>!p.confirmedWinner) ? 'withheld_incomplete_or_disagreement' :
      switches.length ? 'withheld_nonmonotone_or_reversed' : 'no_observed_crossover'};
  });
  return {schemaVersion:1,sloMs:observed.sloMs,minPairs:observed.minPairs,minSloRate:observed.minSloRate,curves,
    limits:['Each route must represent matching model, load, cache state, timing definition and pricing across bins and splits.',
      'A bracket reports adjacent observed payload sizes; no interpolation, causal claim, or extrapolation.',
      'Use disjoint logical pairs in discovery and heldout; placement verdicts are not routing instructions.']};
}
