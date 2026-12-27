// A --from, --to or --now with no time zone ("2026-11-10 00:00", "2026-11-10T00:00:00"), and a commitment's or a
// capacity entry's from/to written the same way, are UTC, as a date alone already was. On main they went through
// Date.parse, which reads a zone-less date-time in the machine's local zone: the same `report --from "2026-11-10 00:00"
// --to "2026-11-11T00:00:00"` billed 8 GPUs × 24 h ($478.08) under TZ=UTC and 8 × 16 h ($318.72) under
// TZ=America/Los_Angeles, while the report still printed its window in UTC. The importers already read zone-less times
// as UTC (adapters.mjs, cloud.mjs, focus-import.mjs). Each case runs the CLI in a child process under three zones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isoMs, epochS } from '../src/ledger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), run = promisify(execFile);
const cli = path.join(here, '..', 'tools', 'ledger.mjs');
const H = 3600, DAY = 86400, T0 = Date.parse('2026-11-10T00:00:00Z') / 1000;
// Los Angeles is UTC-8 in November and Kolkata UTC+5:30 (IANA tz database, from memory), so a local reading moves the
// window both ways
const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata'];
const job = { id: 'a', start: T0, end: T0 + DAY, gpus: 8, gpuType: 'H100', provider: 'neocloud', team: 'nlp', user: 'ann', name: 'train-x', status: 'succeeded' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-ledger-zoneless-'));
const usage = path.join(dir, 'usage.jsonl');
fs.writeFileSync(usage, JSON.stringify(job) + '\n');
const ledgerIn = (tz, ...args) => run(process.execPath, [cli, ...args, '--usage', usage, '--json'], { env: { ...process.env, TZ: tz } }).then(r => JSON.parse(r.stdout));

test('isoMs reads a date-time with no zone as UTC and leaves zoned times and dates as they were', () => {
  assert.equal(isoMs('2026-11-10 00:00'), T0 * 1000);
  assert.equal(isoMs('2026-11-10T00:00:00'), T0 * 1000);
  assert.equal(isoMs(' 2026-11-10T06:30:15.5 '), (T0 + 6 * H + 30 * 60 + 15) * 1000 + 500);
  assert.equal(isoMs('2026-11-10'), T0 * 1000, 'a date alone was already UTC');
  assert.equal(isoMs('2026-11-10T00:00:00-08:00'), (T0 + 8 * H) * 1000, 'an offset is kept');
  assert.equal(isoMs('2026-11-10T00:00:00Z'), T0 * 1000);
  assert.ok(Number.isNaN(isoMs('next spring')));
  assert.ok(Number.isNaN(isoMs(undefined)));
  assert.equal(epochS('2026-11-10 12:00', 'x'), T0 + 12 * H);
});

test('report --from/--to with no zone bills the same window in every time zone', async () => {
  for (const tz of ZONES) {
    const r = await ledgerIn(tz, 'report', '--from', '2026-11-10 00:00', '--to', '2026-11-11T00:00:00');
    assert.equal(r.from, T0, `${tz}: from`);
    assert.equal(r.to, T0 + DAY, `${tz}: to`);
    assert.equal(r.totals.alloc, 8 * DAY, `${tz}: the whole 8-GPU day is in the window`);
  }
});

test('--now with no zone counts a running record up to the same instant in every time zone', async () => {
  const running = path.join(dir, 'running.jsonl');
  fs.writeFileSync(running, JSON.stringify({ ...job, id: 'r', end: null }) + '\n');
  for (const tz of ZONES) {
    const { stdout } = await run(process.execPath, [cli, 'report', '--usage', running, '--now', '2026-11-10T12:00:00', '--json'], { env: { ...process.env, TZ: tz } });
    const r = JSON.parse(stdout);
    assert.equal(r.to, T0 + 12 * H, `${tz}: the window ends at --now`);
    assert.equal(r.totals.alloc, 8 * 12 * H, `${tz}: 12 h of 8 GPUs`);
  }
});

test('a capacity entry dated with no zone covers the same hours in every time zone', async () => {
  // 16 GPUs from 12:00 to midnight UTC: 16 × 12 GPU-hours of capacity inside the day's window
  const config = path.join(dir, 'ledger.json');
  fs.writeFileSync(config, JSON.stringify({ prices: { gpus: { H100: { neocloud: 2 } } }, capacity: [{ gpuType: 'H100', provider: 'neocloud', gpus: 16, from: '2026-11-10 12:00', to: '2026-11-11 00:00' }] }));
  const seen = [];
  for (const tz of ZONES) {
    const r = await ledgerIn(tz, 'report', '--config', config, '--from', '2026-11-10', '--to', '2026-11-11');
    assert.equal(r.unallocated[0].capacity, 16 * 12 * H, `${tz}: capacity counted from 12:00 UTC to midnight`);
    seen.push(JSON.stringify(r));
  }
  assert.equal(new Set(seen).size, 1, 'identical --json in every zone');
});
