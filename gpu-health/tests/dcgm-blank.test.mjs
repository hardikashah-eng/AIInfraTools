// DCGM's blank values: a field DCGM can't read is exported as a sentinel, not left out. These must read as "no data",
// never as a reading. Sentinels from the DCGM API reference (Enums and Macros):
// https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-api/dcgm-api-enums.html
// 9223372036854775794 (DCGM_INT64_NOT_SUPPORTED) is the value NVIDIA's dcgm-exporter page shows for
// DCGM_FI_DEV_MEMORY_TEMP: https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { samplesFromExporter, isDcgmBlank, DCGM_BLANK } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { assessHealth } from '../src/health.mjs';
import { coverage } from '../src/vendors.mjs';

const INT64 = { blank: '9223372036854775792', notFound: '9223372036854775793', notSupported: '9223372036854775794', notPermissioned: '9223372036854775795' };
const FP64 = { blank: '140737488355328', notFound: '140737488355329.0', notSupported: '140737488355330', notPermissioned: '140737488355331.0' };
const L = (gpu, host = 'n1') => `{gpu="${gpu}",UUID="GPU-${gpu}",device="nvidia${gpu}",modelName="Tesla T4",Hostname="${host}"}`;

test('every documented INT64 and FP64 sentinel is blank; readings next to them are not', () => {
  for (const v of [...Object.values(INT64), ...Object.values(FP64)]) assert.ok(isDcgmBlank(Number(v)), v);
  assert.equal(DCGM_BLANK.fp64, 140737488355328);
  // ordinary readings, a large counter, and a value just past the FP64 sentinels stay readings
  for (const v of [0, 81, 700.5, 2147483632, 2 ** 47 - 1, 2 ** 47 + 4, 2 ** 47 + 0.5, 1e15]) assert.equal(isDcgmBlank(v), false, String(v));
});

test('a field DCGM cannot read is absent from the sample, not 9.2e18', () => {
  const text = [
    `DCGM_FI_DEV_GPU_TEMP${L(0)} 54`,
    `DCGM_FI_DEV_MEMORY_TEMP${L(0)} ${INT64.notSupported}`, // GDDR6, no HBM sensor (NVIDIA's own example value)
    `DCGM_FI_DEV_ROW_REMAP_FAILURE${L(0)} ${INT64.notSupported}`, // no row remapping before Ampere
    `DCGM_FI_DEV_ROW_REMAP_PENDING${L(0)} ${INT64.blank}`,
    `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL${L(0)} ${INT64.notPermissioned}`,
    `DCGM_FI_DEV_XID_ERRORS${L(0)} ${INT64.notFound}`,
    `DCGM_FI_DEV_POWER_USAGE${L(0)} ${FP64.notSupported}`,
    `DCGM_FI_DEV_CLOCKS_EVENT_REASONS${L(0)} ${INT64.blank}`,
    `DCGM_FI_PROF_SM_ACTIVE${L(0)} 0.42`,
  ].join('\n');
  const [s] = samplesFromExporter(text, { t: 1 });
  assert.equal(s.node, 'n1'); assert.equal(s.gpu, '0'); assert.equal(s.sku, 'Tesla T4');
  assert.equal(s.tempC, 54); assert.equal(s.sm, 0.42);
  for (const f of ['memTempC', 'remapFailed', 'remapPending', 'eccDbeTotal', 'powerW', 'throttle', 'powerBrake', 'clockReasons']) assert.equal(s[f], undefined, f);
  assert.deepEqual(s.faults, [], 'a blank XID field is not XID 9223372036854776000');
});

test('a GPU whose every series is blank still appears, with nothing measured', () => {
  const s = samplesFromExporter(`DCGM_FI_DEV_GPU_TEMP${L(3)} ${INT64.blank}\nDCGM_FI_DEV_GPU_TEMP${L(4)} 60\n`, { t: 1 });
  assert.deepEqual(s.map(x => x.gpu), ['3', '4']);
  assert.equal(s[0].tempC, undefined); assert.equal(s[1].tempC, 60);
});

test('only DCGM series are screened: other vendors keep their values', () => {
  const [g] = samplesFromExporter(`habanalabs_memory_used_bytes{device="0",Hostname="g1"} ${2 ** 47}\n`, { t: 1 });
  assert.equal(g.memUsedGB, 2 ** 47 / 2 ** 30);
});

test('health: blank row-remap and ECC fields on a T4 fleet quarantine nothing', () => {
  const cfg = loadConfig({}), now = 200000;
  // 4 h of minute samples for 4 GPUs; GPU 0's ECC counter flips between a reading and a blank (DCGM had no value for
  // a few samples), the others report row remapping and HBM temperature as not supported throughout
  const samples = [];
  for (let i = 239; i >= 0; i--) {
    const t = now - i * 60, lines = [];
    for (const g of [0, 1, 2, 3]) {
      lines.push(`DCGM_FI_PROF_SM_ACTIVE${L(g)} 0.6`, `DCGM_FI_DEV_GPU_TEMP${L(g)} 60`, `DCGM_FI_DEV_POWER_USAGE${L(g)} 65`,
        `DCGM_FI_DEV_ROW_REMAP_FAILURE${L(g)} ${INT64.notSupported}`, `DCGM_FI_DEV_ROW_REMAP_PENDING${L(g)} ${INT64.notSupported}`,
        `DCGM_FI_DEV_MEMORY_TEMP${L(g)} ${g === 0 && i % 7 === 0 ? 70 : INT64.notSupported}`,
        `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL${L(g)} ${g === 0 && i % 5 === 0 ? INT64.blank : 0}`);
    }
    samples.push(...samplesFromExporter(lines.join('\n'), { t }));
  }
  const h = assessHealth({ samples, cfg, now });
  for (const g of [0, 1, 2, 3]) {
    const r = h.gpus[`n1/${g}`];
    assert.equal(r.state, 'serving', `n1/${g}: ${r.why}`);
    assert.deepEqual(r.signals.filter(s => s.severity === 'hard'), [], `n1/${g}`);
  }
  // coverage says the row-remap check is blind on these GPUs instead of calling them clean
  const cov = coverage(samples, cfg)[0];
  assert.ok(cov.blind.includes('rowRemap')); assert.ok(cov.checks.includes('ecc'));
});
