// The flakiness Markdown's "no cluster" line names the threshold the report flagged against: cohortRatio × the fleet
// rate with failures on at least cohortMinDevices GPUs, as the HTML lede does. Before, it always read "No group fails
// at twice the fleet rate or more", so `--config` with cohortRatio 3 printed it over a node failing at 2.6×, and the
// default printed it over a single GPU failing at 4× (one GPU is under the 3-GPU floor the line didn't mention).
// See docs/design/2026-12-24-flakiness-cohort-text.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { flakiness, flakinessMarkdown } from '../src/flakiness.mjs';
import { toJsonl } from '../src/synth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = 86400, NOW = 100 * D;
const E = (key, d, from, to) => ({ t: NOW - d * D, key, node: key.split('/')[0], gpu: key.split('/')[1], sku: 'H200', site: 's', from, to });
const out = (key, d) => [E(key, d, 'serving', 'suspect'), E(key, d - 0.5, 'suspect', 'serving')];
const fleet = n => Array.from({ length: n }, (_, i) => ({ key: `n${Math.floor(i / 4)}/${i % 4}`, node: `n${Math.floor(i / 4)}`, gpu: String(i % 4), sku: 'H200', site: 's' }));
const cluster = md => md.slice(md.indexOf('## Where failures cluster'));

// 24 GPUs, 7 exits: node n0 has one exit on each of three GPUs (2.6× the fleet rate), n1/0 four exits on its own
const SPREAD = [...out('n0/0', 10), ...out('n0/1', 10), ...out('n0/2', 10), ...[0, 1, 2, 3].flatMap(i => out('n1/0', 30 - i * 5))];

test('flakiness Markdown: with cohortRatio 3 nothing is flagged, and the line says 3×, not twice', () => {
  const f = flakiness({ events: SPREAD, fleet: fleet(24), cfg: loadConfig({ flakiness: { cohortRatio: 3 } }), now: NOW, days: 60 });
  const n0 = f.cohorts.find(c => c.field === 'node').groups.find(g => g.value === 'n0');
  assert.ok(n0.ratio >= 2.5 && n0.ratio < 3 && n0.devicesWithExits === 3, `n0 fails at ${n0.ratio.toFixed(2)}× on ${n0.devicesWithExits} GPUs`);
  assert.deepEqual(f.hotCohorts, []);
  const md = cluster(flakinessMarkdown(f));
  assert.match(md, /No group fails at 3× the fleet rate or more with failures on at least 3 GPUs/);
  assert.doesNotMatch(md, /twice/);
});

test('flakiness Markdown: the default line names 2× and the 3-GPU floor a lone bad GPU falls under', () => {
  const events = [...out('n0/0', 10), ...out('n0/1', 10), ...[0, 1, 2, 3].flatMap(i => out('n1/0', 30 - i * 5))];
  const f = flakiness({ events, fleet: fleet(24), cfg: loadConfig(), now: NOW, days: 60 });
  const n1 = f.cohorts.find(c => c.field === 'node').groups.find(g => g.value === 'n1');
  assert.ok(n1.ratio >= 2 && n1.devicesWithExits === 1, 'n1 fails well over 2× the fleet rate, on one GPU');
  assert.deepEqual(f.hotCohorts, []);
  assert.match(cluster(flakinessMarkdown(f)), /No group fails at 2× the fleet rate or more with failures on at least 3 GPUs: failures look like individual parts/);
});

test('flakiness Markdown: a group that is flagged is still listed, not the no-cluster line', () => {
  const f = flakiness({ events: SPREAD, fleet: fleet(24), cfg: loadConfig(), now: NOW, days: 60 });
  const md = cluster(flakinessMarkdown(f));
  assert.match(md, /- \*\*Node n0\*\*: 3 exits on 3 of 4 GPUs, 2\.6× the fleet rate/);
  assert.doesNotMatch(md, /No group fails/);
});

test('gpu-health flakiness --config: the Markdown names the configured threshold end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-flaky-cohort-'));
  try {
    fs.writeFileSync(path.join(dir, 'events.jsonl'), toJsonl(SPREAD));
    const gpus = Object.fromEntries(fleet(24).map(g => [g.key, Object.assign({ state: 'serving' }, g)]));
    fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify({ generatedAt: NOW, health: { gpus }, jobs: [] }));
    const cfgFile = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ flakiness: { cohortRatio: 3, cohortMinDevices: 2 } }));
    const env = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-flaky-cohort-cov-')) });
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'flakiness', '--state', dir, '--config', cfgFile], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(cluster(r.stdout), /No group fails at 3× the fleet rate or more with failures on at least 2 GPUs/);
    assert.doesNotMatch(r.stdout, /twice/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
