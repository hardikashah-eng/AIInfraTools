// fleetops CLI: rollout (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import path from 'node:path';
import * as Sec from '../../src/security.mjs';
import { postWebhook } from '../../../gpu-health/src/executors.mjs';
import { toFleetScopeTrace } from '../../src/export.mjs';
import * as Opt from '../../src/optimize.mjs';
import * as RO from '../../src/rollout.mjs';
import { loadConfig as ghConfig } from '../../../gpu-health/src/config.mjs';
import { FSIN, J, OUT, say, read, time, pc, money, dur } from './common.mjs';
import { HELP } from './help.mjs';
import { baselineWeekly } from './capacity.mjs';

// --bake and --price, checked before anything is planned or priced. A value that is not a duration or a price used to
// go through as NaN with exit 0: a NaN bake is written to the plan file as null, and `advance` compares
// `now - appliedAt < null`, which is false, so every stage or wave was judged the moment it was applied, with no bake.
// `--price abc` priced every candidate and the fleet at $NaN. Now each is a usage error, exit 2.
const got = (o, k) => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
export function bakeFlagError(o) {
  if (o.bake !== undefined && (o.bake === true || dur(o.bake) === undefined)) return `--bake takes a duration such as 1800 (seconds), 90s, 30m, 6h or 2d (${got(o, 'bake')})`;
  return null;
}
export function priceFlagError(o) {
  if (o.price !== undefined && (o.price === true || !/^\d+(?:\.\d+)?$/.test(String(o.price)) || !(+o.price > 0))) return `--price takes a price per GPU-hour above 0, such as 4 or 2.49 (${got(o, 'price')})`;
  return null;
}
// --max-attempts and --target for `optimize candidates`, checked with --price before anything is read. Both went
// through `+v` unchecked, with exit 0. The retry cap counts attempt i (from 0) as avoidable when `i >= maxAttempts`
// (fleetops/src/optimize.mjs, fromRetryStorms), and docs/OPTIMIZE.md says "the first attempts still run", so a cap is
// a whole number of attempts, 1 or more: `--max-attempts abc` (NaN) avoided nothing and wrote "capping at NaN
// attempts" and `"maxAttempts": null` into the candidate; `0` or `-1` counted every attempt, the first included, as
// savings (3× the default on a 3-attempt storm); `1.5` capped at 2 but said 1.5; a bare flag (`+true`) capped at 1.
// --target is the SLO attainment FleetScope's optimizer must keep (`s.slo >= opt.target`, fleetscope/src/optimize.js),
// a fraction: `abc` (NaN) or `99` (a percentage) can never be met, so every graph read as "misses target".
export function candidateFlagError(o) {
  if (o['max-attempts'] !== undefined && (o['max-attempts'] === true || !/^\d+$/.test(String(o['max-attempts'])) || !(+o['max-attempts'] >= 1))) return `--max-attempts takes the attempts each job keeps, a whole number of 1 or more, such as 2 (${got(o, 'max-attempts')})`;
  if (o.target !== undefined && (o.target === true || !/^\d*\.?\d+$/.test(String(o.target)) || !(+o.target > 0 && +o.target <= 1))) return `--target takes the SLO attainment to keep, a fraction above 0 and at most 1, such as 0.99 (${got(o, 'target')})`;
  return null;
}
function usage(cmd, msg) { const m = `fleetops ${cmd}: ${msg}`; if (J) console.log(JSON.stringify({ error: m })); else console.error(m); process.exitCode = 2; }

export async function rolloutCmd(store, cmd, o) {
  const opt = k => (o[k] && o[k] !== true ? o[k] : undefined), now = o.now ? +o.now : Math.floor(Date.now() / 1000), json = k => (opt(k) ? JSON.parse(read(opt(k))) : undefined);
  const state = opt('state') || path.join(store.dir, 'rollouts', 'state'), cfg = ghConfig(json('config'));
  if (cmd === 'demo') {
    const d = RO.synth({ bad: !o.good }); for (const [k, rs] of Object.entries(d.records)) store.append(k, rs);
    if (J) { OUT.demo = { canary: d.canary, canaryAt: d.canaryAt, end: d.end, old: d.old, new: d.neu, bad: !o.good }; return; }
    return say(`demo fleet in ${store.dir}: 24 H100 nodes on driver ${d.old}; ${d.canary.join(' and ')} moved to ${d.neu} on ${new Date(d.canaryAt * 1000).toISOString().slice(0, 16)}${o.good ? '' : ' (a bad driver)'}\ntry: fleetops rollout check --field driver --version ${d.neu} --from ${d.canaryAt} --to ${d.end} --store ${store.dir}`);
  }
  if (cmd === 'check') {
    if (!opt('field') || !opt('version')) throw new Error('--field driver --version V [--from T] [--to T]');
    const to = time(opt('to')) ?? now, g = RO.compare(store, { field: opt('field'), version: opt('version'), since: time(opt('from')) ?? to - 7 * 86400, now: to, policy: json('policy') });
    if (J) { OUT.comparison = g; if (g.ok === false) process.exitCode = 4; return; }
    say(`${opt('field')} ${opt('version')} on ${(g.treated || []).length} node(s) vs ${g.control ?? 0} on other versions: ${g.ok === false ? 'REGRESSION' : g.ok ? 'no regression' : 'not enough data yet'}`);
    for (const m of g.metrics) say(`  ${m.regression ? 'WORSE' : 'ok   '} ${m.name}: ×${m.ratio.toFixed(2)}${m.p != null ? ` (p ${m.p < 1e-4 ? '<1e-4' : m.p.toFixed(4)})` : ''}  ${m.detail}`);
    if (g.ok == null) say(`  ${g.note}`);
    if (g.ok === false) process.exitCode = 4;
    return;
  }
  if (cmd === 'plan') {
    const bad = bakeFlagError(o); if (bad) return usage('rollout plan', bad);
    if (!opt('out')) throw new Error('--out rollout.json');
    const tmpl = k => (opt(k) ? [opt(k).split(' ').filter(Boolean)] : undefined);   // "ansible-playbook driver.yml -l {node} -e v={version}"
    const p = RO.plan(store, { field: opt('field'), version: opt('version'), nodes: opt('nodes'), sku: opt('sku'), canary: opt('canary') ?? 2, waves: opt('waves') ? opt('waves').split(',') : undefined, bakeS: o.bake !== undefined ? dur(o.bake) : undefined, apply: tmpl('apply'), rollback: tmpl('rollback'), id: opt('id'), now, policy: json('policy') });
    p.state = state; const ids = RO.enqueue(p, state, now); fs.writeFileSync(opt('out'), JSON.stringify(p, null, 1));
    if (J) { OUT.plan = p; OUT.queued = ids; return; }
    say(`${p.id}: ${p.field} ${p.from} → ${p.version} on ${p.stages.reduce((a, s) => a + s.nodes.length, 0)} node(s), ${p.stages.length} wave(s), each queued for approval in ${state}:`);
    for (const s of p.stages) say(`  ${s.n}. ${s.title}: ${s.nodes.slice(0, 6).join(', ')}${s.nodes.length > 6 ? ` … +${s.nodes.length - 6}` : ''}  (bake ${(s.bakeS / 3600).toFixed(1)} h)`);
    return say(`then: gpu-health actions approve ${ids[0]} --by NAME --state ${state}; fleetops rollout advance --plan ${opt('out')}`);
  }
  const planFile = opt('plan'); if (!planFile) throw new Error('fleetops rollout demo | check | plan | advance --plan FILE | status --plan FILE');
  const p = JSON.parse(read(planFile));
  if (cmd === 'advance') {
    const poster = (url, text) => { Sec.checkEgress(url); return postWebhook(url, text); };
    const r = await RO.advance(p, { store, stateDir: opt('state') || p.state || state, cfg, live: !!o.live, now, poster });
    fs.writeFileSync(planFile, JSON.stringify(p, null, 1));
    if (J) { OUT.plan = p; OUT.log = r.log; return; }
    for (const l of r.log) say(l); say(`${p.id}: ${p.status}`);
    if (p.status === 'halted') process.exitCode = 4;
    return;
  }
  if (cmd === 'status') { if (J) { OUT.plan = p; return; } say(`${p.id}: ${p.status}${p.haltReason ? ` — ${p.haltReason}` : ''}`); for (const s of p.stages) say(`  ${s.n}. ${s.status.padEnd(11)} ${s.title}${s.guardResult ? `  [${s.guardResult.note}]` : ''}`); return; }
  throw new Error(`unknown: rollout ${cmd}`);
}

export async function optimize(store, cmd, o) {
  const opt = k => (o[k] && o[k] !== true ? o[k] : undefined), json = k => (opt(k) ? JSON.parse(read(opt(k))) : undefined);
  const now = o.now ? +o.now : Math.floor(Date.now() / 1000), price = o.price ? +o.price : 4;
  const state = opt('state') || path.join(store.dir, 'rollouts', 'state');
  const cfg = ghConfig(json('config'));
  if (cmd === 'candidates') {
    const bad = priceFlagError(o) || candidateFlagError(o); if (bad) return usage('optimize candidates', bad);
    const from = time(o.from), to = time(o.to);
    const cands = [...Opt.fromGpuHealth(store, { from, to, cfg }), ...Opt.fromRetryStorms(store, { from, to, price, maxAttempts: o['max-attempts'] !== undefined ? +o['max-attempts'] : 2 })];
    if (opt('graph')) {
      // the store's requests go through the same CSV and parser as FleetScope's own --trace option
      const rows = opt('trace-pool') ? FSIN.parseTrace(toFleetScopeTrace(store, { pool: o['trace-pool'], from: time(o['trace-from']), to: time(o['trace-to']) })).trace : null;
      if (rows && !rows.length) throw new Error(`no request records for pool ${o['trace-pool']}`);
      if (rows) say(`replaying ${rows.length} requests of ${o['trace-pool']} through the graph`);
      cands.push(...Opt.fromFleetScope(json('graph'), { target: o.target !== undefined ? +o.target : 0.99, traceRows: rows }));
    }
    const out = { from, to, price, baselineWeekly: baselineWeekly(store, from, to, price), candidates: cands.map(c => Object.assign({}, c, { graph: undefined })) };
    if (opt('out')) fs.writeFileSync(o.out, JSON.stringify(out, null, 1));
    if (J) { Object.assign(OUT, out); return; }
    say(`${cands.length} candidates (fleet ≈ ${money(out.baselineWeekly)}/week at $${price}/GPU-hour)`);
    say('  savings/week  risk    SLO                       candidate');
    for (const c of cands.slice().sort((a, b) => b.savingsWeekly - a.savingsWeekly)) say(`  ${money(c.savingsWeekly).padStart(11)}  ${c.risk.padEnd(6)}  ${(c.protected ? 'PROTECTED' : c.slo.impact).padEnd(24)}  ${c.title}${c.realized ? ` (${c.realized})` : ''}`);
    if (opt('out')) say(`written to ${o.out}`);
    return;
  }
  if (cmd === 'plan') {
    const bad = bakeFlagError(o); if (bad) return usage('optimize plan', bad);
    const c = json('candidates'); if (!c || !opt('out')) throw new Error('--candidates FILE --out plan.json');
    const sel = Opt.select(c.candidates, { savePct: o['save-pct'] ? +o['save-pct'] : undefined, baselineWeekly: o['baseline-weekly'] ? +o['baseline-weekly'] : c.baselineWeekly, maxRisk: opt('max-risk') || 'medium' });
    const plan = Opt.planRollout(sel, { guards: json('guards') || {}, deployments: json('deployments') || {}, bakeS: o.bake !== undefined ? dur(o.bake) : 1800, cfg });
    plan.goal = { savePct: o['save-pct'] ? +o['save-pct'] : null, baselineWeekly: sel.baselineWeekly, savedPct: sel.savedPct, meetsGoal: sel.meetsGoal }; plan.skipped = sel.skipped; plan.state = state;
    const ids = Opt.enqueue(plan, state, now);
    Opt.savePlan(o.out, plan);
    if (J) { OUT.plan = plan; OUT.queued = ids; return; }
    say(`plan ${plan.id}: ${money(plan.totalWeekly)}/week${plan.potentialWeekly > plan.totalWeekly ? ` firm, up to ${money(plan.potentialWeekly)} if notified owners act` : ''}${sel.savedPct != null ? ` (${(sel.savedPct * 100).toFixed(1)}% of ${money(sel.baselineWeekly)})` : ''}${plan.goal.savePct ? ` — goal ${plan.goal.savePct}% ${sel.meetsGoal ? 'met' : 'NOT met'}` : ''}`);
    const many = plan.candidates.length > 8;
    for (const x of many ? plan.candidates.slice(0, 6) : plan.candidates) say(`  + ${x.title}  ${money(x.savingsWeekly)}/week, risk ${x.risk}`);
    if (many) say(`  + … ${plan.candidates.length - 6} more`);
    for (const x of sel.skipped.slice(0, 8)) say(`  - ${x.id}: ${x.why}`);
    if (sel.skipped.length > 8) say(`  - … ${sel.skipped.length - 8} more skipped`);
    say(`${plan.stages.length} stages queued for approval in ${state}:`);
    plan.stages.forEach((st, i) => say(`  ${st.n}. ${st.title}${st.guard ? `  [guard: pool ${st.guard.pool} ${st.guard.metric} ≤ ${st.guard.limit ?? `+${Math.round((st.guard.maxRegression ?? 0.1) * 100)}%`}, bake ${st.bakeS}s]` : ''}\n     approve: gpu-health actions approve ${ids[i]} --by NAME --state ${state}`));
    say(`then: fleetops optimize advance --plan ${o.out}`);
    return;
  }
  const planFile = opt('plan'); if (!planFile) throw new Error('--plan plan.json');
  const plan = JSON.parse(read(planFile));
  if (cmd === 'advance') {
    const poster = (url, text) => { Sec.checkEgress(url); return postWebhook(url, text); }; // gpu-health's webhook (Lark-aware), behind the egress allowlist
    const r = await Opt.advance(plan, { store, stateDir: opt('state') || plan.state || state, cfg, live: !!o.live, now, poster });
    Opt.savePlan(planFile, plan);
    if (J) { OUT.plan = plan; OUT.log = r.log; return; }
    for (const l of r.log) say(l);
    say(`plan ${plan.id}: ${plan.status}`);
    if (plan.status === 'rolled-back') process.exitCode = 4;
    return;
  }
  if (cmd === 'verify') {
    const v = Opt.verify(plan, store, { days: o.days ? +o.days : 7, now });
    store.append('optimization', [Object.assign({ t: now, id: plan.id, status: plan.status, expectedWeekly: plan.totalWeekly }, v)]);
    if (J) { OUT.verification = v; return; }
    if (!v.window) return say(v.note);
    say(`${plan.id}: allocated GPU-hours ${v.before.gpuHours.toFixed(0)} → ${v.after.gpuHours.toFixed(0)} (${pc(v.gpuHoursChange)}) over ${(v.window / 86400).toFixed(1)} days; guard breaches ${v.before.breaches} → ${v.after.breaches}: ${v.verified ? 'verified' : 'NOT verified'}`);
    return;
  }
  throw new Error(`unknown: optimize ${cmd}\n\n${HELP}`);
}
