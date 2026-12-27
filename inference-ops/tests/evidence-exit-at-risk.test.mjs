// An exit report whose provider is at-risk (the adds take longer than its notice, so the fleet runs short for the gap)
// fails `aiinfra inference exit --fail`. The evidence pack read only not-ready as a finding, so the same report
// counted as clean evidence for SOC 2 CC9.2, ISO/IEC 42001 A.10, NIST AI RMF MANAGE and EU AI Act Art. 15.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classify } from '../src/evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...args], { encoding: 'utf8', cwd: ROOT });

test('an at-risk provider is an open finding, as exit --fail treats it', () => {
  const r = classify('exit.json', JSON.stringify({ kind: 'aiinfra.inference.exit', providers: [{ provider: 'aws', verdict: 'at-risk' }, { provider: 'neocloud', verdict: 'ready' }] }));
  assert.equal(r.kind, 'exit');
  assert.equal(r.findings, 1);
  assert.equal(r.summary, '0 providers not ready to exit, 1 at risk');
  const both = classify('exit.json', JSON.stringify({ kind: 'aiinfra.inference.exit', providers: [{ verdict: 'not-ready' }, { verdict: 'at-risk' }, { verdict: 'ready-with-adds' }, { verdict: 'ready' }] }));
  assert.equal(both.findings, 2);
  assert.equal(both.summary, '1 providers not ready to exit, 1 at risk');
});

test('end to end: the example fleet\'s aws exit fails --fail, and its evidence pack shows the findings', () => {
  // examples/exit-fleet.yaml: leaving aws needs adds that take 30 days against a 14-day notice
  const fleet = path.join(ROOT, 'examples', 'exit-fleet.yaml');
  assert.equal(cli('exit', '--fleet', fleet, '--provider', 'aws', '--fail').status, 3);
  const out = cli('exit', '--fleet', fleet, '--provider', 'aws', '--json');
  assert.equal(out.status, 0, out.stderr);
  const report = JSON.parse(out.stdout);
  assert.deepEqual(report.providers.map(p => p.verdict), ['at-risk']);

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-exit-'));
  try {
    fs.writeFileSync(path.join(d, 'exit-aws.json'), out.stdout);
    const pack = cli('evidence', '--in', path.join(d, 'exit-aws.json'), '--pack', path.join(d, 'pack'), '--at', '2026-12-24T00:00:00Z', '--json');
    assert.equal(pack.status, 0, pack.stderr);
    const m = JSON.parse(pack.stdout);
    assert.equal(m.files[0].kind, 'exit');
    assert.equal(m.files[0].findings, 1);
    assert.equal(m.files[0].summary, '0 providers not ready to exit, 1 at risk');
    const status = Object.fromEntries(m.controls.map(c => [c.id, c.status]));
    for (const id of ['ISO42001-A.10', 'SOC2-CC9.2', 'NIST-AI-RMF-MANAGE', 'EU-AI-Act-Art15']) assert.equal(status[id], 'evidence with findings', id);
    assert.match(fs.readFileSync(path.join(d, 'pack', 'SUMMARY.md'), 'utf8'), /\| CC9\.2 Vendor and business partner risk \| SOC 2 \| evidence with findings \|/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
