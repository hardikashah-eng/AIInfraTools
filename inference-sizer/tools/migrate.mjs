#!/usr/bin/env node
// Migration planner (spike): compares two inference configurations, the one you run now (--from) and the one you
// want to move to (--to), each sized by the sizer against its own targets, and says what changes and what to check
// before cutover. Both inputs are sizer input objects (the keys of --input: model, gpu, conc, tpot, ttft, ctx, wprec,
// kvprec, mode, price, ...). Read-only; it runs tools/size.mjs for each side and never changes either config.
//
//   node tools/migrate.mjs --from current.json --to target.json [--json]
//
// Output: each side's plan (GPUs, layout, cost, TTFT and TPOT estimates), the difference, every changed input that
// affects quality or behavior (model, precision, GPU, parallel layout, context, targets), and a checklist for cutover.
// Exit code: 0 both sides sized and the target meets its targets, 1 the target meets none of its targets (a blocker),
// 2 usage error.
//
// Scope: the sizer's estimates, not measurements. The planner says which checks to run; it does not run them.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SIZER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'size.mjs');
const QUALITY_KEYS = ['model', 'wprec', 'kvprec'];
const BEHAVIOR_KEYS = ['gpu', 'mode', 'ctx', 'attn', 'kvPolicy'];
const TARGET_KEYS = ['ttft', 'tpot', 'conc'];

export class MigrateUsage extends Error { constructor(m) { super(m); this.exitCode = 2; } }

// run the sizer on one input object; a no-plan answer (exit 1) is still a plan result, not an error
export function sizeInput(input, sizer = SIZER) {
  let out;
  try {
    out = execFileSync(process.execPath, [sizer, '--input', '-', '--json'], { input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    if (e.status === 1 && e.stdout) out = e.stdout;
    else throw new MigrateUsage(`the sizer rejected the input: ${(e.stderr || e.message).trim()}`);
  }
  const r = JSON.parse(out);
  if (r.error) throw new MigrateUsage(`the sizer rejected the input: ${r.error}`);
  return r;
}

const summary = r => ({
  model: r.modelId, gpu: r.gpuId, found: !!r.found, mode: r.mode || null, reason: r.reason || null,
  gpus: r.gpus ?? null, provisionedGpus: r.provisionedGpus ?? null, pools: r.pools || [],
  costPerHour: r.costPerHour ?? null, costPerMOutputTokens: r.costPerMOutputTokens ?? null,
  ttftPeakS: r.estimates ? r.estimates.ttftPeakS : null, tpotS: r.estimates ? r.estimates.tpotS : null,
  targets: r.targets, floors: r.floors || null,
});

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const diffKeys = (a, b, keys) => keys.filter(k => a[k] !== undefined || b[k] !== undefined).filter(k => !same(a[k], b[k])).map(k => ({ field: k, from: a[k] ?? null, to: b[k] ?? null }));

// the comparison, from the two summaries and the two inputs
export function planMigration(from, to, { fromInput = {}, toInput = {} } = {}) {
  const changes = [
    ...diffKeys(fromInput, toInput, QUALITY_KEYS).map(c => ({ ...c, kind: 'quality' })),
    ...diffKeys(fromInput, toInput, BEHAVIOR_KEYS).map(c => ({ ...c, kind: 'behavior' })),
    ...diffKeys(fromInput, toInput, TARGET_KEYS).map(c => ({ ...c, kind: 'targets' })),
  ];
  const delta = from.found && to.found ? {
    provisionedGpus: to.provisionedGpus - from.provisionedGpus,
    costPerHour: round(to.costPerHour - from.costPerHour),
    costPerMOutputTokens: from.costPerMOutputTokens != null && to.costPerMOutputTokens != null ? round(to.costPerMOutputTokens - from.costPerMOutputTokens, 2) : null,
    costPct: from.costPerHour ? round(100 * (to.costPerHour / from.costPerHour - 1), 1) : null,
  } : null;
  const blockers = [];
  if (!to.found) blockers.push(`the target config meets none of its targets (fastest possible TPOT ${ms(to.floors && to.floors.tpotS)}, TTFT ${ms(to.floors && to.floors.ttftS)}): relax a target or pick another GPU or layout before planning cutover`);
  if (!from.found) blockers.push('the current config meets none of its own targets, so the comparison is against a layout that is already failing; check the current targets first');
  const checklist = [];
  const kinds = new Set(changes.map(c => c.kind));
  if (changes.some(c => c.field === 'model'))
    checklist.push('Different model: outputs will differ. Run your evaluation set against both models before any traffic moves.');
  if (changes.some(c => c.field === 'wprec' || c.field === 'kvprec'))
    checklist.push('Precision changed: run accuracy evals on the target precision. A KV-cache precision change also changes how many tokens fit, so check context-length failures separately.');
  if (changes.some(c => c.field === 'gpu'))
    checklist.push('Different GPU: kernels, engine flags and drivers differ. Measure TTFT and TPOT on the target hardware with real traffic before cutover; the sizer\'s estimates are not measurements.');
  if (changes.some(c => c.field === 'mode' || c.field === 'ctx' || c.field === 'attn' || c.field === 'kvPolicy'))
    checklist.push('Serving behavior changed (layout, context, attention or KV policy): replay recorded requests at the longest context you serve, not only the average.');
  if (changes.some(c => c.kind === 'targets'))
    checklist.push('The two sides were sized against different targets, so the cost delta is not like for like. Compare both at the same targets before deciding.');
  if (from.found && to.found && from.pools.length && to.pools.length && from.pools.map(p => p.layout).join() !== to.pools.map(p => p.layout).join())
    checklist.push(`Parallel layout changes (${from.pools.map(p => p.layout).join(' / ')} → ${to.pools.map(p => p.layout).join(' / ')}): check the engine accepts it and that each instance fits in memory at peak context.`);
  checklist.push('Shadow the target on a copy of live traffic at the current concurrency for at least one traffic peak; compare TTFT and TPOT to the estimates above.');
  checklist.push('Cut over a small share of traffic first, with the current config kept warm and a rollback that takes one routing change.');
  checklist.push('Hold the cutover until the shadow numbers fall within your targets at peak, not the average.');
  const verdict = blockers.length ? 'blocked' : kinds.has('quality') ? 'review-quality' : kinds.has('behavior') ? 'validate-behavior' : to.found && from.found ? 'cost-only' : 'check-sizing';
  return { verdict, from, to, delta, changes, blockers, checklist };
}

const round = (x, d = 0) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const ms = s => (s == null ? '–' : `${Math.round(s * 1000)} ms`);

export function migrateText(r) {
  const L = [];
  const side = (name, s) => `${name}: ${s.found ? `${s.gpu} ${s.pools.map(p => `${p.role} ${p.instances}×${p.layout}`).join(', ')}; ${s.provisionedGpus} GPUs provisioned, $${round(s.costPerHour)}/h` : `no layout meets its targets (${s.gpu})`}`;
  L.push(`Migration: ${r.verdict}`);
  L.push(side('from', r.from));
  L.push(side('to  ', r.to));
  const signed = (x, unit = '') => `${x >= 0 ? '+' : '-'}${unit === '$' ? '$' : ''}${Math.abs(x)}${unit === '%' ? '%' : ''}`;
  if (r.delta) L.push(`change: ${signed(r.delta.provisionedGpus)} GPUs, ${signed(r.delta.costPct, '%')} per hour${r.delta.costPerMOutputTokens != null ? `, ${signed(r.delta.costPerMOutputTokens, '$')} per 1M output tokens` : ''}`);
  if (r.changes.length) { L.push('\nchanged inputs (a field not given uses the sizer default):'); for (const c of r.changes) L.push(`  ${c.field}: ${c.from === null ? 'default' : JSON.stringify(c.from)} → ${c.to === null ? 'default' : JSON.stringify(c.to)} (${c.kind})`); }
  if (r.blockers.length) { L.push('\nblockers:'); for (const b of r.blockers) L.push(`  ${b}`); }
  L.push('\ncutover checklist:');
  r.checklist.forEach((c, i) => L.push(`  ${i + 1}. ${c}`));
  L.push('\nEstimates from the sizer, not measurements. Checklist items are what to verify, not verified here.');
  return L.join('\n') + '\n';
}

function readConfig(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { throw new MigrateUsage(`cannot read ${file}: ${e.code || e.message}`); }
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw new MigrateUsage(`${file} is not JSON: ${e.message}`); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new MigrateUsage(`${file} must be one JSON object of sizer inputs`);
  if (!obj.model || !obj.gpu) throw new MigrateUsage(`${file} needs model and gpu`);
  return obj;
}

export function migrate(fromInput, toInput, sizer = SIZER) {
  const a = sizeInput(fromInput, sizer), b = sizeInput(toInput, sizer);
  return planMigration(summary(a), summary(b), { fromInput, toInput });
}

// ---- CLI -----------------------------------------------------------------------------------------------------------
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json' || a === '-h' || a === '--help') { opt[a.replace(/^-+/, '')] = true; continue; }
    if (a.startsWith('--')) { opt[a.slice(2)] = args[++i]; }
  }
  try {
    if (opt.help || opt.h) { process.stdout.write('node tools/migrate.mjs --from current.json --to target.json [--json]\n'); process.exit(0); }
    if (!opt.from || !opt.to || opt.from === true || opt.to === true) throw new MigrateUsage('give --from CURRENT.json and --to TARGET.json (sizer input objects)');
    const r = migrate(readConfig(opt.from), readConfig(opt.to));
    if (opt.json) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(migrateText(r));
    process.exit(r.blockers.length ? 1 : 0);
  } catch (e) {
    if (e instanceof MigrateUsage) { console.error(e.message); process.exit(2); }
    throw e;
  }
}
