// A key's expires / created_at / last_active (and --now) with no time zone are UTC, whatever TZ the tool runs under.
// On main they were read in the machine's local time: a key that expired at 01:00 UTC was still active in Los Angeles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseTime } from '../src/keys.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZS = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-utc-'));
const keysFile = path.join(dir, 'keys.json'), policyFile = path.join(dir, 'policy.yaml');
// contractor: expired an hour before --now (UTC). batch: last used 90.25 days before --now, past the 90-day limit.
fs.writeFileSync(keysFile, JSON.stringify({ keys: [
  { key_alias: 'contractor', user_id: 'u', models: ['m'], max_budget: 5, created_at: '2026-11-20 00:00:00', expires: '2026-12-06 01:00:00', last_active: '2026-12-05 12:00:00' },
  { key_alias: 'batch', user_id: 'u', models: ['m'], max_budget: 5, created_at: '2026-08-01T00:00:00', expires: '2027-06-01T00:00:00.000000', last_active: '2026-09-06T20:00:00' },
] }));
fs.writeFileSync(policyFile, 'keys:\n  stale_after_days: 90\n');
const run = (tz, now) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'keys', '--keys', keysFile, '--policy', policyFile, '--now', now, '--json'],
    { encoding: 'utf8', cwd: ROOT, env: { ...process.env, TZ: tz } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('parseTime: a date-time with no zone is UTC; zones, dates and bad values read as before', () => {
  assert.equal(parseTime('2026-12-06 01:00:00'), Date.parse('2026-12-06T01:00:00Z'));
  assert.equal(parseTime('2026-12-06T01:00'), Date.parse('2026-12-06T01:00:00Z'));
  assert.equal(parseTime('2026-12-06T01:00:00.766000'), Date.parse('2026-12-06T01:00:00.766Z'));
  assert.equal(parseTime('2026-12-06T01:00:00-08:00'), Date.parse('2026-12-06T09:00:00Z'));
  assert.equal(parseTime('2026-12-06T01:00:00+00:00'), Date.parse('2026-12-06T01:00:00Z'));
  assert.equal(parseTime('2026-12-06'), Date.parse('2026-12-06T00:00:00Z'));
  assert.equal(parseTime(null), null);
  assert.equal(parseTime(''), null);
  assert.equal(parseTime('soon'), null);
});

test('CLI: expiry and staleness are the same in every TZ (zone-less export times and --now are UTC)', () => {
  for (const now of ['2026-12-06T02:00:00Z', '2026-12-06 02:00:00']) {
    for (const tz of TZS) {
      const r = run(tz, now);
      const contractor = r.rows.find(x => x.key === 'contractor');
      assert.equal(contractor.expired, true, `${tz}, --now ${now}: contractor expired at 01:00 UTC`);
      assert.deepEqual(r.findings.map(f => `${f.key} ${f.rule}`), ['batch keys/stale'], `${tz}, --now ${now}`);
    }
  }
});
