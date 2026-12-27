// fleetscope vendors: one trace replayed on each vendor's chip. Checks the swap (GPU count kept, GPUs per instance
// re-derived, calibration kept only on the chip it was measured on), the two held-constant modes, the ranking and pick,
// price overrides, provenance, determinism, the graph written for the pick, the CLI and its usage errors.
// Fixture: tests/fixtures/vendors-spike.csv is synthetic (the generator below): 3 requests/s for 120 s with a 25 s spike
// to 14/s from 60 s, prompts 1,500–8,000 tokens and answers 150–600. No real traffic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../src/engine.js'), V = require('../src/vendors.js'), TP = require('../src/templates.js'), IN = require('../src/ingest.js');
const here = path.dirname(fileURLToPath(import.meta.url)), FX = path.join(here, 'fixtures', 'vendors-spike.csv');
const J = JSON.parse;
const cli = a => spawnSync(process.execPath, [path.join(here, '..', 'tools', 'fleetscope.mjs'), 'vendors', ...a], { encoding: 'utf8' });

function generate() {
  let s = 12345; const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const rows = ['timestamp,input_tokens,output_tokens'];
  let t = 0;
  while (t < 120) {
    t += -Math.log(1 - rnd()) / (t >= 60 && t < 85 ? 14 : 3);
    if (t >= 120) break;
    rows.push(`${t.toFixed(3)},${Math.round(1500 + rnd() * 6500)},${Math.round(150 + rnd() * 450)}`);
  }
  return rows.join('\n') + '\n';
}
const TRACE = IN.parseTrace(fs.readFileSync(FX, 'utf8')).trace;
const lookup = (k, s) => (k === 'uploaded' ? E.scaleTrace(TRACE, s || 1, 7) : E.scaleTrace(E.genTrace(k, 7), s || 1, 7));
const burst = () => { const g = TP.TEMPLATES.find(t => t.id === 'burst').build(); g.nodes.find(n => n.type === 'trace').cfg.trace = 'uploaded'; return g; };
const row = (r, chip) => r.rows.find(x => x.chip === chip);

test('the fixture is the generator\'s output', () => {
  assert.equal(fs.readFileSync(FX, 'utf8'), generate());
  assert.equal(TRACE.length, 618);
});

test('hold gpus: each pool keeps its GPU count, the drawn chips reproduce a plain run, and the cheapest that meets is picked', () => {
  const g = burst(), r = V.compareVendors(g, { hold: 'gpus', traceLookup: lookup });
  assert.deepEqual(r.chips, ['H100', 'H200', 'B200', 'MI355X', 'Gaudi3']);   // the drawn chips, then one per vendor
  assert.equal(r.rows.length, 6);                                             // H100 + H200 as drawn gets its own row
  for (const x of r.rows) assert.equal(x.requests, TRACE.length, x.chip);     // the identical trace on every chip
  // 4 instances × 2 H100 = 8 GPUs; B200 holds Llama 3.3 70B (FP8) on one GPU, so 8 instances of 1
  const b = row(r, 'B200');
  assert.deepEqual(b.pools.map(p => [p.gpu, p.min, p.max, p.gpusPerInstance, p.swapped]), [['B200', 8, 8, 1, true], ['B200', 0, 8, 1, true]]);
  assert.equal(b.pools[0].name, 'On-prem B200');
  const h = row(r, 'H100');
  assert.deepEqual(h.pools.map(p => [p.gpu, p.min, p.max, p.gpusPerInstance, p.swapped]), [['H100', 4, 4, 2, false], ['H100', 0, 4, 2, true]]);
  // the "as drawn" row is the plain simulation of the graph
  const s = E.simulate(E.compileGraph(g, lookup).spec).summary, d = row(r, 'as drawn');
  assert.ok(d.drawn); assert.equal(d.label, 'As drawn: H100 + H200');
  assert.equal(d.slo, s.slo); assert.equal(d.peakGpus, s.peakGpus); assert.ok(Math.abs(d.costPerHr - s.costPerHr) < 1e-9); assert.ok(Math.abs(d.costPerMTok - s.costPerMTok) < 1e-9);
  assert.ok(d.slo < 0.95 && !d.meets && d.bottleneck);
  // ranking: rows that meet, by $ per million output tokens, then the rest by SLO attainment
  const ok = r.rows.filter(x => x.meets);
  assert.ok(ok.length >= 1);
  assert.deepEqual(r.rows.slice(0, ok.length), ok);
  for (let i = 1; i < ok.length; i++) assert.ok(ok[i - 1].costPerMTok <= ok[i].costPerMTok);
  for (let i = ok.length + 1; i < r.rows.length; i++) assert.ok(r.rows[i - 1].slo >= r.rows[i].slo);
  assert.equal(r.pick, ok[0].chip); assert.deepEqual(r.rows.map(x => x.rank), r.rows.map((_, i) => i + 1));
  for (const x of r.rows) {
    assert.ok(x.ttftP50 <= x.ttftP99 && x.tpotP50 <= x.tpotP99, x.chip);
    assert.ok(x.outTokPerS > 0 && x.reqPerS > 0 && x.gpuHours > 0 && x.simulations === 1 && x.factor === 1, x.chip);
  }
});

test('provenance: spec-sheet and estimated chips, calibration kept only on the chip it was measured on', () => {
  const g = burst(), on = g.nodes.find(n => n.id === 'on');
  Object.assign(on.cfg, { calibPrefill: 0.8, calibDecode: 1.2, calibOverheadS: 0.3 });
  const r = V.compareVendors(g, { hold: 'gpus', chips: ['h100', 'B200', 'gaudi3'], pools: ['On-prem H100'], traceLookup: lookup });
  assert.deepEqual(r.pools, ['on']);
  assert.equal(row(r, 'H100').figures, 'calibrated'); assert.ok(row(r, 'H100').pools[0].calibrated && row(r, 'H100').drawn);
  assert.equal(row(r, 'B200').figures, 'spec-sheet'); assert.equal(row(r, 'B200').pools[0].calibrated, false);
  assert.match(row(r, 'B200').source, /^https:\/\/www\.nvidia\.com\//);
  const ga = row(r, 'Gaudi3');
  assert.equal(ga.figures, 'estimated'); assert.equal(ga.vendor, 'Intel'); assert.ok(ga.estimated.assumed.includes('tfBf16'));
  assert.deepEqual(ga.price, { onprem: E.GPUS.Gaudi3.onprem, rent: E.GPUS.Gaudi3.rent });
  // only the named pool changes: the neocloud stays on H200
  assert.equal(row(r, 'B200').pools.length, 1);
  // the swap drops the multipliers but keeps the fixed first-token overhead, which no GPU spends
  const spec = E.compileGraph(g, lookup).spec, sw = V.swapSpec(spec, 'B200', ['on']), p = sw.pools.find(x => x.id === 'on');
  assert.equal(p.calib, null); assert.equal(p.overheadS, 0.3); assert.equal(sw.pools.find(x => x.id === 'neo').gpu, 'H200');
  assert.ok(V.swapSpec(spec, 'H100', ['on']).pools[0].calib);
  // a graph with one chip on the chosen pools has no separate "as drawn" row; the mixed-provenance label
  const r2 = V.compareVendors(g, { hold: 'gpus', chips: ['H100'], traceLookup: lookup });
  assert.equal(r2.rows.length, 2); assert.equal(row(r2, 'as drawn').figures, 'spec-sheet, partly calibrated');
});

test('hold slo: each chip is sized to the target; a chip too slow per token misses even at 8x; the pick written out reproduces its row', () => {
  const g = burst(), r = V.compareVendors(g, { chips: ['H100', 'MI355X', 'CrescentIsland'], traceLookup: lookup });
  assert.equal(r.hold, 'slo'); assert.equal(r.target, 0.95);
  const m = row(r, 'MI355X'), h = row(r, 'H100'), c = row(r, 'CRI');
  assert.ok(m.meets && h.meets && m.slo >= 0.95 && h.slo >= 0.95);
  assert.ok(m.simulations > 1 && m.factor < 8 && m.factor > 0.125);
  assert.equal(c.meets, false); assert.equal(c.factor, 8); assert.equal(c.figures, 'estimated');
  assert.ok(c.tpotP50 > r.slo.tpot);   // one instance decodes too slowly: more instances can't fix it
  assert.equal(r.rows[r.rows.length - 1], c);
  // the graph written for a row runs to the same result
  const pick = row(r, r.pick), g2 = V.applyRow(g, pick), s = E.simulate(E.compileGraph(g2, lookup).spec).summary;
  assert.equal(s.slo, pick.slo); assert.equal(s.peakGpus, pick.peakGpus);
  const n = g2.nodes.find(x => x.id === 'on');
  assert.equal(n.cfg.gpu, pick.chip); assert.equal(n.cfg.instances, pick.pools[0].min); assert.equal(n.cfg.calibPrefill, 1);
  assert.equal(g2.nodes.find(x => x.id === 'neo').cfg.max, pick.pools[1].max);
  // deterministic: the same inputs give the same output
  assert.deepEqual(V.compareVendors(g, { chips: ['H100', 'MI355X', 'CrescentIsland'], traceLookup: lookup }), r);
  // nothing meets a target no chip reaches; a fleet that meets at the smallest scale tried stops there
  const none = V.compareVendors(g, { chips: ['CRI'], pools: ['on'], traceLookup: lookup });
  assert.equal(none.pick, null);
  const easy = V.compareVendors(g, { chips: ['MI355X'], lo: 1, hi: 2, traceLookup: lookup });   // the GPU-equivalent fleet already meets it
  assert.equal(row(easy, 'MI355X').factor, 1); assert.equal(row(easy, 'MI355X').pools[0].min, 8);
});

test('prices: an override replaces the placeholder for that chip on every pool; cost is linear in it', () => {
  const g = burst(), at = p => row(V.compareVendors(g, { hold: 'gpus', chips: ['B200'], prices: { b200: p }, traceLookup: lookup }), 'B200');
  const one = at(1), two = at(2), three = at(3);
  assert.deepEqual(one.price, { override: 1 });
  assert.ok(Math.abs((two.costPerHr - one.costPerHr) - (three.costPerHr - two.costPerHr)) < 1e-9);
  assert.ok(two.costPerHr > one.costPerHr);
  const r = V.compareVendors(g, { hold: 'gpus', chips: ['B200'], prices: { B200: 0 }, traceLookup: lookup });
  assert.deepEqual(r.prices, { B200: 0 });
});

test('chips: defaults, aliases, what FleetScope cannot simulate, and errors', () => {
  const g = burst();
  g.nodes.find(n => n.id === 'on').cfg.gpu = 'MI300X';
  assert.deepEqual(V.defaultChips(g, ['on']), ['MI300X', 'B200', 'MI355X', 'Gaudi3']);
  const saved = V.REPRESENTATIVE.Intel;
  // with no representative the first Intel chip with spec-sheet figures stands in: Gaudi 2, not an estimated one
  try { delete V.REPRESENTATIVE.Intel; assert.equal(V.defaultChips(g, ['on']).at(-1), 'Gaudi2'); } finally { V.REPRESENTATIVE.Intel = saved; }
  assert.equal(V.resolveChip('gb200-nvl72'), 'GB200'); assert.equal(V.resolveChip('crescentisland'), 'CRI');
  assert.throws(() => V.resolveChip('SN50'), /SambaNova SN50.*no board power/);
  assert.throws(() => V.resolveChip('Z9000'), /Unknown chip "Z9000"/);
  const un = V.unsupported();
  assert.ok(un.some(u => u.id === 'SN50' && u.vendor === 'SambaNova'));
  assert.ok(un.every(u => !E.GPUS[u.id]));
  assert.equal(V.chipInfo('MI355X').figures, 'spec-sheet');
  const bad = [[{ hold: 'same' }, /--hold is slo or gpus/], [{ target: 2 }, /between 0 and 1/], [{ pools: ['nope'] }, /No pool "nope"/],
    [{ prices: { B200: NaN } }, /price for B200/], [{ chips: ['TPU7x'] }, /no board power/]];
  for (const [o, re] of bad) assert.throws(() => V.compareVendors(burst(), Object.assign({ traceLookup: lookup }, o)), re);
  const blank = TP.TEMPLATES.find(t => t.id === 'blank').build();
  assert.throws(() => V.compareVendors(blank), /no GPU pool/);
  const unwired = burst(); unwired.edges = [];
  assert.throws(() => V.compareVendors(unwired, { traceLookup: lookup }), /cannot run/);
  assert.ok(V.compareVendors(TP.TEMPLATES.find(t => t.id === 'disagg').build(), { hold: 'gpus', chips: ['B200'] }).rows.length === 1);
});

test('CLI: text and JSON, -o for the pick, --hold gpus, a miss, prices, and usage errors', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-vendors-')), out = path.join(d, 'pick.json');
  const t = cli(['--template', 'burst', '--trace', FX, '--chips', 'H100,MI355X,Gaudi3', '-o', out]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^FleetScope vendors: burst \(replaying 618 requests from /);
  assert.match(t.stdout, /Held constant: the SLO/);
  assert.match(t.stdout, /^1 +MI355X +AMD +spec-sheet/m);
  assert.match(t.stdout, /Cheapest that meets 95%: MI355X \(AMD\)/);
  assert.match(t.stdout, /Gaudi3: estimated from Intel/);
  assert.match(t.stdout, /Not simulated \(the accelerator registry gives no board power\): .*SN50, SN40L \(SambaNova\)/);
  assert.match(t.stdout, /Uncalibrated/);
  assert.match(t.stdout, /Graph for MI355X \(AMD\) written to/);
  assert.equal(J(fs.readFileSync(out, 'utf8')).nodes.find(n => n.id === 'on').cfg.gpu, 'MI355X');
  const j = J(cli(['--template', 'burst', '--trace', FX, '--hold', 'gpus', '--chips', 'B200,CRI', '--price', 'B200=4.1', '--json']).stdout);
  assert.equal(j.hold, 'gpus'); assert.equal(j.trace.requests, 618); assert.equal(j.rows.length, 3); assert.deepEqual(j.prices, { B200: 4.1 });
  const g = cli(['--template', 'burst', '--trace', FX, '--hold', 'gpus', '--chips', 'B200,CRI', '--price', 'B200=4.1']);
  assert.match(g.stdout, /Held constant: the GPU count/); assert.match(g.stdout, /\* misses the target/); assert.match(g.stdout, /except yours: B200 \$4\.1\/GPU-hour/);
  const n = cli(['--template', 'burst', '--trace', FX, '--chips', 'CRI', '--pools', 'on', '-o', out]);
  assert.equal(n.status, 0); assert.match(n.stdout, /No chip meets 95% even at 8× the GPU-equivalent fleet/); assert.match(n.stdout, /Nothing written/);
  assert.match(cli(['--template', 'burst', '--trace', FX, '--chips', 'CRI', '--pools', 'on', '--hold', 'gpus']).stdout, /No chip meets 95% at this GPU count/);
  assert.match(cli(['--template', 'agent', '--chips', 'B200', '--hold', 'gpus']).stdout, /built-in synthetic traffic/);
  const sc = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-vendors-sc-')); fs.writeFileSync(path.join(sc, 'training.json'), '{}');
  for (const [a, re] of [[[], /Give a source/], [['--template', 'burst', '--chips', 'SN50'], /no board power/], [['--template', 'burst', '--price', 'B200'], /--price takes CHIP=USD/],
    [['--template', 'burst', '--hold'], /--hold is slo or gpus, not "true"/], [['--scenario', sc], /vendors needs a fleet graph/]]) {
    const r = cli(a); assert.equal(r.status, 2, a.join(' ')); assert.match(r.stderr, re);
  }
});
