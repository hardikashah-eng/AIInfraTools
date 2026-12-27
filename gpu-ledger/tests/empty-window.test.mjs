// A window with no allocated GPU time (an empty usage file, or a --from/--to that no record overlaps) says so. Before,
// every share was 0/0: `report` printed "useful NaN% · idle NaN% · lost to failures NaN%", the HTML page showed NaN% in
// its Useful tile, and the coverage line called every share 0%. And the FOCUS row for unallocated capacity carried the
// raw rate as its unit price (1.1703972602739725) where the usage rows round it to 3 decimals (1.17).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger } from '../src/ledger.mjs';
import { reportText, focusRows } from '../src/export.mjs';
import { html } from '../src/html.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'ledger.mjs'), run = promisify(execFile);
const FROM = Date.parse('2026-11-01T00:00:00Z') / 1000, TO = Date.parse('2026-11-02T00:00:00Z') / 1000, H = 3600;
// on-prem H100 priced from its parts, so its rate has many decimals (the shape of examples/ledger.example.json)
const PRICES = { gpus: { H100: { onprem: { capex: 30000, years: 4, watts: 700, pue: 1.3, kwh: 0.12, opexYear: 6000 } } } };

test('report on an empty usage file names no allocated GPU time, in text and markdown, with no NaN', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-empty-')), 'u.jsonl');
  fs.writeFileSync(f, '');
  for (const fmt of ['text', 'md', 'html']) {
    const { stdout } = await run(process.execPath, [cli, 'report', '--usage', f, '--from', '2026-11-01', '--to', '2026-11-02', '--now', '2026-11-03', '--format', fmt]);
    assert.doesNotMatch(stdout, /NaN/, fmt);
    assert.match(stdout, /no GPU time allocated in this window/, fmt);
  }
  const j = JSON.parse((await run(process.execPath, [cli, 'report', '--usage', f, '--from', '2026-11-01', '--to', '2026-11-02', '--now', '2026-11-03', '--json'])).stdout);
  assert.equal(j.totals.alloc, 0); assert.equal(j.totals.efficiency, null);
  assert.doesNotMatch(JSON.stringify(j), /NaN/);
});

test('a window no record overlaps keeps the unallocated capacity, budgets and savings, and drops the 0% coverage line', () => {
  const recs = [{ id: 'late', start: TO + H, end: TO + 2 * H, gpus: 8, gpuType: 'H100', cluster: 'c', org: 'o', user: 'u', status: 'succeeded' }];
  const L = ledger(recs, { from: FROM, to: TO, now: TO, prices: PRICES, capacity: [{ cluster: 'c', gpuType: 'H100', gpus: 8 }] });
  assert.equal(L.totals.alloc, 0);
  const t = reportText(L, { by: ['org'], budgets: [{ key: 'org:o', perMonth: 0, budget: 100, share: 0 }] });
  assert.match(t, /no GPU time allocated in this window: no usage record overlaps it/);
  assert.match(t, /unallocated c H100: 100% of capacity \(192 GPU-h/);
  assert.match(t, /Budgets \(per month\):\n {2}org:o: run rate/);
  assert.doesNotMatch(t, /NaN|coverage:|without utilization/);
  const h = html(L, { by: ['org'] });
  assert.doesNotMatch(h, /NaN/);
  assert.match(h, /No usage record overlaps this window/);
});

test('a window with GPU time reads as before', () => {
  const recs = [{ id: 'a', start: FROM, end: FROM + H, gpus: 8, gpuType: 'H100', cluster: 'c', org: 'o', user: 'u', status: 'succeeded' }];
  const t = reportText(ledger(recs, { from: FROM, to: TO, now: TO, prices: PRICES }), { by: ['org'] });
  assert.match(t, /allocated 8\.0 GPU-h/); assert.match(t, /useful 100% · idle 0% · lost to failures 0%/); assert.match(t, /coverage: org known for 100%/);
  assert.doesNotMatch(t, /no GPU time allocated/);
});

test('the unallocated FOCUS row rounds its unit price to 3 decimals, as the usage rows do', () => {
  const recs = [{ id: 'a', start: FROM, end: FROM + H, gpus: 8, gpuType: 'H100', cluster: 'c', org: 'o', user: 'u', status: 'succeeded' }];
  const rows = focusRows(ledger(recs, { from: FROM, to: TO, now: TO, prices: PRICES, capacity: [{ cluster: 'c', gpuType: 'H100', gpus: 8 }] }));
  const used = rows.find(r => r.x_UseCase !== 'unallocated'), free = rows.find(r => r.x_UseCase === 'unallocated');
  assert.ok(used && free);
  assert.equal(free.ListUnitPrice, used.ListUnitPrice);
  assert.equal(free.ContractedUnitPrice, used.ContractedUnitPrice);
  assert.equal(free.ListUnitPrice, Math.round(free.ListUnitPrice * 1000) / 1000);
});
