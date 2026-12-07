import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/hybrid.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, 'demo', ...args], {encoding: 'utf8'});

test('synthetic Path Doctor demo explains decisions without claiming live evidence', () => {
  const human = run();
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /synthetic example/);
  assert.match(human.stdout, /190 ms to first content vs 175 ms/);
  assert.match(human.stdout, /onprem \[failed\] -> cloud \[succeeded\]/);
  assert.match(human.stdout, /115 requests across 2 proxies vs a combined limit of 100/);
  assert.match(human.stdout, /Only 1 of 100 required KV pairs/);
  assert.match(human.stdout, /switch port unmapped/);

  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.evidenceClass, 'synthetic');
  assert.equal(report.paths[0].diagnosis, 'fallback');
  assert.equal(report.fallback.requests[0].residency.verdict, 'violation');
  assert.equal(report.kv.cohorts[0].recommendation, null);
});

test('demo help works and input cannot be passed to the built-in example', () => {
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hybrid demo \[--json\]/);
  const invalid = run('--input', 'no-file');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /hybrid demo: Unknown option/);
});
