import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeDemand } from '../src/spill.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const spill = demand => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'spill', '--demand', demand, '--options', path.join(ROOT, 'examples', 'spill-options.yaml'), '--json'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('epoch seconds (a Prometheus export) are seconds, not milliseconds', () => {
  const t0 = Date.parse('2026-11-16T00:00:00Z') / 1000;
  assert.deepEqual(normalizeDemand([{ t: t0, rps: 1 }, { t: t0 + 3600, rps: 2 }, { t: t0 + 7200, rps: 3 }]), { dt: 1, rps: [1, 2, 3] });
  assert.deepEqual(normalizeDemand([{ t: t0, rps: 1 }, { t: t0 + 900, rps: 2 }]), { dt: 0.25, rps: [1, 2] });
  // epoch milliseconds and ISO dates as before
  assert.deepEqual(normalizeDemand([{ t: t0 * 1000, rps: 1 }, { t: (t0 + 3600) * 1000, rps: 2 }]), { dt: 1, rps: [1, 2] });
  assert.deepEqual(normalizeDemand([{ time: '2026-11-16T00:00:00Z', rps: 1 }, { time: '2026-11-16T00:30:00Z', rps: 2 }]), { dt: 0.5, rps: [1, 2] });
});

test('the example week with epoch-second times plans as the same week with ISO times', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-epoch-'));
  try {
    const lines = fs.readFileSync(path.join(ROOT, 'examples', 'spill-demand.csv'), 'utf8').trim().split('\n');
    const csv = ['t,rps', ...lines.slice(1).map(l => { const [t, rps] = l.split(','); return `${Date.parse(t) / 1000},${rps}`; })].join('\n') + '\n';
    const file = path.join(dir, 'demand.csv');
    fs.writeFileSync(file, csv);
    const iso = spill(path.join(ROOT, 'examples', 'spill-demand.csv')), epoch = spill(file);
    assert.equal(epoch.hours, 168); assert.equal(epoch.intervalHours, 1);
    assert.equal(epoch.best.strategy, iso.best.strategy);
    assert.equal(epoch.best.totalPerYear, iso.best.totalPerYear);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
