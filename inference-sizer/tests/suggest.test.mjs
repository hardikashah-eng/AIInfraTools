// What would change the answer: the Sizer re-planned one change at a time, and FleetScope what-ifs from a bottleneck.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const M = require('../src/model.js'), C = require('../src/catalog.js'), S = require('../src/suggest.js');
const settings = (model, gpu, patch = {}) => { const m = C.MODELS.find(x => x.id === model), g = C.GPUS.find(x => x.id === gpu); return Object.assign({}, M.SETTINGS, m, g, { modelId: m.id, gpuId: g.id }, patch); };

test('forSizer: each change re-planned, kept only when it needs fewer GPUs, fewest first, with cost when there is a price', () => {
  const s = settings('llama33-70b', 'H100', { wprec: 'bf16', price: 2.5 }), r = M.plan(s), xs = S.forSizer(s, r, M);
  const ids = xs.map(x => x.id);
  assert.ok(ids.includes('fp8-weights') && ids.includes('spec-decode') && ids.includes('prefix-cache'), ids.join());
  assert.ok(xs.every(x => x.after < x.before && x.before === r.chosen.provGPUs));
  assert.ok(xs.every((x, i) => !i || xs[i - 1].saved >= x.saved), 'fewest GPUs first');
  assert.equal(xs.find(x => x.id === 'fp8-weights').risk, 'quality'); assert.equal(xs[0].costBefore, r.chosen.provGPUs * 2.5 * 730);
  // already FP8 weights and KV on a GPU without FP4: those levers aren't offered
  const s2 = settings('llama33-70b', 'H100', { wprec: 'fp8', kvprec: 'fp8' }), ids2 = S.forSizer(s2, M.plan(s2), M).map(x => x.id);
  assert.ok(!ids2.includes('fp8-weights') && !ids2.includes('fp4-weights') && !ids2.includes('fp8-kv'));
  // a context far larger than any request: a shorter one is tried
  const s3 = settings('llama31-8b', 'L40S', { ctx: 131072, peakIn: 4000, peakOut: 1000, kvprec: 'bf16', conc: 4000, concSource: 'max' }), xs3 = S.forSizer(s3, M.plan(s3), M);
  for (const x of xs3) assert.ok(x.after < x.before);
  assert.deepEqual(S.forSizer(s, { chosen: null }, M).filter(x => x.saved != null), [], 'no baseline: nothing is a saving');
  const sf = S.specFactor({ tm: 0.01, tc: 0.001, comm: 0, ovh: 0 }); assert.ok(sf.factor < 0.5 && sf.E > 2.5);
});

test('forFleet: what-ifs from the first bottleneck and the cache, phrased for the Ask box', () => {
  const kv = S.forFleet({ bottleneck: { first: { kind: 'kv', name: 'on-prem' } }, locality: { hits: 1, misses: 3, cachedShare: 0.2 }, tpotP99: 0.04 });
  assert.deepEqual(kv.map(x => x.ask), ['Turn on KV-aware routing', 'Add 2 instances to on-prem', 'Turn on speculative decoding']);
  assert.equal(S.forFleet({ bottleneck: { first: { kind: 'tpot', name: 'neo' } }, spec: { k: 3 } })[0].ask, 'Turn on speculative decoding');
  assert.equal(S.forFleet({ bottleneck: { first: { kind: 'compute', name: 'p' } } })[1].ask, 'What if p moves to B200?');
  for (const kind of ['queue', 'cold', 'link', 'linkdown', 'down']) assert.ok(S.forFleet({ bottleneck: { first: { kind, name: 'x' } }, spec: {} }).length >= 1, kind);
  assert.equal(S.forFleet({ bottleneck: { first: null }, locality: { hits: 9, misses: 1, cachedShare: 0.9 }, spec: {} }).length, 0, 'healthy: nothing to try');
  assert.equal(S.forFleet({ locality: { hits: 0, misses: 5, cachedShare: 0 }, spec: {} })[0].id, 'cache-routing');
  assert.deepEqual(S.forFleet(null), []);
});

const CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(c => { try { execFileSync('bash', ['-lc', `command -v ${c}`], { stdio: 'ignore' }); return true; } catch { return false; } });
test('no mocks: the built Sizer page shows "What would change this" beside the answer', { skip: !CHROME && 'no Chrome on this host' }, () => {
  execFileSync(process.execPath, ['build.mjs'], { cwd: root });
  const url = 'file://' + path.join(root, 'dist/index.html');
  const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=5000', '--dump-dom', url], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
  const res = dom.slice(dom.indexOf('id="results"'), dom.indexOf('</main>', dom.indexOf('id="results"')));
  assert.match(res, /id="suggestions"[\s\S]*What would change this/);
  assert.match(res, /aiinfra assess traces\/ --model \S+ --gpu \S+/);
  assert.ok(!/NaN|undefined/.test(res.slice(res.indexOf('id="suggestions"'), res.indexOf('</section>', res.indexOf('id="suggestions"')))));
  assert.ok(fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8').includes('root.SizerSuggest = api'));
});
