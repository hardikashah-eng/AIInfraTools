// --known: measured offsets (chrony's), { machine: offset in ns }. A value that is not a number used to go through:
// null, "", false and [] became a measured offset of 0, so the machine was left as recorded while the report said
// "measured", with exit 0; "3ms" became NaN and crashed the correction with a BigInt RangeError (exit 1 in fix-skew,
// which means "violations remain"). Now each of fix-skew, hybrid dynamo, the skew-corrector and the library refuses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { knownOffsets, collect, estimate } from '../src/skew.mjs';
import { createCorrector } from '../src/service.mjs';
import { generate, TRUE_OFFSETS_NS } from '../src/synth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = f => path.join(here, '..', 'examples', f);
const TOOL = f => path.join(here, '..', 'tools', f);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skew-known-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SKEW_')));
const run = (tool, ...args) => spawnSync(process.execPath, [TOOL(tool), ...args], { encoding: 'utf8', env, timeout: 5000 });
const file = (name, value) => { const f = path.join(tmp, name); fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); return f; };

// The synthetic hybrid trace: batch-1 has no exchange with any other machine (src/synth.mjs: "isolated: nothing to
// measure against"), so only --known can place it. Its true offset there is -3,000,000 ns.
const demo = generate({ requests: 30 });
const traces = file('demo.json', demo.request);
const BATCH = TRUE_OFFSETS_NS['batch-1'];
const batchRow = (known, opts = {}) => estimate(collect([JSON.parse(JSON.stringify(demo.request))]), Object.assign({ known }, opts)).rows.find(r => r.domain === 'batch-1');

// examples/dynamo-synthetic-known-offsets.json gives dyn-pf-1 and dyn-dc-1 3,000,000 ns (3 ms)
const DYN = ['dynamo', '--dynamo', EX('dynamo-synthetic-request-trace.jsonl'), '--otlp', EX('dynamo-synthetic-otlp.json'), '--otlp', EX('dynamo-synthetic-other-sites.json')];
const pfLine = out => out.split('\n').find(l => l.startsWith('Clocks:')).match(/dyn-pf-1 [^,]+/)[0];

test('knownOffsets reads numbers and numeric strings, and nothing else', () => {
  assert.deepEqual(knownOffsets(undefined), {});
  assert.deepEqual(knownOffsets(null), {});
  assert.deepEqual(knownOffsets({ a: 3_000_000, b: '-1500', c: ' 2e3 ', d: 0 }), { a: 3_000_000, b: -1500, c: 2000, d: 0 });
  for (const v of [null, '', ' ', false, true, [], {}, '3ms', 'NaN', 'Infinity']) {
    assert.throws(() => knownOffsets({ 'batch-1': v }), e => e instanceof TypeError && e.message.includes(`"batch-1": ${JSON.stringify(v)} is not`), JSON.stringify(v));
  }
  assert.throws(() => knownOffsets([3_000_000]), /takes a JSON object .*\(got an array\)/);
  assert.throws(() => knownOffsets(3_000_000, 'offsets.json'), /^TypeError: offsets.json takes a JSON object .*\(got 3000000\)$/);
  assert.throws(() => knownOffsets('x'), /\(got "x"\)/);
  assert.throws(() => knownOffsets({ a: null, b: 'x', c: false, d: [], e: 1 }), /"a": null, "b": "x", "c": false and 1 more are not$/);
});

test('estimate: a known offset places an isolated machine; a value that is not a number is refused, not a measured 0', () => {
  assert.deepEqual([batchRow(undefined).method, batchRow(undefined).offsetNs], ['none', null]);
  const row = batchRow({ 'batch-1': BATCH });
  assert.deepEqual([row.method, row.offsetNs], ['measured', BATCH]);
  assert.deepEqual(batchRow({ 'batch-1': String(BATCH) }), row);
  // before: null gave { method: 'measured', offsetNs: 0 }
  assert.throws(() => batchRow({ 'batch-1': null }), /"batch-1": null is not/);
  assert.throws(() => batchRow({ 'batch-1': '3ms' }), /"batch-1": "3ms" is not/);
});

test('fix-skew --known: an offset that is not a number is exit 2 with the entry named, not a stack trace or a measured 0', () => {
  const good = run('fix-skew.mjs', traces, '--known', file('good.json', { 'batch-1': BATCH }), '--json');
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout).rows.find(r => r.domain === 'batch-1'), { domain: 'batch-1', site: 'neocloud', offsetNs: BATCH, errNs: null, method: 'measured', samples: 0 });
  // before: exit 1 with "RangeError: The number NaN cannot be converted to a BigInt" and a stack trace
  const ms = run('fix-skew.mjs', traces, '--known', file('ms.json', { 'batch-1': '3ms' }), '-o', path.join(tmp, 'out.jsonl'));
  assert.equal(ms.status, 2, ms.stderr);
  assert.match(ms.stderr, /^--known: .*ms\.json: each offset is a number of nanoseconds .*"batch-1": "3ms" is not\n$/);
  assert.doesNotMatch(ms.stderr, /RangeError|\n {4}at /);
  assert.equal(ms.stdout, '');
  assert.ok(!fs.existsSync(path.join(tmp, 'out.jsonl')), 'nothing written');
  // before: exit 0 and the row "batch-1 neocloud measured 0.0"
  const nul = run('fix-skew.mjs', traces, '--known', file('null.json', { 'batch-1': null }));
  assert.equal(nul.status, 2, nul.stdout);
  assert.match(nul.stderr, /"batch-1": null is not/);
  assert.equal(nul.stdout, '');
  const arr = run('fix-skew.mjs', traces, '--known', file('arr.json', [BATCH]));
  assert.equal(arr.status, 2, arr.stdout);
  assert.match(arr.stderr, /takes a JSON object of machine name → offset in nanoseconds \(got an array\)/);
});

test('hybrid dynamo --known: a null offset is an error, not "dyn-pf-1 measured 0 ms"; a numeric string reads as the number', () => {
  const ref = run('hybrid.mjs', ...DYN, '--known', EX('dynamo-synthetic-known-offsets.json'));
  assert.equal(ref.status, 0, ref.stderr);
  assert.equal(pfLine(ref.stdout), 'dyn-pf-1 measured 3 ms');
  const asString = run('hybrid.mjs', ...DYN, '--known', file('dyn-string.json', { 'dyn-pf-1': '3000000', 'dyn-dc-1': '3000000' }));
  assert.equal(asString.status, 0, asString.stderr);
  assert.equal(asString.stdout, ref.stdout);
  // before: exit 0 and "dyn-pf-1 measured 0 ms": the prefill machine left as recorded, 3 ms off
  const nul = run('hybrid.mjs', ...DYN, '--known', file('dyn-null.json', { 'dyn-pf-1': null, 'dyn-dc-1': 3_000_000 }));
  assert.equal(nul.status, 1, nul.stdout);
  assert.equal(nul.stdout, '');
  assert.match(nul.stderr, /^hybrid dynamo: --known .*dyn-null\.json: each offset is a number of nanoseconds .*"dyn-pf-1": null is not\n$/);
});

test('skew-corrector --known: a bad offset stops it at start-up (exit 2), not on every request', () => {
  // before: the service started, and every request carrying that machine's spans was refused with a 400 ("Could not read
  // spans: The number NaN cannot be converted to a BigInt")
  const r = run('skew-corrector.mjs', '--port', '0', '--known', file('svc.json', { 'batch-1': 'soon' }));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^--known \(or SKEW_KNOWN\): .*svc\.json: each offset is a number of nanoseconds .*"batch-1": "soon" is not\n/);
  assert.throws(() => createCorrector({ known: { 'batch-1': null } }), /"batch-1": null is not/);
  const c = createCorrector({ known: { 'batch-1': String(BATCH) } });
  const req = c.ingest(JSON.parse(JSON.stringify(demo.request)));
  assert.equal(c.offsets['batch-1'], BATCH);
  const batch = req.resourceSpans.find(rs => rs.resource.attributes.some(a => a.key === 'host.name' && a.value.stringValue === 'batch-1')).scopeSpans[0].spans[0];
  assert.deepEqual(batch.attributes.find(a => a.key === 'clock.skew_corrected_ns'), { key: 'clock.skew_corrected_ns', value: { intValue: String(BATCH) } });
  c.resolve();
  assert.equal(c.offsets['batch-1'], BATCH, 'kept after a re-solve');
});
