import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFallback } from '../src/path-fallback.mjs';

const policy = { classes: { customer: { allowed: ['eu-*'] } }, sites: { onprem: 'eu-west', cloud: 'us-east' } };
const pricing = { currency: 'USD', rates: [{ fromSite: 'onprem', toSite: 'cloud', perGb: 0.1 }] };
const minute = {
  scope: 'chat',
  startMs: 60000,
  windowMs: 60000,
  limitRpm: 100,
  expectedProxies: ['one', 'two'],
  proxies: [{ id: 'one', offered: 80, primaryAdmitted: 50 }, { id: 'two', offered: 75, primaryAdmitted: 50 }],
};
const request = (attempts, extra = {}) => ({ id: 'q', dataClass: 'customer', attempts, ...extra });
const evaluate = (attempts, extra, overrides = {}) => analyzeFallback({ requests: [request(attempts, extra)], policy, pricing, ...overrides }).requests[0];

test('healthy primary is slow; failed losing and successful fallback attempts retain actual destinations and work', () => {
  const x = evaluate([
    { id: 'a', site: 'onprem', dispatched: true, outcome: 'timeout', computeGpuMs: 75, networkTransfers: [] },
    { id: 'b', site: 'cloud', dispatched: true, outcome: 'succeeded', computeGpuMs: 19, networkTransfers: [
      { fromSite: 'onprem', toSite: 'cloud', bytes: 1000000000 },
    ] },
  ]);
  assert.equal(x.residency.verdict, 'violation');
  assert.deepEqual(x.residency.routes.map(a => [a.attemptId, a.region, a.verdict]), [['a', 'eu-west', 'pass'], ['b', 'us-east', 'violation']]);
  assert.deepEqual(x.work, { winnerAttemptId: 'b', nonWinningAttemptIds: ['a'], duplicateGpuMs: 75, verdict: 'observed' });
  assert.deepEqual(x.network, { bytes: 1000000000, costUsd: 0.1, costBasis: 'estimated', meteredTransfers: 0, estimatedTransfers: 1, unknownTransfers: 0 });
});

test('a failed yet dispatched out-of-region attempt violates policy; blocked attempts do not', () => {
  const success = { id: 'b', region: 'eu-west', outcome: 'success', networkTransfers: [] };
  const out = { id: 'a', region: 'us-east', outcome: 'error', networkTransfers: [] };
  assert.equal(evaluate([out, success]).residency.verdict, 'violation');
  assert.equal(evaluate([out, success]).residency.routes[0].regionSource, 'observed');
  const blocked = evaluate([{ ...out, dispatched: false }, success]);
  assert.equal(blocked.residency.verdict, 'pass');
  assert.equal(blocked.residency.routes[0].verdict, 'not_applicable');
  assert.equal(blocked.work.duplicateGpuMs, 0);
  assert.equal(evaluate([{ ...out, dispatched: false }]).residency.verdict, 'not_applicable');
  assert.equal(evaluate([{ id: 'a', site: 'onprem' }]).residency.verdict, 'unknown');
  assert.equal(evaluate([{ id: 'a', dispatched: true }]).residency.verdict, 'unknown');
  assert.equal(evaluate([success], { dataClass: 'unmapped' }).residency.verdict, 'unknown');
  assert.equal(evaluate([success], {}, { policy: { classes: { customer: { allowed: [] } } } }).residency.verdict, 'violation');
  assert.equal(evaluate([success], {}, { policy: { classes: { customer: { allowed: [1] } } } }).residency.verdict, 'unknown');
  assert.equal(evaluate([]).residency.verdict, 'unknown');
});

test('an observed denial stays a violation even when destination metadata conflicts', () => {
  const deny = evaluate([{ site: 'onprem', region: 'us-east' }]);
  assert.equal(deny.residency.verdict, 'violation');
  assert.deepEqual(deny.residency.routes[0].regionConflict, { expected: 'eu-west', observed: 'us-east' });
  assert.equal(evaluate([{ site: 'cloud', region: 'eu-west' }]).residency.verdict, 'unknown');
  assert.equal(evaluate([{ site: 'onprem', region: 'eu-west' }]).residency.verdict, 'pass');
});

test('region patterns are exact except for wildcard, with no overlap between fixed parts', () => {
  const allowed = ['eu-west-1', 'bare*metal*1', 'abc*bc', 'x*y*z'];
  const r = evaluate(['eu-west-1', 'eu-west-10', 'bare-metal-zone-1', 'bare-metal-zone-2', 'abc', 'abcbc', 'xz', 'yxz', 'xyyzz']
    .map(region => ({ region })), {}, { policy: { classes: { customer: { allowed } } } });
  assert.deepEqual(r.residency.routes.map(a => a.verdict), ['pass', 'violation', 'pass', 'violation', 'violation', 'pass', 'violation', 'violation', 'pass']);
});

test('missing losing compute, ambiguous winners, or duplicate attempt identities withhold duplicate work', () => {
  const a = { id: 'a', outcome: 'success', computeGpuMs: 2 };
  const b = { id: 'b', outcome: 'success', computeGpuMs: 5 };
  assert.equal(evaluate([a, b]).work.duplicateGpuMs, null);
  assert.equal(evaluate([a, b], { winnerAttemptId: 'b' }).work.duplicateGpuMs, 2);
  assert.equal(evaluate([a, b], { winnerAttemptId: 'c' }).work.verdict, 'unknown');
  assert.equal(evaluate([a, { ...b, dispatched: false }], { winnerAttemptId: 'b' }).work.verdict, 'unknown');
  assert.equal(evaluate([a, { ...b, id: 'a' }], { winnerAttemptId: 'a' }).work.winnerAttemptId, null);
  assert.equal(evaluate([{ outcome: 'error' }, b]).work.duplicateGpuMs, null);
  assert.equal(evaluate([{ id: 'a', outcome: 'error' }, b]).work.duplicateGpuMs, null);
  assert.equal(evaluate([{ id: 'a', outcome: 'error', computeGpuMs: 0 }, b]).work.duplicateGpuMs, 0);
});

test('complete rates separate observed, estimated, mixed, uncovered and directional charges', () => {
  const transfers = [
    { fromSite: 'onprem', toSite: 'cloud', bytes: 2000000000 },
    { fromSite: 'cloud', toSite: 'onprem', bytes: 1000000000, billedUsd: 0.3 },
  ];
  const a = { id: 'a', networkTransfers: transfers };
  assert.equal(evaluate([a]).network.costBasis, 'mixed');
  assert.equal(evaluate([a]).network.costUsd, 0.5);
  assert.equal(evaluate([a], {}, { pricing: { ...pricing, currency: 'EUR' } }).network.costUsd, null);
  assert.equal(evaluate([a], {}, { pricing: { ...pricing, rates: [...pricing.rates, ...pricing.rates] } }).network.costUsd, null);
  assert.equal(evaluate([{ networkTransfers: [{ fromSite: 'cloud', toSite: 'onprem', bytes: 123 }] }]).network.costBasis, 'unknown');
  assert.equal(evaluate([{ networkTransfers: [{ billedUsd: 0.25 }] }]).network.costUsd, 0.25);
  assert.equal(evaluate([{ networkTransfers: [{ bytes: 0 }] }]).network.costUsd, 0);
  assert.equal(evaluate([{ networkTransfers: [{ bytes: 0, billedUsd: -1 }] }]).network.costUsd, null);
  assert.equal(evaluate([{ networkTransfers: [{ bytes: 13 }] }]).network.bytes, 13);
  assert.equal(evaluate([a, { id: 'lost' }]).network.costUsd, null);
  assert.equal(evaluate([]).network.bytes, null);
});

test('aggregated RPM windows distinguish overage, healthy saturation, controlled underuse, and insufficient demand', () => {
  const proxyWindows = [minute,
    { ...minute, limitRpm: 90 },
    { ...minute, limitRpm: 110 },
    { ...minute, limitRpm: 110, expectFullUse: true },
    { ...minute, limitRpm: 200, expectFullUse: true },
  ];
  const r = analyzeFallback({ proxyWindows });
  assert.deepEqual(r.proxyWindows.map(w => w.verdict), ['within_limit', 'over_limit', 'within_limit', 'under_used', 'not_exercised']);
  assert.equal(r.proxyWindows[1].excess, 10);
  assert.equal(r.proxyWindows[3].unused, 10);
  assert.equal(r.findings, 'violations');
  assert.equal(analyzeFallback({ proxyWindows: proxyWindows.slice(1, 2) }, { rpmTolerance: 10 }).findings, 'none_observed');
});

test('RPM validation withholds verdict without aligned, coherent and complete proxy coverage', () => {
  const windows = [null, { ...minute, startMs: 60001 }, { ...minute, windowMs: 1 }, { ...minute, limitRpm: -1 },
    { ...minute, expectedProxies: null }, { ...minute, expectedProxies: ['one'] }, { ...minute, expectedProxies: ['one', null] },
    { ...minute, expectedProxies: ['one', 'one'] }, { ...minute, proxies: null }, { ...minute, proxies: minute.proxies.slice(0, 1) },
    { ...minute, proxies: [minute.proxies[0], minute.proxies[0]] }, { ...minute, proxies: [minute.proxies[0], { ...minute.proxies[1], id: 'two-other' }] },
    { ...minute, proxies: [minute.proxies[0], { ...minute.proxies[1], offered: -1 }] },
    { ...minute, proxies: [minute.proxies[0], { ...minute.proxies[1], primaryAdmitted: 1.5 }] },
    { ...minute, proxies: [minute.proxies[0], { ...minute.proxies[1], primaryAdmitted: 76 }] },
    { ...minute, proxies: minute.proxies.map(p => ({ ...p, offered: Number.MAX_SAFE_INTEGER })) },
  ];
  assert.ok(analyzeFallback({ proxyWindows: windows }).proxyWindows.every(w => w.verdict === 'unknown'));
  assert.throws(() => analyzeFallback({}, { rpmTolerance: -1 }), /rpmTolerance/);
  assert.deepEqual(analyzeFallback().requests, []);
});

test('residency counts keep violation, unknown and not applicable separate', () => {
  const r = analyzeFallback({ policy, requests: [
    request([{ region: 'us-east' }]),
    request([{ region: 'eu-east' }]),
    request([{ site: 'unknown' }]),
    request([{ dispatched: false }]),
    null,
  ] });
  assert.deepEqual(r.residencyCounts, { pass: 1, violation: 1, unknown: 2, not_applicable: 1 });
  assert.equal(r.findings, 'violations');
});
