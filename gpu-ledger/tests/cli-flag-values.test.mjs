// A --top, --format or time flag the CLI can't read is refused, naming the flag. Before, `report --top abc` (or 0, or
// -3) cut every group row and every saving out of the report, exit 0, so it read as nothing to save, and `--top 2.5`
// printed "… 10.5 more"; `report --format bogus` printed text; `--from garbage` stopped on "Invalid time value",
// naming no flag; `--to 2026-02-30` read as 2 March and billed another window; `import maas --origin nope` wrote
// records with no start.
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
// ann ran 8 GPUs on day 1, bo 8 GPUs on day 3
const RECS = [
  { id: 'a', start: T0, end: T0 + DAY, gpus: 8, gpuType: 'H100', user: 'ann', team: 'nlp', status: 'succeeded' },
  { id: 'b', start: T0 + 2 * DAY, end: T0 + 3 * DAY, gpus: 8, gpuType: 'H100', user: 'bo', team: 'vision', status: 'succeeded' },
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-flagvals-')), usage = path.join(dir, 'u.jsonl');
fs.writeFileSync(usage, RECS.map(r => JSON.stringify(r)).join('\n') + '\n');
const base = ['--usage', usage, '--now', '2026-11-14T00:00:00Z'];
const ledger = async (...a) => (await run(process.execPath, [cli, ...a])).stdout;
// `gpu-ledger demo`: a week of usage with planted waste, so report and insights have savings to list
const demoDir = path.join(dir, 'demo');
const demo = async () => { if (!fs.existsSync(demoDir)) await ledger('demo', '--out', demoDir); return ['--usage', path.join(demoDir, 'usage.jsonl'), '--config', path.join(demoDir, 'ledger.json'), '--now', '2026-11-16T00:00:00Z']; };
// exit 1 (the CLI's exit for every usage error), the flag named on stderr, nothing on stdout
const refused = (a, re) => assert.rejects(run(process.execPath, [cli, ...a]), e => {
  assert.equal(e.code, 1, `exit 1 for ${a.join(' ')}`);
  assert.match(e.stderr, re); assert.equal(e.stdout, '', 'no report printed');
  return true;
});

test('report --top that is not a whole number of 1 or more is refused, not a report with no rows', async () => {
  const d = await demo();
  for (const v of ['abc', '0', '-3', '2.5', ' ']) await refused(['report', ...d, '--top', v], /--top takes a whole number of 1 or more/);
  const ok = await ledger('report', ...d, '--top', '1');
  assert.match(ok, /^research\s+pretrain\b/m, 'a usable --top still prints the group rows');
  assert.match(ok, /^Where to save/m);
  assert.match(ok, /^ {2}… \d+ more \(--json for all\)$/m, 'one saving shown, a whole number of the rest');
});

test('insights --top it cannot read is refused; a usable one still lists savings', async () => {
  const d = await demo();
  await refused(['insights', ...d, '--top', 'abc'], /--top takes a whole number of 1 or more, e\.g\. 20 \(got abc\)/);
  await refused(['insights', ...d, '--top', '0'], /--top/);
  assert.match(await ledger('insights', ...d, '--top', '5'), /\/mo /, 'a saving with its $ per month');
});

test('report --format other than text, md, json or html is refused', async () => {
  await refused(['report', ...base, '--format', 'bogus'], /--format text, md, json or html \(got bogus\)/);
  const r = await run(process.execPath, [cli, 'report', ...base, '--format', 'csv', '--json']).catch(e => e);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).error, /--format .* \(got csv\)/, 'one JSON error object under --json');
  assert.match(await ledger('report', ...base, '--format', 'md'), /^# GPU ledger/);
});

test('a --from or --to it cannot read names the flag', async () => {
  await refused(['report', ...base, '--from', 'garbage'], /--from takes an ISO date or epoch seconds \(got garbage\)/);
  await refused(['report', ...base, '--to', 'next week'], /--to takes an ISO date or epoch seconds/);
  await refused(['showback', ...base, '--from', '2026-13-45'], /--from takes an ISO date/);
});

test('a date that does not exist is refused, not rolled into the next month', async () => {
  await refused(['report', ...base, '--from', '2026-11-10', '--to', '2026-02-30'], /--to takes an ISO date or epoch seconds \(got 2026-02-30\)/);
  await refused(['report', ...base, '--from', '2026-11-31T00:00:00Z'], /--from .*\(got 2026-11-31T00:00:00Z\)/);
  // real dates and epoch seconds read as before
  const rep = JSON.parse(await ledger('report', ...base, '--from', '2026-11-10', '--to', String(T0 + DAY), '--json'));
  assert.equal(rep.from, T0); assert.equal(rep.to, T0 + DAY);
  assert.equal(rep.totals.alloc / H, 192, "ann's day only");
  const leap = JSON.parse(await ledger('report', '--usage', usage, '--from', '2028-02-29', '--to', '2028-03-01', '--now', '2028-03-01', '--json'));
  assert.equal(leap.from, Date.parse('2028-02-29T00:00:00Z') / 1000, '29 February in a leap year is a date');
});

test('import maas --origin it cannot read is refused, and nothing is written', async () => {
  const csv = path.join(dir, 'daily.csv'), out = path.join(dir, 'maas.jsonl');
  fs.writeFileSync(csv, 'day,instance_id,gpu_type,workload,pd_role,gpu_count,gpu_hours,samples,zero_samples,sm_util\n3,i1,A100,online,fused,8,192,4320,432,27\n');
  await refused(['import', 'maas', csv, '--origin', 'nope', '--out', out], /--origin takes an ISO date or epoch seconds \(got nope\)/);
  assert.equal(fs.existsSync(out), false);
  const r = JSON.parse(await ledger('import', 'maas', csv, '--origin', '2026-01-01', '--out', out, '--json'));
  assert.equal(r.records, 1);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).start, Date.parse('2026-01-01T00:00:00Z') / 1000 + 3 * DAY);
});
