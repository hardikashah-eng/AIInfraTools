// One-command assessment: the workload profile (classes and token ratios), the prefix-cache doctor, and the optimizer
// for each goal asked for, in one report (text, Markdown for a CI job summary, or JSON).
import { profile, profileText, ratio } from './profile.mjs';
import { doctor, doctorText } from './doctor.mjs';
import { advise, adviseText, GOALS } from './advise.mjs';

const pct = x => (x == null || !Number.isFinite(x) ? '–' : `${(100 * x).toFixed(Math.abs(x) < 0.1 ? 1 : 0)}%`);
const sgn = x => (x == null || !Number.isFinite(x) ? '–' : `${x > 0 ? '+' : ''}${pct(x)}`);
const usd = x => (x == null || !Number.isFinite(x) ? '–' : x >= 1e4 ? `$${Math.round(x).toLocaleString('en-US')}` : `$${x.toFixed(2)}`);

// opt: { classMap, cacheTtlS, requests, server (engine prefix-cache metrics), goals: ['ttft','cost'], ...advise options }
export function assess(r, opt = {}) {
  const cacheTtlS = opt.cacheTtlS || 300;
  const P = profile(r.calls, { classMap: opt.classMap, cacheTtlS });
  const D = doctor(r.calls, r.findings, { requests: opt.requests || null, engine: opt.server || null, cacheTtlS, potential: null });
  if (D.server) { D.server.potential = D.hit.all ? D.hit.all.hit : null; D.server.gap = D.server.potential != null ? D.server.potential - D.server.hitRate : null; }
  const goals = [].concat(opt.goals || ['ttft', 'cost']).filter(g => GOALS[g]);
  const optimize = {};
  for (const g of goals) optimize[g] = advise(r.calls, r.report, r.findings, Object.assign({}, opt, { goal: g, cacheTtlS, apply: undefined, failIf: undefined }));
  const t = P.total;
  const costUnit = Object.values(optimize)[0] ? Object.values(optimize)[0].costUnit : 'USD';
  const summary = { costUnit, calls: t.calls, sessions: t.sessions, inOut: t.output ? t.input / t.output : null, cachedShare: t.cachedShare, reachable: D.hit.all ? D.hit.all.achievable : null,
    engineHit: D.server ? D.server.hitRate : null, cost: r.report.totals ? r.report.totals.cost : null, avoidable: r.report.totals ? r.report.totals.avoidableCost : null,
    classes: P.classes.map(c => ({ class: c.class, calls: c.calls, share: c.share.calls, inOut: c.output ? c.input / c.output : null, bound: c.bound })),
    goals: Object.fromEntries(goals.map(g => { const A = optimize[g], b = A.bundles.best; return [g, { now: A.baseline[g] ?? null, best: b.levers.length ? b.after[g] : null, levers: b.levers, change: b.gain == null ? null : (GOALS[g].lower ? -b.gain : b.gain) }]; })) };
  return { kind: 'aiinfra.assess', generated: new Date().toISOString(), mode: opt.model || opt.gpu ? 'self-host' : 'api', summary, profile: P, doctor: D, optimize };
}

const fmtGoal = (g, v, unit) => (v == null || !Number.isFinite(v) ? '–' : g === 'cost' ? (unit === 'units' ? `${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)} units` : usd(v)) : g === 'ttft' || g === 'tpot' || g === 'e2e' ? `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms` : g === 'throughput' ? `${v.toFixed(1)} req/s` : `${Math.round(v)}`);
const fmtK = (k, v, unit) => (k === 'cacheHit' || k === 'util' ? pct(v) : fmtGoal(k, v, unit));
export function assessText(A, money) {
  const S = A.summary, L = [];
  L.push(`Assessment: ${S.calls} calls in ${S.sessions} sessions; input:output ${ratio(S.inOut, 1)}; ${pct(S.cachedShare)} of input from cache (${pct(S.reachable)} reachable)${S.engineHit != null ? `; engine prefix cache ${pct(S.engineHit)}` : ''}`);
  for (const [g, x] of Object.entries(S.goals)) L.push(`  ${GOALS[g].label}: ${fmtGoal(g, x.now, S.costUnit)}${x.levers.length ? ` → ${fmtGoal(g, x.best, S.costUnit)} (${sgn(x.change)}) with ${x.levers.join(' + ')}` : ' (no change found that moves it)'}`);
  L.push('', profileText(A.profile).trimEnd(), '', doctorText(A.doctor, money).trimEnd());
  for (const g of Object.keys(A.optimize)) L.push('', adviseText(A.optimize[g]).trimEnd());
  return L.join('\n') + '\n';
}

// GitHub-flavoured Markdown: a job summary or a PR comment
export function assessMarkdown(A) {
  const S = A.summary, L = [];
  L.push('## AIInfraTools assessment', '', `${S.calls.toLocaleString('en-US')} calls in ${S.sessions.toLocaleString('en-US')} sessions · input:output **${ratio(S.inOut, 1)}** · **${pct(S.cachedShare)}** of input from cache (${pct(S.reachable)} reachable)${S.engineHit != null ? ` · engine prefix cache **${pct(S.engineHit)}**` : ''}`, '');
  L.push('| Goal | Now | Best combination | After | Change |', '|---|---|---|---|---|');
  for (const [g, x] of Object.entries(S.goals)) L.push(`| ${GOALS[g].label} | ${fmtGoal(g, x.now, S.costUnit)} | ${x.levers.length ? x.levers.map(l => `\`${l}\``).join(' + ') : '–'} | ${fmtGoal(g, x.best, S.costUnit)} | ${sgn(x.change)} |`);
  L.push('', '### Workload classes', '', '| Class | Calls | Share | In:out | From cache | Bound |', '|---|---|---|---|---|---|');
  for (const c of A.profile.classes) L.push(`| ${c.class} | ${c.calls} | ${pct(c.share.calls)} | ${ratio(c.input, c.output)} | ${pct(c.cachedShare)} | ${c.bound} |`);
  const adv = A.doctor.advice.slice(0, 6);
  if (adv.length) { L.push('', '### Prefix cache', ''); for (const x of adv) L.push(`- **[${x.layer}]** ${x.text}${x.saves ? ` — saves ${usd(x.saves)}` : ''}`); }
  for (const [g, R] of Object.entries(A.optimize)) {
    L.push('', `### Every change that moves ${R.goalLabel}`, '', `| Change | Layer | ${g} | Risk |`, '|---|---|---|---|');
    for (const l of R.levers.filter(x => x.gain != null && Math.abs(x.effect[g].change || 0) >= 0.001)) L.push(`| \`${l.id}\` | ${l.layer} | ${sgn(l.effect[g].change)} | ${l.risk} |`);
  }
  L.push('', `<sub>Model estimates from recorded calls; verify with \`fleetops shadow\` and the quality gate before rollout.</sub>`);
  return L.join('\n') + '\n';
}

export function adviseMarkdown(R) {
  const L = [`## ${R.goalLabel}: dry run`, ''];
  if (R.dryRun) {
    const D = R.dryRun; L.push(`Changes: ${D.applied.map(x => `\`${x}\``).join(' + ')}`, '', '| Metric | Before | After | Change |', '|---|---|---|---|');
    for (const k of Object.keys(D.before).filter(k => D.before[k] != null || D.after[k] != null)) L.push(`| ${k} | ${fmtK(k, D.before[k], R.costUnit)} | ${fmtK(k, D.after[k], R.costUnit)} | ${sgn(D.change[k])} |`);
    if (R.gate) L.push('', R.gate.pass ? '**Gate: pass**' : `**Gate: FAIL** — ${R.gate.fails.map(f => `\`${f.condition}\``).join(', ')}`);
  } else L.push('No changes applied (--apply).');
  return L.join('\n') + '\n';
}
