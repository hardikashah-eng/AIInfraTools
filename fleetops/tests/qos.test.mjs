// llm-d / Gateway API Inference Extension flow control → flow records and the QoS check. The fixtures are two EPP
// /metrics scrapes five minutes apart in llm-d router v1.1.0's names and labels (llm_d_epp_flow_control_*; outcomes as
// pkg/epp/flowcontrol/types/outcomes.go names them): a chat pool with a premium band (100), a free band (0) with three
// tenants and a batch band (-10), and an embed pool that lost its endpoints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Flow from '../src/adapters/flow.mjs';
import { validate } from '../src/schema.mjs';
import { visible } from '../src/security.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), F = n => path.join(here, 'fixtures', n), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const before = fs.readFileSync(F('epp-before.prom'), 'utf8'), after = fs.readFileSync(F('epp-after.prom'), 'utf8');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const snap = () => Flow.flowSnapshot(after, { before, windowS: 300, t: 1000 });

test('outcomes: dispatched, shed (capacity, TTL, other), no endpoints and client cancels kept apart', () => {
  assert.deepEqual(['Dispatched', 'RejectedCapacity', 'RejectedNoEndpoints', 'RejectedOther', 'EvictedTTL', 'EvictedNoEndpoints', 'EvictedContextCancelled', 'EvictedOther', 'Rejected', 'Evicted', 'NotYetFinalized'].map(Flow.outcomeClass),
    ['dispatched', 'capacity', 'noEndpoints', 'rejected', 'ttl', 'noEndpoints', 'cancelled', 'evicted', 'capacity', 'evicted', 'other']);
});

test('snapshot: per pool and band over the window, tenants from the histogram, wait of dispatched requests, saturation', () => {
  const s = snap();
  assert.deepEqual(s.map(b => [b.pool, b.priority, b.arrivals, b.dispatched, b.shed, b.noEndpoints, b.cancelled]),
    [['chat', 100, 940, 900, 40, 0, 0], ['chat', 0, 3204, 3000, 200, 0, 4], ['chat', -10, 620, 500, 120, 0, 0], ['embed', 0, 825, 800, 0, 25, 0]]);
  const free = s[1];
  assert.deepEqual(free.tenants, { acme: { arrivals: 1930, dispatched: 1900, shed: 30 }, beta: { arrivals: 970, dispatched: 950, shed: 20 }, gamma: { arrivals: 300, dispatched: 150, shed: 150 } });
  assert.deepEqual([free.queued, free.saturation, free.windowS, free.source], [17, 0.62, 300, 'llm-d-epp']);
  assert.equal(free.waitP50, 0.01);
  assert.equal(free.waitP99, 0.5161);
  assert.equal(s[2].waitP99, 5);
  assert.equal(s[3].tenants, undefined);
  for (const r of s) assert.deepEqual(validate('flow', r), []);
  // one pool only; without the earlier scrape the counts are since the EPP started and there is no window
  assert.deepEqual(Flow.flowSnapshot(after, { before, pool: 'embed' }).map(b => b.pool), ['embed']);
  const cum = Flow.flowSnapshot(after, { t: 1 });
  assert.equal(cum[0].arrivals, 5950);
  assert.equal(cum[0].windowS, undefined);
});

test('snapshot: the Inference Extension names, the histogram when there is no requests counter, and counter resets', () => {
  const gie = after.replace(/llm_d_epp_/g, 'inference_extension_').split('\n').filter(l => !/flow_control_requests_total/.test(l)).join('\n');
  const s = Flow.flowSnapshot(gie, { t: 1 });
  const free = s.find(b => b.pool === 'chat' && b.priority === 0);
  // since the EPP started (no earlier scrape): acme 13900 + beta 6950 + gamma 2150 dispatched; 130 + 120 + 250 shed
  assert.deepEqual([free.dispatched, free.shed, free.tenants.gamma.shed], [23000, 500, 250]);
  // a counter lower than before was reset: the new value is the delta
  const reset = Flow.flowSnapshot(after, { before: after.replace(/(outcome="Dispatched",priority="100"\} )\d+/, '$19999999') });
  assert.equal(reset.find(b => b.priority === 100).dispatched, 5900);
  assert.deepEqual(Flow.flowSnapshot('vllm:num_requests_running 3\n'), []);
});

test('QoS check: no endpoints, a band shed while a lower one is served, shedding below saturation, TTL, unfair tenant', () => {
  const f = Flow.qosCheck(snap());
  assert.deepEqual(f.map(x => [x.severity, x.rule, x.pool, x.priority ?? null, x.tenant ?? null, x.count]), [
    ['critical', 'no-endpoints', 'embed', null, null, 25],
    ['high', 'shed-with-headroom', 'chat', null, null, 360],
    ['high', 'priority-inversion', 'chat', 0, null, 200],
    ['high', 'priority-inversion', 'chat', 100, null, 40],
    ['medium', 'unfair-shedding', 'chat', 0, 'gamma', 150],
    ['medium', 'ttl-evictions', 'chat', -10, null, 120],
  ]);
  assert.equal(f[3].summary, 'priority 100 lost 40 request(s) (4% of its arrivals) while lower priorities 0, -10 had 3500 dispatched');
  assert.equal(f[4].summary, 'priority 0: tenant gamma sent 9% of the requests and took 75% of the drops');
  assert.match(f[0].action, /availability problem/);
  // past the gating point it is capacity, not configuration; cancels are the client's timeout; thresholds are options
  const sat = snap().map(b => Object.assign(b, { saturation: 1.3 }));
  const g = Flow.qosCheck(sat);
  assert.ok(g.some(x => x.rule === 'saturated' && x.pool === 'chat' && x.count === 360) && !g.some(x => x.rule === 'shed-with-headroom'));
  const c = Flow.qosCheck([{ pool: 'p', priority: 0, arrivals: 100, dispatched: 80, shed: 0, cancelled: 20, ttlEvicted: 0, capacityRejected: 0 }]);
  assert.deepEqual(c.map(x => x.rule), ['client-cancels']);
  assert.equal(Flow.qosCheck(snap(), { headroom: 0.5 }).some(x => x.rule === 'shed-with-headroom'), false);
  assert.deepEqual(Flow.qosCheck([]), []);
});

test('flow records are a pool\'s: an infra scope sees every one, a team sees its own pools', () => {
  const r = snap()[0];
  assert.equal(visible({ infra: true }, 'flow', r), true);
  assert.equal(visible({ pools: ['chat'] }, 'flow', r), true);
  assert.equal(visible({ pools: ['embed'] }, 'flow', r), false);
});

test('CLI: fleetops qos from scrapes and from the store; data import epp', () => {
  const t = run(['qos', F('epp-after.prom'), '--before', F('epp-before.prom'), '--window', '300']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^chat +priority +100 +940 in +900 dispatched +40 shed/m);
  assert.match(t.stdout, /^CRITICAL embed: 25 request\(s\) failed because the pool had no ready endpoints/m);
  assert.match(t.stdout, /→ raise priority 100's band capacity/);
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-qos-')), 's');
  const im = run(['data', 'import', 'epp', F('epp-after.prom'), '--before', F('epp-before.prom'), '--window', '300', '--store', dir, '--t', '2026-12-08T18:00:00Z']);
  assert.equal(im.status, 0, im.stderr);
  const j = JSON.parse(run(['qos', '--store', dir, '--json']).stdout).qos;
  assert.equal(j.flows.length, 4);
  assert.equal(j.findings[0].rule, 'no-endpoints');
  assert.equal(JSON.parse(run(['qos', '--store', dir, '--pool', 'chat', '--json']).stdout).qos.flows.length, 3);
  const empty = run(['qos', '--store', path.join(dir, 'none')]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /no flow-control data/);
  const none = run(['data', 'import', 'epp', F('epp-none.prom'), '--store', dir]);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stderr, /no flow-control metrics .* is flow control enabled on the EPP\?/);
});
