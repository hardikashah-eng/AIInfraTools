// The vendor kit: Intel Gaudi 3 and AWS Trainium (Neuron) profiles, held to the same contract as every other vendor:
// exporter text is detected and normalized, fault codes resolve, repairs stay within what the platform allows, and the
// coverage table says what each one's telemetry can't see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { samplesFromExporter, detectVendor } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { assessHealth } from '../src/health.mjs';
import { plan } from '../src/executors.mjs';
import { VENDORS, faultDef, ladderFor, supports, coverage, noun, peerPcieWidths } from '../src/vendors.mjs';

const cfg = loadConfig();

const GAUDI = `# HELP habanalabs_utilization Device utilization
habanalabs_utilization{Hostname="g3-01",ModelName="HL-325L",device="0",bus_id="0000:19:00.0",pod="llama-0"} 72
habanalabs_utilization{Hostname="g3-01",ModelName="HL-325L",device="1",bus_id="0000:1a:00.0"} 3
habanalabs_memory_used_bytes{Hostname="g3-01",ModelName="HL-325L",device="0"} 85899345920
habanalabs_memory_total_bytes{Hostname="g3-01",ModelName="HL-325L",device="0"} 137438953472
habanalabs_temperature_onchip{Hostname="g3-01",ModelName="HL-325L",device="0"} 61
habanalabs_power_mW{Hostname="g3-01",ModelName="HL-325L",device="0"} 612000
habanalabs_clock_soc_mhz{Hostname="g3-01",ModelName="HL-325L",device="0"} 1600
habanalabs_clock_soc_max_mhz{Hostname="g3-01",ModelName="HL-325L",device="0"} 1600
habanalabs_pending_rows_with_single_bit_ecc_errors{Hostname="g3-01",ModelName="HL-325L",device="1"} 2
habanalabs_pending_rows_with_double_bit_ecc_errors{Hostname="g3-01",ModelName="HL-325L",device="1"} 1
habanalabs_pending_rows_state{Hostname="g3-01",ModelName="HL-325L",device="1"} 1
habanalabs_pci_link_width{Hostname="g3-01",ModelName="HL-325L",device="0"} 16
habanalabs_nic_port_status{Hostname="g3-01",ModelName="HL-325L",device="0",port="3"} 1
`;

// neuron-monitor-prometheus.py on a trn2 instance: utilization per NeuronCore, ECC with the kind in event_type
const NEURON = `# HELP neuroncore_utilization_ratio NeuronCore utilization ratio
neuroncore_utilization_ratio{instance_id="i-0abc",instance_type="trn2.48xlarge",neuroncore="0",runtime_tag="vllm"} 0.9
neuroncore_utilization_ratio{instance_id="i-0abc",instance_type="trn2.48xlarge",neuroncore="1",runtime_tag="vllm"} 0.7
neuroncore_utilization_ratio{instance_id="i-0abc",instance_type="trn2.48xlarge",neuroncore="8",runtime_tag="vllm"} 0.1
neuron_hardware_info{instance_id="i-0abc",neuron_device_count="16",neuroncore_per_device_count="8"} 1
hardware_ecc_events_total{instance_id="i-0abc",instance_type="trn2.48xlarge",event_type="mem_ecc_corrected",neuron_device_index="1"} 4
hardware_ecc_events_total{instance_id="i-0abc",instance_type="trn2.48xlarge",event_type="sram_ecc_corrected",neuron_device_index="1"} 1
hardware_ecc_events_total{instance_id="i-0abc",instance_type="trn2.48xlarge",event_type="mem_ecc_uncorrected",neuron_device_index="1"} 0
execution_errors_total{instance_id="i-0abc",error_type="hardware"} 2
execution_errors_total{instance_id="i-0abc",error_type="model"} 9
`;

test('vendor kit: Gaudi exporter text is detected and normalized (units, pending HBM rows, the pod)', () => {
  assert.equal(detectVendor(GAUDI), 'gaudi');
  const s = samplesFromExporter(GAUDI, { t: 1000 });
  assert.equal(s.length, 2);
  const d0 = s.find(x => x.gpu === '0'), d1 = s.find(x => x.gpu === '1');
  assert.deepEqual([d0.node, d0.vendor, d0.kind, d0.sku, d0.job], ['g3-01', 'gaudi', 'hpu', 'HL-325L', 'llama-0']);
  assert.equal(d0.sm, 0.72); assert.equal(d0.tensor, 0.72, 'one utilization figure stands in for the matrix engines');
  assert.equal(d0.memUsedGB, 80); assert.equal(d0.memTotalGB, 128);
  assert.equal(d0.powerW, 612); assert.equal(d0.tempC, 61); assert.equal(d0.clockMHz, 1600); assert.equal(d0.pcieWidth, 16);
  assert.deepEqual([d1.eccSbeTotal, d1.eccDbeTotal, d1.remapPending], [2, 1, 1]);
  assert.equal(d0.eccDbeTotal, undefined, 'absent stays absent, never 0');
  assert.equal(d1.linkErrTotal, undefined, 'NIC port status is up/down, not an error counter');
});

test('vendor kit: Neuron exporter text folds NeuronCores into devices and sums ECC kinds', () => {
  assert.equal(detectVendor(NEURON), 'neuron');
  const plain = samplesFromExporter(NEURON, { t: 1000 });
  assert.deepEqual(plain.map(x => x.gpu).sort(), ['0', '1', '8'], 'without fold.per each NeuronCore is its own device');
  const s = samplesFromExporter(NEURON, { t: 1000, mappings: { neuron: { fold: { label: 'neuroncore', per: 8 } } } });
  const d0 = s.find(x => x.gpu === '0'), d1 = s.find(x => x.gpu === '1');
  assert.deepEqual(s.map(x => x.gpu).sort(), ['0', '1']);
  assert.ok(Math.abs(d0.sm - 0.8) < 1e-9, 'cores 0 and 1 are device 0: averaged');
  assert.equal(d0.tensor, d0.sm); assert.equal(d0.sku, 'trn2.48xlarge'); assert.equal(d0.node, 'i-0abc'); assert.equal(d0.job, 'vllm');
  assert.equal(d1.sm, 0.1, 'core 8 is device 1');
  assert.equal(d1.eccSbeTotal, 5, 'HBM and SRAM corrected events add up'); assert.equal(d1.eccDbeTotal, 0);
  assert.equal(d0.faultCountTotal, 2, 'hardware execution errors only, copied to every device on the instance');
  assert.equal(d1.faultCountTotal, 2);
  assert.equal(d0.kind, 'neuron'); assert.equal(noun('neuron'), 'Neuron device'); assert.equal(noun('hpu'), 'Gaudi device');
});

test('vendor kit: detection does not steal other vendors\' text, and the AMD fallback is unchanged', () => {
  assert.equal(detectVendor('DCGM_FI_DEV_GPU_TEMP{gpu="0"} 50'), 'nvidia');
  assert.equal(detectVendor('gpu_gfx_activity{gpu_id="0"} 50'), 'amd');
  assert.equal(detectVendor('sambanova_tile_exec_percent{rdu="0"} 5'), 'sambanova');
  assert.equal(detectVendor('neuron_something_else 1'), 'amd', 'only the Neuron exporter\'s own series identify it');
  assert.equal(detectVendor('my_habanalabs_utilization 1'), 'amd', 'the prefix is anchored');
});

test('vendor kit: a label-value key matches only that value, and a fold ignores non-numeric ids', () => {
  const text = 'hardware_ecc_events_total{instance_id="i-1",event_type="mem_ecc_uncorrected",neuron_device_index="0"} 3\n' +
    'hardware_ecc_events_total{instance_id="i-1",event_type="something_new",neuron_device_index="0"} 7\n' +
    'neuroncore_utilization_ratio{instance_id="i-1",neuroncore="nc-a"} 0.5\n';
  const s = samplesFromExporter(text, { t: 1, mappings: { neuron: { fold: { label: 'neuroncore', per: 4 } } } });
  const d0 = s.find(x => x.gpu === '0');
  assert.equal(d0.eccDbeTotal, 3); assert.equal(d0.eccSbeTotal, undefined, 'an unknown event type maps to nothing');
  assert.ok(s.find(x => x.gpu === 'nc-a'), 'a non-numeric core id is kept as it is');
  const noLabel = samplesFromExporter('neuroncore_utilization_ratio{instance_id="i-2"} 0.4\n', { t: 1, vendor: 'neuron' });
  assert.equal(noLabel[0].gpu, '0');
});

test('vendor kit: an uncorrectable HBM row on Gaudi quarantines that device and asks for a reset first', () => {
  const now = 100000, samples = [];
  for (let i = 0; i < 24; i++) for (const gpu of ['0', '1']) {
    samples.push({ t: now - (23 - i) * 600, node: 'g3-01', gpu, vendor: 'gaudi', kind: 'hpu', sku: 'HL-325L', tensor: 0.5, sm: 0.5, tempC: 60, powerW: 600,
      eccSbeTotal: 0, eccDbeTotal: gpu === '1' && i >= 20 ? 1 : 0, faults: [] });
  }
  const h = assessHealth({ samples, cfg, now });
  assert.equal(h.gpus['g3-01/0'].state, 'serving');
  assert.equal(h.gpus['g3-01/1'].state, 'quarantined');
  assert.equal(h.gpus['g3-01/1'].vendor, 'gaudi');
  assert.deepEqual(ladderFor(cfg, 'gaudi', 'ecc'), ['gpu-reset', 'node-reboot', 'rma']);
});

test('vendor kit: a rise in Neuron hardware execution errors makes the instance\'s devices suspect', () => {
  const now = 100000, samples = [];
  for (let i = 0; i < 24; i++) for (const gpu of ['0', '1']) samples.push({ t: now - (23 - i) * 600, node: 'i-0abc', gpu, vendor: 'neuron', kind: 'neuron', sku: 'trn2.48xlarge', tensor: 0.6, sm: 0.6, faultCountTotal: i < 20 ? 2 : 4, faults: [] });
  const h = assessHealth({ samples, cfg, now });
  for (const k of ['i-0abc/0', 'i-0abc/1']) assert.equal(h.gpus[k].state, 'suspect');
});

test('vendor kit: fault codes, ladders and executors stay within what each platform allows', () => {
  assert.equal(faultDef(cfg, 'gaudi', 'gaudi_hbm_uncorrectable').severity, 'hard');
  assert.equal(faultDef(cfg, 'gaudi', 'gaudi_nic_port_down').class, 'link');
  assert.equal(faultDef(cfg, 'neuron', 'ec2_scheduled_event').severity, 'ignore', 'a scheduled EC2 event is not a device fault');
  assert.equal(faultDef(cfg, '', 'neuron_hardware_error').class, 'hardware', 'JSONL without a vendor still finds the code');
  // AWS owns Trainium: nothing on the device, only the instance and a support case
  assert.deepEqual(ladderFor(cfg, 'neuron', 'ecc'), ['node-reboot', 'rma']);
  for (const k of ['gpu-reset', 'reseat', 'firmware-align', 'power-cap']) assert.equal(supports(cfg, 'neuron', k), false, k);
  assert.equal(supports(cfg, 'gaudi', 'gpu-reset'), true); assert.equal(supports(cfg, 'gaudi', 'repartition'), false);
  const a = { kind: 'gpu-reset', node: 'g3-01', gpu: '1', reason: 'r', vendor: 'gaudi' };
  const p = plan(a, cfg);
  assert.equal(p.webhook, true); assert.match(p.text, /hl-smi/, 'a person resets a Gaudi device: no ssh command is guessed');
  const reboot = plan({ kind: 'node-reboot', node: 'i-0abc', gpu: '0', reason: 'r', vendor: 'neuron' }, cfg);
  assert.ok(reboot.webhook || reboot.commands, 'node reboot resolves to the platform or the vendor note');
});

test('vendor kit: every profile meets the contract, and the coverage table names the blind spots', () => {
  // the sample fields ingest.mjs documents
  const FIELDS = new Set(['tensor', 'sm', 'dram', 'memUsedGB', 'memTotalGB', 'frameworkPeakGB', 'clockMHz', 'maxClockMHz', 'throttle', 'clockReasons', 'tempC', 'memTempC', 'powerW', 'powerLimitW',
    'powerBrake', 'eccSbeTotal', 'eccDbeTotal', 'remapPending', 'remapFailed', 'remapUsed', 'remapSpare', 'pcieWidth', 'pcieWidthMax', 'pcieGen', 'pcieGenMax', 'linkErrTotal', 'linkUeTotal', 'faultCountTotal']);
  const actions = new Set(Object.keys(cfg.executors));
  for (const [k, v] of Object.entries(VENDORS)) {
    assert.ok(v.name && v.kind, `${k}: name and kind`);
    for (const [code, d] of Object.entries(v.faults)) assert.ok(['hard', 'soft', 'ignore'].includes(d.severity), `${k}.${code}`);
    if (v.mapping) for (const [m, f] of Object.entries(v.mapping.fields)) {
      assert.ok(FIELDS.has(f[0]), `${k}: ${m} maps to a known field (${f[0]})`);
      assert.ok(f[2] === undefined || ['mean', 'max', 'node'].includes(f[2]), `${k}: ${m} aggregation`);
      assert.ok(typeof f[1] === 'number' && f[1] > 0, `${k}: ${m} has a scale`);
    }
    for (const x of [...Object.keys(v.executors || {}), ...(v.unsupported || [])]) assert.ok(actions.has(x), `${k}: ${x} is an action gpu-health knows`);
    if (v.detect && k !== 'nvidia') assert.ok(v.detect.startsWith('^'), `${k}: detect is anchored to the start of a series name`);
  }
  const s = [...samplesFromExporter(GAUDI, { t: 1 }), ...samplesFromExporter(NEURON, { t: 1 })];
  const cov = Object.fromEntries(coverage(s, cfg).map(c => [c.vendor, c]));
  assert.equal(cov.gaudi.name, 'Intel Gaudi'); assert.equal(cov.gaudi.kind, 'hpu');
  assert.ok(cov.gaudi.blind.includes('throttle') && cov.gaudi.blind.includes('interconnect'));
  assert.ok(cov.gaudi.checks.includes('utilization'));
  assert.equal(cov.neuron.kind, 'neuron');
  assert.ok(cov.neuron.blind.includes('temperature') && cov.neuron.blind.includes('power'));
});

// Intel's Gaudi exporter reports habanalabs_pci_link_width but no max width (docs.habana.ai, Prometheus Metric
// Exporter, 1.24.3), so the PCIe check compares each device with the width its same-SKU peers train to.
const gaudiScrapes = (widths, sm = 0.7, now = 100000) => widths.flatMap((w, gpu) => Array.from({ length: 24 }, (_, i) => samplesFromExporter(
  `habanalabs_utilization{Hostname="g3-01",ModelName="HL-325L",device="${gpu}"} ${sm * 100}\nhabanalabs_pci_link_width{Hostname="g3-01",ModelName="HL-325L",device="${gpu}"} ${w}\n`,
  { t: now - (23 - i) * 600 }))).flat();

test('vendor kit: a Gaudi link trained down under load is caught against its same-SKU peers', () => {
  const samples = gaudiScrapes([16, 16, 16, 8]);
  assert.equal(samples[0].pcieWidthMax, undefined, 'the exporter gives no max width');
  assert.deepEqual([...peerPcieWidths(samples)], [['gaudi|HL-325L', 16]]);
  const h = assessHealth({ samples, cfg, now: 100000 });
  const sig = h.gpus['g3-01/3'].signals.find(s => s.key === 'pcie');
  assert.equal(h.gpus['g3-01/3'].state, 'suspect');
  assert.match(sig.why, /x8 where same-SKU peers train to x16/);
  for (const g of ['0', '1', '2']) assert.equal(h.gpus['g3-01/' + g].state, 'serving');
  assert.ok(coverage(samples, cfg)[0].checks.includes('pcie'), 'with peers the PCIe check runs');
});

test('vendor kit: the peer width needs two devices, ignores idle links and leaves exporter max widths alone', () => {
  const two = gaudiScrapes([16, 8]);
  assert.equal(peerPcieWidths(two).get('gaudi|HL-325L'), 8, 'one wide device does not set the bar');
  assert.equal(assessHealth({ samples: two, cfg, now: 100000 }).gpus['g3-01/1'].state, 'serving');
  const lone = gaudiScrapes([8]);
  assert.equal(peerPcieWidths(lone).size, 0);
  assert.ok(coverage(lone, cfg)[0].blind.includes('pcie'), 'a lone device: blind, not healthy');
  const idle = gaudiScrapes([16, 16, 8], 0.05);
  assert.equal(peerPcieWidths(idle).size, 0, 'links seen only at idle set no width');
  assert.equal(assessHealth({ samples: idle, cfg, now: 100000 }).gpus['g3-01/2'].state, 'serving');
  const nv = [16, 16, 8].map((w, gpu) => ({ t: 1, node: 'n', gpu: String(gpu), vendor: 'nvidia', sku: 'H100', sm: 0.9, pcieWidth: w, pcieWidthMax: 8 }));
  assert.equal(peerPcieWidths(nv).size, 0, 'an exporter max width is used as it is');
});

// NPU-Exporter on an Atlas 800 (Ascend 910B): one series per chip, memory in MB, the chip's error code as a gauge
const ASCEND = `# HELP npu_chip_info_utilization the ai core utilization
npu_chip_info_utilization{container_name="vllm",id="0",model_name="910B3",namespace="serve",pcie_bus_info="0000:c1:00.0",pod_name="qwen-0",vdie_id="AAA",instance="a2-07:8082"} 64
npu_chip_info_utilization{container_name="",id="1",model_name="910B3",namespace="",pcie_bus_info="0000:01:00.0",pod_name="",vdie_id="BBB",instance="a2-07:8082"} 0
npu_chip_info_hbm_used_memory{id="0",model_name="910B3",pod_name="qwen-0",vdie_id="AAA",instance="a2-07:8082"} 49152
npu_chip_info_hbm_total_memory{id="0",model_name="910B3",pod_name="qwen-0",vdie_id="AAA",instance="a2-07:8082"} 65536
npu_chip_info_temperature{id="0",model_name="910B3",vdie_id="AAA",instance="a2-07:8082"} 52
npu_chip_info_power{id="0",model_name="910B3",vdie_id="AAA",instance="a2-07:8082"} 287.5
npu_chip_info_error_code{id="0",model_name="910B3",vdie_id="AAA",instance="a2-07:8082"} 0
npu_chip_info_error_code{id="1",model_name="910B3",vdie_id="BBB",instance="a2-07:8082"} 2149842945
npu_chip_info_health_status{id="1",model_name="910B3",vdie_id="BBB",instance="a2-07:8082"} 0
`;

test('vendor kit: Ascend NPU-Exporter text is detected and normalized (MB, percent, error codes as faults)', () => {
  assert.equal(detectVendor(ASCEND), 'ascend');
  const s = samplesFromExporter(ASCEND, { t: 1000 });
  assert.equal(s.length, 2);
  const c0 = s.find(x => x.gpu === '0'), c1 = s.find(x => x.gpu === '1');
  assert.deepEqual([c0.node, c0.vendor, c0.kind, c0.sku, c0.job], ['a2-07', 'ascend', 'npu', '910B3', 'qwen-0']);
  assert.equal(c0.sm, 0.64); assert.equal(c0.tensor, 0.64, 'AI Core utilization stands in for the matrix units');
  assert.equal(c0.memUsedGB, 48); assert.equal(c0.memTotalGB, 64);
  assert.equal(c0.tempC, 52); assert.equal(c0.powerW, 287.5);
  assert.deepEqual(c0.faults, [], 'error code 0 is no fault');
  assert.deepEqual(c1.faults, ['ascend_err_2149842945']);
  assert.equal(c1.memUsedGB, undefined, 'absent stays absent, never 0');
  const cfg = loadConfig();
  assert.deepEqual(faultDef(cfg, 'ascend', 'ascend_err_2149842945'), { class: 'default', severity: 'soft' }, 'unclassified codes stay soft until the config names them');
  assert.equal(supports(cfg, 'ascend', 'repartition'), false);
  assert.equal(noun('npu'), 'NPU');
});
