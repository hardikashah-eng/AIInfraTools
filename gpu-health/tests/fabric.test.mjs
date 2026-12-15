// gpu-health fabric: NVLink fabric health of rack-scale domains, from nvidia-smi -q and dcgm-exporter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fabric, fabricText, decodeHealthMask, parseNvidiaSmiQ, parseExporter, splitHeaders, hostFromName, readInputs, kindOf, UsageError } from '../src/fabric.mjs';
import { loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = f => path.join(ROOT, 'examples', 'fabric', f);
const ex = f => ({ file: EX(f), text: fs.readFileSync(EX(f), 'utf8') });
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-fab-cov-')) });
const cli = (args, cwd) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'fabric', ...args], { encoding: 'utf8', env: ENV, cwd });
const all = () => { const { files, skipped } = readInputs([EX('')]); return { files, skipped }; };
const gpu = (r, host, i) => r.gpus.find(g => g.host === host && g.index === i);
const rules = r => r.findings.map(f => `${f.severity}:${f.rule}`);

// a hand-written nvidia-smi -q GPU block
const block = (pci, uuid, fab) => [`GPU ${pci}`, `    Product Name                          : NVIDIA GB200`, `    GPU UUID                              : ${uuid}`, ...(fab ? ['    Fabric', ...fab.map(l => '        ' + l)] : []), '    Processes                             : None'].join('\n');
const smi = (...blocks) => '==============NVSMI LOG==============\n\nDriver Version : 580.95.05\n\n' + blocks.join('\n\n') + '\n';
const fab = (state, status, clique, cluster, health) => [`State : ${state}`, `Status : ${status}`, `CliqueId : ${clique}`, `ClusterUUID : ${cluster}`, ...(health ? ['Health', ...health.map(l => '    ' + l)] : [])];
const OKH = ['Bandwidth : Full', 'Route Recovery in progress : False', 'Route Unhealthy : False', 'Access Timeout Recovery : False'];
const CL = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const prom = (...lines) => lines.join('\n') + '\n';
const lab = (host, i, extra = '') => `gpu="${i}",UUID="GPU-${host}-${i}",modelName="NVIDIA GB200",Hostname="${host}"${extra}`;

test('decodeHealthMask: NVML healthMask, 2-bit fields at shifts 0, 2, 4, 6 (0 not supported, 1 TRUE, 2 FALSE)', () => {
  const healthy = decodeHealthMask(170); // 0b10101010
  assert.deepEqual([healthy.degradedBandwidth, healthy.routeRecoveryInProgress, healthy.routeUnhealthy, healthy.accessTimeoutRecovery], [false, false, false, false]);
  assert.deepEqual(healthy.problems, []);
  assert.equal(healthy.unknownBits, null);
  const bw = decodeHealthMask(169); // 0b10101001
  assert.equal(bw.degradedBandwidth, true);
  assert.equal(bw.routeUnhealthy, false);
  const none = decodeHealthMask(0);
  assert.deepEqual([none.degradedBandwidth, none.routeRecoveryInProgress, none.routeUnhealthy, none.accessTimeoutRecovery], [null, null, null, null]);
  assert.deepEqual(none.problems, []);
  // each field alone
  assert.equal(decodeHealthMask(0b10100110).routeRecoveryInProgress, true);
  assert.equal(decodeHealthMask(0b10011010).routeUnhealthy, true);
  assert.equal(decodeHealthMask(0b01101010).accessTimeoutRecovery, true);
  assert.deepEqual(['degradedBandwidth', 'routeRecoveryInProgress', 'routeUnhealthy', 'accessTimeoutRecovery'].map(k => decodeHealthMask(85)[k]), [true, true, true, true]);
  // bits above 7 are reported, not guessed; the low byte still decodes
  const high = decodeHealthMask(426);
  assert.equal(high.unknownBits, 256);
  assert.match(high.problems.join(), /unknown bits set \(426/);
  assert.equal(high.degradedBandwidth, false);
  assert.equal(decodeHealthMask(2 ** 40 + 170).unknownBits, 2 ** 40);
  // 3 is not a defined value
  assert.equal(decodeHealthMask(0b10101011).degradedBandwidth, null);
  assert.match(decodeHealthMask(0b10101011).problems.join(), /degraded bandwidth: undefined value 3/);
  // strings from Prometheus text; junk
  assert.equal(decodeHealthMask('169').degradedBandwidth, true);
  for (const bad of [-1, 1.5, 'abc', '', null, NaN, '1e400']) assert.match(decodeHealthMask(bad).problems.join(), /not a mask/, String(bad));
});

test('nvidia-smi -q: Fabric and Health sections, unknown fields kept, no Fabric section, tabs', () => {
  const gs = parseNvidiaSmiQ(ex('gb-a04.txt').text, 'gb-a04');
  assert.equal(gs.length, 4);
  assert.equal(gs[2].index, 2);
  assert.equal(gs[2].pci, '00000018:01:00.0');
  assert.equal(gs[2].sku, 'NVIDIA GB200');
  assert.match(gs[2].uuid, /^GPU-[0-9a-f-]{36}$/);
  assert.deepEqual({ ...gs[2].fabric, extra: undefined }, { state: 'Completed', status: 'Success', cliqueId: '32766', clusterUuid: '1f2e3d4c-5b6a-4798-8a1b-2c3d4e5f6a70', extra: undefined,
    health: { degradedBandwidth: true, routeRecoveryInProgress: false, routeUnhealthy: false, accessTimeoutRecovery: false } });
  // an extra field in Health and in Fabric, a value it does not know, a nested sub-section
  const t = smi(block('00000008:01:00.0', 'GPU-x', [...fab('Completed', 'Success', '7', CL, [...OKH.slice(0, 3), 'Access Timeout Recovery : Maybe', 'Incorrect Configuration : None']), 'Summary : Healthy', 'Partition', '    Id : 3']));
  const [g] = parseNvidiaSmiQ(t, 'h');
  assert.equal(g.fabric.health.accessTimeoutRecovery, undefined);
  assert.deepEqual(g.fabric.extra, { 'Health/Access Timeout Recovery': 'Maybe', 'Health/Incorrect Configuration': 'None', Summary: 'Healthy', 'Partition/Id': '3' });
  // no Fabric section
  assert.equal(parseNvidiaSmiQ(smi(block('00000001:00:00.0', 'GPU-y', null)), 'h')[0].fabric, null);
  // tab indentation
  const tabbed = smi(block('00000008:01:00.0', 'GPU-t', fab('Completed', 'Success', '7', CL, OKH))).replace(/ {4}/g, '\t');
  assert.equal(parseNvidiaSmiQ(tabbed, 'h')[0].fabric.health.routeUnhealthy, false);
  // N/A health values are null
  const [p] = parseNvidiaSmiQ(ex('gb-a03.txt').text, 'gb-a03').slice(1);
  assert.deepEqual(p.fabric.health, { degradedBandwidth: null, routeRecoveryInProgress: null, routeUnhealthy: null, accessTimeoutRecovery: null });
});

test('host names: ==> host <== headers, file names, kinds', () => {
  assert.equal(hostFromName('/var/tmp/gb-b01.nvidia-smi-q.txt'), 'gb-b01');
  assert.equal(hostFromName('gb-c01_nvidia_smi.log'), 'gb-c01');
  assert.equal(hostFromName('dcgm-exporter-gb-c01.prom'), 'dcgm-exporter-gb-c01');
  assert.equal(hostFromName('node7-dcgm-exporter.prom'), 'node7');
  const parts = splitHeaders(ex('rack-b.txt').text);
  assert.deepEqual(parts.map(p => p.host), ['gb-b01', 'gb-b02']);
  assert.deepEqual(splitHeaders('GPU 0000:01:00.0\n==> a <==\nGPU 0000:02:00.0\n').map(p => p.host), [null, 'a']);
  assert.equal(kindOf(ex('gb-a03.txt').text), 'nvidia-smi');
  assert.equal(kindOf(ex('dcgm-exporter-gb-c01.prom').text), 'dcgm-exporter');
  assert.equal(kindOf('# just a readme'), null);
});

test('dcgm-exporter: mask, clique, cluster UUID label, raw summary and manager status, other fabric fields', () => {
  const gs = parseExporter(ex('dcgm-exporter-gb-c01.prom').text, 'fallback');
  assert.equal(gs.length, 4);
  assert.deepEqual(gs.map(g => g.mask), ['170', '169', '0', '426']);
  assert.ok(gs.every(g => g.host === 'gb-c01' && g.cliqueId === '32766' && g.clusterUuid === '1f2e3d4c-5b6a-4798-8a1b-2c3d4e5f6a70'));
  assert.equal(gs[1].summary, '2');
  assert.equal(gs[0].pci, '00000008:01:00.0');
  const t = prom(
    `DCGM_FI_DEV_FABRIC_HEALTH_MASK{gpu="0",UUID="GPU-q"} 170`,
    `DCGM_FI_DEV_FABRIC_CLIQUE_ID{gpu="0",UUID="GPU-q"} 3.2766e+04`,
    `DCGM_FI_DEV_FABRIC_MANAGER_STATUS{gpu="0",UUID="GPU-q"} 3`,
    `DCGM_FI_DEV_FABRIC_CLUSTER_UUID{gpu="0",UUID="GPU-q",value="${CL}"} 1`,
    `DCGM_FI_DEV_FABRIC_MANAGER_ERROR_CODE{gpu="0",UUID="GPU-q"} 0`,
    `DCGM_FI_DEV_GPU_TEMP{gpu="1",UUID="GPU-r"} 40`,
    `DCGM_FI_DEV_FABRIC_HEALTH_MASK 170`,
    `go_goroutines 12`);
  const [q, ...rest] = parseExporter(t, 'node9');
  assert.equal(rest.length, 0, 'a GPU without fabric fields, and series without a GPU, are left out');
  assert.equal(q.host, 'node9');
  assert.equal(q.managerStatus, '3');
  assert.equal(q.cliqueId, '32766', 'a float spelling of the clique ID');
  assert.equal(q.clusterUuid, CL);
  assert.deepEqual(q.extra, { DCGM_FI_DEV_FABRIC_MANAGER_ERROR_CODE: '0' });
  assert.deepEqual(q.fields, ['DCGM_FI_DEV_FABRIC_CLIQUE_ID', 'DCGM_FI_DEV_FABRIC_CLUSTER_UUID', 'DCGM_FI_DEV_FABRIC_HEALTH_MASK', 'DCGM_FI_DEV_FABRIC_MANAGER_ERROR_CODE', 'DCGM_FI_DEV_FABRIC_MANAGER_STATUS']);
});

test('a healthy two-host domain: every GPU healthy, one domain, nothing to fix', () => {
  const { files } = readInputs([EX('healthy')]);
  const r = fabric({ files, expect: 8 });
  assert.equal(r.summary.gpus, 8);
  assert.equal(r.summary.healthy, 8);
  assert.equal(r.summary.usableShare, 1);
  assert.equal(r.summary.ok, true);
  assert.equal(r.domains.length, 1);
  assert.deepEqual({ ...r.domains[0], notHealthy: undefined }, { id: '1f2e3d4c-5b6a-4798-8a1b-2c3d4e5f6a70/32766', clusterUuid: '1f2e3d4c-5b6a-4798-8a1b-2c3d4e5f6a70', cliqueId: '32766', gpus: 8, healthy: 8, hosts: ['gb-a01', 'gb-a02'], notHealthy: undefined, split: false, expect: 8, short: false, missing: 0 });
  assert.deepEqual(rules(r), ['info:unrecognized-field'], 'Incorrect Configuration is reported, not judged');
  assert.ok(r.gpus.every(g => g.sources[0] === 'nvidia-smi' && g.domainFrom === 'reported'));
});

test('the example rack: not registered, degraded bandwidth, unhealthy route, split clique, not applicable, mask verdicts', () => {
  const { files, skipped } = all();
  assert.deepEqual(skipped, []);
  const r = fabric({ files });
  const s = r.summary;
  assert.deepEqual([s.hosts, s.gpus, s.applicable, s.healthy, s.degraded, s.notRegistered, s.unknown, s.notApplicable], [9, 34, 32, 26, 3, 1, 2, 2]);
  assert.equal(s.usableShare, +(26 / 32).toFixed(4));
  assert.equal(s.ok, false);
  // In Progress: not registered; its zero ClusterUUID is ignored and it joins its host's domain
  const ip = gpu(r, 'gb-a03', 1);
  assert.equal(ip.verdict, 'not-registered');
  assert.equal(ip.domain, '1f2e3d4c-5b6a-4798-8a1b-2c3d4e5f6a70/32766');
  assert.equal(ip.domainFrom, 'host');
  assert.equal(gpu(r, 'gb-a04', 2).verdict, 'degraded');
  assert.equal(gpu(r, 'gb-a04', 2).severity, 'error');
  assert.equal(gpu(r, 'gb-a05', 3).health.routeUnhealthy, true);
  // not an NVLink GPU: not applicable, in no domain, not a failure
  const h = gpu(r, 'h100-pcie-01', 0);
  assert.equal(h.verdict, 'not-applicable');
  assert.equal(h.domain, null);
  assert.equal(r.findings.filter(f => f.host === 'h100-pcie-01').length, 0);
  // masks: 170 healthy, 169 degraded, 0 with a clique unknown, high bits unknown
  assert.deepEqual([0, 1, 2, 3].map(i => gpu(r, 'gb-c01', i).verdict), ['healthy', 'degraded', 'unknown', 'unknown']);
  assert.equal(gpu(r, 'gb-c01', 3).healthMask.unknownBits, 256);
  assert.equal(gpu(r, 'gb-c01', 0).healthSummaryRaw, '1', 'the summary is passed through raw');
  // domains: rack A with 24 GPUs (6 not healthy), rack B split into cliques 4001 and 4002
  const a = r.domains.find(d => d.cliqueId === '32766');
  assert.deepEqual([a.gpus, a.healthy, a.hosts.length], [24, 18, 6]);
  assert.deepEqual(a.notHealthy.map(n => `${n.host}/${n.gpu}:${n.verdict}`), ['gb-a03/1:not-registered', 'gb-a04/2:degraded', 'gb-a05/3:degraded', 'gb-c01/1:degraded', 'gb-c01/2:unknown', 'gb-c01/3:unknown']);
  const b = r.domains.filter(d => d.clusterUuid.startsWith('7c0ffee0'));
  assert.deepEqual(b.map(d => [d.cliqueId, d.gpus, d.split]), [['4001', 6, true], ['4002', 2, true]]);
  assert.equal(s.splitClusters, 1);
  assert.equal(s.splitHosts, 1);
  assert.deepEqual(rules(r), ['error:not-registered', 'error:bandwidth-degraded', 'error:route-unhealthy', 'error:bandwidth-degraded', 'error:host-split',
    'warning:unknown', 'warning:unknown-mask-bits', 'warning:cluster-split', 'info:unrecognized-field']);
  const split = r.findings.find(f => f.rule === 'host-split');
  assert.equal(split.host, 'gb-b02');
  assert.match(split.message, /4001: GPU 0, 1; .*4002: GPU 2, 3/);
  assert.match(r.findings.find(f => f.rule === 'cluster-split').message, /clique 4001: 6 GPUs on gb-b01, gb-b02; clique 4002: 2 GPUs on gb-b02/);
});

test('suggested actions come from the config\'s link ladder and policy, as text', () => {
  const { files } = all();
  const r = fabric({ files });
  const bw = r.findings.find(f => f.rule === 'bandwidth-degraded');
  assert.deepEqual(bw.actions, [{ kind: 'avoid-large-jobs', mode: 'approve' }, { kind: 'fabric-restart', mode: 'approve' }, { kind: 'node-reboot', mode: 'approve' }, { kind: 'rma', mode: 'approve' }]);
  assert.deepEqual(r.findings.find(f => f.rule === 'not-registered').actions.map(a => a.kind), ['fabric-restart', 'node-reboot', 'rma']);
  assert.match(r.findings.find(f => f.rule === 'not-registered').fix, /re-check in a few minutes/);
  const cfg = loadConfig({ ladder: { link: ['node-reboot', 'rma'] }, policy: { actions: { 'node-reboot': 'never' } } });
  const r2 = fabric({ files, cfg });
  assert.deepEqual(r2.findings.find(f => f.rule === 'route-unhealthy').actions, [{ kind: 'avoid-large-jobs', mode: 'approve' }, { kind: 'node-reboot', mode: 'never' }, { kind: 'rma', mode: 'approve' }]);
  assert.match(fabricText(r), /suggested actions \(text only, nothing is run\): avoid-large-jobs \[approve\] → fabric-restart \[approve\]/);
});

test('--expect: short domains are errors, over-full ones warnings', () => {
  const { files } = all();
  const r = fabric({ files, expect: 72 });
  assert.equal(r.summary.shortDomains, 3);
  const a = r.domains.find(d => d.cliqueId === '32766');
  assert.deepEqual([a.short, a.missing], [true, 48]);
  assert.match(r.findings.find(f => f.rule === 'domain-short' && f.domain === a.id).message, /24 of the 72 GPUs expected \(18 healthy\) on 6 hosts: 48 missing/);
  const { files: h } = readInputs([EX('healthy')]);
  const over = fabric({ files: h, expect: '4' });
  assert.deepEqual(rules(over).filter(x => x !== 'info:unrecognized-field'), ['warning:domain-over']);
  assert.equal(over.summary.ok, true, 'over-full is a warning');
  assert.equal(fabric({ files: h, expect: 9 }).summary.ok, false);
  for (const bad of [0, -1, 'x', 1.5]) assert.throws(() => fabric({ files: h, expect: bad }), UsageError);
});

test('verdicts: Not Started, a failed registration, an unknown state, recovery in progress, no health block, no Fabric section', () => {
  const run = (...blocks) => fabric({ files: [{ file: 'h1.txt', text: smi(...blocks) }] });
  const one = (f, health) => run(block('00000008:01:00.0', 'GPU-1', fab(...f, health)));
  let r = one(['Not Started', 'N/A', 'N/A', 'N/A']);
  assert.equal(r.gpus[0].verdict, 'not-registered');
  assert.match(r.findings[0].fix, /fabric manager/);
  assert.equal(r.summary.unassigned, 1, 'no other GPU on the host gives it a domain');
  r = one(['Completed', 'NVML_ERROR_TIMEOUT', '0', CL]);
  assert.equal(r.gpus[0].verdict, 'not-registered');
  assert.match(r.gpus[0].reasons[0], /status NVML_ERROR_TIMEOUT/);
  r = one(['Paused', 'Success', '7', CL]);
  assert.equal(r.gpus[0].verdict, 'unknown');
  assert.equal(r.summary.ok, true, 'unknown is a warning, not a failure');
  r = one(['Completed', 'Success', '7', CL], ['Bandwidth : Full', 'Route Recovery in progress : True', 'Route Unhealthy : False', 'Access Timeout Recovery : False']);
  assert.deepEqual([r.gpus[0].verdict, r.gpus[0].severity, rules(r)[0]], ['degraded', 'warning', 'warning:route-recovery']);
  assert.equal(r.summary.ok, false, 'degraded fails even as a warning');
  r = one(['Completed', 'Success', '7', CL], ['Bandwidth : Full', 'Route Recovery in progress : False', 'Route Unhealthy : False', 'Access Timeout Recovery : True']);
  assert.equal(rules(r)[0], 'warning:access-timeout-recovery');
  r = one(['Completed', 'Success', '7', CL]);
  assert.equal(r.gpus[0].verdict, 'healthy');
  assert.match(r.gpus[0].reasons[0], /no health fields/);
  r = run(block('00000008:01:00.0', 'GPU-1', null));
  assert.equal(r.gpus[0].verdict, 'not-applicable');
  assert.equal(r.summary.usableShare, null);
  assert.match(fabricText(r), /0 of 0 NVLink-fabric GPUs \(n\/a\)/);
});

test('nvidia-smi and dcgm-exporter for the same GPU are joined on UUID; the worse reading wins and the conflict is reported', () => {
  const t = smi(block('00000008:01:00.0', 'GPU-h1-0', fab('Completed', 'Success', '7', CL, OKH)), block('00000009:01:00.0', 'GPU-h1-1', fab('Completed', 'Success', '7', CL, OKH)));
  const p = prom(`DCGM_FI_DEV_FABRIC_HEALTH_MASK{${lab('h1', 0)}} 169`, `DCGM_FI_DEV_FABRIC_HEALTH_MASK{${lab('h1', 1)}} 170`, `DCGM_FI_DEV_FABRIC_CLIQUE_ID{${lab('h1', 1)}} 8`);
  const r = fabric({ files: [{ file: 'h1.txt', text: t }, { file: 'scrape.prom', text: p }] });
  assert.equal(r.gpus.length, 2);
  assert.deepEqual(r.gpus[0].sources, ['nvidia-smi', 'dcgm-exporter']);
  assert.equal(r.gpus[0].verdict, 'degraded');
  assert.equal(r.gpus[0].state, 'Completed');
  assert.match(r.gpus[0].notes[0], /degraded bandwidth: nvidia-smi says false, the health mask says true/);
  assert.match(r.gpus[1].notes[0], /clique: nvidia-smi 7, dcgm-exporter 8/);
  assert.deepEqual(rules(r).sort(), ['error:bandwidth-degraded', 'warning:source-conflict', 'warning:source-conflict'].sort());
  // without UUIDs, host + index joins them
  const p2 = prom('DCGM_FI_DEV_FABRIC_HEALTH_MASK{gpu="1",Hostname="h1"} 85');
  const t2 = smi(block('00000008:01:00.0', 'N/A', fab('Completed', 'Success', '7', CL, OKH)), block('00000009:01:00.0', 'N/A', fab('Completed', 'Success', '7', CL, OKH))).replace(/ {4}GPU UUID.*\n/g, '');
  const r2 = fabric({ files: [{ file: 'h1.txt', text: t2 }, { file: 's.prom', text: p2 }] });
  assert.equal(r2.gpus.length, 2);
  assert.equal(r2.gpus[1].verdict, 'degraded');
});

test('dcgm-exporter alone: mask 0 without a clique is not applicable; only the summary is unknown; raw manager status', () => {
  const p = prom(
    `DCGM_FI_DEV_FABRIC_HEALTH_MASK{${lab('n', 0)}} 0`,
    `DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY{${lab('n', 1)}} 1`,
    `DCGM_FI_DEV_FABRIC_HEALTH_MASK{${lab('n', 2)}} 170`,
    `DCGM_FI_DEV_FABRIC_MANAGER_STATUS{${lab('n', 2)}} 3`);
  const r = fabric({ files: [{ file: 'n.prom', text: p }] });
  assert.deepEqual(r.gpus.map(g => g.verdict), ['not-applicable', 'unknown', 'healthy']);
  assert.match(r.gpus[1].reasons[0], /only DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY \(reported raw\)/);
  assert.equal(r.gpus[2].fabricManagerStatusRaw, '3');
  assert.match(r.gpus[2].reasons[0], /registration state not reported/);
  assert.equal(r.gpus[2].domain, null, 'no clique or cluster: in no domain');
  assert.equal(r.summary.unassigned, 2);
});

test('--host names a single nvidia-smi file without a header; the Hostname label wins for scrapes', () => {
  const t = smi(block('00000008:01:00.0', 'GPU-1', fab('Completed', 'Success', '7', CL, OKH)));
  assert.equal(fabric({ files: [{ file: 'dump.txt', text: t }], host: 'gb-z9' }).gpus[0].host, 'gb-z9');
  assert.equal(fabric({ files: [{ file: 'gb-z8.txt', text: t }] }).gpus[0].host, 'gb-z8');
  assert.throws(() => fabric({ files: [{ file: 'a.txt', text: t }, { file: 'b.txt', text: t.replace('GPU-1', 'GPU-2') }], host: 'x' }), /--host names one host/);
  // headers keep their own names even with --host
  const r = fabric({ files: [ex('rack-b.txt')], host: 'ignored' });
  assert.deepEqual([...new Set(r.gpus.map(g => g.host))], ['gb-b01', 'gb-b02']);
  assert.equal(r.inputs[0].hostFrom, 'header');
  const s = fabric({ files: [{ file: 'x.prom', text: prom(`DCGM_FI_DEV_FABRIC_HEALTH_MASK{gpu="0",UUID="GPU-a",Hostname="real"} 170`, `DCGM_FI_DEV_FABRIC_HEALTH_MASK{gpu="1",UUID="GPU-b"} 170`) }], host: 'given' });
  assert.deepEqual(s.gpus.map(g => g.host), ['given', 'real']);
});

test('inputs: directories read recursively, other files in them skipped, named files must be readable and known', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-'));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.copyFileSync(EX('gb-a04.txt'), path.join(dir, 'sub', 'gb-a04.txt'));
  fs.writeFileSync(path.join(dir, 'notes.md'), '# not a dump\n');
  fs.writeFileSync(path.join(dir, '.hidden'), 'GPU 0000:01:00.0\n');
  const { files, skipped } = readInputs([dir]);
  assert.equal(files.length, 1);
  assert.deepEqual(skipped, [path.join(dir, 'notes.md')]);
  const r = fabric({ files, skipped });
  assert.ok(rules(r).includes('info:skipped-file'));
  assert.throws(() => readInputs([path.join(dir, 'notes.md')]), /neither nvidia-smi -q text nor dcgm-exporter/);
  assert.throws(() => readInputs([path.join(dir, 'missing.txt')]), UsageError);
  assert.throws(() => fabric({ files: [] }), UsageError);
  assert.throws(() => fabric({ files: [{ file: 'x', text: 'hello' }] }), /neither/);
});

test('text output: per-GPU table, domains, findings, the fleet line', () => {
  const { files } = all();
  const t = fabricText(fabric({ files, expect: 72 }));
  assert.match(t, /^fabric: NVLink fabric of 34 GPUs on 9 hosts \(8 nvidia-smi -q sections, 1 dcgm-exporter scrape\); 3 NVLink domains/);
  assert.match(t, /gb-a04 +2 +GPU-[0-9a-f]{8}… +Completed +Success +32766 +1f2e3d4c… +TRUE +false +false +false +degraded/);
  assert.match(t, /gb-c01 +3 .* unknown \(mask 426\)/);
  assert.match(t, /NVLink domain 1f2e3d4c… \/ clique 32766: 24 GPUs on 6 hosts, 18 healthy; expect 72: 48 short/);
  assert.match(t, /cluster split into several cliques/);
  assert.match(t, /fleet: 26 of 32 NVLink-fabric GPUs \(81\.3%\) fully usable on the fabric; 3 degraded, 1 not registered, 2 unknown; 2 not applicable/);
  assert.match(t, /; --fail exits 3\n$/);
  assert.doesNotMatch(fabricText(fabric({ files: readInputs([EX('healthy')]).files })), /--fail exits 3/);
});

test('CLI: text, --json, exit 0 by default, --fail exits 3 when degraded, not registered or an error; usage errors exit 2; nothing written', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-cli-'));
  const ok = cli([EX('healthy'), '--fail'], cwd);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /8 of 8 NVLink-fabric GPUs \(100\.0%\)/);
  // findings are reported either way; only --fail turns them into exit 3
  const report = cli([EX(''), '--expect', '72'], cwd);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /ERROR {3}not-registered/);
  assert.equal(cli([EX(''), '--expect', '72', '--fail'], cwd).status, 3);
  assert.equal(cli(['--fail', EX('')], cwd).status, 3, 'a FILE right after --fail is still a FILE');
  const j = cli(['--json', EX('dcgm-exporter-gb-c01.prom')], cwd);
  assert.equal(j.status, 0);
  const o = JSON.parse(j.stdout);
  assert.equal(o.kind, 'gpu-health.fabric');
  assert.equal(o.summary.degraded, 1);
  assert.equal(o.summary.ok, false);
  assert.equal(cli(['--json', EX('dcgm-exporter-gb-c01.prom'), '--fail'], cwd).status, 3, 'degraded');
  assert.equal(cli([EX('gb-a03.txt'), '--fail'], cwd).status, 3, 'not registered');
  assert.equal(cli([EX('h100-pcie-01.txt'), '--fail'], cwd).status, 0, 'not applicable is not a failure');
  assert.equal(cli([EX('rack-b.txt'), '--fail'], cwd).status, 3, 'a host split is an error');
  assert.equal(cli([EX('healthy'), '--expect', '9', '--fail'], cwd).status, 3, 'a short domain is an error');
  assert.equal(cli([EX('healthy'), '--expect', '4', '--fail'], cwd).status, 0, 'an over-full domain is a warning');
  const unknown = path.join(cwd, '..', `fabric-unknown-${process.pid}.prom`);
  fs.writeFileSync(unknown, 'DCGM_FI_DEV_FABRIC_HEALTH_MASK{gpu="0",UUID="GPU-u",Hostname="u",DCGM_FI_DEV_FABRIC_CLUSTER_UUID="' + CL + '"} 426\n');
  assert.equal(cli([unknown, '--fail'], cwd).status, 0, 'unknown is a warning, not a failure');
  fs.rmSync(unknown);
  const one = cli([EX('healthy/gb-a01.txt'), '--host', 'renamed', '--json'], cwd);
  assert.equal(JSON.parse(one.stdout).gpus[0].host, 'renamed');
  assert.equal(cli([], cwd).status, 2);
  assert.equal(cli([EX('healthy'), '--expect'], cwd).status, 2);
  assert.equal(cli([EX('healthy'), '--expect', 'many'], cwd).status, 2);
  assert.equal(cli([EX('healthy/gb-a01.txt'), '--host'], cwd).status, 2);
  assert.equal(cli(['/does/not/exist'], cwd).status, 2);
  const e = cli(['--json', '/does/not/exist'], cwd);
  assert.match(JSON.parse(e.stdout).error, /cannot read/);
  assert.deepEqual(fs.readdirSync(cwd), [], 'read-only: no state directory, no files');
  const help = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), '--help'], { encoding: 'utf8', env: ENV });
  assert.match(help.stdout, /^ {2}gpu-health fabric FILE\|DIR\.\.\. \[--host H\] \[--expect N\] \[--fail\]/m);
  assert.match(help.stdout, /--fail\s+exits 3 when a GPU is degraded or not registered/);
});
