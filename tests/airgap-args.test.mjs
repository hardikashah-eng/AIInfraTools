// aiinfra airgap reads `--flag=value` as `--flag value`, and refuses a flag it doesn't know, a value flag with no
// value, a flag given twice, a value on a switch and a bare argument. Before, its options were found with
// argv.indexOf('--tag') and argv.indexOf('--out'), so `--tag=0.9.0` planned the chart's own tag and `--out=DIR` wrote
// nothing, both with exit 0; a misspelt flag (--tagg), a bare argument and `--out` with nothing after it were dropped
// the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Airgap from '../bin/airgap.mjs';

const REG = 'registry.corp.example/aiinfra';
const run = argv => { let out = '', err = ''; const code = Airgap.main(argv, s => { out += s; }, s => { err += s; }); return { code, out, err }; };
const fails = (argv, re) => { const r = run(argv); assert.equal(r.code, 2, `${argv.join(' ')}: ${r.out}`); assert.match(r.err, re); assert.equal(r.out, ''); };
const newDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ait-airgap-args-')), 'bundle');

test('--registry=REG --tag=T --out=DIR read as --registry REG --tag T --out DIR', () => {
  const a = newDir(), b = newDir();
  const spaced = run(['--registry', REG, '--tag', '0.9.0', '--out', a, '--json']);
  const joined = run([`--registry=${REG}`, '--tag=0.9.0', `--out=${b}`, '--json']);
  assert.equal(joined.code, 0, joined.err);
  const j = JSON.parse(joined.out);
  assert.equal(j.tag, '0.9.0', 'the tag asked for, not the chart\'s appVersion');
  assert.ok(j.images.filter(i => i.value === 'image.registry').every(i => i.to.endsWith(':0.9.0')), 'mirrored names carry the tag asked for');
  assert.deepEqual([...j.written].sort(), ['Dockerfile.grafana', 'SECURITY-SHEET.md', 'bundle.json', 'mirror.sh', 'values-airgap.yaml'].map(f => path.join(b, f)), '--out=DIR writes the bundle');
  assert.deepEqual({ ...j, written: null }, { ...JSON.parse(spaced.out), written: null });
  assert.equal(fs.readFileSync(path.join(b, 'mirror.sh'), 'utf8'), fs.readFileSync(path.join(a, 'mirror.sh'), 'utf8').split(a).join(b));
});

test('an unknown or misspelt flag is refused, naming it, not dropped', () => {
  fails(['--registry', REG, '--tagg', '0.9.0'], /unknown flag --tagg\b/);
  fails(['--registry', REG, '--output=/tmp/x'], /unknown flag --output\b/);
});

test('a value flag with no value is refused, not read as unset', () => {
  fails(['--registry', REG, '--out'], /--out needs a value/);
  fails(['--registry', REG, '--out', '--json'], /--out needs a value/);
  fails(['--registry=', '--json'], /--registry needs a value/);
});

test('a flag given twice, a value on a switch and a bare argument are refused', () => {
  fails(['--registry', REG, '--registry', 'other.example/x'], /--registry is given twice/);
  fails(['--registry', REG, '--json=yes'], /--json takes no value/);
  fails(['--registry', REG, 'airgap/'], /unexpected argument airgap\//);
});

test('--help and -h still print the usage, whatever else is on the line', () => {
  for (const h of ['--help', '-h']) { const r = run([h, '--nope']); assert.equal(r.code, 0, r.err); assert.match(r.out, /^aiinfra airgap --registry REG/); }
});
