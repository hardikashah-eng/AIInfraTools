// The CLI counts records still running (end null) up to now: the clock, or --now. Before, it passed no `now` to the
// ledger, so such a record was cut at the latest end in the file, and dropped when it started after that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'ledger.mjs'), run = promisify(execFile);
const T0 = Date.parse('2026-11-10T00:00:00Z') / 1000, H = 3600;
// ann's job ran 00:00–01:00; bo's started at 02:00 and is still running (as `import slurm` writes a RUNNING job)
const RECS = [
  { id: 'a', start: T0, end: T0 + H, gpus: 8, gpuType: 'H100', user: 'ann', status: 'succeeded' },
  { id: 'b', start: T0 + 2 * H, end: null, gpus: 8, gpuType: 'H100', user: 'bo', status: 'running' },
];
function usage(recs) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-now-')), 'u.jsonl');
  fs.writeFileSync(f, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  return f;
}
const report = async (f, ...more) => JSON.parse((await run(process.execPath, [cli, 'report', '--usage', f, '--by', 'user', '--json', ...more])).stdout);
const gpuH = (rep, user) => (rep.groups.find(g => g.key.user === user) || { alloc: 0 }).alloc / H;

test('a record still running that started after every other record ended is counted up to --now', async () => {
  const rep = await report(usage(RECS), '--now', '2026-11-10T04:00:00Z');
  assert.equal(rep.to, T0 + 4 * H);
  assert.equal(gpuH(rep, 'bo'), 16, '8 GPUs from 02:00 to 04:00');
  assert.equal(gpuH(rep, 'ann'), 8);
  assert.equal(rep.totals.alloc / H, 24);
});

test('without --now, a running record is counted up to the clock', async () => {
  const before = Math.floor(Date.now() / 1000), rep = await report(usage(RECS)), after = Math.ceil(Date.now() / 1000);
  assert.ok(rep.to >= before && rep.to <= after, `window ends now (${rep.to} in ${before}..${after})`);
  assert.ok(gpuH(rep, 'bo') >= 8 * (before - (T0 + 2 * H)) / H);
});

test('a window that ends after --now counts a running record only up to --now (no future GPU-hours)', async () => {
  const rep = await report(usage(RECS), '--now', '2026-11-10T04:00:00Z', '--to', '2026-11-12T00:00:00Z');
  assert.equal(rep.to, T0 + 48 * H, 'the window is still the one asked for');
  assert.equal(gpuH(rep, 'bo'), 16);
});

test('a running record that started before the latest end still runs on to --now, not to that end', async () => {
  const recs = [{ id: 'c', start: T0, end: null, gpus: 4, user: 'cy', status: 'running' }, { id: 'a', start: T0, end: T0 + H, gpus: 8, user: 'ann', status: 'succeeded' }];
  assert.equal(gpuH(await report(usage(recs), '--now', String(T0 + 3 * H)), 'cy'), 12, '4 GPUs for 3 hours, epoch seconds accepted');
});

test('usage with nothing running reads the same whatever --now says', async () => {
  const f = usage([RECS[0], { id: 'd', start: T0 + H, end: T0 + 2 * H, gpus: 2, user: 'di', status: 'failed' }]);
  const a = await report(f, '--now', '2026-11-10T04:00:00Z'), b = await report(f, '--now', '2027-01-01T00:00:00Z'), c = await report(f);
  assert.deepEqual(a, b); assert.deepEqual(a, c);
  assert.equal(a.to, T0 + 2 * H);
});

test('--now must be a time', async () => {
  await assert.rejects(run(process.execPath, [cli, 'report', '--usage', usage(RECS), '--now', 'yesterday']), e => /--now takes an ISO date or epoch seconds/.test(e.stderr));
});
