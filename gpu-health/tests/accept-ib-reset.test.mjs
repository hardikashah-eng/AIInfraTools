// accept check, ib-errors: port error counters cleared between the before and after snapshots.
// The kernel's InfiniBand counters only count up (Documentation/ABI/stable/sysfs-class-infiniband); one that is lower
// after the runs than before was cleared in between (perfquery -R, a driver reload, a reboot). Its after value is what it
// counted since the clear. A negative delta must never cancel out errors or turn a port's errors into a pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../src/accept.mjs';
import { loadConfig } from '../src/config.mjs';

const EX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'accept', 'h100-node-pass');
const base = fs.readdirSync(EX).filter(f => !f.startsWith('ib-counters-')).sort().map(name => ({ name, text: fs.readFileSync(path.join(EX, name), 'utf8') }));
const dump = counters => Object.entries(counters).map(([k, v]) => `/sys/class/infiniband/mlx5_0/ports/1/counters/${k}:${v}`).join('\n') + '\n';
const ibErrors = (before, after, ib = {}) => check({ files: [...base, { name: 'ib-counters-before.txt', text: dump(before) }, { name: 'ib-counters-after.txt', text: dump(after) }],
  node: 'h', sku: 'H100', cfg: loadConfig({ accept: { ib } }) }).checks.find(c => c.id === 'ib-errors');

test('ib-errors: a counter cleared during the runs counts its after value, never a negative delta', () => {
  const r = ibErrors({ symbol_error: 100, link_downed: 0 }, { symbol_error: 40, link_downed: 0 });
  const port = r.measured.ports.find(p => p.port === 'mlx5_0/1');
  assert.deepEqual(port.errors, { symbol_error: 40 });
  assert.equal(port.total, 40);
  assert.deepEqual(port.reset, ['symbol_error']);
  assert.equal(r.status, 'warn');
  assert.match(r.reasons.join(' '), /mlx5_0\/1: symbol_error 40/);
  assert.match(r.reasons.join(' '), /cleared during the runs: mlx5_0\/1 symbol_error\b.*lower bound/);
});

test('ib-errors: a cleared counter cannot cancel out another counter that grew', () => {
  // on main: symbol_error -60 + link_error_recovery +50 = total -10, "no error counts during the runs", pass
  const r = ibErrors({ symbol_error: 100, link_error_recovery: 0 }, { symbol_error: 40, link_error_recovery: 50 }, { maxErrors: 60 });
  const port = r.measured.ports.find(p => p.port === 'mlx5_0/1');
  assert.deepEqual(port.errors, { symbol_error: 40, link_error_recovery: 50 });
  assert.equal(port.total, 90);
  assert.equal(r.status, 'fail');
  assert.match(r.reasons[0], /more than 60/);
});

test('ib-errors: cleared to zero with no errors since is a warn (counts unknown before the clear), not a silent pass', () => {
  const r = ibErrors({ symbol_error: 7 }, { symbol_error: 0 });
  assert.equal(r.status, 'warn');
  assert.match(r.reasons[0], /no error counts during the runs since the counters were cleared/);
  assert.deepEqual(r.measured.ports.find(p => p.port === 'mlx5_0/1').reset, ['symbol_error']);
});

test('ib-errors: counters that only went up keep the plain delta and no reset note', () => {
  const r = ibErrors({ symbol_error: 100 }, { symbol_error: 100 });
  assert.equal(r.status, 'pass');
  assert.equal(r.measured.ports.find(p => p.port === 'mlx5_0/1').reset, undefined);
  const g = ibErrors({ symbol_error: 100 }, { symbol_error: 103 });
  assert.deepEqual(g.measured.ports.find(p => p.port === 'mlx5_0/1').errors, { symbol_error: 3 });
  assert.equal(g.status, 'warn');
  assert.doesNotMatch(g.reasons.join(' '), /cleared/);
});
