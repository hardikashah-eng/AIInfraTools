import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diagnoseEvidence, litellmReport, looksLikeOtlpExport } from '../src/path-report.mjs';

const example = name => JSON.parse(fs.readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8'));

test('evidence: every section, nulls for missing ones, and the input checks', () => {
  const full = diagnoseEvidence(example('path-evidence.json'));
  assert.equal(full.schemaVersion, 1);
  assert.ok(full.paths.length && full.kv && full.fabric && full.fallback);
  assert.deepEqual(diagnoseEvidence({}), { schemaVersion: 1, paths: [], kv: null, fabric: null, fallback: null });
  assert.equal(diagnoseEvidence({ otlp: [] }).paths.length, 0);
  assert.ok('kvCurve' in diagnoseEvidence({ kvCurve: { samples: [], options: { sloMs: 500 } } }));
  assert.throws(() => diagnoseEvidence([]), /object/);
  assert.throws(() => diagnoseEvidence(null), /object/);
  assert.throws(() => diagnoseEvidence({ requests: [], otlp: [] }), /not both/);
  assert.throws(() => diagnoseEvidence({ schemaVersion: 2 }), /schemaVersion/);
});

test('LiteLLM export: one envelope, an array or {otlp}, mapped to site names only', () => {
  const trace = example('litellm-v2-trace.json'), sites = example('litellm-sites.json');
  for (const input of [trace, [trace], { otlp: [trace] }]) {
    const r = litellmReport(input, { sites });
    assert.deepEqual(r.paths[0].attempts.map(a => [a.site, a.outcome]), [['on-prem', 'failed'], ['neocloud', 'succeeded']]);
    assert.equal(r.preflight.checks.orderedFallbacks, 1);
    assert.doesNotMatch(JSON.stringify(r), /internal|example/);
  }
  assert.equal(litellmReport(trace).preflight.checks.unmappedAttempts, 2);
  assert.equal(litellmReport(trace, { service: 'other' }).paths.length, 0);
});

test('entry point detection: raw OTLP exports vs Path Doctor evidence', () => {
  assert.ok(looksLikeOtlpExport(example('litellm-v2-trace.json')));
  assert.ok(looksLikeOtlpExport([example('litellm-v2-trace.json')]));
  for (const x of [example('path-evidence.json'), { otlp: [example('litellm-v2-trace.json')] }, [], [{}], null, 'x', { resourceSpans: 1 }])
    assert.equal(looksLikeOtlpExport(x), false, JSON.stringify(x)?.slice(0, 40));
});

test('the same report as the CLI, so the browser page and `aiinfra hybrid` never disagree', () => {
  const cli = (...args) => { const r = spawnSync(process.execPath, [fileURLToPath(new URL('../tools/hybrid.mjs', import.meta.url)), ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const ex = name => fileURLToPath(new URL(`../examples/${name}`, import.meta.url));
  assert.deepEqual(diagnoseEvidence(example('path-evidence.json')), cli('diagnose', '--input', ex('path-evidence.json'), '--json'));
  const sites = example('litellm-sites.json');
  assert.deepEqual(litellmReport(example('litellm-v2-trace.json'), { sites }),
    cli('doctor', '--input', ex('litellm-v2-trace.json'), '--sites', ex('litellm-sites.json'), '--json'));
  assert.deepEqual(litellmReport(example('litellm-v2-trace.json'), { sites }),
    cli('diagnose', '--preset', 'litellm-v2', '--input', ex('litellm-v2-trace.json'), '--sites', ex('litellm-sites.json')));
  assert.deepEqual(litellmReport(example('litellm-v2-trace.json'), { service: 'other' }),
    cli('doctor', '--input', ex('litellm-v2-trace.json'), '--service', 'other', '--json'));
});
