import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyzeStorage } from '../src/path-storage.mjs';
import { diagnoseEvidence } from '../src/path-report.mjs';

const example = JSON.parse(fs.readFileSync(new URL('../examples/path-network-storage.json', import.meta.url), 'utf8'));
const load = (o = {}) => ({ site: 'neo', fromSite: 'aws-east', model: 'm', bytes: 100e9, ms: 50000, ...o });

test('routes: cross-site and slow, cross-site, slow store and ok, with charges from the rate card', () => {
  const r = analyzeStorage({
    loads: [load({ ms: 100000 }), load({ ms: 150000 }), load({ site: 'neo', fromSite: 'gcs-eu', bytes: 50e9, ms: 10000 }), load({ site: 'onprem', fromSite: 'onprem', store: 'nfs', ms: 200000 }),
      load({ site: 'onprem', fromSite: 'onprem', store: 'vast', ms: 20000 }), load({ bytes: -1 }), load({ ms: 0 }), { site: 'x' }, null],
    pricing: { currency: 'USD', rates: [{ fromSite: 'aws-east', toSite: 'neo', perGb: 0.09 }] },
  });
  assert.deepEqual(r.routes.map(x => [x.site, x.fromSite, x.store, x.lead]), [['neo', 'aws-east', null, 'remote-and-slow'], ['neo', 'gcs-eu', null, 'cross-site'], ['onprem', 'onprem', 'nfs', 'slow-store'], ['onprem', 'onprem', 'vast', 'ok']]);
  const [slow, cross, store, ok] = r.routes;
  assert.deepEqual([slow.loads, slow.gb, slow.medianGBps, slow.medianLoadS, slow.estimatedCharge], [2, 200, 0.83, 125, 18]);
  assert.match(slow.notes[0], /weights cross from aws-east to neo: 200 GB in 2 load\(s\), about 18 USD at the rate card/);
  assert.match(slow.next, /mirror or cache the weights in neo/);
  assert.equal(cross.estimatedCharge, null);
  assert.match(cross.notes[0], /no rate card for this pair/);
  assert.match(store.notes[0], /0\.5 GB\/s \(median\), below 1 GB\/s: a 200 s cold start/);
  assert.match(store.next, /parallelize/);
  assert.deepEqual([ok.estimatedCharge, ok.next, ok.notes], [0, null, []]);
  assert.deepEqual(r.excluded, { loads: 4 });
  assert.equal(analyzeStorage({ loads: [load({ ms: 150000 })], pricing: { rates: [{ fromSite: 'aws-east', toSite: 'neo', perGb: 0.09 }] } }).routes[0].notes[0].endsWith('at the rate card'), true, 'no currency named');
  assert.equal(analyzeStorage({ loads: [load()] }, { minGBps: 5 }).routes[0].lead, 'remote-and-slow', 'options apply');
});

test('cold hits: a request that started while its attempt\'s replica was loading; none without times or replicas', () => {
  const loads = [load({ replica: 'r1', t: 1000, ms: 100000 }), load({ replica: 'r2', ms: 100000 })];
  const requests = [
    { id: 'q1', t: 1040, attempts: [{ id: 'a1', replica: 'r1' }, { id: 'a2', replica: 'r2', site: 'neo' }] },
    { id: 'q2', t: 1200, attempts: [{ id: 'a1', replica: 'r1' }] },
    { id: 'q3', attempts: [{ id: 'a1', replica: 'r1' }] },
    { t: 1001, attempts: [{ replica: 'r1' }] },
  ];
  assert.deepEqual(analyzeStorage({ loads }, { requests }).coldHits, [
    { request: 'q1', attempt: 'a1', site: 'neo', replica: 'r1', model: 'm', loadRemainingS: 60 },
    { request: null, attempt: null, site: 'neo', replica: 'r1', model: 'm', loadRemainingS: 99 },
  ]);
  assert.deepEqual(analyzeStorage({ loads }).coldHits, []);
});

test('input checks, and the example in the report only when the section is supplied', () => {
  assert.throws(() => analyzeStorage([]), /storage must be an object/);
  assert.throws(() => analyzeStorage(null), /storage must be an object/);
  assert.throws(() => analyzeStorage({}, { minGBps: 0 }), /minGBps > 0/);
  assert.deepEqual(analyzeStorage({}).coverage, 'missing');
  const r = diagnoseEvidence(example);
  assert.deepEqual(r.storage.routes.map(x => [x.site, x.fromSite, x.lead, x.estimatedCharge]), [['neocloud', 'aws-us-east-1', 'remote-and-slow', 25.38], ['onprem', 'onprem', 'ok', 0]]);
  assert.deepEqual(r.storage.coldHits.map(c => [c.request, c.replica, c.loadRemainingS]), [['req-cold-1', 'neo-llama-3', 88]]);
  assert.ok(!('storage' in diagnoseEvidence({})));
  assert.deepEqual(diagnoseEvidence({ otlp: [], storage: { loads: [] } }).storage.coldHits, [], 'spans give no request times, so no cold hits');
});
