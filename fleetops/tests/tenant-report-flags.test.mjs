// fleetops tenant-report: a window flag it can't read is a usage error (exit 2) naming the flag, not a page on
// another window (--to junk, --from junk, a bare flag: exit 0 on the default 30 days) or "the window is empty"
// (--days abc, 0 or -3: exit 1). See docs/design/2026-12-24-tenants-window-flags.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { tenantsFlagError } from '../tools/cmd/tenants.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const T0 = Date.UTC(2026, 10, 1) / 1000, H = 3600, DAY = 86400;
const dev = (node, n) => Array.from({ length: n }, (_, i) => ({ node, gpu: String(i) }));

// One tenant (namespace acme) with one 10 h, 8-GPU job on 2026-11-01 and one on 2026-11-20, so a window that covers
// only the first shows 80 allocated GPU-hours and the default 30 days (to the newest record) shows 160.
async function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-flags-')), s = path.join(dir, 'store');
  const ds = await openStore(s);
  ds.append('placement', [
    { t: T0, job: 'a', class: 'training', namespace: 'acme', owner: 'ana', start: T0, end: T0 + 10 * H, devices: dev('n1', 8) },
    { t: T0 + 19 * DAY, job: 'b', class: 'training', namespace: 'acme', owner: 'ana', start: T0 + 19 * DAY, end: T0 + 19 * DAY + 10 * H, devices: dev('n2', 8) },
  ]);
  ds.append('job', [{ t: T0 + 10 * H, job: 'a', status: 'ok' }, { t: T0 + 19 * DAY + 10 * H, job: 'b', status: 'ok' }]);
  if (ds.flush) ds.flush();
  return (...a) => spawnSync(process.execPath, [cli, 'tenant-report', ...a, '--store', s], { encoding: 'utf8' });
}

test('a window flag it cannot read is exit 2 naming the flag, nothing on stdout', async () => {
  const run = await store();
  for (const [a, flag, got] of [
    [['--days', 'abc'], 'days', '"abc"'], [['--days', '0'], 'days', '"0"'], [['--days', '-3'], 'days', '"-3"'], [['--days'], 'days', 'no value'],
    [['--to', 'junk'], 'to', '"junk"'], [['--from', '2026-11-01', '--to', 'junk'], 'to', '"junk"'], [['--to'], 'to', 'no value'],
    [['--from', 'junk'], 'from', '"junk"'], [['--from'], 'from', 'no value'],
    [['--month'], 'month', 'no value'], [['--month', '2026-13'], 'month', '"2026-13"'], [['--month', '2026-11', '--to', 'junk'], 'to', '"junk"'],
  ]) {
    const r = run(...a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', a.join(' '));
    assert.ok(r.stderr.startsWith(`fleetops tenant-report: --${flag} takes`), `${a.join(' ')}: ${r.stderr}`);
    assert.ok(r.stderr.includes(got), `${a.join(' ')}: ${r.stderr}`);
  }
  // --json: the error as JSON on stdout, exit 2
  const j = run('--to', 'junk', '--json');
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /^fleetops tenant-report: --to takes a time/);
});

test('--from at or after the window end is exit 2 naming both times, not exit 1', async () => {
  const run = await store();
  for (const a of [['--from', '2026-11-05', '--to', '2026-11-02'], ['--from', '2099-01-01']]) {
    const r = run(...a);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /^fleetops tenant-report: --from \S+ is not before the window's end \S+ \(give --to, or an earlier --from\)/);
  }
});

test('usable values report the window they name', async () => {
  const run = await store();
  const win = (...a) => { const r = run(...a, '--json'); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); const t = JSON.parse(r.stdout).tenantReport; return [t.window, t.tenants[0].gpuHours.allocated]; };
  assert.deepEqual(win('--from', '2026-11-01', '--to', '2026-11-02'), [{ from: T0, to: T0 + DAY }, 80]);
  assert.deepEqual(win('--to', '2026-11-02', '--days', '1'), [{ from: T0, to: T0 + DAY }, 80]);
  assert.deepEqual(win('--month', '2026-11'), [{ from: T0, to: Date.UTC(2026, 11, 1) / 1000 }, 160]);
  // no window flag: 30 days to the newest record (more than a day old, so not now)
  const [w, gh] = win();
  assert.equal(w.to - w.from, 30 * DAY); assert.equal(gh, 160);
});

test('tenantsFlagError: each flag alone', () => {
  assert.equal(tenantsFlagError({}), null);
  assert.equal(tenantsFlagError({ days: '30', from: '2026-11-01', to: '1764547200', month: '2026-11' }), null);
  assert.match(tenantsFlagError({ days: '1e3' }), /^--days takes/);
  assert.match(tenantsFlagError({ days: 'NaN' }), /^--days takes/);
  assert.match(tenantsFlagError({ month: '2026-1' }), /^--month takes YYYY-MM/);
  assert.match(tenantsFlagError({ month: '2026-00' }), /^--month takes YYYY-MM/);
  assert.match(tenantsFlagError({ from: 'yesterday' }), /^--from takes/);
});
