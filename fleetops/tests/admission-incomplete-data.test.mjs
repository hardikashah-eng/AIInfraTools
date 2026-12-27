// The admission gate on data it used to mishandle: three days of burn-in samples (a spread past ~125,000 arguments
// threw), peers' NCCL results without a number (the reference became NaN and every node failed with "NaN%"), and device
// samples without a temperature (the evidence read "max -Infinity°C").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import * as Adm from '../src/admission.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs'), run = promisify(execFile);
const H = 3600, T0 = Date.UTC(2026, 10, 20) / 1000, NOW = T0 + 4 * 86400;
const V = { driver: '550.54.15', cuda: '12.4', nccl: '2.21.5', vbios: '96.00.89.00.01', kernel: '5.15.0-105' };

// five admitted H100 peers and a candidate `new1` that passes everything; o shapes the peers' NCCL results and the
// candidate's burn-in samples. Written into `s`, a MemStore or an on-disk store.
function seed(s, o = {}) {
  const peers = ['p1', 'p2', 'p3', 'p4', 'p5'];
  s.append('inventory', peers.map(n => ({ t: T0 - 30 * 86400, node: n, sku: 'H100', devices: 8, versions: V })));
  s.append('admission', peers.map(n => ({ t: T0 - 20 * 86400, node: n, verdict: 'admit' })));
  const peerBw = o.peerBw ?? peers.map(() => 400);   // undefined: a result recorded without a value
  s.append('check', peers.flatMap((n, i) => [Object.assign({ t: T0 - 20 * 86400, node: n, check: 'nccl-allreduce', detail: 'all_reduce_perf' }, peerBw[i] === undefined ? {} : { value: peerBw[i] }), { t: T0 - 20 * 86400, node: n, check: 'pcie', value: 'gen5x16' }]));
  const links = n => Array.from({ length: 8 }, (_, g) => Array.from({ length: 18 }, (_, l) => ({ t: T0 - 20 * 86400, kind: 'nvlink', from: `${n}/gpu${g}`, to: `nvlink:${n}/gpu${g}/link${l}` }))).flat();
  s.append('topology', peers.flatMap(links));
  s.append('inventory', [{ t: NOW - 4 * 86400, node: 'new1', sku: 'H100', devices: 8, versions: V }]);
  const step = o.step ?? 60, span = o.span ?? 7 * H, dev = [];
  for (let t = NOW - span; t < NOW; t += step) for (let g = 0; g < 8; g++) dev.push(Object.assign({ t, node: 'new1', gpu: g, tensor: 0.85, eccDbeTotal: 0 }, o.temp ? o.temp(g, t) : { tempC: 74, memTempC: 80 }));
  s.append('device', dev);
  s.append('check', [{ t: NOW - 2 * H, node: 'new1', check: 'dcgm-diag', ok: true, detail: 'level 3: passed' }, { t: NOW - H, node: 'new1', check: 'nccl-allreduce', value: 395 }, { t: NOW - H, node: 'new1', check: 'pcie', value: 'gen5x16' }]);
  s.append('sdc_check', Array.from({ length: 8 }, (_, g) => ({ t: NOW - H, check: 'canary', node: 'new1', gpu: String(g), ok: true })));
  s.append('topology', links('new1'));
  return dev.length;
}
const ev = (o, policy) => { const s = new MemStore(); seed(s, o); return Adm.evaluate(s, 'new1', { now: NOW, policy }); };
const chk = (v, name) => v.checks.find(c => c.name === name);

test('admission: three days of burn-in at a 15 s scrape on 8 GPUs (138,240 samples) is evaluated, not a stack overflow', () => {
  const s = new MemStore(), n = seed(s, { step: 15, span: 3 * 86400 });
  assert.ok(n > 130000, `${n} samples`);
  const v = Adm.evaluate(s, 'new1', { now: NOW });
  assert.equal(chk(v, 'burn-in').status, 'pass', chk(v, 'burn-in').evidence);
  assert.match(chk(v, 'burn-in').evidence, /max 74°C \(HBM 80°C\)/);
  assert.equal(v.verdict, 'admit');
  // and a hot GPU among that many samples still fails the burn-in
  const hot = new MemStore(); seed(hot, { step: 15, span: 3 * 86400, temp: (g, t) => ({ tempC: g === 3 && t > NOW - H ? 93 : 74, memTempC: 80 }) });
  const h = Adm.evaluate(hot, 'new1', { now: NOW });
  assert.equal(chk(h, 'burn-in').status, 'fail'); assert.match(chk(h, 'burn-in').evidence, /GPU at 93°C \(limit 87\)/);
});

test('admission: peers\' NCCL results without a value are not bandwidth: no NaN reference, no false reject', () => {
  // all five without a value: nothing to compare with, so the check waits (incomplete), it does not fail with NaN%
  const none = ev({ peerBw: [undefined, undefined, undefined, undefined, undefined] }), n = chk(none, 'nccl');
  assert.equal(n.status, 'missing', n.evidence);
  assert.doesNotMatch(n.evidence, /NaN/);
  assert.equal(none.verdict, 'incomplete', 'not admitted without a reference, not rejected either');
  // the policy's reference applies when the peers give no numbers
  const ref = chk(ev({ peerBw: [undefined, undefined, undefined, undefined, undefined] }, { ncclRef: { H100: 400 } }), 'nccl');
  assert.equal(ref.status, 'pass', ref.evidence); assert.match(ref.evidence, /99% of 400 \(the policy reference/);
  // two numbers and three blanks are fewer than the three results a peer median needs
  const two = chk(ev({ peerBw: [400, 400, undefined, undefined, undefined] }, { ncclRef: { H100: 500 } }), 'nccl');
  assert.equal(two.status, 'fail', two.evidence); assert.match(two.evidence, /79% of 500 \(the policy reference/);
  // three numbers among blanks: the median of those three, counted as three
  const three = chk(ev({ peerBw: [400, undefined, 410, undefined, 420] }), 'nccl');
  assert.equal(three.status, 'pass'); assert.match(three.evidence, /of 410 \(median of 3 admitted H100/);
});

test('admission: burn-in without temperatures says so instead of "max -Infinity°C"', () => {
  const none = chk(ev({ temp: () => ({}) }), 'burn-in');
  assert.equal(none.status, 'pass', none.evidence);
  assert.match(none.evidence, /no GPU temperature in the samples/); assert.doesNotMatch(none.evidence, /Infinity|NaN/);
  // GPU 0 reports no temperature, GPU 5 runs at 93°C: the limit still catches GPU 5
  const hot = chk(ev({ temp: g => (g === 0 ? {} : { tempC: g === 5 ? 93 : 74, memTempC: 80 }) }), 'burn-in');
  assert.equal(hot.status, 'fail', hot.evidence); assert.match(hot.evidence, /GPU at 93°C/);
  // some samples without a temperature: the maximum of those that have one
  const some = chk(ev({ temp: g => (g % 2 ? {} : { tempC: 70 + g, memTempC: 80 }) }), 'burn-in');
  assert.match(some.evidence, /max 76°C \(HBM 80°C\)/);
});

test('admission CLI: admit check on a store whose peers recorded NCCL without a value waits instead of rejecting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admit-nan-')), store = path.join(dir, 'store');
  try {
    const s = await openStore(store); seed(s, { peerBw: [undefined, undefined, undefined, undefined, undefined], temp: () => ({}) });
    if (s.close) await s.close();
    const r = await run(process.execPath, [cli, 'admit', 'check', 'new1', '--store', store, '--now', String(NOW), '--json']).catch(e => e);
    const a = JSON.parse(r.stdout).admission;
    assert.equal(r.code, 2, 'exit 2: incomplete, not 3: reject');
    assert.equal(a.verdict, 'incomplete'); assert.deepEqual(a.missing, ['nccl']); assert.deepEqual(a.failed, []);
    assert.doesNotMatch(JSON.stringify(a.checks), /NaN|Infinity/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
