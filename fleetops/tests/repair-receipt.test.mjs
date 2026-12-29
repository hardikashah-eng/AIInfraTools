import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DataStore } from '../src/store.mjs';

test('repair receipt CLI verifies provided identities, not missing historical inputs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-'));
  try {
    const dir = path.join(root, 'store'), input = path.join(root, 'raw.jsonl');
    const t = Date.UTC(2026, 11, 1) / 1000;
    const records = [0, 1, 2].map(i => ({ t: t + i * 86400, job: 'j', rank: 0, step: i, n: 1, durS: 1 }));
    new DataStore(dir).append('step', records.slice(0, 1));
    fs.writeFileSync(input, records.map(x => JSON.stringify(x)).join('\n'));
    const run = (...files) => {
      const r = spawnSync(process.execPath, [new URL('../tools/fleetops.mjs', import.meta.url).pathname,
        'data', 'repair-receipt', 'step', ...files, '--store', dir, '--json'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).repairReceipt;
    };
    const receipt = run(input);
    assert.deepEqual([receipt.written, receipt.verified, receipt.days.length], [2, 3, 3]);
    assert.equal(run(input).written, 0);
    assert.equal(run(input, path.join(root, 'missing.jsonl')).suppliedCoverage, 'unknown');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
