// BigQuery writes a TIMESTAMP as "2026-11-20 10:00:00 UTC" when a billing-export query result is saved as JSON (the
// same form the repo's FOCUS import already reads: src/focus-import.mjs epochOf, examples/focus/gcp-bill.json). The
// billing-export reader's own time parser turned that into "2026-11-20T10:00:00 UTCZ", which is NaN: every GPU line
// was skipped as notUsage and `import gcp-billing` wrote an empty ledger without an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gcpBilling, awsCur } from '../src/cloud.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), run = promisify(execFile);
const CLI = path.join(here, '..', 'tools', 'ledger.mjs');

// one Spot H100 line: 4 GPUs for one hour, $9 (the shape of tests/fixtures/gcp/billing-export.jsonl; prices illustrative)
const row = (start, end) => ({ service: { description: 'Compute Engine' }, sku: { description: 'Spot Preemptible Nvidia H100 80GB GPU running in Americas' },
  usage_start_time: start, usage_end_time: end, project: { id: 'acme-ml' }, labels: [], location: { region: 'us-central1' },
  cost: 9.0, currency: 'USD', usage: { amount: 14400, unit: 'seconds' }, credits: [] });
const START = Date.parse('2026-11-20T10:00:00Z') / 1000, END = START + 3600;

test('gcp billing: "YYYY-MM-DD hh:mm:ss UTC" times read like their ISO form, fractional seconds too', () => {
  const iso = gcpBilling([row('2026-11-20T10:00:00Z', '2026-11-20T11:00:00Z')]);
  for (const [s, e] of [['2026-11-20 10:00:00 UTC', '2026-11-20 11:00:00 UTC'], ['2026-11-20 10:00:00.000000 UTC', '2026-11-20 11:00:00.000000 UTC'], ['2026-11-20 10:00:00', '2026-11-20 11:00:00']]) {
    const recs = gcpBilling([row(s, e)]);
    assert.deepEqual(recs.skipped, { notAccelerator: 0, commitmentFee: 0, notUsage: 0 }, s);
    assert.deepEqual(recs, iso, s);
    assert.deepEqual([recs[0].start, recs[0].end, recs[0].gpus, recs[0].rate], [START, END, 4, 9 / 4], s);
  }
});

test('gcp billing: a time it cannot read is still skipped as notUsage, not a record', () => {
  const recs = gcpBilling([row('yesterday', '2026-11-20T11:00:00Z'), row('', '2026-11-20T11:00:00Z')]);
  assert.equal(recs.length, 0);
  assert.equal(recs.skipped.notUsage, 2);
});

test('aws cur: ISO and space-separated usage dates keep their meaning', () => {
  const cur = (s, e) => ({ line_item_product_code: 'AmazonEC2', line_item_line_item_type: 'Usage', line_item_usage_type: 'USE1-BoxUsage:p5.48xlarge',
    product_instance_type: 'p5.48xlarge', line_item_resource_id: 'i-0abc', line_item_usage_start_date: s, line_item_usage_end_date: e, line_item_usage_amount: '1', line_item_unblended_cost: '98.32' });
  const recs = awsCur([cur('2026-11-20T10:00:00Z', '2026-11-20T11:00:00Z'), cur('2026-11-20 10:00:00', '2026-11-20 11:00:00'), cur('2026-11-20T10:00:00.000+00:00', '2026-11-20T11:00:00.000+00:00')]);
  assert.deepEqual(recs.map(r => [r.start, r.end]), [[START, END], [START, END], [START, END]]);
});

test('gpu-ledger import gcp-billing: a BigQuery JSON result with " UTC" times gives the usage records, not an empty ledger', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-bq-')), bill = path.join(dir, 'bill.jsonl'), out = path.join(dir, 'usage.jsonl');
  try {
    fs.writeFileSync(bill, [row('2026-11-20 10:00:00 UTC', '2026-11-20 11:00:00 UTC'), row('2026-11-20 11:00:00 UTC', '2026-11-20 12:00:00 UTC')].map(r => JSON.stringify(r)).join('\n') + '\n');
    const r = await run(process.execPath, [CLI, 'import', 'gcp-billing', bill, '--out', out]);
    assert.match(r.stderr, /gcp-billing: 2 GPU\/TPU line\(s\); skipped \{"notAccelerator":0,"commitmentFee":0,"notUsage":0\}/);
    const recs = fs.readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(recs.map(x => [x.start, x.end, x.gpus, x.gpuType]), [[START, END, 4, 'H100'], [END, END + 3600, 4, 'H100']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
