import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CANONICAL, LEGACY, canonicalOf, legacyOf, withCanonical } from '../src/dcgm-canonical.mjs';
import { VENDORS } from '../src/vendors.mjs';
import { samplesFromExporter } from '../src/ingest.mjs';
import { collectors, collectorsText, requirements } from '../src/collectors.mjs';
import { analyze } from '../src/analyze.mjs';
import { loadConfig } from '../src/config.mjs';

const csv = (...lines) => lines.join('\n') + '\n';
const run = text => collectors({ files: [{ file: 'list.csv', text }] });
const check = (r, name) => r.checks.find(c => c.check === name);

test('the DCGM 4.6.0 and 4.7.0 tables: every pattern written out, one canonical name per legacy name', () => {
  assert.equal(Object.keys(CANONICAL).length, 362);
  assert.equal(canonicalOf('DCGM_FI_DEV_POWER_USAGE'), 'DCGM_FI_DEV_BOARD_POWER_WATTS');
  assert.equal(canonicalOf('DCGM_FI_DEV_NVLINK_BANDWIDTH_L17'), 'DCGM_FI_DEV_NVLINK_THROUGHPUT_L17');
  assert.equal(canonicalOf('DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_L3'), 'DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_L3_TOTAL');
  assert.equal(canonicalOf('DCGM_FI_DEV_NVSWITCH_LINK_ECC_ERRORS_LANE7'), 'DCGM_FI_DEV_NVSWITCH_LINK_ECC_ERROR_L7_TOTAL');
  assert.equal(canonicalOf('DCGM_FI_DEV_NVLINK_COUNT_FEC_HISTORY_15'), 'DCGM_FI_DEV_NVLINK_FEC_HISTORY_15_TOTAL');
  assert.equal(legacyOf('DCGM_FI_PROF_NVOFA_UTIL_1_RATIO'), 'DCGM_FI_PROF_NVOFA1_ACTIVE');
  assert.equal(CANONICAL.DCGM_FI_DEV_CPU_UTIL_TOTAL.release, 'DCGM 4.7.0');
  assert.equal(CANONICAL.DCGM_FI_DEV_GPU_TEMP.release, 'DCGM 4.6.0');
  assert.equal(canonicalOf('DCGM_FI_DEV_SM_CLOCK'), null, 'not renamed');
  assert.equal(new Set(Object.values(CANONICAL).map(c => c.name)).size, Object.keys(CANONICAL).length, 'no two legacy names share a canonical name');
  for (const n of Object.keys(LEGACY)) assert.ok(/^DCGM_FI_/.test(n) && !CANONICAL[n], `${n} is canonical only`);
  // not the same value: GPU_UTIL's new name is another field in another unit; FB_USED_PERCENT's unit is not stated
  assert.equal(CANONICAL.DCGM_FI_DEV_GPU_UTIL.same, false); assert.match(CANONICAL.DCGM_FI_DEV_GPU_UTIL.note, /1613/);
  assert.equal(CANONICAL.DCGM_FI_DEV_FB_USED_PERCENT.same, false);
  assert.equal(CANONICAL.DCGM_FI_DEV_XID_ERRORS.same, true);
});

test('withCanonical adds the same reading under the canonical name, never over a name the mapping has', () => {
  const f = withCanonical({ DCGM_FI_DEV_GPU_TEMP: ['tempC', 1], DCGM_FI_DEV_GPU_UTIL: ['util', 0.01], DCGM_FI_DEV_POWER_USAGE: ['powerW', 1], DCGM_FI_DEV_BOARD_POWER_WATTS: ['other', 2] });
  assert.deepEqual(f.DCGM_FI_DEV_GPU_TEMP_CELSIUS, ['tempC', 1]);
  assert.equal(f.DCGM_FI_DEV_GPU_UTIL_RATIO, undefined, 'a different unit is not an alias');
  assert.deepEqual(f.DCGM_FI_DEV_BOARD_POWER_WATTS, ['other', 2]);
  const m = VENDORS.nvidia.mapping.fields;
  for (const [legacy, canon] of [['DCGM_FI_PROF_PIPE_TENSOR_ACTIVE', 'DCGM_FI_PROF_TENSOR_UTIL_RATIO'], ['DCGM_FI_PROF_SM_ACTIVE', 'DCGM_FI_PROF_SM_UTIL_RATIO'],
    ['DCGM_FI_PROF_DRAM_ACTIVE', 'DCGM_FI_PROF_DRAM_UTIL_RATIO'], ['DCGM_FI_DEV_MEMORY_TEMP', 'DCGM_FI_DEV_MEMORY_TEMP_CELSIUS'],
    ['DCGM_FI_DEV_ENFORCED_POWER_LIMIT', 'DCGM_FI_DEV_BOARD_POWER_LIMIT_ENFORCED_WATTS'], ['DCGM_FI_DEV_ROW_REMAP_FAILURE', 'DCGM_FI_DEV_ROW_REMAP_FAILED'],
    ['DCGM_FI_DEV_CORRECTABLE_REMAPPED_ROWS', 'DCGM_FI_DEV_ROW_REMAP_CORRECTABLE_TOTAL'], ['DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_TOTAL', 'DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_TOTAL']])
    assert.deepEqual(m[canon], m[legacy], canon);
});

test('an exporter that uses the canonical names reads the same as one with the legacy names', () => {
  const legacy = ['DCGM_FI_PROF_PIPE_TENSOR_ACTIVE 0.4', 'DCGM_FI_PROF_SM_ACTIVE 0.6', 'DCGM_FI_PROF_DRAM_ACTIVE 0.3', 'DCGM_FI_DEV_GPU_TEMP 71', 'DCGM_FI_DEV_MEMORY_TEMP 80',
    'DCGM_FI_DEV_POWER_USAGE 612.5', 'DCGM_FI_DEV_POWER_MGMT_LIMIT 700', 'DCGM_FI_DEV_ROW_REMAP_FAILURE 0', 'DCGM_FI_DEV_CORRECTABLE_REMAPPED_ROWS 2', 'DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_TOTAL 5'];
  const text = lines => lines.map(l => l.replace(' ', '{gpu="0",Hostname="h1"} ')).join('\n');
  const canonical = legacy.map(l => l.replace(/^(\S+)/, n => CANONICAL[n].name));
  const [a] = samplesFromExporter(text(legacy), { t: 1 }), [b] = samplesFromExporter(text(canonical), { t: 1 });
  assert.deepEqual(b, a);
  assert.equal(b.powerW, 612.5); assert.equal(b.tempC, 71); assert.equal(b.tensor, 0.4); assert.equal(b.linkErrTotal, 5); assert.equal(b.remapUsed, 2);
  // a scrape with the canonical names is still NVIDIA's
  assert.equal(b.vendor, 'nvidia');
  const r = analyze({ samples: [b], cfg: loadConfig({}), now: 1, windowDays: 1 });
  const cov = r.coverage.find(c => c.vendor === 'nvidia');
  for (const c of ['temperature', 'power', 'utilization', 'hbmTemperature', 'interconnect', 'rowRemap']) assert.ok(cov.checks.includes(c), c);
});

test('requirements keep naming the legacy fields, with the canonical names that count for them', () => {
  const reqs = requirements();
  const temp = reqs.find(q => q.check === 'temperature');
  assert.deepEqual(temp.fields, ['DCGM_FI_DEV_GPU_TEMP']);
  assert.deepEqual(temp.canonical, { DCGM_FI_DEV_GPU_TEMP: 'DCGM_FI_DEV_GPU_TEMP_CELSIUS' });
  assert.ok(!reqs.flatMap(q => q.fields).some(f => LEGACY[f]), 'no canonical alias listed as a field of its own');
  assert.equal(reqs.find(q => q.check === 'faults').canonical, undefined, 'faults are read from DCGM_FI_DEV_XID_ERRORS only');
});

test('collectors: a list on the canonical names covers the checks; a fault list on the canonical XID name does not', () => {
  const r = run(csv(
    'DCGM_FI_PROF_TENSOR_UTIL_RATIO, gauge, tensor', 'DCGM_FI_PROF_SM_UTIL_RATIO, gauge, sm', 'DCGM_FI_DEV_GPU_TEMP_CELSIUS, gauge, temp',
    'DCGM_FI_DEV_BOARD_POWER_WATTS, gauge, power', 'DCGM_FI_DEV_FB_USED, gauge, fb', 'DCGM_FI_DEV_XID_ERROR, gauge, xid'));
  assert.equal(check(r, 'temperature').status, 'covered');
  assert.deepEqual(check(r, 'temperature').fields, ['DCGM_FI_DEV_GPU_TEMP_CELSIUS']);
  assert.deepEqual(check(r, 'temperature').missing, []);
  assert.equal(check(r, 'power').status, 'covered');
  assert.deepEqual(check(r, 'utilization').fields, ['DCGM_FI_PROF_TENSOR_UTIL_RATIO', 'DCGM_FI_PROF_SM_UTIL_RATIO']);
  assert.equal(check(r, 'faults').status, 'blind');
  const unread = r.findings.find(f => f.rule === 'canonical-unread');
  assert.equal(unread.severity, 'error'); assert.equal(unread.field, 'DCGM_FI_DEV_XID_ERROR');
  assert.match(unread.message, /canonical name of DCGM_FI_DEV_XID_ERRORS, which gpu-health reads; gpu-health does not read DCGM_FI_DEV_XID_ERROR/);
  assert.match(unread.fix, /collect DCGM_FI_DEV_XID_ERRORS/);
  const blindTemp = run(csv('DCGM_FI_DEV_FB_USED, gauge, fb')).findings.find(f => f.rule === 'blind-check' && f.check === 'temperature');
  assert.match(blindTemp.fix, /add DCGM_FI_DEV_GPU_TEMP to the collector list; the DCGM 4\.6\/4\.7 canonical names \(DCGM_FI_DEV_GPU_TEMP_CELSIUS\) count too/);
  assert.deepEqual(r.sources[0].deprecated, undefined, 'nothing deprecated in a canonical list');
});

test('collectors: one field under both names, and a new field with another unit under both names', () => {
  const r = run(csv('DCGM_FI_DEV_POWER_USAGE, gauge, p', 'DCGM_FI_DEV_BOARD_POWER_WATTS, gauge, p', 'DCGM_FI_DEV_GPU_UTIL, gauge, u', 'DCGM_FI_DEV_GPU_UTIL_RATIO, gauge, u', 'DCGM_FI_DEV_XID_ERRORS, gauge, x'));
  const both = r.findings.filter(f => f.rule === 'both-names');
  assert.equal(both.length, 2);
  assert.equal(both[0].severity, 'warning');
  assert.match(both.find(f => /POWER/.test(f.field)).message, /one DCGM field exported twice/);
  assert.match(both.find(f => /GPU_UTIL/.test(f.field)).message, /not the same value: Field ID 203/);
  assert.ok(!r.findings.some(f => f.rule === 'canonical-unread'), 'the legacy XID name is collected');
});

test('collectors: legacy names are listed per source as deprecated, not as findings, with their canonical names', () => {
  const r = run(csv('DCGM_FI_DEV_GPU_TEMP, gauge, t', 'DCGM_FI_DEV_POWER_USAGE, gauge, p', 'DCGM_FI_DEV_FB_USED_PERCENT, gauge, f', 'DCGM_FI_DEV_SM_CLOCK, gauge, c', 'DCGM_FI_DRIVER_VERSION, label, d'));
  assert.deepEqual(r.sources[0].deprecated.map(d => [d.name, d.canonical, d.same]), [
    ['DCGM_FI_DEV_GPU_TEMP', 'DCGM_FI_DEV_GPU_TEMP_CELSIUS', true], ['DCGM_FI_DEV_POWER_USAGE', 'DCGM_FI_DEV_BOARD_POWER_WATTS', true], ['DCGM_FI_DEV_FB_USED_PERCENT', 'DCGM_FI_DEV_FB_USED_RATIO', false]]);
  assert.ok(!r.findings.some(f => /deprecated/.test(f.rule)));
  assert.match(collectorsText(r), /3 names DCGM 4\.6\/4\.7 deprecated \(still working; canonical name after →\): DCGM_FI_DEV_GPU_TEMP → DCGM_FI_DEV_GPU_TEMP_CELSIUS/);
  const many = run(csv(...Object.keys(CANONICAL).slice(0, 8).map(n => `${n}, gauge, x`)));
  assert.match(collectorsText(many), /\+4 more \(--json\)/);
});

test('gpu-health collectors --json carries the deprecated names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-canon-')), f = path.join(dir, 'list.csv');
  fs.writeFileSync(f, csv('DCGM_FI_DEV_GPU_TEMP, gauge, t', 'DCGM_FI_DEV_XID_ERROR, gauge, x'));
  const cli = new URL('../tools/gpu-health.mjs', import.meta.url).pathname;
  const p = spawnSync(process.execPath, [cli, 'collectors', f, '--json'], { encoding: 'utf8', env: Object.assign({}, process.env, { NODE_V8_COVERAGE: dir }) });
  const j = JSON.parse(p.stdout);
  assert.deepEqual(j.sources[0].deprecated.map(d => d.name), ['DCGM_FI_DEV_GPU_TEMP']);
  assert.ok(j.findings.some(x => x.rule === 'canonical-unread'));
  fs.rmSync(dir, { recursive: true, force: true });
});
