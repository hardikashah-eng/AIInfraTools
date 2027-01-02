import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateText, dcgmMigrate, dcgmMigrateText } from '../src/dcgm-migrate.mjs';
import { CANONICAL } from '../src/dcgm-canonical.mjs';

const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../tools/gpu-health.mjs');
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });

test('a legacy name with a same-value alias is rewritten, whole tokens only', () => {
  const r = migrateText('sum(DCGM_FI_DEV_GPU_TEMP) and DCGM_FI_DEV_GPU_TEMP_LIMIT and DCGM_FI_DEV_GPU_TEMP_CELSIUS');
  // DCGM_FI_DEV_GPU_TEMP_LIMIT is its own legacy name (→ the margin field); the _CELSIUS name is already canonical
  assert.equal(r.text, 'sum(DCGM_FI_DEV_GPU_TEMP_CELSIUS) and DCGM_FI_DEV_GPU_TEMP_MARGIN_CELSIUS and DCGM_FI_DEV_GPU_TEMP_CELSIUS');
  assert.deepEqual(r.rewrites, [
    { from: 'DCGM_FI_DEV_GPU_TEMP', to: 'DCGM_FI_DEV_GPU_TEMP_CELSIUS', count: 1 },
    { from: 'DCGM_FI_DEV_GPU_TEMP_LIMIT', to: 'DCGM_FI_DEV_GPU_TEMP_MARGIN_CELSIUS', count: 1 },
  ]);
  assert.deepEqual(r.flagged, []);
});

test('the two fields whose alias has a different value are reported, never rewritten', () => {
  const text = 'avg(DCGM_FI_DEV_GPU_UTIL) > 90 or DCGM_FI_DEV_FB_USED_PERCENT > 80 or DCGM_FI_DEV_GPU_UTIL_RATIO';
  const r = migrateText(text);
  assert.equal(r.text, text, 'the text is unchanged when every legacy name is flagged');
  assert.deepEqual(r.rewrites, []);
  assert.deepEqual(r.flagged.map(f => [f.name, f.count]), [['DCGM_FI_DEV_FB_USED_PERCENT', 1], ['DCGM_FI_DEV_GPU_UTIL', 1]]);
  assert.match(r.flagged[1].note, /Field ID 203/);
});

test('names that are not DCGM field names are left alone, and so are names already canonical', () => {
  const text = 'DCGM_FI_DEV_GPU_TEMP_CELSIUS DCGM_FI_DEV_BOARD_POWER_WATTS vllm:num_requests_running DCGM_FI_PROF_GR_ENGINE_UTIL_RATIO';
  const r = migrateText(text);
  assert.equal(r.text, text);
  assert.equal(r.rewrites.length + r.flagged.length, 0);
});

test('every legacy name in the table resolves to the canonical name it was listed with', () => {
  for (const [from, c] of Object.entries(CANONICAL)) {
    const r = migrateText(from);
    if (c.same) assert.equal(r.text, c.name, from);
    else assert.equal(r.text, from, from);
  }
});

test('a Grafana dashboard and a rule file are rewritten as text, keeping their layout', () => {
  const dash = `{\n  "title": "GPU",\n  "panels": [{"targets": [{"expr": "avg(DCGM_FI_DEV_GPU_TEMP)"}]}]\n}\n`;
  const rules = 'groups:\n- name: gpu\n  rules:\n  - alert: Hot\n    expr: DCGM_FI_DEV_GPU_TEMP > 85\n';
  const r = dcgmMigrate({ files: [{ file: 'dash.json', text: dash }, { file: 'rules.yaml', text: rules }] });
  assert.equal(r.summary.files, 2);
  assert.equal(r.summary.filesChanged, 2);
  assert.equal(r.summary.rewrites, 2);
  assert.equal(r.summary.names, 1);
  assert.equal(r.outputs[0].text, dash.replace('DCGM_FI_DEV_GPU_TEMP)', 'DCGM_FI_DEV_GPU_TEMP_CELSIUS)'));
  assert.equal(r.outputs[1].text, rules.replace('DCGM_FI_DEV_GPU_TEMP >', 'DCGM_FI_DEV_GPU_TEMP_CELSIUS >'));
});

test('the plan text says the canonical names need exporter 4.6.0 and lists each rewrite and each flagged name', () => {
  const r = dcgmMigrate({ files: [{ file: 'a.json', text: 'DCGM_FI_DEV_GPU_TEMP DCGM_FI_DEV_GPU_UTIL' }] });
  const text = dcgmMigrateText(r);
  assert.match(text, /4\.6\.0 or later/);
  assert.match(text, /DCGM_FI_DEV_GPU_TEMP → DCGM_FI_DEV_GPU_TEMP_CELSIUS {2}\(1\)/);
  assert.match(text, /not rewritten: DCGM_FI_DEV_GPU_UTIL \(1\)/);
});

test('the CLI prints the plan and writes copies to --out without changing the inputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcgm-migrate-'));
  const input = path.join(dir, 'panels.json');
  const original = '{"expr": "DCGM_FI_DEV_GPU_TEMP"}\n';
  fs.writeFileSync(input, original);
  const plan = run(['dcgm-migrate', input]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /DCGM_FI_DEV_GPU_TEMP → DCGM_FI_DEV_GPU_TEMP_CELSIUS/);
  assert.equal(fs.readFileSync(input, 'utf8'), original, 'a plan alone writes nothing');

  const out = path.join(dir, 'migrated');
  const wrote = run(['dcgm-migrate', input, '--out', out]);
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'panels.json'), 'utf8'), '{"expr": "DCGM_FI_DEV_GPU_TEMP_CELSIUS"}\n');
  assert.equal(fs.readFileSync(input, 'utf8'), original, 'the input is never overwritten');

  const same = run(['dcgm-migrate', input, '--out', dir]);
  assert.equal(same.status, 2, 'writing copies over the inputs is refused');
  assert.match(same.stderr, /inputs are never changed/);
});

test('the CLI reports a missing input as a usage error', () => {
  const r = run(['dcgm-migrate', '/nonexistent/panels.json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot read/);
});
