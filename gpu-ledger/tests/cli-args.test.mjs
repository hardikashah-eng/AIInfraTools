// The CLI reads `--flag=value` as `--flag value`, and refuses a flag it doesn't know, a value flag with no value and a
// value on --json or --help. Before, `--flag=value` was stored under the key "flag=value" and never read, so
// `report --from=… --to=…` billed every record in the file; a misspelt flag was dropped the same way; and `--json` took
// the next argument as its value, so `gpu-ledger --json report …` lost the command and printed nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'ledger.mjs'), run = promisify(execFile);
const T0 = Date.parse('2026-11-10T00:00:00Z') / 1000, H = 3600, DAY = 24 * H;
// ann ran 8 GPUs on day 1, bo 8 GPUs on day 3: a window of day 1 holds ann's 192 GPU-hours and none of bo's
const RECS = [
  { id: 'a', start: T0, end: T0 + DAY, gpus: 8, gpuType: 'H100', user: 'ann', status: 'succeeded' },
  { id: 'b', start: T0 + 2 * DAY, end: T0 + 3 * DAY, gpus: 8, gpuType: 'H100', user: 'bo', status: 'succeeded' },
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-args-')), usage = path.join(dir, 'u.jsonl');
fs.writeFileSync(usage, RECS.map(r => JSON.stringify(r)).join('\n') + '\n');
const ledger = async (...a) => (await run(process.execPath, [cli, ...a])).stdout;
const fails = (a, re) => assert.rejects(run(process.execPath, [cli, ...a]), e => e.code === 1 && re.test(e.stderr + e.stdout));
const FROM = '2026-11-10T00:00:00Z', TO = '2026-11-11T00:00:00Z';

test('--from=T --to=T set the window, as --from T --to T do', async () => {
  const spaced = JSON.parse(await ledger('report', '--usage', usage, '--from', FROM, '--to', TO, '--json'));
  const joined = JSON.parse(await ledger('report', `--usage=${usage}`, `--from=${FROM}`, `--to=${TO}`, '--json'));
  assert.equal(joined.from, T0); assert.equal(joined.to, T0 + DAY);
  assert.equal(joined.totals.alloc / H, 192, "ann's day only, not bo's");
  assert.deepEqual(joined, spaced);
});

test('a value keeps every = after the first (--map=start=Begin)', async () => {
  const csv = path.join(dir, 'jobs.csv'), out = path.join(dir, 'csv.jsonl');
  fs.writeFileSync(csv, 'Begin,end,gpus,user\n2026-11-10T00:00:00Z,2026-11-10T01:00:00Z,4,cy\n');
  const r = JSON.parse(await ledger('import', 'csv', csv, '--map=start=Begin', `--out=${out}`, '--json'));
  assert.equal(r.records, 1); assert.equal(r.gpuHours, 4);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).start, T0);
});

test('an unknown or misspelt flag is refused, naming it, not dropped', async () => {
  await fails(['report', '--usage', usage, '--form', FROM], /unknown flag --form/);
  await fails(['report', '--usage', usage, '--form=2026-11-10'], /unknown flag --form\b/);
  const r = await run(process.execPath, [cli, 'report', '--usage', usage, '--frm', FROM, '--json']).catch(e => e);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).error, /unknown flag --frm/, 'one JSON error object under --json');
});

test('a value flag with no value is refused, not read as unset', async () => {
  await fails(['report', '--usage', usage, '--from'], /--from needs a value/);
  await fails(['report', '--usage', usage, '--from=', '--to', TO], /--from needs a value/);
  await fails(['report', '--usage', usage, '--from', '--to', TO], /--from needs a value/);
});

test('--json takes no value: the command after it is still the command', async () => {
  const rep = JSON.parse(await ledger('--json', 'report', '--usage', usage, '--from', FROM, '--to', TO));
  assert.equal(rep.totals.alloc / H, 192);
  await fails(['report', '--usage', usage, '--json=yes'], /--json takes no value/);
});

test('--help still prints the usage, whatever else is on the line', async () => {
  assert.match(await ledger('report', '--help'), /^gpu-ledger: who used which GPUs/);
  assert.match(await ledger('--help', '--nope'), /^gpu-ledger: who used which GPUs/);
});
