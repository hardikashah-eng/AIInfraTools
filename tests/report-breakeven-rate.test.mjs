// aiinfra report: the break-even GPU-hour price under half a cent is printed as a price, not "below under $0.01"
// (money() says "under $0.01" for amounts that round to a cent; the sentence already says "below").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { render } from '../bin/report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = rate => ({ store: '/tmp/s', plan: null, verify: { last: null, canaries: [] }, calibration: { entries: [] }, next: [],
  account: { perResolvedTask: 0.5, successRate: 0.8, monthly: 70, selfHost: { model: 'm', gpu: 'g', gpus: 16, bound: 'compute', breakEvenGpuRate: rate, cheaper: 'api' } } });
const line = rate => render(base(rate)).split('\n').find(l => l.includes('cheaper per resolved task'));

test('report: a break-even GPU-hour price under half a cent keeps its digits', () => {
  assert.match(line(0.0002), /cheaper per resolved task below \$0\.00020 a GPU-hour/);
  assert.match(line(0.0048), /below \$0\.0048 a GPU-hour/);
  for (const r of [0.0002, 0.0048, 0.006, 1.5, 0]) assert.doesNotMatch(line(r), /below under/);
});

test('report: prices from half a cent up read as before', () => {
  assert.match(line(0.006), /below \$0\.01 a GPU-hour/);
  assert.match(line(1.5), /below \$1\.50 a GPU-hour/);
  assert.match(line(250), /below \$250 a GPU-hour/);
  assert.match(line(null), /below – a GPU-hour/);
});

test('report --demo: the break-even line names a price', () => {
  const t = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'report', '--demo'], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /cheaper per resolved task below \$\d[\d.,]* a GPU-hour/);
  assert.doesNotMatch(t.stdout, /below under/);
});
