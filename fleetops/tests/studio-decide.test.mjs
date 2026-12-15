// Studio Decide: which chips for one workload across vendors. The model runs on the Inference Sizer's real engine and
// on telemetry computed from gpu-health's real vendor profiles and the chart's real collector; the built page runs its
// own scripts in a VM with a minimal document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as D from '../src/studio/decide-model.mjs';
import { decideHtml, telemetry, modelScript, OUT, CSP } from '../build-decide.mjs';

const require = createRequire(import.meta.url);
const Model = require('../../inference-sizer/src/model.js');
const Catalog = require('../../inference-sizer/src/catalog.js');
const Registry = require('../../inference-sizer/src/accelerators.js');
const T = telemetry();
const ENGINE = { Model, Catalog, Registry, telemetry: T };

test('telemetry per vendor comes from gpu-health profiles and the chart collector', () => {
  for (const k of ['nvidia', 'amd', 'gaudi', 'neuron', 'tpu', 'sambanova']) assert.ok(T[k], k);
  assert.ok(T.nvidia.checks.includes('ecc') && T.nvidia.checks.includes('utilization'));
  assert.equal(T.nvidia.collected, true, 'DCGM metrics are kept');
  assert.equal(T.amd.collected, true, 'AMD exporter metrics are kept');
  // the chart's collector keep-list has no habanalabs_ or neuroncore_ series today
  assert.equal(T.gaudi.collected, false); assert.equal(T.neuron.collected, false);
  assert.equal(T.tpu.collected, null, 'TPU telemetry comes from the JSONL collector, not the chart');
  assert.ok(T.tpu.checks.includes('utilization') && T.tpu.checks.includes('memory'), 'TPU fields parsed from tpu-collect.py');
  for (const v of Object.values(T)) assert.equal(v.checks.length + v.blind.length, 10);
  // a synthetic collector that keeps everything flips the answer: the field comes from the YAML, not a constant
  const all = telemetry({ collectorYaml: "- source_labels: [__name__], regex: '.*', action: keep" });
  assert.equal(all.gaudi.collected, true);
  assert.throws(() => telemetry({ collectorYaml: 'nothing' }), /no __name__ keep rule/);
});

test('decide: sizes every chip, ranks by cost, and picks the cheapest spec-backed modeled fit', () => {
  const r = D.decide({}, ENGINE);
  assert.equal(r.model.id, D.DEFAULT_MODEL);
  assert.deepEqual(r.rows.map(x => x.id).sort(), [...D.DEFAULT_CHIPS].sort());
  const fit = r.rows.filter(x => x.found);
  assert.ok(fit.length >= 6, 'most chips meet the default targets');
  for (let i = 1; i < fit.length; i++) assert.ok(fit[i - 1].costPerHour <= fit[i].costPerHour, 'cheapest first');
  const pick = r.rows.find(x => x.id === r.pick);
  assert.ok(pick && pick.found && !pick.estimated, 'the pick uses vendor specifications');
  assert.ok(fit.filter(x => !x.estimated).every(x => x.costPerHour >= pick.costPerHour));
  // every row's figures are the sizer's own: same chip count as Model.plan with the same settings
  const g = Catalog.GPUS.find(x => x.id === pick.id), m = Catalog.MODELS.find(x => x.id === r.model.id);
  const direct = Model.plan(Object.assign({}, Model.SETTINGS, m, g, { model: m.id, gpu: g.id, gpuLabel: g.label }), { noSens: true });
  assert.equal(pick.chips, direct.chosen.provGPUs);
  for (const x of fit) { assert.ok(x.headroom.tpot >= 1 - 1e-9, `${x.id} meets TPOT`); assert.ok(x.headroom.ttft >= 1 - 1e-9, `${x.id} meets TTFT`); }
  assert.match(r.reason, /cheapest modeled fit using vendor specifications/);
  assert.match(r.cli, /^aiinfra sizer --model llama33-70b --compare B200,H200,MI355X/);
  assert.ok(r.vendorsThatFit.length >= 4, 'several vendors meet the targets');
});

test('decide: risks name estimated figures, thin headroom, blind telemetry and a collector that drops metrics', () => {
  const r = D.decide({ chips: ['Gaudi3', 'Trainium2', 'B200'] }, ENGINE);
  const kinds = id => r.rows.find(x => x.id === id).risks.map(k => k.kind);
  assert.ok(kinds('Gaudi3').includes('estimated') && kinds('Gaudi3').includes('collector'));
  assert.ok(kinds('Trainium2').includes('collector'));
  assert.ok(!kinds('B200').includes('collector') && !kinds('B200').includes('estimated'));
  // a chip that is estimated and cheaper than the pick is named with what it would save
  const cheapEst = r.rows.find(x => x.found && x.estimated && x.costPerHour < r.rows.find(y => y.id === r.pick).costPerHour);
  if (cheapEst) assert.match(r.reason, new RegExp(cheapEst.label.replace(/[()]/g, '.')));
  // headroom risk, on a synthetic row
  const tight = D.riskFor({ found: true, vendorKey: 'nvidia', estimated: null, headroom: { tpot: 1.02, ttft: 3 }, tpotS: 0.0294, ttftPeakS: 0.3, targets: { tpotMs: 30, ttftMs: 1000 } }, T, Registry);
  assert.deepEqual(tight.filter(k => k.kind === 'tpot').length, 1);
  const unknown = D.riskFor({ found: false, vendorKey: 'acme', estimated: null }, T, Registry);
  assert.match(unknown[0].text, /no profile for this vendor/);
});

test('decide: owned prices, your own prices, input overrides and bad requests', () => {
  const rent = D.decide({ chips: ['B200', 'MI355X'] }, ENGINE), own = D.decide({ basis: 'own', chips: ['B200', 'MI355X'] }, ENGINE);
  assert.equal(own.basis, 'own');
  for (const x of own.rows) assert.equal(x.price, Registry.byId(x.id).onprem ?? Catalog.GPUS.find(g => g.id === x.id).price);
  assert.notDeepEqual(own.rows.map(x => x.price), rent.rows.map(x => x.price));
  const mine = D.decide({ chips: ['B200', 'MI355X'], prices: { B200: 1 } }, ENGINE);
  assert.equal(mine.pick, 'B200'); assert.equal(mine.rows.find(x => x.id === 'B200').priceBasis, 'yours');
  // a tighter TPOT needs at least as many chips
  const tight = D.decide({ chips: ['B200'], inputs: { tpot: 15 } }, ENGINE), loose = D.decide({ chips: ['B200'] }, ENGINE);
  assert.ok(tight.rows[0].chips >= loose.rows[0].chips); assert.equal(tight.inputs.tpot, 15);
  assert.match(tight.cli, /--set tpot=15/);
  // an impossible target: nothing fits, no pick, and the result says so
  const none = D.decide({ chips: ['B200', 'H200'], inputs: { tpot: 0.5 } }, ENGINE);
  assert.equal(none.pick, null); assert.ok(none.rows.every(x => !x.found));
  assert.match(D.view(none), /class="pick none"/);
  assert.throws(() => D.decide({ model: 'nope' }, ENGINE), /unknown model nope/);
  assert.throws(() => D.decide({ chips: ['nope'] }, ENGINE), /unknown chip nope/);
});

test('the catalog-only replay uses the same effective prompt inputs in the actual CLI', () => {
  const cli = fileURLToPath(new URL('../../bin/aiinfra.mjs', import.meta.url));
  const report = D.decide({ chips: ['B200'], inputs: { avgIn: 16000, ttft: 20000 } }, ENGINE);
  assert.equal(report.inputs.peakIn, 16000);
  assert.match(report.cli, /--set peakIn=16000/);
  const result = JSON.parse(execFileSync(process.execPath, [cli, ...report.cli.split(' ').slice(1), '--json'], { encoding: 'utf8' })).results[0];
  assert.equal(result.estimates.ttftPeakS, report.rows[0].ttftPeakS);
  assert.equal(result.costPerHour, report.rows[0].costPerHour);
});

test('view and memo: escaped, linked to the sizer, and reproducible from the CLI', () => {
  const r = D.decide({}, ENGINE);
  const html = D.view(r), md = D.memo(r);
  assert.match(html, /<tr data-chip="[^"]+" class="picked"/);
  assert.match(html, /\.\.\/\.\.\/sizer\//);
  assert.match(md, /^# Modeled shortlist: Llama 3\.3 70B/);
  assert.match(md, /\*\*Shortlist: /);
  assert.ok(md.includes(r.cli));
  assert.match(html, /Results are modeled, not measured/);
  const low = D.decide({ chips: ['B200'], prices: { B200: 2 } }, ENGINE);
  const high = D.decide({ chips: ['B200'], prices: { B200: 14 } }, ENGINE);
  assert.equal(low.cli, high.cli);
  assert.notEqual(low.rows[0].costPerHour, high.rows[0].costPerHour);
  for (const render of [D.memo, D.view]) assert.match(render(high), /Catalog-price-only sizing replay/);
  assert.match(D.memo(high), /14 \(your price\)/);
  assert.equal(md.split('\n').filter(l => /^\| (\d+|–) \|/.test(l)).length, r.rows.length);
  // data never becomes markup
  const evil = JSON.parse(JSON.stringify(r)); evil.rows[0].label = '<img src=x onerror=alert(1)>'; evil.reason = '"\'&<b>';
  const out = D.view(evil);
  assert.ok(!out.includes('<img')); assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/); assert.match(out, /&quot;&#39;&amp;&lt;b&gt;/);
});

// a minimal document for the page's own script: the form, the output and the memo box
function fakePage(html, hash = '') {
  const chips = [...html.matchAll(/<input type="checkbox" name="chip" value="([^"]+)"( checked)?>/g)].map(m => ({ value: m[1], checked: !!m[2] }));
  const field = v => ({ value: v });
  const form = { model: Object.assign(field(D.DEFAULT_MODEL), { querySelector: sel => (/value="([^"]+)"/.exec(sel) && html.includes(`<option value="${/value="([^"]+)"/.exec(sel)[1]}"`)) ? {} : null }), basis: field('rent'),
    listeners: {}, addEventListener(t, f) { this.listeners[t] = f; },
    querySelectorAll: sel => (sel.includes(':checked') ? chips.filter(c => c.checked) : chips) };
  for (const m of html.matchAll(/<input name="(\w+)" type="number"[^>]*value="([^"]*)"/g)) form[m[1]] = field(m[2]);
  const els = { '#req': form, '#out': { innerHTML: '', textContent: '' }, '#memo': { hidden: true, value: '', select() {} } };
  for (const id of ['#showmemo', '#copymemo']) els[id] = { textContent: '', listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
  const ctx = { document: { querySelector: s => els[s] }, location: { hash }, history: { replaceState: (a, b, h) => { ctx.location.hash = h; } }, CSS: { escape: s => s }, navigator: {}, setTimeout };
  ctx.window = ctx;
  return { ctx: vm.createContext(ctx), els, chips, form };
}

test('the built page: up to date, offline, and decides in the page from the bundled engine', () => {
  const html = decideHtml();
  assert.equal(fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8'), html, 'dist/studio/decide/index.html is out of date: npm run build in fleetops/');
  assert.ok(html.includes(`content="${CSP}"`)); assert.doesNotMatch(CSP, /connect-src/, 'it fetches nothing');
  assert.match(modelScript(), /^window\.DecideModel = /);
  for (const id of D.DEFAULT_CHIPS) assert.match(html, new RegExp(`value="${id}" checked`), `${id} is ticked by default`);
  const scripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 6);
  const { ctx, els, chips, form } = fakePage(html);
  for (const s of scripts) vm.runInContext(s, ctx);
  // the page's answer is the node answer, and its address carries the inputs
  const inputs = Object.fromEntries(D.INPUTS.map(({ k }) => [k, +form[k].value]));
  const expect = D.decide({ model: D.DEFAULT_MODEL, chips: chips.filter(c => c.checked).map(c => c.value), inputs }, ENGINE);
  assert.equal(els['#out'].innerHTML, D.view(expect));
  assert.equal(expect.pick, D.decide({}, ENGINE).pick, 'the form defaults are the model defaults');
  assert.match(ctx.location.hash, /^#model=llama33-70b&chips=/);
  // change the chips and the basis: the page decides again
  chips.forEach(c => { c.checked = c.value === 'B200' || c.value === 'H200'; });
  form.basis.value = 'own'; form.listeners.change();
  assert.match(els['#out'].innerHTML, /NVIDIA/); assert.doesNotMatch(els['#out'].innerHTML, /AMD Instinct/);
  assert.match(ctx.location.hash, /chips=B200%2CH200&basis=own/);
  els['#showmemo'].listeners.click();
  assert.equal(els['#memo'].hidden, false); assert.match(els['#memo'].value, /Prices: owned/);
  chips.forEach(c => { c.checked = false; }); form.listeners.change();
  assert.match(els['#out'].innerHTML, /Pick at least one chip/);
  // a shared link restores the decision
  const shared = fakePage(html, '#model=llama33-70b&chips=MI300X&basis=rent&tpot=40');
  for (const s of scripts) vm.runInContext(s, shared.ctx);
  assert.deepEqual(shared.chips.filter(c => c.checked).map(c => c.value), ['MI300X']);
  assert.equal(shared.form.tpot.value, '40');
  assert.match(shared.els['#out'].innerHTML, /AMD Instinct MI300X/);
});
