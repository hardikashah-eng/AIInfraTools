// ClusterProof contracts (AIT-37): the two example contracts (docs/examples/clusterproof at the repository root) are
// valid; each kind of error is reported once, with its line; explain's text is stable (golden files in
// fixtures/clusterproof); the hand-written JSON Schema accepts what validate() accepts on the examples and agrees with
// it on the units.
// Every number in the examples and below is an example, not a published offer or a measurement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate, explain, explainText, parseWindow, duration, UNITS, TERMS, KIND, API_VERSION, SCHEMA_ID } from '../src/clusterproof/contract.mjs';
import { yamlLines, jsonLines, lineOf, pathText } from '../src/clusterproof/locate.mjs';
import { parseYaml } from '../../gpu-health/src/yaml.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const EX = path.join(here, '..', '..', 'docs', 'examples', 'clusterproof'), FX = path.join(here, 'fixtures', 'clusterproof');
const H100 = path.join(EX, 'h100-neocloud.yaml'), MI300X = path.join(EX, 'mi300x-neocloud.yaml');
const h100 = fs.readFileSync(H100, 'utf8'), mi300x = fs.readFileSync(MI300X, 'utf8');
const SCHEMA = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'schemas', 'clusterproof.contract.schema.json'), 'utf8'));
const run = (a, opts = {}) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', ...opts });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterproof-'));

// the H100 example with one line changed; the old text must be there exactly once
function edit(from, to, text = h100) {
  assert.equal(text.split(from).length, 2, `"${from}" once in the example`);
  return text.replace(from, to);
}
const lineIn = (text, s) => text.split('\n').findIndex(l => l.includes(s)) + 1;
const only = (v, code) => { const e = v.errors.filter(x => x.code === code); assert.equal(e.length, 1, `one ${code}: ${JSON.stringify(v.errors)}`); return e[0]; };

test('the two example contracts are valid, with no warnings, and normalize to base units', () => {
  for (const [t, f] of [[h100, H100], [mi300x, MI300X]]) {
    const v = validate(t, f);
    assert.deepEqual(v.errors, [], f); assert.deepEqual(v.warnings, [], f); assert.equal(v.valid, true);
  }
  const n = validate(h100, H100).normalized;
  assert.equal(n.kind, KIND); assert.equal(n.apiVersion, API_VERSION); assert.equal(n.example, true);
  assert.deepEqual(n.cluster, { accelerator: 'H100', catalogId: 'H100', nodes: 64, gpusPerNode: 8, gpus: 512 });
  assert.equal(n.period.days, 365); assert.equal(n.period.end - n.period.start, 365 * 86400, 'the end date is inclusive');
  assert.deepEqual(n.terms.map(t => t.id), ['node-uptime', 'cluster-capacity', 'gemm-throughput', 'nvlink-allreduce', 'fabric-allreduce', 'storage-read', 'stragglers']);
  const t = Object.fromEntries(n.terms.map(x => [x.id, x]));
  assert.equal(t['node-uptime'].target.base, 0.995);
  assert.deepEqual(t['node-uptime'].measuredBy.interval, { value: 60, unit: 's', base: 60 });
  assert.equal(t['node-uptime'].measuredBy.downAfter.base, 180);
  assert.deepEqual(t['cluster-capacity'].minHealthyNodes, { value: 62, unit: 'nodes', base: 62 });
  assert.equal(t['gemm-throughput'].peak.tflops, 989, 'the H100 dense BF16 peak from inference-sizer/src/accelerators.js');
  assert.match(t['gemm-throughput'].peak.source, /^https:\/\/www\.nvidia\.com\//);
  assert.equal(t['nvlink-allreduce'].messageSize.base, 8 * 1024 ** 3);
  assert.equal(t.stragglers.maxSlowdown.base, 0.1); assert.equal(t.stragglers.over.base, 3600); assert.equal(t.stragglers.baseline, 'median');
  assert.deepEqual(t['node-uptime'].credits.map(c => [c.below.value, c.credit.value]), [[99.5, 10], [99, 25]]);
  assert.deepEqual(t['node-uptime'].evidence, TERMS.availability.evidence, 'each term names the evidence its breach check will read');
  assert.deepEqual(n.exclusions, ['scheduled-maintenance', 'tenant-caused', 'tenant-requested', 'force-majeure']);
  const m = validate(mi300x, MI300X).normalized;
  assert.equal(m.period.window, 'rolling-30d');
  assert.deepEqual(m.terms.find(x => x.id === 'decode-throughput').target, { value: 9000, unit: 'tokens/s', base: 9000 });
  assert.equal(m.terms.find(x => x.id === 'fp8-gemm').peak.tflops, 2615, 'MI300X dense FP8 peak');
});

test('a missing unit: a bare number, a string without a unit, an object without one', () => {
  let t = edit('target: 99.5 percent                      # example', 'target: 99.5'), v = validate(t);
  let e = only(v, 'missing-unit');
  assert.equal(e.line, lineIn(t, 'target: 99.5')); assert.equal(e.path, 'terms[0].target');
  assert.equal(e.message, '99.5 has no unit: write "99.5 percent" or { value: 99.5, unit: percent } (units: percent)');
  t = edit('target: 350 GB/s', 'target: "350"'); e = only(validate(t), 'missing-unit');
  assert.match(e.message, /"350" has no unit: write "350 GB\/s"/); assert.equal(e.line, lineIn(t, 'target: "350"'));
  t = edit('target: 40 GB/s                           # example', 'target: { value: 40 }'); e = only(validate(t), 'missing-unit');
  assert.equal(e.path, 'terms[4].target'); assert.match(e.message, /has no unit \(units: GB\/s, Gb\/s, GiB\/s, TB\/s\)/);
  assert.equal(validate(edit('cap: 50 percent', 'cap: 50')).errors[0].code, 'missing-unit', 'credits too');
});

test('a wrong unit names the units that fit, and refuses "m" as ambiguous', () => {
  let e = only(validate(edit('target: 350 GB/s', 'target: 350 GBps')), 'bad-unit');
  assert.match(e.message, /unit "GBps" is not one of GB\/s, Gb\/s, GiB\/s, TB\/s \(did you mean "GB\/s"\?\)/);
  e = only(validate(edit('interval: 60 s                          # example\n      downAfter: 3 min', 'interval: 60 m                          # example\n      downAfter: 3 min')), 'bad-unit');
  assert.match(e.message, /"m" is ambiguous: write min \(minutes\)/);
  e = only(validate(edit('target: 600 TFLOPS', 'target: 600 GB/s')), 'bad-unit');
  assert.match(e.message, /not one of TFLOPS, PFLOPS/, 'dense-tflops takes FLOPS units only');
  const pf = validate(edit('target: 600 TFLOPS', 'target: 0.6 PFLOPS'));
  assert.equal(pf.valid, true); assert.equal(pf.normalized.terms[2].target.base, 600, '0.6 PFLOPS is 600 TFLOPS');
});

test('a negative value, and zero where a quantity must be above zero', () => {
  let t = edit('target: 600 TFLOPS', 'target: -600 TFLOPS'), e = only(validate(t), 'negative');
  assert.equal(e.line, lineIn(t, 'target: -600 TFLOPS')); assert.equal(e.message, '-600 TFLOPS is negative; terms[2].target must be above 0');
  e = only(validate(edit('nodes: 64 ', 'nodes: -64 ')), 'negative'); assert.equal(e.path, 'cluster.nodes');
  e = only(validate(edit('notice: 72 h', 'notice: { value: -72, unit: h }')), 'negative'); assert.equal(e.path, 'maintenance.notice');
  e = only(validate(edit('duration: 4 h ', 'duration: 0 h ')), 'out-of-range'); assert.equal(e.path, 'maintenance.windows[0].duration');
});

test('an unknown term, an unknown field and a misspelled value say what is known', () => {
  let t = edit('type: straggler', 'type: stragler'), e = only(validate(t), 'unknown-term');
  assert.equal(e.line, lineIn(t, 'type: stragler')); assert.equal(e.path, 'terms[6].type');
  assert.equal(e.message, '"stragler" is not a term ClusterProof v0 knows (did you mean "straggler"?); terms: availability, throughput, bandwidth, straggler');
  // the credit tier that names it is not wrong as well
  assert.equal(validate(t).errors.length, 1);
  e = only(validate(edit('    replaceWithin: 4 h', '    replaceWithn: 4 h')), 'unknown-field');
  assert.match(e.message, /"replaceWithn" is not a field of a straggler term \(did you mean "replaceWithin"\?\)/);
  e = only(validate(edit('period:\n', 'perod: {}\nperiod:\n')), 'unknown-field'); assert.match(e.message, /did you mean "period"/);
  e = only(validate(edit('method: scheduler-state', 'method: scheduler')), 'bad-value'); assert.match(e.message, /one of health-check, job-probe, scheduler-state, api-probe/);
  e = only(validate(edit('accelerator: H100 ', 'accelerator: 7 ')), 'bad-type'); assert.equal(e.path, 'cluster.accelerator');
});

test('bad windows: an unknown name, a period that ends first, maintenance that never ends, times out of range', () => {
  let t = edit('window: calendar-month', 'window: monthly'), e = only(validate(t), 'bad-window');
  assert.equal(e.line, lineIn(t, 'window: monthly')); assert.equal(e.path, 'period.window');
  assert.match(e.message, /"monthly" is not a measurement window: calendar-day, calendar-week, calendar-month, calendar-quarter, rolling-<N>d or rolling-<N>h/);
  e = only(validate(edit('end: 2028-01-31', 'end: 2027-01-31')), 'bad-window');
  assert.equal(e.message, 'the period ends (2027-01-31) on or before it starts (2027-02-01)');
  assert.match(only(validate(edit('end: 2028-01-31', 'end: 2028-02-30')), 'bad-window').message, /must be a date YYYY-MM-DD/, 'February 30th');
  assert.match(only(validate(edit('end: 2028-01-31', 'end: 2027-02-20')), 'bad-window').message, /a calendar-month window \(28 days or more\) is longer than the 20-day period/);
  assert.match(only(validate(edit('day: sunday', 'day: sundy')), 'bad-window').message, /day must be a weekday .*did you mean "sunday"/);
  assert.match(only(validate(edit('start: "06:00"', 'start: "25:00"')), 'bad-window').message, /HH:MM/);
  assert.match(only(validate(edit('duration: 4 h ', 'duration: 8 d ')), 'bad-window').message, /every week would never end/);
  assert.match(only(validate(edit('maxPerWindow: 8 h', 'maxPerWindow: 40 d')), 'bad-window').message, /longer than a calendar-month window/);
  assert.match(only(validate(edit('timezone: UTC', 'timezone: PST')), 'bad-window').message, /must be UTC/);
  assert.match(only(validate(edit('    over: 1 h ', '    window: rolling-1h\n    over: 2 h ')), 'bad-window').message, /over \(2 h\) is longer than a rolling-1h window/);
  assert.match(only(validate(edit('sustained: 30 min', 'sustained: 40 d')), 'bad-window').message, /sustained \(40 d\) is longer than a calendar-month window/);
  const once = edit('      every: week\n      day: sunday\n      start: "06:00"', '      every: once\n      start: 2029-01-01T06:00:00Z');
  assert.match(only(validate(once), 'bad-window').message, /outside the period/);
  assert.deepEqual(parseWindow('rolling-12h'), { text: 'rolling-12h', kind: 'rolling', seconds: 43200, minDays: 0.5, maxDays: 0.5 });
  assert.equal(parseWindow('rolling-0d'), null);
});

test('straggler shares out of range: the slowdown, and the nodes allowed to straggle', () => {
  for (const v of ['100 percent', '150 percent']) {
    const t = edit('maxSlowdown: 10 percent', `maxSlowdown: ${v}`), e = only(validate(t), 'out-of-range');
    assert.equal(e.line, lineIn(t, 'maxSlowdown:')); assert.equal(e.path, 'terms[6].maxSlowdown');
    assert.match(e.message, /out of range: a slowdown is 1 − node\/median throughput, from above 0 up to below 100 percent/);
  }
  assert.equal(only(validate(edit('maxSlowdown: 10 percent', 'maxSlowdown: 0 percent')), 'out-of-range').path, 'terms[6].maxSlowdown');
  assert.match(only(validate(edit('maxNodes: 1 nodes', 'maxNodes: 64 nodes')), 'out-of-range').message, /below the cluster's 64 nodes/);
  assert.match(only(validate(edit('maxNodes: 1 nodes', 'maxNodes: 120 percent')), 'out-of-range').message, /0 to 100 percent of the nodes/);
  assert.match(only(validate(edit('maxNodes: 1 nodes', 'maxNodes: 1.5 nodes')), 'bad-value').message, /whole number/);
  assert.match(only(validate(edit('minHealthyNodes: 62 nodes', 'minHealthyNodes: 65 nodes')), 'out-of-range').message, /more than the cluster's 64/);
});

test('duplicates: a term id twice, a key twice (YAML and JSON), a credit tier twice', () => {
  let t = edit('- id: storage-read', '- id: nvlink-allreduce'), e = only(validate(t), 'duplicate-term');
  const second = t.split('\n').map((l, i) => [l, i + 1]).filter(([l]) => l.includes('- id: nvlink-allreduce'))[1][1];
  assert.equal(e.line, second); assert.equal(e.path, 'terms[5].id');
  assert.match(e.message, /term "nvlink-allreduce" is defined twice \(first as terms\[3\], line \d+\); give each term its own id/);
  t = edit('    target: 600 TFLOPS ', '    target: 500 TFLOPS\n    target: 600 TFLOPS ');
  e = only(validate(t), 'duplicate-key');
  assert.equal(e.line, lineIn(t, 'target: 600 TFLOPS')); assert.equal(e.path, 'terms[2].target');
  assert.equal(e.message, `"target" is written twice in the same map (first on line ${lineIn(t, 'target: 500 TFLOPS')}); a parser keeps only one of them`);
  const json = JSON.stringify(parseYaml(h100), null, 2).replace('"nodes": 64,', '"nodes": 64,\n    "nodes": 32,');
  e = only(validate(json, 'c.json'), 'duplicate-key'); assert.equal(e.path, 'cluster.nodes'); assert.equal(e.line, lineIn(json, '"nodes": 32'));
  t = edit('      below: 99 percent                       # example', '      below: 99.5 percent');
  assert.match(only(validate(t), 'duplicate-term').message, /two tiers for node-uptime start below 99\.5%|two tiers for node-uptime start below 99\.5 percent/);
  assert.match(only(validate(edit('  - cause: force-majeure', '  - cause: tenant-caused')), 'duplicate-exclusion').message, /tenant-caused is excluded twice/);
});

test('credits: a tier for a term that does not exist, above the target, or paying less for a deeper miss', () => {
  let t = edit('    - term: stragglers', '    - term: straglers'), e = only(validate(t), 'bad-reference');
  assert.equal(e.message, 'no term has id "straglers" (did you mean "stragglers"?)'); assert.equal(e.line, lineIn(t, 'term: straglers'));
  assert.equal(validate(t).warnings.find(w => w.code === 'no-credit').path, 'terms[6]', 'the term it meant now has no credit');
  assert.match(only(validate(edit('      below: 99.9 percent', '      below: 99.95 percent')), 'bad-value').message, /above the term's own target \(99\.9 percent\)/);
  assert.match(only(validate(edit('      credit: 25 percent', '      credit: 5 percent')), 'bad-value').message, /a deeper miss \(below 99 percent\) pays less \(5 percent\) than a shallower one \(10 percent\)/);
  assert.match(only(validate(edit('    - term: stragglers\n      breached: true', '    - term: stragglers\n      below: 5 percent')), 'bad-value').message, /met or breached: use breached: true/);
  assert.match(only(validate(edit('cap: 50 percent', 'cap: 150 percent')), 'out-of-range').message, /above 100/);
});

test('the header: kind, apiVersion and the required sections', () => {
  assert.match(only(validate(edit('apiVersion: clusterproof.aiinfratools/v0', 'apiVersion: clusterproof.aiinfratools/v1')), 'unsupported-version').message, /v1 is not a version this fleetops reads; it reads clusterproof\.aiinfratools\/v0/);
  assert.equal(validate(edit('kind: clusterproof.contract', 'kind: Contract')).errors[0].message, 'kind must be clusterproof.contract, got "Contract"');
  const v = validate('kind: clusterproof.contract\napiVersion: clusterproof.aiinfratools/v0\n');
  assert.deepEqual(v.errors.map(e => [e.line, e.path, e.code]), [[1, 'cluster', 'missing-field'], [1, 'metadata', 'missing-field'], [1, 'period', 'missing-field'], [1, 'terms', 'missing-field']]);
  assert.equal(validate('- a\n- b\n').errors[0].code, 'not-a-contract');
  const s = validate('kind: x\njust text\n');
  assert.deepEqual([s.errors[0].code, s.errors[0].line], ['syntax', 2]); assert.equal(s.valid, false); assert.equal(s.normalized, null);
  assert.equal(validate('{ "kind": ', 'c.json').errors[0].code, 'syntax');
});

test('warnings: a promise above the chip\'s peak, a chip not in the catalog, a term with no credit', () => {
  let v = validate(edit('target: 600 TFLOPS', 'target: 1200 TFLOPS'));
  assert.equal(v.valid, true, 'a warning does not make the contract invalid');
  assert.match(v.warnings[0].message, /1200 TFLOPS per gpu is above the H100's dense BF16 peak of 989 TFLOPS per gpu \(https:\/\/www\.nvidia\.com\//);
  v = validate(edit('accelerator: H100 ', 'accelerator: Example-X1 '));
  assert.equal(v.warnings[0].code, 'unknown-accelerator'); assert.equal(v.normalized.cluster.catalogId, null);
  assert.equal(v.normalized.terms.find(t => t.id === 'gemm-throughput').peak, undefined);
  v = validate(edit('interval: 60 s                          # example\n      downAfter', 'interval: 4 d\n      downAfter'));
  assert.equal(v.warnings[0].code, 'coarse-measurement');
  v = validate(edit('duration: 4 h ', 'duration: 10 h '));
  assert.equal(v.warnings[0].code, 'maintenance-over-cap');
});

test('explain: each term in plain English, stable against the golden files', () => {
  for (const [f, g] of [[H100, 'h100-neocloud.explain.txt'], [MI300X, 'mi300x-neocloud.explain.txt']]) {
    const r = run(['contract', 'explain', f]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, fs.readFileSync(path.join(FX, g), 'utf8'), `${g}: regenerate it only for a deliberate change`);
  }
  const e = explain(validate(h100, H100)), up = e.terms.find(t => t.id === 'node-uptime');
  assert.match(up.lines[0], /each node may be down at most 3 h 22 min to 3 h 43 min per calendar month \(28 to 31 days\)/, '0.5% of 28 and 31 days');
  assert.match(e.terms.find(t => t.id === 'gemm-throughput').lines[2], /so this promises 61% of peak/, '600 / 989');
  assert.match(e.terms.find(t => t.id === 'stragglers').lines[0], /At most 1 of the 64 nodes \(1\.6%\)/);
  const m = explain(validate(mi300x, MI300X));
  assert.match(m.terms.find(t => t.id === 'serving-capacity').lines[0], /At least 90% of the 16 nodes \(15\)/, 'at least rounds up');
  assert.match(m.terms.find(t => t.id === 'stragglers').lines[0], /At most 10% of the 16 nodes \(1\)/, 'at most rounds down');
  assert.match(m.terms.find(t => t.id === 'node-uptime').lines[0], /7 h 12 min in any rolling 30-day window/, '1% of 30 days');
  assert.equal(explainText(e), explainText(explain(validate(h100, H100))));
  assert.throws(() => explain(validate('kind: x\n')), /needs a valid contract/);
  assert.equal(duration(30), '30 s'); assert.equal(duration(86400 + 120), '1 d 2 min'); assert.equal(duration(0.4 * 60), '24 s');
  // a contract with no maintenance and no credits says so rather than leaving them out
  const bare = parseYaml(h100); delete bare.maintenance; delete bare.credits; bare.exclusions = bare.exclusions.filter(x => x.cause !== 'scheduled-maintenance');
  const b = explain(validate(JSON.stringify(bare), 'b.json'));
  assert.match(b.maintenance[0], /No maintenance windows/); assert.match(b.credits[0], /No credits section/);
  assert.match(b.terms[0].lines.at(-1), /Credits: none/);
});

test('JSON input gives the same contract as YAML', () => {
  const y = validate(h100, H100), j = validate(JSON.stringify(parseYaml(h100), null, 2), 'h100.json');
  assert.deepEqual(j.errors, []); assert.deepEqual(j.normalized, y.normalized);
});

test('the locator: lines of nested maps and lists, lists at their key\'s column, block scalars, JSON', () => {
  const y = 'a: 1\nlist:\n- x: 1\n  y: |\n    text\n    y: not a key\n- 2\nmap:\n  k: [1, 2]\n  # a comment\n  k2: {a: 1}\n  k: again\n';
  const { lines, duplicates } = yamlLines(y);
  assert.equal(lines.get('list[0].x'), 3); assert.equal(lines.get('list[0].y'), 4); assert.equal(lines.get('list[1]'), 7);
  assert.equal(lines.get('map.k2'), 11); assert.equal(lines.get('list[0].y.y'), undefined, 'inside a block scalar');
  assert.deepEqual(duplicates, [{ path: 'map.k', line: 12, first: 9 }]);
  assert.equal(lineOf(lines, ['list', 0, 'missing']), 3); assert.equal(lineOf(new Map(), ['x']), null);
  assert.equal(pathText(['terms', 2, 'target']), 'terms[2].target');
  const j = jsonLines('{\n "a": [\n  {"b": "x\\"y"},\n  2\n ],\n "a": null\n}');
  assert.equal(j.lines.get('a[0].b'), 3); assert.equal(j.lines.get('a[1]'), 4); assert.deepEqual(j.duplicates, [{ path: 'a', line: 6, first: 2 }]);
});

// ---- the JSON Schema: a validator for the keywords it uses (no dependency) -----------------------------------------
function check(s, v, root = s, at = '$', errs = []) {
  if (s.$ref) return check(root.$defs[s.$ref.split('/').pop()], v, root, at, errs);
  const t = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  if (s.type && !(s.type === t || (s.type === 'number' && t === 'integer'))) { errs.push(`${at}: ${s.type} expected, got ${t}`); return errs; }
  if ('const' in s && s.const !== v) errs.push(`${at}: must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(v)) errs.push(`${at}: not one of ${s.enum.join(', ')}`);
  if (s.pattern && typeof v === 'string' && !new RegExp(s.pattern).test(v)) errs.push(`${at}: does not match ${s.pattern}`);
  if (s.minLength != null && typeof v === 'string' && v.length < s.minLength) errs.push(`${at}: too short`);
  if (s.minimum != null && typeof v === 'number' && v < s.minimum) errs.push(`${at}: below ${s.minimum}`);
  if (s.maximum != null && typeof v === 'number' && v > s.maximum) errs.push(`${at}: above ${s.maximum}`);
  if (t === 'object') {
    for (const r of s.required || []) if (!(r in v)) errs.push(`${at}: missing ${r}`);
    for (const [k, x] of Object.entries(v)) {
      if (s.properties && s.properties[k]) check(s.properties[k], x, root, `${at}.${k}`, errs);
      else if (s.additionalProperties === false) errs.push(`${at}: unknown ${k}`);
    }
  }
  if (t === 'array') {
    if (s.minItems != null && v.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems}`);
    if (s.items) v.forEach((x, i) => check(s.items, x, root, `${at}[${i}]`, errs));
  }
  if (s.oneOf) { const ok = s.oneOf.filter(o => !check(o, v, root, at, []).length).length; if (ok !== 1) errs.push(`${at}: matches ${ok} of oneOf`); }
  if (s.not && !check(s.not, v, root, at, []).length) errs.push(`${at}: matches not`);
  return errs;
}

test('the JSON Schema accepts both examples and refuses what the validator refuses', () => {
  assert.equal(SCHEMA.$id, SCHEMA_ID); assert.equal(SCHEMA.$schema, 'https://json-schema.org/draft/2020-12/schema');
  for (const t of [h100, mi300x]) assert.deepEqual(check(SCHEMA, parseYaml(t)), []);
  const bad = [
    edit('target: 99.5 percent                      # example', 'target: 99.5'), edit('target: 600 TFLOPS', 'target: -600 TFLOPS'),
    edit('type: straggler', 'type: stragler'), edit('window: calendar-month', 'window: monthly'),
    edit('    replaceWithin: 4 h', '    replaceWithn: 4 h'), edit('interval: 60 s                          # example\n      downAfter', 'interval: 60 m\n      downAfter'),
    fs.readFileSync(path.join(FX, 'invalid.yaml'), 'utf8'),
  ];
  for (const t of bad) { assert.ok(check(SCHEMA, parseYaml(t)).length > 0, t.slice(0, 80)); assert.equal(validate(t).valid, false); }
  // the units: the schema's enums are the validator's units, dimension by dimension
  const byDim = {}; for (const [n, u] of Object.entries(UNITS)) (byDim[u.dim] = byDim[u.dim] || []).push(n);
  const units = d => SCHEMA.$defs[d].oneOf[1].properties.unit.enum;
  assert.deepEqual(units('percent'), byDim.percent); assert.deepEqual(units('duration'), byDim.duration); assert.deepEqual(units('bandwidth'), byDim.bandwidth);
  assert.deepEqual(units('bytes'), byDim.bytes); assert.deepEqual(units('throughput'), [...byDim.flops, ...byDim.tokens, ...byDim.samples]);
  assert.deepEqual(units('nodesOrPercent'), [...byDim.nodes, ...byDim.percent]);
  const kinds = SCHEMA.properties.terms.items.oneOf.map(o => o.properties.type.const);
  assert.deepEqual(kinds, Object.keys(TERMS));
});

test('the CLI: validate and explain, text and --json, exit codes, --strict', () => {
  let r = run(['contract', 'validate', H100, MI300X]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /h100-neocloud\.yaml: valid, example-h100-neocloud \(clusterproof\.aiinfratools\/v0\), 7 term\(s\)/);
  const inv = path.join(FX, 'invalid.yaml');
  r = run(['contract', 'validate', inv]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /invalid\.yaml: 9 error\(s\), 2 warning\(s\)/);
  assert.match(r.stdout, /invalid\.yaml:22: terms\[0\]\.target: 99\.5 has no unit/);
  assert.match(r.stdout, /invalid\.yaml:9: metadata\.tenant: "tenant" is written twice/);
  r = run(['contract', 'validate', inv, H100, '--json']);
  assert.equal(r.status, 1);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.contracts.map(c => c.valid), [false, true]);
  assert.deepEqual(j.contracts[0].errors.map(e => [e.line, e.code]), [[9, 'duplicate-key'], [17, 'bad-window'], [22, 'missing-unit'], [32, 'negative'], [37, 'duplicate-term'], [38, 'unknown-term'], [42, 'out-of-range'], [45, 'unknown-field'], [52, 'bad-reference']]);
  // a flag before the file still leaves the file a file; --strict fails on a warning
  const warned = path.join(dir, 'warned.yaml');
  fs.writeFileSync(warned, edit('target: 600 TFLOPS', 'target: 1200 TFLOPS'));
  assert.equal(run(['contract', 'validate', warned]).status, 0);
  r = run(['contract', 'validate', '--strict', warned]);
  assert.equal(r.status, 1); assert.match(r.stdout, /warning .*above-peak/);
  r = run(['contract', 'explain', H100, '--json']);
  assert.equal(r.status, 0);
  const x = JSON.parse(r.stdout).contract;
  assert.equal(x.valid, true); assert.equal(x.terms.length, 7); assert.equal(x.normalized.terms[0].target.base, 0.995);
  r = run(['contract', 'explain', inv]);
  assert.equal(r.status, 1); assert.match(r.stdout, /not a valid contract, so it is not explained \(9 error\(s\)\)/);
  r = run(['contract', 'explain', inv, '--json']);
  assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).contract.valid, false);
  r = run(['contract', 'explain', warned]);
  assert.match(r.stdout, /\nwarning .*warned\.yaml:\d+: terms\[2\]\.target: .*\[above-peak\]/);
  assert.match(run(['contract']).stderr, /fleetops contract validate FILE/);
  assert.match(run(['contract', 'check', H100]).stderr, /unknown contract command "check"/);
  assert.match(run(['contract', 'validate']).stderr, /fleetops contract validate FILE/);
  assert.match(run(['contract', 'explain', H100, MI300X]).stderr, /takes one file/);
  assert.match(run(['contract', 'validate', path.join(dir, 'nope.yaml')]).stderr, /nope\.yaml: no such file/);
  assert.match(run(['contract', 'validate', dir]).stderr, /EISDIR|illegal operation/);
  // no store is opened or made
  assert.equal(fs.existsSync(path.join(dir, 'fleet-data')), false);
  r = run(['contract', 'validate', H100], { cwd: dir }); assert.equal(r.status, 0); assert.equal(fs.existsSync(path.join(dir, 'fleet-data')), false);
});

test('over MCP: run_command may run both commands, and nothing that writes', async () => {
  const { CATALOG, runArgv } = await import('../../mcp/catalog.mjs');
  assert.equal(CATALOG['fleetops contract validate'], 'run_command'); assert.equal(CATALOG['fleetops contract explain'], 'run_command');
  assert.deepEqual(runArgv('fleetops contract validate', ['c.yaml', '--json']), ['fleetops', 'contract', 'validate', 'c.yaml', '--json']);
  assert.throws(() => runArgv('fleetops contract explain', ['c.yaml', '--apply']), /refused/);
});
