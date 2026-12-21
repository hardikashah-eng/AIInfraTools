// `gpu-health accept`: node acceptance for a GPU node a neocloud is about to hand to a tenant (or take back from repair).
//
//   plan   the exact commands an operator runs on one node, for its vendor and SKU: the vendor's diagnostic (DCGM on
//          NVIDIA, the ROCm Validation Suite on AMD), a burn-in under load (DCGM level 4; RVS GST, IET and MEM), the
//          all-reduce bus-bandwidth sweep (nccl-tests or rccl-tests), the scale-out fabric (ibstat, the port error
//          counters before and after), the kernel log and, where the vendor's acceptance guide asks for them, PCIe
//          link, kernel boot arguments and host memory. It prints them (text, a bash script or JSON). It never runs them.
//   check  reads what those commands wrote (one directory per node) and gives each check pass, warn, fail, missing or
//          unchecked, with the measured value, the threshold and where the threshold comes from, and the node a verdict.
//
// Thresholds come from the vendor's published acceptance numbers (VENDOR_ACCEPTANCE, each with its source), the
// accelerator catalog (inference-sizer/src/accelerators.js: GPUs per node, the scale-up link ceiling) or the config
// (`accept` in gpu-health's config). Where no public number exists the threshold has no default: the check is
// `unchecked` until the operator sets one, never a silent pass. The result has a stable schema (schemaVersion) and the
// SHA-256 of every input file, so a signed certificate (AIT-18) can be built on it without re-reading the outputs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { UsageError } from './metrics-lint.mjs';
import { fabric } from './fabric.mjs';
import { DEFAULTS } from './config.mjs';

export { UsageError };
const REG = createRequire(import.meta.url)('../../inference-sizer/src/accelerators.js');

export const SCHEMA_VERSION = 1;

export const SOURCES = {
  dcgm: 'https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/dcgm-diagnostics.html',
  amdAcceptance: 'https://instinct.docs.amd.com/projects/system-acceptance/en/latest/gpus/mi300x.html',
  rvs: 'https://rocm.docs.amd.com/projects/ROCmValidationSuite/en/latest/ug1main.html',
  ncclTests: 'https://github.com/NVIDIA/nccl-tests',
  busbw: 'https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md',
  rcclTests: 'https://github.com/ROCm/rccl-tests',
  ibstat: 'https://docs.nvidia.com/holoscan/sdk-user-guide/4-3/setup/additional-setup/enabling-gpu-direct-rdma',
  ibCounters: 'https://www.kernel.org/doc/Documentation/ABI/stable/sysfs-class-infiniband',
  catalog: 'inference-sizer/src/accelerators.js',
  vendorProfile: 'gpu-health/src/vendors.mjs (XID severities)',
  fabricDoc: 'gpu-health/docs/FABRIC.md',
  config: 'config: accept',
};

// Numbers a vendor publishes as acceptance pass criteria, by catalog id. Only what the cited page says; nothing derived.
export const VENDOR_ACCEPTANCE = {
  MI300X: {
    source: SOURCES.amdAcceptance,
    gpus: 8,                                   // "lspci | grep MI300X": all 8 GPUs found
    busbwGBs: 304,                             // RCCL all-reduce, build/all_reduce_perf -b 8 -e 8G -f 2 -g 8: ≥ 304 GB/s
    pcie: { speedGTs: 32, width: 16 },         // lspci LnkSta: speed 32GT/s, width x16, no FatalErr+
    hostMemoryTiB: 1.5,                        // lsmem "Total online memory": 1.5T or more
    bootArgs: ['pci=realloc=off', 'amd_iommu=on|intel_iommu=on', 'iommu=pt'],
    rvsConfDir: 'MI300X',                      // gst_single.conf, iet_single.conf under ${RVS_CONF}/MI300X/
  },
};

export const CHECKS = {
  'gpu-count': 'Every GPU is there',
  diag: "The vendor's GPU diagnostic passes",
  'burn-in': 'Burn-in under load passes',
  collective: 'All-reduce bus bandwidth and correctness',
  'nvlink-fabric': 'NVLink fabric registration and health (rack-scale NVLink)',
  pcie: 'GPU PCIe link at full speed and width, no fatal errors',
  'ib-ports': 'Scale-out ports up (State Active, Physical state LinkUp) at the expected rate',
  'ib-errors': 'Scale-out port error counters',
  'kernel-log': 'No GPU errors in the kernel log',
  'boot-args': 'Kernel boot arguments the vendor requires',
  'host-memory': 'Host memory the vendor requires',
};
const REQUIRE = {
  nvidia: ['gpu-count', 'diag', 'burn-in', 'collective', 'ib-ports', 'kernel-log'],
  amd: ['gpu-count', 'diag', 'burn-in', 'collective', 'ib-ports', 'kernel-log', 'pcie', 'boot-args', 'host-memory'],
};
const SUPPORTED = ['nvidia', 'amd'];

// what each output file is, so `check` knows it by name
export const FILES = {
  'nvidia-smi-q.txt': 'nvidia-smi -q', 'dcgm-diag.json': 'dcgmi diag (diagnostic level)', 'dcgm-burn-in.json': 'dcgmi diag (burn-in level)',
  'rvs-gpup.txt': 'RVS GPUP', 'rvs-peqt.txt': 'RVS PEQT', 'rvs-pbqt.txt': 'RVS PBQT', 'rvs-gst.txt': 'RVS GST', 'rvs-iet.txt': 'RVS IET', 'rvs-mem.txt': 'RVS MEM',
  'all_reduce_perf.txt': 'nccl-tests / rccl-tests all_reduce_perf', 'ibstat.txt': 'ibstat',
  'ib-counters-before.txt': 'port counters before the runs', 'ib-counters-after.txt': 'port counters after the runs',
  'dmesg.txt': 'kernel log', 'lspci-vvv.txt': 'lspci -vvv of the GPUs', 'cmdline.txt': '/proc/cmdline', 'lsmem.txt': 'lsmem',
};

// ---- the node: vendor, SKU, catalog entry ------------------------------------------------------------------------------

function resolveNode({ sku = null, vendor = null }) {
  const chip = sku ? REG.match(sku) : null;
  const v = vendor ? String(vendor).toLowerCase() : chip ? chip.vendorKey : null;
  if (vendor && chip && chip.vendorKey !== v) throw new UsageError(`--sku ${sku} is ${chip.vendorKey} in the accelerator catalog, not ${v}`);
  if (v && !SUPPORTED.includes(v)) throw new UsageError(`accept supports nvidia and amd nodes; ${sku || vendor} is ${v}. Its diagnostics are not mapped yet.`);
  return { vendor: v, chip, catalogId: chip ? chip.id : null };
}
const fixed = (x, n = 1) => Number(x.toFixed(n));

// ---- plan ----------------------------------------------------------------------------------------------------------------

export function plan({ sku = null, vendor = null, node = null, gpus = null, diagLevel = 3, burnInLevel = 4, cfg = DEFAULTS } = {}) {
  if (!sku && !vendor) throw new UsageError('give --sku (for example H100, H200, MI300X) or --vendor nvidia|amd');
  const { vendor: v, chip, catalogId } = resolveNode({ sku, vendor });
  if (!v) throw new UsageError(`${sku} is not in the accelerator catalog (inference-sizer/src/accelerators.js); give --vendor nvidia|amd`);
  for (const [k, x] of [['--diag-level', diagLevel], ['--burn-in-level', burnInLevel]]) if (!/^[1-4]$/.test(String(x))) throw new UsageError(`${k} takes 1-4 (DCGM run levels)`);
  diagLevel = Number(diagLevel); burnInLevel = Number(burnInLevel);
  const va = VENDOR_ACCEPTANCE[catalogId] || {};
  const expect = expectedGpus({ gpus, catalogId, chip, cfg });
  const n = expect.value || 8;
  const steps = [];
  const add = (check, file, cmd, why, source, extra = {}) => steps.push({ check, file, cmd, why, source, ...extra });
  const counters = 'grep -H . /sys/class/infiniband/*/ports/*/counters/*';
  add('ib-ports', 'ibstat.txt', 'ibstat', 'scale-out HCA ports: State, Physical state, Rate, Link layer', SOURCES.ibstat);
  add('ib-errors', 'ib-counters-before.txt', counters, 'port error counters before the runs, so the check counts what the runs added', SOURCES.ibCounters);
  if (v === 'nvidia') {
    add('gpu-count', 'nvidia-smi-q.txt', 'nvidia-smi -q', 'GPU count, product name; the Fabric section on rack-scale NVLink nodes', SOURCES.fabricDoc);
    add('diag', 'dcgm-diag.json', `dcgmi diag -r ${diagLevel} -j`, `DCGM run level ${diagLevel}${diagLevel === 3 ? ': software, PCIe + NVLink, memory, memory bandwidth, diagnostic, targeted stress, targeted power (and nvbandwidth, NCCL tests on DCGM versions that have them)' : ''}`, SOURCES.dcgm,
      { minutes: { 1: 1, 2: 11, 3: 35, 4: 135 }[diagLevel], minutesSource: 'DCGM run-level table, 8-GPU systems (upper bounds)' });
    add('burn-in', 'dcgm-burn-in.json', `dcgmi diag -r ${burnInLevel} -j`, `burn-in: DCGM run level ${burnInLevel}${burnInLevel === 4 ? ' adds memtest and the pulse (input EDPp) test to level 3' : ''}`, SOURCES.dcgm,
      { minutes: { 1: 1, 2: 11, 3: 35, 4: 135 }[burnInLevel], minutesSource: 'DCGM run-level table, 8-GPU systems (upper bounds)' });
    add('collective', 'all_reduce_perf.txt', `\${ALL_REDUCE_PERF:-all_reduce_perf} -b 8 -e 8G -f 2 -g ${n}`, 'nccl-tests all-reduce over every GPU of the node, 8 B to 8 GiB; -c 1 (the default) checks the results', SOURCES.ncclTests);
    add('pcie', 'lspci-vvv.txt', 'sudo lspci -d 10de: -vvv', 'PCIe link speed and width of each GPU (LnkSta), fatal errors (DevSta)', SOURCES.amdAcceptance, { optional: true });
  } else {
    const dir = va.rvsConfDir || catalogId || 'SKU';
    const conf = f => `\${RVS_CONF:-/opt/rocm/share/rocm-validation-suite/conf}/${f}`;
    const rvsNote = va.rvsConfDir ? {} : { note: `AMD's acceptance guide names the ${dir}/ config folder only for MI300X; check that your RVS version ships one for ${catalogId || sku}` };
    add('host-memory', 'lsmem.txt', 'lsmem', 'host memory ("Total online memory")', SOURCES.amdAcceptance);
    add('boot-args', 'cmdline.txt', 'cat /proc/cmdline', 'kernel boot arguments', SOURCES.amdAcceptance);
    add('pcie', 'lspci-vvv.txt', 'sudo lspci -d 1002: -vvv', 'PCIe link speed and width of each GPU (LnkSta), fatal errors (DevSta)', SOURCES.amdAcceptance);
    add('gpu-count', 'rvs-gpup.txt', `rvs -c ${conf('gpup_single.conf')}`, 'RVS GPUP: every GPU and its properties', SOURCES.amdAcceptance);
    add('diag', 'rvs-peqt.txt', `rvs -c ${conf('peqt_single.conf')}`, 'RVS PEQT: PCIe qualification', SOURCES.amdAcceptance);
    add('diag', 'rvs-pbqt.txt', `rvs -c ${conf('pbqt_single.conf')}`, 'RVS PBQT: peer-to-peer qualification (peers:true)', SOURCES.amdAcceptance);
    add('burn-in', 'rvs-gst.txt', `rvs -c ${conf(`${dir}/gst_single.conf`)}`, 'RVS GST: GPU stress, target GFLOPS met', SOURCES.amdAcceptance, rvsNote);
    add('burn-in', 'rvs-iet.txt', `rvs -c ${conf(`${dir}/iet_single.conf`)}`, 'RVS IET: input energy delay product (power), target met', SOURCES.amdAcceptance, rvsNote);
    add('burn-in', 'rvs-mem.txt', `rvs -c ${conf('mem.conf')}`, 'RVS MEM: memory tests', SOURCES.amdAcceptance);
    add('collective', 'all_reduce_perf.txt', `\${ALL_REDUCE_PERF:-all_reduce_perf} -b 8 -e 8G -f 2 -g ${n}`, "rccl-tests all-reduce over every GPU of the node, 8 B to 8 GiB (AMD's acceptance command)", SOURCES.amdAcceptance);
  }
  add('ib-errors', 'ib-counters-after.txt', counters, 'port error counters after the runs', SOURCES.ibCounters);
  add('kernel-log', 'dmesg.txt', 'sudo dmesg -T', v === 'nvidia' ? 'XIDs during the runs (NVRM: Xid)' : 'amdgpu errors (AMD: "dmesg | grep amdgpu | grep -i error" must be empty)', v === 'nvidia' ? SOURCES.vendorProfile : SOURCES.amdAcceptance);
  const minutes = steps.reduce((s, x) => s + (x.minutes || 0), 0);
  const nodeName = node || '$(hostname)';
  const checkCmd = ['gpu-health accept check DIR', sku ? `--sku ${sku}` : `--vendor ${v}`, node ? `--node ${node}` : null].filter(Boolean).join(' ');
  return { kind: 'gpu-health.accept.plan', schemaVersion: SCHEMA_VERSION, node: node || null, vendor: v, sku: sku || null, catalogId,
    gpusExpected: expect.value, gpusExpectedFrom: expect.from, dryRun: true,
    runs: 'nothing: this lists the commands; an operator runs them on the drained node (they load every GPU) and gives the output directory to accept check',
    steps, estimatedMinutes: minutes || null, estimatedMinutesNote: v === 'nvidia' ? 'the two DCGM runs only, upper bounds from the DCGM run-level table; the all-reduce sweep and the rest take minutes' : 'no durations: the AMD acceptance guide gives none',
    script: script(steps, nodeName), next: checkCmd };
}

function script(steps, node) {
  const L = ['#!/usr/bin/env bash', '# gpu-health accept plan: run on the node, drained (the runs load every GPU). Writes one file per step.',
    '# Nothing here changes the node. Steps whose tool is missing write its error to the file and go on.',
    'set -u', `OUT="\${1:-accept-${node}}"`, 'mkdir -p "$OUT"'];
  for (const s of steps) L.push(`# ${s.check}: ${s.why}${s.note ? ` (${s.note})` : ''}`, `${s.cmd} > "$OUT/${s.file}" 2>&1 || echo "accept: ${s.file}: exit $?" >&2`);
  L.push('echo "wrote $OUT; next: gpu-health accept check $OUT"');
  return L.join('\n') + '\n';
}

export function planText(p) {
  const L = [`accept plan: ${p.vendor} node${p.sku ? ` (${p.sku}${p.catalogId && p.catalogId !== p.sku ? ` = ${p.catalogId}` : ''})` : ''}${p.node ? ` ${p.node}` : ''}; ${p.gpusExpected != null ? `${p.gpusExpected} GPUs expected (${p.gpusExpectedFrom})` : 'GPU count not known: give --gpus'}`,
    'dry run: nothing is executed. Run these on the drained node, then give the directory to accept check.', ''];
  p.steps.forEach((s, i) => {
    L.push(`${String(i + 1).padStart(2)}. [${s.check}] ${s.cmd} > ${s.file}${s.optional ? '   (optional)' : ''}`);
    L.push(`      ${s.why}${s.minutes ? `; up to ${s.minutes} min` : ''}`);
    if (s.note) L.push(`      note: ${s.note}`);
  });
  L.push('', p.estimatedMinutes ? `about ${p.estimatedMinutes} min or less for the DCGM runs (${p.estimatedMinutesNote})` : p.estimatedMinutesNote, `next: ${p.next}`, 'as a script: --format sh');
  return L.join('\n') + '\n';
}

// ---- parsers -------------------------------------------------------------------------------------------------------------

// dcgmi diag -j → [{ category, name, status, results: [{ gpu, status, messages }] }]. The documented example
// (category, tests[], name, results[], entity_group, entity_id, info[], status, test_summary) may sit under a wrapper
// key ("DCGM Diagnostic", "DCGM GPU Diagnostic", test_categories); the tree is walked rather than a path assumed.
export function parseDcgmDiag(text) {
  let d;
  try { d = JSON.parse(text); } catch (e) { return { ok: false, error: `not JSON: ${e.message.slice(0, 80)}`, tests: [] }; }
  const tests = [];
  const msgs = o => ['warnings', 'errors', 'info', 'warning', 'error', 'msg'].flatMap(k => [].concat(o[k] ?? []))
    .map(m => (typeof m === 'string' ? m : m && (m.warning || m.error || m.msg || m.message || JSON.stringify(m)))).filter(Boolean);
  const walk = (o, category) => {
    if (Array.isArray(o)) { o.forEach(x => walk(x, category)); return; }
    if (!o || typeof o !== 'object') return;
    const cat = typeof o.category === 'string' ? o.category : category;
    if (typeof o.name === 'string' && Array.isArray(o.results)) {
      const results = o.results.filter(r => r && typeof r === 'object').map(r => {
        const g = r.entity_id ?? r.gpu_id ?? r.gpu ?? null;
        return { gpu: g == null ? null : String(g), entityGroup: r.entity_group || (r.gpu_id != null ? 'GPU' : null), status: String(r.status || 'unknown'), messages: msgs(r) };
      });
      const summary = o.test_summary && typeof o.test_summary === 'object' ? o.test_summary : {};
      tests.push({ category: cat || null, name: o.name, status: String(summary.status || worstDcgm(results.map(r => r.status))), results, messages: msgs(summary) });
      return;
    }
    for (const v of Object.values(o)) walk(v, cat);
  };
  walk(d, null);
  return { ok: true, tests };
}
const dcgmClass = s => (/^fail/i.test(s) ? 'fail' : /^warn/i.test(s) ? 'warn' : /^pass/i.test(s) ? 'pass' : /^(skip|not ?run)/i.test(s) ? 'skip' : 'unknown');
function worstDcgm(statuses) { const c = statuses.map(dcgmClass); return c.includes('fail') ? 'Fail' : c.includes('warn') ? 'Warn' : c.includes('unknown') ? 'unknown' : c.includes('pass') ? 'Pass' : 'Skip'; }

// RVS log → [{ action, gpu, outcome: true|false|null, text }], plus error lines and SDC-candidate lines.
// Result lines: "[RESULT] [<ts>] [<action>] [GPU:: <id>] ... met: TRUE", "... peqt true", "... peers:true", "gpup <id> …".
export function parseRvs(text) {
  const results = [], errors = [], sdc = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/potential SDC candidate/i.test(line)) sdc.push(line);
    if (/^\[ERROR\s*\]/i.test(line)) errors.push(line);
    const m = line.match(/^\[RESULT\]\s*\[[^\]]*\]\s*\[([^\]]+)\]\s*(?:\[GPU::\s*(\d+)\])?\s*(.*)$/i);
    if (!m) continue;
    const [, action, gpuTag, rest] = m;
    let outcome = null, gpu = gpuTag || null;
    const met = rest.match(/\bmet:\s*(TRUE|FALSE)\b/i) || rest.match(/\bpass:\s*(TRUE|FALSE)\b/i) || rest.match(/\bpeqt\s+(true|false)\b/i) || rest.match(/\bpeers:\s*(true|false)\b/i);
    if (met) outcome = /^true$/i.test(met[1]);
    const gp = rest.match(/^gpup\s+(\d+)\s/);
    if (gp) gpu = gp[1];
    results.push({ action, gpu, outcome, text: rest });
  }
  return { results, errors, sdc };
}

// nccl-tests / rccl-tests output: rank lines, the out-of-place and in-place rows, the summary lines
export function parseAllReduce(text) {
  const ranks = [], rows = [], failures = [];
  let avgBusbw = null, outOfBounds = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const r = line.match(/^#\s*Rank\s+(\d+)\s+Group\s+\d+\s+Pid\s+\d+\s+on\s+(\S+)\s+device\s+(\d+)\s+\[([^\]]+)\]\s+(.+)$/);
    if (r) { ranks.push({ rank: +r[1], host: r[2], device: +r[3], bus: r[4], name: r[5].trim() }); continue; }
    const a = line.match(/^#\s*Avg bus bandwidth\s*:\s*([\d.]+)/i);
    if (a) { avgBusbw = +a[1]; continue; }
    const o = line.match(/^#\s*Out of bounds values\s*:\s*(\d+)/i);
    if (o) { outOfBounds = +o[1]; continue; }
    if (/NCCL failure|RCCL failure|NCCL error|Test failure|CUDA failure|HIP failure|segmentation fault/i.test(line)) { failures.push(line); continue; }
    if (line.startsWith('#') || !/^\d/.test(line)) continue;
    const t = line.split(/\s+/);
    // size count type redop [root] time algbw busbw #wrong time algbw busbw #wrong
    const k = t.length >= 13 ? 1 : t.length === 12 ? 0 : -1;
    if (k < 0 || !/^\d+$/.test(t[0])) continue;
    const num = x => (/^[\d.]+$/.test(x) ? +x : null);
    const wrong = x => (/^\d+$/.test(x) ? +x : null); // "N/A" when the results were not checked
    const i = 4 + k;
    rows.push({ bytes: +t[0], count: +t[1], type: t[2], redop: t[3], oop: { us: num(t[i]), algbw: num(t[i + 1]), busbw: num(t[i + 2]), wrong: wrong(t[i + 3]) },
      ip: { us: num(t[i + 4]), algbw: num(t[i + 5]), busbw: num(t[i + 6]), wrong: wrong(t[i + 7]) } });
  }
  return { ranks, rows, avgBusbw, outOfBounds, failures };
}

// ibstat → [{ ca, type, firmware, port, state, physical, rate, linkLayer }]
export function parseIbstat(text) {
  const ports = [];
  let ca = null, port = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const c = line.match(/^CA\s+'([^']+)'/);
    if (c) { ca = { ca: c[1], type: null, firmware: null }; port = null; continue; }
    if (!ca) continue;
    const p = line.match(/^Port\s+(\d+):\s*$/);
    if (p) { port = { ca: ca.ca, type: ca.type, firmware: ca.firmware, port: +p[1], state: null, physical: null, rate: null, linkLayer: null }; ports.push(port); continue; }
    const kv = line.match(/^([^:]+):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv, key = k.trim().toLowerCase();
    if (!port) { if (key === 'ca type') ca.type = v || null; else if (key === 'firmware version') ca.firmware = v || null; continue; }
    if (key === 'state') port.state = v; else if (key === 'physical state') port.physical = v;
    else if (key === 'rate') port.rate = Number.isFinite(+v) && v !== '' ? +v : null; else if (key === 'link layer') port.linkLayer = v;
  }
  return ports;
}

// `grep -H . /sys/class/infiniband/*/ports/*/counters/*` → { 'mlx5_0/1': { symbol_error: 0, … } }
export function parseCounters(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.trim().match(/\/sys\/class\/infiniband\/([^/]+)\/ports\/(\d+)\/counters\/([A-Za-z0-9_]+):\s*(\d+)\s*$/);
    if (!m) continue;
    const k = `${m[1]}/${m[2]}`;
    (out[k] ||= {})[m[3]] = Number(m[4]);
  }
  return out;
}
// the counters that count errors (the others count traffic, waits and packets)
export const ERROR_COUNTERS = ['symbol_error', 'link_error_recovery', 'link_downed', 'port_rcv_errors', 'port_rcv_remote_physical_errors', 'port_rcv_switch_relay_errors',
  'port_xmit_discards', 'port_xmit_constraint_errors', 'port_rcv_constraint_errors', 'local_link_integrity_errors', 'excessive_buffer_overrun_errors', 'VL15_dropped'];

// lspci -vvv → [{ bdf, cls, name, speedGTs, width, fatal }] for GPU-class devices
export function parseLspci(text) {
  const devs = [];
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const h = raw.match(/^([0-9a-fA-F]{2,4}:[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2})?\.\d)\s+([^:]+):\s+(.+)$/);
    if (h) { cur = /3D controller|Processing accelerators|Display controller|VGA compatible controller/i.test(h[2]) ? { bdf: h[1].toLowerCase(), cls: h[2].trim(), name: h[3].trim(), speedGTs: null, width: null, fatal: false } : null; if (cur) devs.push(cur); continue; }
    if (!cur) continue;
    const l = raw.match(/LnkSta:\s*Speed\s+([\d.]+)GT\/s[^,]*,\s*Width\s+x(\d+)/);
    if (l) { cur.speedGTs = +l[1]; cur.width = +l[2]; continue; }
    if (/DevSta:.*\bFatalErr\+/.test(raw)) cur.fatal = true;
  }
  return devs;
}

// lsmem: "Total online memory:  2T" → bytes (lsmem prints binary units)
export function parseLsmem(text) {
  const m = String(text).match(/Total online memory:\s*([\d.]+)\s*([KMGTP]?)i?B?/i);
  if (!m) return null;
  const p = { '': 0, K: 1, M: 2, G: 3, T: 4, P: 5 }[m[2].toUpperCase()];
  return Number(m[1]) * 1024 ** p;
}

// ---- checks --------------------------------------------------------------------------------------------------------------

const RANK = { fail: 0, missing: 1, unchecked: 2, warn: 3, pass: 4 };
const worst = ss => ss.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), 'pass');

function expectedGpus({ gpus, catalogId, chip, cfg }) {
  const c = (cfg.accept && cfg.accept.gpusPerNode) || {};
  if (gpus != null && gpus !== '') {
    const n = Number(gpus);
    if (!Number.isInteger(n) || n < 1) throw new UsageError(`--gpus takes a number of GPUs per node (got ${gpus})`);
    return { value: n, from: '--gpus' };
  }
  if (catalogId && c[catalogId] != null) return { value: +c[catalogId], from: `config accept.gpusPerNode.${catalogId}` };
  if (catalogId && VENDOR_ACCEPTANCE[catalogId] && VENDOR_ACCEPTANCE[catalogId].gpus) return { value: VENDOR_ACCEPTANCE[catalogId].gpus, from: VENDOR_ACCEPTANCE[catalogId].source };
  // the catalog's scale-up domain is one node for 8-GPU baseboards (HGX, OAM); a rack-scale domain (72) is not a node
  if (chip && chip.domain === 8) return { value: 8, from: `${SOURCES.catalog} (${chip.id}: 8 GPUs per scale-up domain, one baseboard per node)` };
  return { value: null, from: null };
}

function threshold(cfg, key, catalogId, sku) {
  const c = (cfg.accept && cfg.accept[key]) || {};
  for (const k of [catalogId, sku].filter(Boolean)) if (c[k] != null) return { value: c[k], source: `${SOURCES.config}.${key}.${k}` };
  const va = VENDOR_ACCEPTANCE[catalogId];
  const vk = { busbwGBs: 'busbwGBs', pcie: 'pcie', hostMemoryTiB: 'hostMemoryTiB', bootArgs: 'bootArgs' }[key];
  if (va && vk && va[vk] != null) return { value: va[vk], source: va.source };
  return null;
}

function checkGpuCount(ctx) {
  const seen = [];
  const smi = ctx.smiGpus;
  if (smi) seen.push({ source: 'nvidia-smi-q.txt', gpus: smi.length });
  if (ctx.dcgm.diag && ctx.dcgm.diag.ok) { const g = new Set(ctx.dcgm.diag.tests.flatMap(t => t.results.filter(r => !r.entityGroup || r.entityGroup === 'GPU').map(r => r.gpu)).filter(x => x != null)); if (g.size) seen.push({ source: 'dcgm-diag.json', gpus: g.size }); }
  if (ctx.rvs.gpup) { const g = new Set(ctx.rvs.gpup.results.map(r => r.gpu).filter(Boolean)); if (g.size) seen.push({ source: 'rvs-gpup.txt', gpus: g.size }); }
  if (ctx.allReduce && ctx.allReduce.ranks.length) seen.push({ source: 'all_reduce_perf.txt', gpus: ctx.allReduce.ranks.length });
  if (ctx.lspci && ctx.lspci.length) seen.push({ source: 'lspci-vvv.txt', gpus: ctx.lspci.length });
  const exp = ctx.expectGpus;
  const measured = { bySource: seen };
  const th = exp.value != null ? { value: exp.value, unit: 'GPUs', source: exp.from } : null;
  if (!seen.length) return { status: 'missing', reasons: ['no file lists the GPUs (nvidia-smi -q, dcgmi diag, RVS GPUP, all_reduce_perf, lspci)'], measured, threshold: th };
  const short = exp.value != null ? seen.filter(s => s.gpus < exp.value) : [];
  const counts = [...new Set(seen.map(s => s.gpus))];
  if (short.length) return { status: 'fail', reasons: short.map(s => `${s.source}: ${s.gpus} of ${exp.value} GPUs`), measured, threshold: th };
  if (counts.length > 1) return { status: 'fail', reasons: [`the files disagree: ${seen.map(s => `${s.source} ${s.gpus}`).join(', ')}`], measured, threshold: th };
  if (exp.value == null) return { status: 'unchecked', reasons: [`${counts[0]} GPUs seen; no expected count (give --gpus or accept.gpusPerNode)`], measured, threshold: null };
  if (counts[0] > exp.value) return { status: 'warn', reasons: [`${counts[0]} GPUs, more than the ${exp.value} expected`], measured, threshold: th };
  return { status: 'pass', reasons: [`${exp.value} GPUs in ${seen.map(s => s.source).join(', ')}`], measured, threshold: th };
}

function dcgmCheck(d, file, what) {
  if (!d) return { status: 'missing', reasons: [`no ${file}`] };
  if (!d.ok) return { status: 'fail', reasons: [`${file}: ${d.error}; dcgmi did not finish (re-run it)`] };
  if (!d.tests.length) return { status: 'fail', reasons: [`${file}: no test results; dcgmi did not run the tests`] };
  const reasons = [], per = [];
  let st = 'pass';
  for (const t of d.tests) {
    const bad = t.results.filter(r => ['fail', 'warn', 'unknown'].includes(dcgmClass(r.status)));
    const cls = dcgmClass(t.status);
    const tst = cls === 'fail' || bad.some(r => dcgmClass(r.status) === 'fail') ? 'fail' : cls === 'warn' || cls === 'unknown' || bad.length ? 'warn' : 'pass';
    per.push({ test: t.name, category: t.category, status: t.status, gpus: t.results.length });
    if (tst === 'pass') continue;
    st = worst([st, tst]);
    const where = bad.length ? bad.map(r => `GPU ${r.gpu ?? '?'} ${r.status}${r.messages.length ? ` (${r.messages.join('; ').slice(0, 160)})` : ''}`).join(', ') : t.status;
    reasons.push(`${t.name}: ${where}`);
  }
  if (st === 'pass') reasons.push(`${what}: ${d.tests.length} tests passed (${d.tests.map(t => t.name).join(', ')})`);
  return { status: st, reasons, measured: { tests: per } };
}

function rvsPart(p, file, label, { needAll = true } = {}) {
  if (!p) return { status: 'missing', reasons: [`no ${file}`] };
  const r = [];
  if (p.sdc.length) r.push(`${label}: ${p.sdc.length} consistency-check mismatch(es), potential SDC candidate: ${p.sdc[0].slice(0, 160)}`);
  if (p.errors.length) r.push(`${label}: ${p.errors.length} error line(s): ${p.errors[0].slice(0, 160)}`);
  const judged = p.results.filter(x => x.outcome != null), failed = judged.filter(x => x.outcome === false);
  for (const f of failed.slice(0, 8)) r.push(`${label}: ${f.action}${f.gpu ? ` GPU ${f.gpu}` : ''}: ${f.text.slice(0, 160)}`);
  if (r.length) return { status: 'fail', reasons: r, measured: { results: p.results.length, failed: failed.length } };
  if (needAll && !judged.length) return { status: 'missing', reasons: [`${label}: no result lines with a pass criterion (met:, pass:, peqt, peers:) in ${file}; the run did not finish or the format is new`] };
  return { status: 'pass', reasons: [`${label}: ${judged.length ? `${judged.length} result(s) met` : `${p.results.length} result line(s), no errors`}`], measured: { results: p.results.length, failed: 0 } };
}

function combine(parts) {
  const status = worst(parts.map(p => p.status));
  return { status, reasons: parts.flatMap(p => p.reasons), measured: Object.fromEntries(parts.filter(p => p.measured).map(p => [p.name, p.measured])) };
}

function checkDiag(ctx) {
  if (ctx.vendor === 'nvidia') return dcgmCheck(ctx.dcgm.diag, 'dcgm-diag.json', 'DCGM diagnostic');
  return combine([
    { name: 'peqt', ...rvsPart(ctx.rvs.peqt, 'rvs-peqt.txt', 'PEQT') },
    { name: 'pbqt', ...rvsPart(ctx.rvs.pbqt, 'rvs-pbqt.txt', 'PBQT') },
    { name: 'gpup', ...rvsPart(ctx.rvs.gpup, 'rvs-gpup.txt', 'GPUP', { needAll: false }) },
  ]);
}

function checkBurnIn(ctx) {
  if (ctx.vendor === 'nvidia') return dcgmCheck(ctx.dcgm.burnIn, 'dcgm-burn-in.json', 'DCGM burn-in');
  const parts = [
    { name: 'gst', ...rvsPart(ctx.rvs.gst, 'rvs-gst.txt', 'GST') },
    { name: 'iet', ...rvsPart(ctx.rvs.iet, 'rvs-iet.txt', 'IET') },
    { name: 'mem', ...rvsPart(ctx.rvs.mem, 'rvs-mem.txt', 'MEM') },
  ];
  // every GPU must reach its GST target
  const gst = ctx.rvs.gst;
  if (gst && ctx.expectGpus.value != null) {
    const met = new Set(gst.results.filter(x => x.outcome === true && x.gpu).map(x => x.gpu));
    if (met.size && met.size < ctx.expectGpus.value) parts.push({ name: 'gst-gpus', status: 'fail', reasons: [`GST: ${met.size} of ${ctx.expectGpus.value} GPUs met the target`] });
  }
  return combine(parts);
}

function checkCollective(ctx) {
  const a = ctx.allReduce;
  const lib = ctx.vendor === 'amd' ? 'rccl-tests' : 'nccl-tests';
  const ceiling = ctx.chip && ctx.chip.scaleUpGBs ? { value: ctx.chip.scaleUpGBs, unit: 'GB/s per direction', source: `${SOURCES.catalog} (${ctx.chip.id} scaleUpGBs)` } : null;
  const th = threshold(ctx.cfg, 'busbwGBs', ctx.catalogId, ctx.sku);
  const thr = th ? { value: th.value, unit: 'GB/s bus bandwidth (peak)', source: th.source } : null;
  if (!a) return { status: 'missing', reasons: ['no all_reduce_perf.txt'], threshold: thr, measured: { ceiling } };
  const reasons = [];
  if (a.failures.length) reasons.push(`${lib} reported a failure: ${a.failures[0].slice(0, 160)}`);
  if (!a.rows.length) return { status: a.failures.length ? 'fail' : 'missing', reasons: reasons.length ? reasons : ['no result rows in all_reduce_perf.txt: the run did not finish'], threshold: thr, measured: { ceiling } };
  const wrong = a.rows.reduce((s, r) => s + (r.oop.wrong || 0) + (r.ip.wrong || 0), 0);
  const unverified = a.rows.every(r => r.oop.wrong == null && r.ip.wrong == null);
  if (wrong) reasons.push(`${wrong} wrong result(s) in the #wrong columns: the all-reduce returned wrong data`);
  if (a.outOfBounds) reasons.push(`${a.outOfBounds} out-of-bounds value(s)`);
  const best = a.rows.reduce((b, r) => { for (const [where, x] of [['out-of-place', r.oop], ['in-place', r.ip]]) if (x.busbw != null && (!b || x.busbw > b.busbw)) b = { busbw: x.busbw, bytes: r.bytes, where }; return b; }, null);
  const last = a.rows[a.rows.length - 1];
  const measured = { peakBusbwGBs: best ? best.busbw : null, peakAtBytes: best ? best.bytes : null, peakIn: best ? best.where : null,
    busbwAtLargestGBs: last.oop.busbw, largestBytes: last.bytes, avgBusbwGBs: a.avgBusbw, ranks: a.ranks.length, gpu: a.ranks[0] ? a.ranks[0].name : null,
    wrong, checked: !unverified, ceiling, shareOfCeiling: best && ceiling ? fixed(best.busbw / ceiling.value, 3) : null };
  if (reasons.length) return { status: 'fail', reasons, measured, threshold: thr };
  const pct = measured.shareOfCeiling != null ? ` (${Math.round(measured.shareOfCeiling * 100)}% of the ${ceiling.value} GB/s ${ctx.chip.id} scale-up link)` : '';
  const gpusNote = ctx.expectGpus.value != null && a.ranks.length && a.ranks.length !== ctx.expectGpus.value ? [`ran on ${a.ranks.length} GPUs, not the ${ctx.expectGpus.value} of the node`] : [];
  if (unverified) gpusNote.push('#wrong is N/A: the run did not check its results (-c 0); correctness not verified');
  if (!thr) return { status: 'unchecked', reasons: [`peak bus bandwidth ${best.busbw} GB/s${pct}; no threshold: no public acceptance number for ${ctx.catalogId || ctx.sku || 'this SKU'}, set accept.busbwGBs.${ctx.catalogId || ctx.sku || 'SKU'}`, ...gpusNote], measured, threshold: null };
  if (best.busbw < thr.value) return { status: 'fail', reasons: [`peak bus bandwidth ${best.busbw} GB/s, below the ${thr.value} GB/s threshold${pct}`, ...gpusNote], measured, threshold: thr };
  return { status: gpusNote.length ? 'warn' : 'pass', reasons: [`peak bus bandwidth ${best.busbw} GB/s ≥ ${thr.value} GB/s${pct}; no wrong results`, ...gpusNote], measured, threshold: thr };
}

function checkNvlinkFabric(ctx) {
  if (ctx.vendor !== 'nvidia') return null;
  const f = ctx.files['nvidia-smi-q.txt'];
  if (!f) return { status: 'missing', reasons: ['no nvidia-smi-q.txt'] };
  let r;
  try { r = fabric({ files: [{ file: 'nvidia-smi-q.txt', text: f.text }], host: ctx.node, cfg: ctx.cfg }); } catch (e) { return { status: 'fail', reasons: [`nvidia-smi-q.txt: ${e.message}`] }; }
  const s = r.summary;
  const measured = { gpus: s.gpus, healthy: s.healthy, degraded: s.degraded, notRegistered: s.notRegistered, unknown: s.unknown, notApplicable: s.notApplicable };
  const bad = r.gpus.filter(g => ['degraded', 'not-registered'].includes(g.verdict));
  if (bad.length) return { status: 'fail', reasons: bad.map(g => `GPU ${g.index}: ${g.verdict} (${g.reasons.join('; ')})`), measured };
  if (s.unknown) return { status: 'warn', reasons: r.gpus.filter(g => g.verdict === 'unknown').map(g => `GPU ${g.index}: fabric health unknown (${g.reasons.join('; ')})`), measured };
  if (!s.applicable) return { status: 'pass', reasons: ['not applicable: no GPU reports an NVLink fabric (HGX baseboards: DCGM\'s pcie plugin checks NVLink at level 2 and up)'], measured };
  return { status: 'pass', reasons: [`${s.healthy} of ${s.applicable} GPUs registered and healthy on the NVLink fabric`], measured };
}

function checkPcie(ctx) {
  const devs = ctx.lspci;
  const th = threshold(ctx.cfg, 'pcie', ctx.catalogId, ctx.sku);
  const thr = th ? { value: th.value, unit: 'GT/s and lanes', source: th.source } : null;
  if (!devs) return { status: 'missing', reasons: ['no lspci-vvv.txt'], threshold: thr };
  if (!devs.length) return { status: 'fail', reasons: ['lspci-vvv.txt lists no GPU'], threshold: thr };
  const measured = { gpus: devs.map(d => ({ bdf: d.bdf, speedGTs: d.speedGTs, width: d.width, fatal: d.fatal })) };
  const reasons = [];
  for (const d of devs) {
    if (d.fatal) reasons.push(`${d.bdf}: DevSta FatalErr+`);
    if (d.speedGTs == null) reasons.push(`${d.bdf}: no LnkSta (run lspci as root)`);
    else if (thr && (d.speedGTs < thr.value.speedGTs || d.width < thr.value.width)) reasons.push(`${d.bdf}: ${d.speedGTs} GT/s x${d.width}, needs ${thr.value.speedGTs} GT/s x${thr.value.width}`);
  }
  if (reasons.length) return { status: 'fail', reasons, measured, threshold: thr };
  const links = [...new Set(devs.map(d => `${d.speedGTs} GT/s x${d.width}`))];
  if (!thr) return { status: links.length > 1 ? 'warn' : 'unchecked', reasons: [`${devs.length} GPUs at ${links.join(', ')}; no expected link for ${ctx.catalogId || ctx.sku || 'this SKU'} (set accept.pcie.${ctx.catalogId || 'SKU'} to { "speedGTs": …, "width": … })`], measured, threshold: null };
  return { status: 'pass', reasons: [`${devs.length} GPUs at ${links.join(', ')}, no fatal errors`], measured, threshold: thr };
}

function wanted(ib, name) {
  const dev = ib.devices;
  if (dev == null) return true;
  const ca = name.split('/')[0];
  return [].concat(dev).some(d => {
    const t = String(d);
    if (t.length > 2 && t.startsWith('/') && t.lastIndexOf('/') > 0) { const re = new RegExp(t.slice(1, t.lastIndexOf('/'))); return re.test(ca) || re.test(name); }
    return t === name || t === ca;
  });
}

function checkIbPorts(ctx) {
  const ib = (ctx.cfg.accept && ctx.cfg.accept.ib) || {};
  if (!ctx.ibstat) return { status: 'missing', reasons: ['no ibstat.txt'] };
  const ports = ctx.ibstat.filter(p => wanted(ib, `${p.ca}/${p.port}`));
  const rate = ib.rateGbps != null ? Number(ib.rateGbps) : null;
  const thr = rate != null ? { value: rate, unit: 'Gb/s per port', source: `${SOURCES.config}.ib.rateGbps` } : null;
  const measured = { ports: ports.map(p => ({ port: `${p.ca}/${p.port}`, state: p.state, physical: p.physical, rate: p.rate, linkLayer: p.linkLayer })) };
  if (!ports.length) return { status: 'fail', reasons: [ctx.ibstat.length ? 'no port matches accept.ib.devices' : 'ibstat lists no HCA port: no scale-out fabric, or the driver is not loaded'], measured, threshold: thr };
  const reasons = [];
  for (const p of ports) {
    if (!/^active$/i.test(p.state || '') || !/^linkup$/i.test(p.physical || '')) reasons.push(`${p.ca} port ${p.port}: State ${p.state || '?'}, Physical state ${p.physical || '?'} (needs Active, LinkUp)`);
    else if (rate != null && (p.rate == null || p.rate < rate)) reasons.push(`${p.ca} port ${p.port}: ${p.rate ?? '?'} Gb/s, needs ${rate}`);
  }
  if (reasons.length) return { status: 'fail', reasons, measured, threshold: thr };
  const byLayer = {};
  for (const p of ports) (byLayer[p.linkLayer || '?'] ||= new Set()).add(p.rate);
  const mixed = Object.entries(byLayer).filter(([, s]) => s.size > 1);
  const summary = Object.entries(byLayer).map(([l, s]) => `${ports.filter(p => (p.linkLayer || '?') === l).length} ${l} at ${[...s].join('/')} Gb/s`).join(', ');
  if (mixed.length) return { status: 'warn', reasons: [`${summary}: ports of one link layer at different rates`], measured, threshold: thr };
  if (rate == null) return { status: 'pass', reasons: [`${ports.length} ports Active/LinkUp (${summary}); rate not checked against a number (set accept.ib.rateGbps)`], measured, threshold: null };
  return { status: 'pass', reasons: [`${ports.length} ports Active/LinkUp at ≥ ${rate} Gb/s (${summary})`], measured, threshold: thr };
}

function checkIbErrors(ctx) {
  const ib = (ctx.cfg.accept && ctx.cfg.accept.ib) || {};
  const { before, after } = ctx.counters;
  if (!after && !before) return { status: 'missing', reasons: ['no ib-counters-after.txt (or -before)'] };
  const cur = after || before, delta = !!(after && before);
  const max = ib.maxErrors != null ? Number(ib.maxErrors) : null;
  const thr = max != null ? { value: max, unit: 'error counts per port during the runs', source: `${SOURCES.config}.ib.maxErrors` } : null;
  const per = [];
  for (const [port, c] of Object.entries(cur).sort()) {
    if (!wanted(ib, port)) continue;
    const errs = {}, reset = [];
    for (const k of ERROR_COUNTERS) {
      if (c[k] == null) continue;
      const b = delta && before[port] ? before[port][k] : null;
      // A counter only goes down when it was cleared between the snapshots (perfquery -R, a driver reload, a reboot):
      // what it holds now is what it counted since then, so count that, never a negative delta.
      if (b != null && c[k] < b) reset.push(k);
      const v = b != null && c[k] >= b ? c[k] - b : c[k];
      if (v) errs[k] = v;
    }
    per.push({ port, errors: errs, total: Object.values(errs).reduce((a, b) => a + b, 0), ...(reset.length ? { reset } : {}) });
  }
  const measured = { mode: delta ? 'delta (after - before)' : 'cumulative since the counters were last cleared', ports: per };
  if (!per.length) return { status: 'missing', reasons: ['no port error counters in the file'], measured, threshold: thr };
  const cleared = per.filter(p => p.reset);
  const resetNote = cleared.length ? [`counters went down between the snapshots, so they were cleared during the runs: ${cleared.map(p => `${p.port} ${p.reset.join(', ')}`).join('; ')}. Counted their after values; errors before the clear are not in them, so these counts are a lower bound`] : [];
  const bad = per.filter(p => p.total > 0);
  const what = p => `${p.port}: ${Object.entries(p.errors).map(([k, v]) => `${k} ${v}`).join(', ')}`;
  if (!bad.length) return { status: cleared.length ? 'warn' : 'pass', reasons: [`${per.length} ports, no error counts${delta ? ' during the runs' : ''}${cleared.length ? ' since the counters were cleared' : ''}`, ...resetNote], measured, threshold: thr };
  if (max == null) return { status: 'warn', reasons: [...bad.map(what), `no threshold: there is no public number for acceptable error counts; set accept.ib.maxErrors to make this gate${delta ? '' : '. These are cumulative: give ib-counters-before.txt to count only the runs'}`, ...resetNote], measured, threshold: null };
  const over = bad.filter(p => p.total > max);
  if (over.length) return { status: 'fail', reasons: [...over.map(p => `${what(p)} (more than ${max})`), ...resetNote], measured, threshold: thr };
  return { status: 'warn', reasons: [...bad.map(p => `${what(p)} (within ${max})`), ...resetNote], measured, threshold: thr };
}

function checkKernelLog(ctx) {
  const f = ctx.files['dmesg.txt'];
  if (!f) return { status: 'missing', reasons: ['no dmesg.txt'] };
  const lines = f.text.split(/\r?\n/);
  if (ctx.vendor === 'nvidia') {
    const faults = Object.assign({}, ((ctx.cfg.vendors || {}).nvidia || {}).faults || {}, ctx.cfg.faults || {});
    const xids = [];
    for (const l of lines) { const m = l.match(/NVRM: Xid \(PCI:([0-9a-fA-F:.]+)\):\s*(\d+)/); if (m) xids.push({ pci: m[1].toLowerCase(), xid: +m[2], severity: (faults[`xid${m[2]}`] || {}).severity || 'unknown', line: l.trim() }); }
    const measured = { xids: xids.map(({ line, ...x }) => x) };
    const hard = xids.filter(x => x.severity === 'hard'), other = xids.filter(x => x.severity === 'soft' || x.severity === 'unknown');
    const desc = x => `XID ${x.xid} on ${x.pci} (${x.severity})`;
    if (hard.length) return { status: 'fail', reasons: hard.map(desc), measured, threshold: { value: 'no hard XID', source: SOURCES.vendorProfile } };
    if (other.length) return { status: 'warn', reasons: other.map(desc), measured, threshold: { value: 'no hard XID', source: SOURCES.vendorProfile } };
    return { status: 'pass', reasons: [xids.length ? `only XIDs the vendor profile ignores: ${xids.map(x => x.xid).join(', ')}` : 'no XIDs'], measured, threshold: { value: 'no hard XID', source: SOURCES.vendorProfile } };
  }
  const errs = lines.filter(l => /amdgpu/.test(l) && /error/i.test(l)).map(l => l.trim());
  const thr = { value: 'no amdgpu error lines', source: SOURCES.amdAcceptance };
  if (errs.length) return { status: 'fail', reasons: [`${errs.length} amdgpu error line(s): ${errs[0].slice(0, 160)}`], measured: { errorLines: errs.length }, threshold: thr };
  return { status: 'pass', reasons: ['no amdgpu error lines'], measured: { errorLines: 0 }, threshold: thr };
}

function checkBootArgs(ctx) {
  const th = threshold(ctx.cfg, 'bootArgs', ctx.catalogId, ctx.sku);
  const f = ctx.files['cmdline.txt'];
  if (!f) return { status: 'missing', reasons: ['no cmdline.txt'], threshold: th ? { value: th.value, source: th.source } : null };
  if (!th) return { status: 'unchecked', reasons: [`no required boot arguments known for ${ctx.catalogId || ctx.sku || 'this SKU'}`], threshold: null };
  const args = f.text.trim().split(/\s+/);
  const missingArgs = th.value.filter(alt => !alt.split('|').some(a => args.includes(a)));
  const thr = { value: th.value, source: th.source };
  if (missingArgs.length) return { status: 'fail', reasons: [`missing ${missingArgs.join(', ')}`], measured: { args }, threshold: thr };
  return { status: 'pass', reasons: [`has ${th.value.join(', ')}`], measured: { args }, threshold: thr };
}

function checkHostMemory(ctx) {
  const th = threshold(ctx.cfg, 'hostMemoryTiB', ctx.catalogId, ctx.sku);
  const thr = th ? { value: th.value, unit: 'TiB', source: th.source } : null;
  const f = ctx.files['lsmem.txt'];
  if (!f) return { status: 'missing', reasons: ['no lsmem.txt'], threshold: thr };
  const b = parseLsmem(f.text);
  if (b == null) return { status: 'fail', reasons: ['lsmem.txt has no "Total online memory" line'], threshold: thr };
  const tib = fixed(b / 1024 ** 4, 3);
  if (!thr) return { status: 'unchecked', reasons: [`${tib} TiB online; no requirement known for ${ctx.catalogId || ctx.sku || 'this SKU'}`], measured: { tib }, threshold: null };
  return tib >= thr.value ? { status: 'pass', reasons: [`${tib} TiB online ≥ ${thr.value} TiB`], measured: { tib }, threshold: thr } : { status: 'fail', reasons: [`${tib} TiB online, needs ${thr.value} TiB`], measured: { tib }, threshold: thr };
}

const RUN = { 'gpu-count': checkGpuCount, diag: checkDiag, 'burn-in': checkBurnIn, collective: checkCollective, 'nvlink-fabric': checkNvlinkFabric, pcie: checkPcie,
  'ib-ports': checkIbPorts, 'ib-errors': checkIbErrors, 'kernel-log': checkKernelLog, 'boot-args': checkBootArgs, 'host-memory': checkHostMemory };
const EVIDENCE = { 'gpu-count': ['nvidia-smi-q.txt', 'dcgm-diag.json', 'rvs-gpup.txt', 'all_reduce_perf.txt', 'lspci-vvv.txt'], diag: ['dcgm-diag.json', 'rvs-peqt.txt', 'rvs-pbqt.txt', 'rvs-gpup.txt'],
  'burn-in': ['dcgm-burn-in.json', 'rvs-gst.txt', 'rvs-iet.txt', 'rvs-mem.txt'], collective: ['all_reduce_perf.txt'], 'nvlink-fabric': ['nvidia-smi-q.txt'], pcie: ['lspci-vvv.txt'],
  'ib-ports': ['ibstat.txt'], 'ib-errors': ['ib-counters-before.txt', 'ib-counters-after.txt'], 'kernel-log': ['dmesg.txt'], 'boot-args': ['cmdline.txt'], 'host-memory': ['lsmem.txt'] };
const AMD_ONLY = ['boot-args', 'host-memory'];

// ---- one node ------------------------------------------------------------------------------------------------------------

// files: [{ name, text }] (name: the file's name in the node's directory)
export function check({ files = [], node = null, sku = null, vendor = null, gpus = null, cfg = DEFAULTS, skipped = [] } = {}) {
  const byName = Object.fromEntries(files.map(f => [path.basename(f.name), f]));
  const has = n => !!byName[n];
  const allReduce = has('all_reduce_perf.txt') ? parseAllReduce(byName['all_reduce_perf.txt'].text) : null;
  const smiNames = has('nvidia-smi-q.txt') ? [...byName['nvidia-smi-q.txt'].text.matchAll(/^\s{0,4}Product Name\s*:\s*(.+)$/gm)].map(m => m[1].trim()) : [];
  // vendor and SKU: given, else from what the files say
  let v = vendor ? String(vendor).toLowerCase() : null;
  const seenSku = sku || smiNames[0] || (allReduce && allReduce.ranks[0] ? allReduce.ranks[0].name : null);
  if (!v) {
    const chip = seenSku ? REG.match(seenSku) : null;
    v = chip ? chip.vendorKey : Object.keys(byName).some(n => n.startsWith('dcgm-') || n === 'nvidia-smi-q.txt') ? 'nvidia' : Object.keys(byName).some(n => n.startsWith('rvs-')) ? 'amd' : null;
  }
  if (!v) throw new UsageError(`${node || 'the node'}: cannot tell the vendor from the files; give --vendor nvidia|amd or --sku`);
  const { chip, catalogId } = resolveNode({ sku: seenSku, vendor: v });
  const dcgm = { diag: has('dcgm-diag.json') ? parseDcgmDiag(byName['dcgm-diag.json'].text) : null, burnIn: has('dcgm-burn-in.json') ? parseDcgmDiag(byName['dcgm-burn-in.json'].text) : null };
  const rvs = Object.fromEntries(['gpup', 'peqt', 'pbqt', 'gst', 'iet', 'mem'].map(m => [m, has(`rvs-${m}.txt`) ? parseRvs(byName[`rvs-${m}.txt`].text) : null]));
  const smiGpus = has('nvidia-smi-q.txt') ? [...byName['nvidia-smi-q.txt'].text.matchAll(/^GPU\s+[0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.\d\s*$/gm)] : null;
  const ctx = { vendor: v, sku: seenSku, chip, catalogId, node, cfg, files: byName, allReduce, dcgm, rvs, smiGpus,
    ibstat: has('ibstat.txt') ? parseIbstat(byName['ibstat.txt'].text) : null,
    counters: { before: has('ib-counters-before.txt') ? parseCounters(byName['ib-counters-before.txt'].text) : null, after: has('ib-counters-after.txt') ? parseCounters(byName['ib-counters-after.txt'].text) : null },
    lspci: has('lspci-vvv.txt') ? parseLspci(byName['lspci-vvv.txt'].text) : null,
    expectGpus: expectedGpus({ gpus, catalogId, chip, cfg }) };
  const req = (cfg.accept && Array.isArray(cfg.accept.require) && cfg.accept.require) || REQUIRE[v];
  const unknownReq = req.filter(r => !RUN[r]);
  if (unknownReq.length) throw new UsageError(`accept.require: unknown check(s) ${unknownReq.join(', ')}; known: ${Object.keys(RUN).join(', ')}`);
  const checks = [];
  for (const id of Object.keys(RUN)) {
    if (v === 'nvidia' && AMD_ONLY.includes(id) && !req.includes(id) && !has(EVIDENCE[id][0])) continue;
    const r = RUN[id](ctx);
    if (!r) continue;
    checks.push({ id, title: CHECKS[id], required: req.includes(id), status: r.status, reasons: r.reasons, measured: r.measured || null, threshold: r.threshold || null,
      evidence: EVIDENCE[id].filter(has) });
  }
  const counts = Object.fromEntries(Object.keys(RANK).map(s => [s, checks.filter(c => c.status === s).length]));
  const verdict = checks.some(c => c.status === 'fail') ? 'fail' : checks.some(c => c.required && ['missing', 'unchecked'].includes(c.status)) ? 'incomplete' : checks.some(c => c.status === 'warn') ? 'warn' : 'pass';
  const inputs = files.map(f => ({ file: path.basename(f.name), kind: FILES[path.basename(f.name)] || null, bytes: Buffer.byteLength(f.text), sha256: crypto.createHash('sha256').update(f.text).digest('hex') }))
    .sort((a, b) => a.file.localeCompare(b.file));
  return { node, vendor: v, sku: seenSku, catalogId, verdict, gpusExpected: ctx.expectGpus.value, gpusExpectedFrom: ctx.expectGpus.from, counts, checks,
    failed: checks.filter(c => c.status === 'fail').map(c => c.id), incomplete: checks.filter(c => c.required && ['missing', 'unchecked'].includes(c.status)).map(c => c.id),
    inputs, unrecognized: inputs.filter(i => !i.kind).map(i => i.file), skipped };
}

// ---- directories ---------------------------------------------------------------------------------------------------------

const KNOWN = new Set(Object.keys(FILES));
function readNodeDir(dir) {
  const files = [], skipped = [];
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    if (n.startsWith('.') || !fs.statSync(p).isFile()) continue;
    if (KNOWN.has(n)) files.push({ name: n, text: fs.readFileSync(p, 'utf8') });
    else skipped.push(n);
  }
  return { files, skipped };
}

// DIR: one node's outputs, or one subdirectory per node
export function readAcceptDir(dir) {
  let st;
  try { st = fs.statSync(dir); } catch (e) { throw new UsageError(`cannot read ${dir}: ${e.code || e.message}`); }
  if (!st.isDirectory()) throw new UsageError(`${dir} is not a directory: give the directory the plan's script wrote (or one with a subdirectory per node)`);
  const top = readNodeDir(dir);
  if (top.files.length) return [{ node: path.basename(path.resolve(dir)), ...top }];
  const nodes = fs.readdirSync(dir).sort().filter(n => !n.startsWith('.') && fs.statSync(path.join(dir, n)).isDirectory())
    .map(n => ({ node: n, ...readNodeDir(path.join(dir, n)) })).filter(x => x.files.length);
  if (!nodes.length) throw new UsageError(`${dir}: no acceptance outputs (${[...KNOWN].slice(0, 4).join(', ')}, …) in it or in a subdirectory`);
  return nodes;
}

export function checkDir(dir, { node = null, sku = null, vendor = null, gpus = null, cfg = DEFAULTS } = {}) {
  const dirs = readAcceptDir(dir);
  if (node && dirs.length > 1) throw new UsageError(`--node names one node, but ${dir} has ${dirs.length} node directories`);
  const nodes = dirs.map(d => check({ files: d.files, skipped: d.skipped, node: node || d.node, sku, vendor, gpus, cfg }));
  const by = v => nodes.filter(n => n.verdict === v).length;
  const summary = { nodes: nodes.length, pass: by('pass'), warn: by('warn'), fail: by('fail'), incomplete: by('incomplete') };
  summary.ok = summary.nodes === summary.pass + summary.warn;
  return { kind: 'gpu-health.accept.result', schemaVersion: SCHEMA_VERSION, summary, nodes };
}

// ---- text ----------------------------------------------------------------------------------------------------------------

function thresholdText(t) {
  const v = t.value;
  if (Array.isArray(v)) return v.join(', ');
  if (v && typeof v === 'object') return v.speedGTs != null ? `${v.speedGTs} GT/s x${v.width}` : JSON.stringify(v);
  return `${v}${t.unit ? ` ${t.unit}` : ''}`;
}
const MARK = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', missing: 'MISSING', unchecked: 'UNCHECKED' };
export function checkText(r) {
  const L = [];
  for (const n of r.nodes) {
    L.push(`${n.node}: ${n.verdict.toUpperCase()}  (${n.vendor}${n.sku ? `, ${n.sku}` : ''}${n.catalogId && n.catalogId !== n.sku ? ` = ${n.catalogId}` : ''}; ${n.gpusExpected != null ? `${n.gpusExpected} GPUs expected` : 'GPU count not known'})`);
    for (const c of n.checks) {
      L.push(`  ${MARK[c.status].padEnd(9)} ${c.id.padEnd(13)} ${c.required ? '' : '(not required) '}${c.reasons[0] || ''}`);
      for (const x of c.reasons.slice(1, 6)) L.push(`  ${''.padEnd(23)}${x}`);
      if (c.reasons.length > 6) L.push(`  ${''.padEnd(23)}… ${c.reasons.length - 6} more (--json)`);
      if (c.threshold) L.push(`  ${''.padEnd(23)}threshold: ${thresholdText(c.threshold)} (${c.threshold.source})`);
    }
    if (n.skipped.length) L.push(`  skipped files: ${n.skipped.join(', ')}`);
    L.push('');
  }
  const s = r.summary;
  L.push(`${s.nodes} node${s.nodes === 1 ? '' : 's'}: ${s.pass} pass, ${s.warn} pass with warnings, ${s.fail} fail, ${s.incomplete} incomplete${s.ok ? '' : '; --fail exits 3'}`);
  L.push('incomplete = a required check has no output or no threshold; it is not a pass. Nothing was run on any node.');
  return L.join('\n') + '\n';
}
