import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNetwork } from '../src/path-network.mjs';
import { diagnoseEvidence } from '../src/path-report.mjs';

// A leg of 30 probes, all with the same phases (ms), so p50 and p95 are those phases.
const leg = (to, o) => Array.from({ length: 30 }, () => ({ from: 'gw', to, dnsMs: 0, connectMs: 0.4, tlsMs: 0.4, serverMs: 4, transferMs: 0.2, ...o }));
const leadOf = (r, to) => r.legs.find(l => l.to === to).lead;

test('a healthy link with a fast destination is ok, not a server lead', () => {
  // 4 ms to first byte over a 1 ms link: dominant, but far under the 100 ms floor
  const r = analyzeNetwork({ samples: leg('lan', {}) });
  assert.equal(leadOf(r, 'lan'), 'ok');
  assert.equal(r.legs[0].why, 'every phase within its threshold');
  assert.equal(r.legs[0].next, undefined);
});

test('the floor is 100 ms at p95, the Path Doctor large-component threshold; above it the server lead stands', () => {
  const r = analyzeNetwork({ samples: [...leg('at-floor', { serverMs: 100 }), ...leg('over', { serverMs: 101 }), ...leg('slow', { serverMs: 900 })] });
  assert.equal(leadOf(r, 'at-floor'), 'ok', 'at the floor is not over it, as with the dns, handshake and distance leads');
  assert.equal(leadOf(r, 'over'), 'server');
  assert.equal(leadOf(r, 'slow'), 'server');
  assert.match(r.legs.find(l => l.to === 'slow').why, /900 ms to first byte at p95/);
});

test('over the floor, the server phase still has to dominate the network phases', () => {
  // 150 ms server against 80 ms of network: over the floor, not twice the network
  const r = analyzeNetwork({ samples: leg('mixed', { connectMs: 30, tlsMs: 45, serverMs: 150, transferMs: 5 }) });
  assert.equal(leadOf(r, 'mixed'), 'ok');
});

test('network.options.serverMs moves the floor, in the library and in the report', () => {
  assert.equal(leadOf(analyzeNetwork({ samples: leg('lan', {}) }, { serverMs: 3 }), 'lan'), 'server');
  const r = diagnoseEvidence({ network: { samples: leg('lan', {}), options: { serverMs: 3 } } });
  assert.equal(leadOf(r.network, 'lan'), 'server');
  assert.equal(leadOf(diagnoseEvidence({ network: { samples: leg('lan', {}) } }).network, 'lan'), 'ok');
});
