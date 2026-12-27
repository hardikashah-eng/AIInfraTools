// gpu-health accept: node acceptance plan and check, on the synthetic NVIDIA H100 and AMD MI300X fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plan, planText, check, checkDir, checkText, readAcceptDir, parseAllReduce, parseDcgmDiag, parseRvs, parseIbstat, parseCounters, parseLspci, parseLsmem,
  VENDOR_ACCEPTANCE, SCHEMA_VERSION, FILES, UsageError } from '../src/accept.mjs';
import { loadConfig } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = path.join(ROOT, 'tests', 'fixtures', 'accept');
const CFG = loadConfig(JSON.parse(fs.readFileSync(path.join(EX, 'thresholds.json'), 'utf8')));
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-acc-cov-')) });
const cli = (args, cwd) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'accept', ...args], { encoding: 'utf8', env: ENV, cwd });
const st = (n, id) => n.checks.find(c => c.id === id)?.status;
const ck = (n, id) => n.checks.find(c => c.id === id);
// a fixture node's files, with some replaced (text) or removed (null)
const files = (node, over = {}) => {
  const out = [];
  for (const f of fs.readdirSync(path.join(EX, node)).sort()) if (!(f in over)) out.push({ name: f, text: fs.readFileSync(path.join(EX, node, f), 'utf8') });
  for (const [f, t] of Object.entries(over)) if (t != null) out.push({ name: f, text: t });
  return out;
};
const read = (node, f) => fs.readFileSync(path.join(EX, node, f), 'utf8');
const one = (node, over, opts = {}) => check({ files: files(node, over), node, cfg: CFG, ...opts });

// ---- plan ----------------------------------------------------------------------------------------------------------------

test('plan: NVIDIA H100 lists DCGM diag and burn-in, nccl-tests, ibstat, counters before and after, the kernel log; runs nothing', () => {
  const p = plan({ sku: 'H100' });
  assert.equal(p.kind, 'gpu-health.accept.plan');
  assert.equal(p.schemaVersion, SCHEMA_VERSION);
  assert.equal(p.vendor, 'nvidia');
  assert.equal(p.dryRun, true);
  assert.equal(p.gpusExpected, 8);
  const cmds = p.steps.map(s => s.cmd);
  assert.ok(cmds.includes('dcgmi diag -r 3 -j'));
  assert.ok(cmds.includes('dcgmi diag -r 4 -j'));
  assert.ok(cmds.some(c => /all_reduce_perf\}? -b 8 -e 8G -f 2 -g 8$/.test(c)));
  assert.ok(cmds.includes('ibstat'));
  assert.deepEqual(p.steps.filter(s => s.check === 'ib-errors').map(s => s.file), ['ib-counters-before.txt', 'ib-counters-after.txt']);
  assert.equal(p.steps[p.steps.length - 1].file, 'dmesg.txt');
  for (const s of p.steps) assert.ok(FILES[s.file], `${s.file} is a file check knows`);
  assert.equal(p.estimatedMinutes, 35 + 135);
  assert.match(p.script, /^#!\/usr\/bin\/env bash/);
  assert.match(p.script, /dcgmi diag -r 3 -j > "\$OUT\/dcgm-diag.json"/);
  assert.match(planText(p), /dry run: nothing is executed/);
  assert.deepEqual(plan({ sku: 'H100' }), p, 'deterministic');
  const p2 = plan({ sku: 'H100', diagLevel: '2', burnInLevel: '3', gpus: '4', node: 'n1' });
  assert.ok(p2.steps.some(s => s.cmd === 'dcgmi diag -r 2 -j'));
  assert.ok(p2.steps.some(s => / -g 4$/.test(s.cmd)));
  assert.equal(p2.gpusExpectedFrom, '--gpus');
  assert.match(p2.next, /--node n1/);
});

test('plan: AMD MI300X follows the acceptance guide (RVS, rccl-tests, lspci, cmdline, lsmem); other AMD SKUs note the RVS folder', () => {
  const p = plan({ sku: 'MI300X' });
  assert.equal(p.vendor, 'amd');
  assert.equal(p.gpusExpectedFrom, VENDOR_ACCEPTANCE.MI300X.source);
  const files = p.steps.map(s => s.file);
  for (const f of ['rvs-gpup.txt', 'rvs-peqt.txt', 'rvs-pbqt.txt', 'rvs-gst.txt', 'rvs-iet.txt', 'rvs-mem.txt', 'all_reduce_perf.txt', 'lspci-vvv.txt', 'cmdline.txt', 'lsmem.txt']) assert.ok(files.includes(f), f);
  assert.ok(p.steps.some(s => /MI300X\/gst_single\.conf$/.test(s.cmd)));
  assert.equal(p.estimatedMinutes, null);
  assert.match(planText(p), /no durations/);
  const q = plan({ sku: 'MI355X' });
  assert.ok(q.steps.some(s => s.note && /only for MI300X/.test(s.note)));
  assert.match(planText(q), /note: /);
  const v = plan({ vendor: 'amd' });
  assert.equal(v.gpusExpected, null);
  assert.match(planText(v), /GPU count not known/);
});

test('plan: unknown vendors, unknown SKUs and bad levels are usage errors', () => {
  assert.throws(() => plan({}), UsageError);
  assert.throws(() => plan({ sku: 'Gaudi3' }), /supports nvidia and amd/);
  assert.throws(() => plan({ vendor: 'tpu' }), /supports nvidia and amd/);
  assert.throws(() => plan({ sku: 'NoSuchChip' }), /not in the accelerator catalog/);
  assert.throws(() => plan({ sku: 'H100', vendor: 'amd' }), /nvidia in the accelerator catalog/);
  assert.throws(() => plan({ sku: 'H100', diagLevel: 5 }), /1-4/);
  assert.throws(() => plan({ sku: 'H100', gpus: 'x' }), /--gpus/);
});

// ---- check: the four fixture nodes -------------------------------------------------------------------------------------

test('check: the fixture nodes give pass and fail for NVIDIA and AMD', () => {
  const r = checkDir(EX, { cfg: CFG });
  assert.equal(r.kind, 'gpu-health.accept.result');
  assert.equal(r.schemaVersion, SCHEMA_VERSION);
  const v = Object.fromEntries(r.nodes.map(n => [n.node, n.verdict]));
  assert.deepEqual(v, { 'h100-node-fail': 'fail', 'h100-node-pass': 'pass', 'mi300x-node-fail': 'fail', 'mi300x-node-pass': 'pass' });
  assert.deepEqual(r.summary, { nodes: 4, pass: 2, warn: 0, fail: 2, incomplete: 0, ok: false });
  const hf = r.nodes.find(n => n.node === 'h100-node-fail');
  assert.deepEqual(hf.failed, ['diag', 'burn-in', 'ib-ports', 'kernel-log']);
  assert.match(ck(hf, 'diag').reasons[0], /memory: GPU 3 Fail .*row remapping failed/);
  assert.match(ck(hf, 'ib-ports').reasons[0], /mlx5_5 port 1: State Down, Physical state Polling/);
  assert.match(ck(hf, 'kernel-log').reasons[0], /XID 48 on 0000:5d:00 \(hard\)/);
  assert.equal(st(hf, 'ib-errors'), 'warn');
  const af = r.nodes.find(n => n.node === 'mi300x-node-fail');
  assert.deepEqual(af.failed, ['collective']);
  assert.match(ck(af, 'collective').reasons[0], /251\.84 GB\/s, below the 304 GB\/s threshold/);
  assert.equal(ck(af, 'collective').threshold.source, VENDOR_ACCEPTANCE.MI300X.source);
  assert.match(ck(af, 'ib-errors').reasons[0], /mlx5_2\/1: symbol_error 1843, link_error_recovery 3/);
  const hp = r.nodes.find(n => n.node === 'h100-node-pass');
  assert.equal(ck(hp, 'collective').measured.peakBusbwGBs, 397.59);
  assert.equal(ck(hp, 'collective').measured.ceiling.value, 450);
  assert.equal(st(hp, 'nvlink-fabric'), 'pass');
  for (const n of r.nodes) for (const i of n.inputs) assert.match(i.sha256, /^[0-9a-f]{64}$/);
  const t = checkText(r);
  assert.match(t, /h100-node-fail: FAIL/);
  assert.match(t, /4 nodes: 2 pass, 0 pass with warnings, 2 fail, 0 incomplete; --fail exits 3/);
});

test('check: deterministic, and the same on a node directory as on its files', () => {
  const a = JSON.stringify(checkDir(EX, { cfg: CFG })), b = JSON.stringify(checkDir(EX, { cfg: CFG }));
  assert.equal(a, b);
  const d = checkDir(path.join(EX, 'mi300x-node-pass'), { cfg: CFG });
  assert.equal(d.nodes.length, 1);
  assert.equal(d.nodes[0].node, 'mi300x-node-pass');
  assert.deepEqual(d.nodes[0], one('mi300x-node-pass'));
  assert.throws(() => checkDir(EX, { node: 'x', cfg: CFG }), /--node names one node/);
});

test('check: without a configured threshold, NVIDIA busbw is unchecked and the node incomplete, never a pass', () => {
  const n = check({ files: files('h100-node-pass'), node: 'h' });
  assert.equal(st(n, 'collective'), 'unchecked');
  assert.match(ck(n, 'collective').reasons[0], /no public acceptance number for H100, set accept\.busbwGBs\.H100/);
  assert.equal(n.verdict, 'incomplete');
  assert.deepEqual(n.incomplete, ['collective']);
  assert.match(ck(n, 'ib-ports').reasons[0], /rate not checked against a number/);
  // AMD's vendor numbers need no config
  assert.equal(check({ files: files('mi300x-node-pass'), node: 'a' }).verdict, 'pass');
});

test('check: config thresholds override the vendor number; gpusPerNode and require are honoured', () => {
  const cfg = loadConfig({ accept: { busbwGBs: { MI300X: 350 }, gpusPerNode: { MI300X: 16 } } });
  const n = check({ files: files('mi300x-node-pass'), node: 'a', cfg });
  assert.equal(st(n, 'collective'), 'fail');
  assert.equal(ck(n, 'collective').threshold.source, 'config: accept.busbwGBs.MI300X');
  assert.equal(st(n, 'gpu-count'), 'fail');
  const r = check({ files: files('h100-node-pass'), node: 'h', cfg: loadConfig({ accept: { require: ['diag'] } }) });
  assert.equal(r.verdict, 'pass', 'only diag is required; unchecked collective is not');
  assert.throws(() => check({ files: files('h100-node-pass'), cfg: loadConfig({ accept: { require: ['nope'] } }) }), /unknown check/);
});

// ---- missing files and unknown vendors ---------------------------------------------------------------------------------

test('check: missing outputs are missing (the node incomplete); unknown vendors are usage errors', () => {
  const n = check({ files: [{ name: 'ibstat.txt', text: read('h100-node-pass', 'ibstat.txt') }], vendor: 'nvidia', node: 'x' });
  assert.equal(n.verdict, 'incomplete');
  for (const id of ['gpu-count', 'diag', 'burn-in', 'collective', 'kernel-log', 'ib-errors', 'nvlink-fabric', 'pcie']) assert.equal(st(n, id), 'missing', id);
  assert.equal(n.gpusExpected, null);
  const a = check({ files: [], vendor: 'amd', sku: 'MI300X', node: 'y' });
  for (const id of ['diag', 'burn-in', 'boot-args', 'host-memory', 'ib-ports', 'pcie']) assert.equal(st(a, id), 'missing', id);
  assert.throws(() => check({ files: [{ name: 'ibstat.txt', text: '' }] }), /cannot tell the vendor/);
  assert.throws(() => check({ files: [], vendor: 'gaudi' }), /supports nvidia and amd/);
  assert.throws(() => check({ files: [], sku: 'Gaudi3' }), /supports nvidia and amd/);
  // the vendor from the file names alone
  assert.equal(check({ files: [{ name: 'rvs-gst.txt', text: '' }] }).vendor, 'amd');
  assert.equal(check({ files: [{ name: 'dcgm-diag.json', text: '{}' }] }).vendor, 'nvidia');
});

test('readAcceptDir: one node, one subdirectory per node, skipped files, and errors', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
  assert.throws(() => readAcceptDir(path.join(tmp, 'nope')), /cannot read/);
  fs.writeFileSync(path.join(tmp, 'f.txt'), 'x');
  assert.throws(() => readAcceptDir(path.join(tmp, 'f.txt')), /not a directory/);
  assert.throws(() => readAcceptDir(tmp), /no acceptance outputs/);
  fs.writeFileSync(path.join(tmp, 'ibstat.txt'), read('mi300x-node-pass', 'ibstat.txt'));
  fs.writeFileSync(path.join(tmp, '.hidden'), 'x');
  const d = readAcceptDir(tmp);
  assert.equal(d.length, 1);
  assert.deepEqual(d[0].skipped, ['f.txt']);
  const r = checkDir(tmp, { vendor: 'amd', sku: 'MI300X' });
  assert.deepEqual(r.nodes[0].skipped, ['f.txt']);
  assert.match(checkText(r), /skipped files: f\.txt/);
});

// ---- the checks, one at a time ------------------------------------------------------------------------------------------

const AR = read('h100-node-pass', 'all_reduce_perf.txt');
test('collective: wrong results, out-of-bounds values, failures, unchecked results, short runs, old column layout', () => {
  const wrong = AR.replace(/(\s)0(\s+\d+\s+[\d.]+\s+[\d.]+\s+)0\n(# Out)/, '$13$20\n$3');
  assert.equal(st(one('h100-node-pass', { 'all_reduce_perf.txt': wrong }), 'collective'), 'fail');
  assert.match(ck(one('h100-node-pass', { 'all_reduce_perf.txt': wrong }), 'collective').reasons[0], /3 wrong result/);
  const oob = AR.replace('# Out of bounds values : 0 OK', '# Out of bounds values : 5 FAILED');
  assert.match(ck(one('h100-node-pass', { 'all_reduce_perf.txt': oob }), 'collective').reasons.join(' '), /5 out-of-bounds/);
  const crash = '# nThread 1 nGpus 8\nnode-1: Test NCCL failure common.cu:1005 \'unhandled system error\'\n';
  const c = one('h100-node-pass', { 'all_reduce_perf.txt': crash });
  assert.equal(st(c, 'collective'), 'fail');
  assert.equal(st(one('h100-node-pass', { 'all_reduce_perf.txt': '# nothing yet\n' }), 'collective'), 'missing');
  const na = AR.split('\n').map(l => (/^\s+\d/.test(l) ? l.trim().split(/\s+/).map((x, i) => (i === 8 || i === 12 ? 'N/A' : x)).join('  ') : l)).join('\n');
  const n = one('h100-node-pass', { 'all_reduce_perf.txt': na });
  assert.equal(st(n, 'collective'), 'warn');
  assert.match(ck(n, 'collective').reasons.join(' '), /did not check its results/);
  const four = AR.split('\n').filter(l => !/Rank\s+[4-7]/.test(l)).join('\n');
  assert.match(ck(one('h100-node-pass', { 'all_reduce_perf.txt': four }), 'collective').reasons.join(' '), /ran on 4 GPUs/);
  // pre-root column layout (12 columns)
  const old = parseAllReduce('  1048576  262144  float  sum  52.1  20.13  35.22  0  51.9  20.20  35.35  0\n');
  assert.equal(old.rows[0].oop.busbw, 35.22);
  assert.equal(old.rows[0].ip.wrong, 0);
  assert.equal(parseAllReduce('  1 2 3\n').rows.length, 0);
});

test('diag and burn-in (DCGM): Fail, Warn, Skip, unknown, not JSON, no tests, the older gpu_id shape', () => {
  const j = (status, extra = {}) => JSON.stringify({ category: 'Hardware', tests: [{ name: 'memory', results: [{ entity_group: 'GPU', entity_id: 0, status, ...extra }], test_summary: { status } }] });
  assert.equal(st(one('h100-node-pass', { 'dcgm-diag.json': j('Warn', { warnings: ['clocks throttled'] }) }), 'diag'), 'warn');
  assert.match(ck(one('h100-node-pass', { 'dcgm-diag.json': j('Warn', { warnings: ['clocks throttled'] }) }), 'diag').reasons[0], /GPU 0 Warn \(clocks throttled\)/);
  assert.equal(st(one('h100-node-pass', { 'dcgm-diag.json': j('Skip') }), 'diag'), 'pass');
  assert.equal(st(one('h100-node-pass', { 'dcgm-diag.json': j('Weird') }), 'diag'), 'warn');
  assert.equal(st(one('h100-node-pass', { 'dcgm-diag.json': '{"truncat' }), 'diag'), 'fail');
  assert.match(ck(one('h100-node-pass', { 'dcgm-diag.json': '{"truncat' }), 'diag').reasons[0], /not JSON/);
  assert.equal(st(one('h100-node-pass', { 'dcgm-burn-in.json': '{}' }), 'burn-in'), 'fail');
  const legacy = JSON.stringify({ 'DCGM GPU Diagnostic': { test_categories: [{ category: 'Stress', tests: [{ name: 'Targeted Stress', results: [{ gpu_id: '2', status: 'Fail', warnings: [{ warning: 'GPU 2 below expected flops', error_id: 39 }] }] }] }] } });
  const d = parseDcgmDiag(legacy);
  assert.equal(d.tests[0].status, 'Fail');
  assert.equal(d.tests[0].results[0].gpu, '2');
  assert.deepEqual(d.tests[0].results[0].messages, ['GPU 2 below expected flops']);
  assert.equal(parseDcgmDiag(JSON.stringify({ tests: [{ name: 'x', results: [{ status: 'Skip' }, { status: 'Pass', msg: { message: 'ok' } }] }] })).tests[0].status, 'Pass');
  assert.equal(parseDcgmDiag(JSON.stringify({ tests: [{ name: 'x', results: [{ status: 'Not Run' }] }] })).tests[0].status, 'Skip');
});

test('diag and burn-in (RVS): met FALSE, peqt false, peers:false, errors, SDC candidates, no result lines, GPUs short of the target', () => {
  const gstFail = read('mi300x-node-pass', 'rvs-gst.txt').replace(/met: TRUE/, 'met: FALSE');
  const n = one('mi300x-node-pass', { 'rvs-gst.txt': gstFail });
  assert.equal(st(n, 'burn-in'), 'fail');
  assert.match(ck(n, 'burn-in').reasons[0], /GST: gst-.*GPU 28851: GFLOPS/);
  assert.equal(st(one('mi300x-node-pass', { 'rvs-peqt.txt': read('mi300x-node-pass', 'rvs-peqt.txt').replace('peqt true', 'peqt false') }), 'diag'), 'fail');
  assert.equal(st(one('mi300x-node-pass', { 'rvs-pbqt.txt': read('mi300x-node-pass', 'rvs-pbqt.txt').replace('peers:true', 'peers:false') }), 'diag'), 'fail');
  assert.equal(st(one('mi300x-node-pass', { 'rvs-gpup.txt': read('mi300x-node-pass', 'rvs-gpup.txt') + '[ERROR ] [604999.1] [RVS-GPUP-TC1] gpup no properties\n' }), 'diag'), 'fail');
  const sdc = read('mi300x-node-pass', 'rvs-gst.txt') + '[gst-1] [GPU:: 1314] consistency-check error output mismatch detected (potential SDC candidate)\n';
  assert.match(ck(one('mi300x-node-pass', { 'rvs-gst.txt': sdc }), 'burn-in').reasons[0], /potential SDC candidate/);
  const empty = one('mi300x-node-pass', { 'rvs-iet.txt': 'RVS started\n' });
  assert.equal(st(empty, 'burn-in'), 'missing');
  assert.equal(empty.verdict, 'incomplete');
  const six = read('mi300x-node-pass', 'rvs-gst.txt').split('\n').slice(0, 8).join('\n') + '\n';
  assert.match(ck(one('mi300x-node-pass', { 'rvs-gst.txt': six }), 'burn-in').reasons.join(' '), /6 of 8 GPUs met the target/);
  assert.equal(st(one('mi300x-node-pass', { 'rvs-mem.txt': null }), 'burn-in'), 'missing');
  const p = parseRvs('[RESULT] [1.0] [a] [GPU:: 7] x pass: FALSE\nnoise\n');
  assert.deepEqual(p.results.map(r => [r.gpu, r.outcome]), [['7', false]]);
});

test('gpu-count: files that disagree, more GPUs than expected, no expected count', () => {
  const smi = read('h100-node-pass', 'nvidia-smi-q.txt');
  const seven = smi.split(/\n(?=GPU 0000)/).slice(0, 8).join('\n');
  const n = one('h100-node-pass', { 'nvidia-smi-q.txt': seven });
  assert.equal(st(n, 'gpu-count'), 'fail');
  assert.match(ck(n, 'gpu-count').reasons[0], /nvidia-smi-q\.txt: 7 of 8 GPUs/);
  const disagree = check({ files: files('h100-node-pass', { 'nvidia-smi-q.txt': seven }), vendor: 'nvidia', sku: 'NVIDIA H100 PCIe', node: 'x', cfg: CFG });
  assert.match(ck(disagree, 'gpu-count').reasons[0], /the files disagree/);
  assert.equal(disagree.gpusExpected, null);
  const nine = check({ files: files('h100-node-pass'), node: 'x', gpus: 6, cfg: CFG });
  assert.equal(st(nine, 'gpu-count'), 'warn');
  const unknown = check({ files: files('h100-node-pass', { 'nvidia-smi-q.txt': null, 'dcgm-diag.json': null }), sku: 'NVIDIA H100 PCIe', node: 'x' });
  assert.equal(st(unknown, 'gpu-count'), 'unchecked');
});

test('nvlink-fabric: rack-scale GPUs not registered or degraded fail; unknown warns', () => {
  const blk = (i, fab) => [`GPU 00000000:${(0x10 + i).toString(16).toUpperCase()}:00.0`, '    Product Name                          : NVIDIA H100 80GB HBM3', `    GPU UUID                              : GPU-0000000${i}-0000-4000-8000-000000000000`, '    Fabric', ...fab.map(l => '        ' + l)].join('\n');
  const ok = ['State : Completed', 'Status : Success', 'CliqueId : 1', 'ClusterUUID : aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'Health', '    Bandwidth : Full', '    Route Unhealthy : False'];
  const smi = fab => '==============NVSMI LOG==============\n\n' + [...Array(8).keys()].map(i => blk(i, i === 2 ? fab : ok)).join('\n\n') + '\n';
  assert.equal(st(one('h100-node-pass', { 'nvidia-smi-q.txt': smi(ok) }), 'nvlink-fabric'), 'pass');
  assert.equal(st(one('h100-node-pass', { 'nvidia-smi-q.txt': smi(['State : In Progress', 'Status : N/A']) }), 'nvlink-fabric'), 'fail');
  assert.equal(st(one('h100-node-pass', { 'nvidia-smi-q.txt': smi(['State : Completed', 'Status : Success', 'CliqueId : 1', 'ClusterUUID : aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'Health', '    Bandwidth : Degraded']) }), 'nvlink-fabric'), 'fail');
  assert.equal(st(one('h100-node-pass', { 'nvidia-smi-q.txt': smi(['State : Weird']) }), 'nvlink-fabric'), 'warn');
  assert.equal(st(one('h100-node-pass', { 'nvidia-smi-q.txt': 'not smi at all\n' }), 'nvlink-fabric'), 'fail');
  assert.equal(st(one('mi300x-node-pass'), 'nvlink-fabric'), undefined, 'NVIDIA only');
});

test('pcie: downgraded links and fatal errors fail; no LnkSta; NVIDIA without an expected link is unchecked', () => {
  const lsp = read('mi300x-node-pass', 'lspci-vvv.txt');
  const down = one('mi300x-node-pass', { 'lspci-vvv.txt': lsp.replace('\tSpeed 32GT/s, Width x16', '\tSpeed 16GT/s (downgraded), Width x16') });
  assert.match(ck(down, 'pcie').reasons[0], /05:00\.0: 16 GT\/s x16, needs 32 GT\/s x16/);
  assert.equal(down.verdict, 'fail');
  assert.equal(st(one('mi300x-node-pass', { 'lspci-vvv.txt': lsp.replace(' FatalErr-', ' FatalErr+') }), 'pcie'), 'fail');
  assert.match(ck(one('mi300x-node-pass', { 'lspci-vvv.txt': lsp.replace(/\t\tLnkSta:.*\n/, '') }), 'pcie').reasons[0], /no LnkSta/);
  assert.equal(st(one('mi300x-node-pass', { 'lspci-vvv.txt': '00:00.0 Host bridge: AMD Root Complex\n' }), 'pcie'), 'fail');
  const nv = one('h100-node-pass', { 'lspci-vvv.txt': lsp });
  assert.equal(st(nv, 'pcie'), 'unchecked');
  assert.equal(st(one('h100-node-pass', { 'lspci-vvv.txt': lsp.replace('\tSpeed 32GT/s, Width x16', '\tSpeed 16GT/s, Width x16') }), 'pcie'), 'warn');
  assert.equal(st(check({ files: files('h100-node-pass', { 'lspci-vvv.txt': lsp }), node: 'h', cfg: loadConfig({ accept: { pcie: { H100: { speedGTs: 32, width: 16 } } } }) }), 'pcie'), 'pass');
  assert.equal(parseLspci(lsp)[0].bdf, '05:00.0');
});

test('ib-ports and ib-errors: rate below the floor, mixed rates, device filter, maxErrors, cumulative counters', () => {
  const ib = read('h100-node-pass', 'ibstat.txt');
  const slow = ib.replace(/Rate: 400/, 'Rate: 200');
  assert.match(ck(one('h100-node-pass', { 'ibstat.txt': slow }), 'ib-ports').reasons[0], /mlx5_0 port 1: 200 Gb\/s, needs 400/);
  const mixed = check({ files: files('h100-node-pass', { 'ibstat.txt': slow }), node: 'h', cfg: loadConfig({ accept: { busbwGBs: { H100: 360 } } }) });
  assert.equal(st(mixed, 'ib-ports'), 'warn');
  assert.equal(mixed.verdict, 'warn');
  assert.equal(st(check({ files: files('h100-node-pass'), node: 'h', cfg: loadConfig({ accept: { ib: { devices: ['mlx5_0', 'mlx5_1/1'] } } }) }), 'ib-ports'), 'pass');
  assert.match(ck(check({ files: files('h100-node-pass'), node: 'h', cfg: loadConfig({ accept: { ib: { devices: ['nope'] } } }) }), 'ib-ports').reasons[0], /no port matches/);
  assert.match(ck(one('h100-node-pass', { 'ibstat.txt': 'ibstat: command not found\n' }), 'ib-ports').reasons[0], /lists no HCA port/);
  const after = read('mi300x-node-fail', 'ib-counters-after.txt');
  const cap = n => loadConfig({ accept: { ib: { maxErrors: n } } });
  assert.equal(st(check({ files: files('mi300x-node-fail'), node: 'a', cfg: cap(100) }), 'ib-errors'), 'fail');
  assert.equal(st(check({ files: files('mi300x-node-fail'), node: 'a', cfg: cap(5000) }), 'ib-errors'), 'warn');
  const cum = one('mi300x-node-fail', { 'ib-counters-before.txt': null });
  assert.equal(ck(cum, 'ib-errors').measured.mode, 'cumulative since the counters were last cleared');
  assert.match(ck(cum, 'ib-errors').reasons.join(' '), /These are cumulative/);
  assert.equal(st(one('mi300x-node-fail', { 'ib-counters-after.txt': 'nothing\n' }), 'ib-errors'), 'missing');
  assert.equal(parseCounters(after)['mlx5_2/1'].symbol_error, 1843);
  const p = parseIbstat(ib);
  assert.equal(p.length, 9);
  assert.deepEqual([p[0].ca, p[0].state, p[0].physical, p[0].rate, p[0].linkLayer, p[0].type], ['mlx5_0', 'Active', 'LinkUp', 400, 'InfiniBand', 'MT4129']);
});

test('kernel-log, boot-args, host-memory', () => {
  const soft = '[x] NVRM: Xid (PCI:0000:18:00): 63, pid=1, Row Remapper\n[x] NVRM: Xid (PCI:0000:18:00): 13, pid=1, Graphics Exception\n';
  const s = one('h100-node-pass', { 'dmesg.txt': soft });
  assert.equal(st(s, 'kernel-log'), 'warn');
  assert.match(ck(s, 'kernel-log').reasons[0], /XID 63 on 0000:18:00 \(soft\)/);
  assert.match(ck(one('h100-node-pass', { 'dmesg.txt': '[x] NVRM: Xid (PCI:0000:18:00): 13, pid=1\n' }), 'kernel-log').reasons[0], /only XIDs the vendor profile ignores: 13/);
  assert.equal(st(one('mi300x-node-pass', { 'dmesg.txt': '[x] amdgpu 0000:05:00.0: amdgpu: ras ERROR: uncorrectable\n' }), 'kernel-log'), 'fail');
  assert.match(ck(one('mi300x-node-pass', { 'cmdline.txt': 'ro quiet iommu=pt\n' }), 'boot-args').reasons[0], /missing pci=realloc=off, amd_iommu=on\|intel_iommu=on/);
  assert.equal(st(check({ files: files('mi300x-node-pass'), sku: 'MI355X', node: 'a' }), 'boot-args'), 'unchecked');
  assert.equal(st(check({ files: files('mi300x-node-pass'), sku: 'MI355X', node: 'a' }), 'host-memory'), 'unchecked');
  assert.match(ck(one('mi300x-node-pass', { 'lsmem.txt': 'Total online memory: 1T\n' }), 'host-memory').reasons[0], /1 TiB online, needs 1.5 TiB/);
  assert.equal(st(one('mi300x-node-pass', { 'lsmem.txt': 'garbage\n' }), 'host-memory'), 'fail');
  assert.equal(parseLsmem('Total online memory:   1536G'), 1536 * 1024 ** 3);
  assert.equal(parseLsmem('Total online memory: 512'), 512);
  // NVIDIA nodes show AMD-only checks when the files are there or the config requires them
  assert.equal(st(one('h100-node-pass', { 'cmdline.txt': 'ro\n' }), 'boot-args'), 'unchecked');
});

// ---- CLI ---------------------------------------------------------------------------------------------------------------

test('CLI: plan text, script and JSON; check text and JSON; --fail exits 3; usage errors exit 2', () => {
  const t = cli(['plan', '--sku', 'H100']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /dcgmi diag -r 3 -j > dcgm-diag\.json/);
  assert.match(cli(['plan', '--sku', 'MI300X', '--format', 'sh']).stdout, /^#!\/usr\/bin\/env bash/);
  const pj = JSON.parse(cli(['plan', '--sku', 'MI300X', '--json']).stdout);
  assert.equal(pj.kind, 'gpu-health.accept.plan');
  const cfg = path.join(EX, 'thresholds.json');
  const c = cli(['check', EX, '--config', cfg]);
  assert.equal(c.status, 0);
  assert.match(c.stdout, /mi300x-node-fail: FAIL/);
  const j = cli(['check', '--json', EX, '--config', cfg]);
  assert.equal(JSON.parse(j.stdout).summary.fail, 2);
  assert.equal(cli(['check', EX, '--config', cfg, '--fail']).status, 3);
  assert.equal(cli(['check', path.join(EX, 'mi300x-node-pass'), '--fail']).status, 0);
  assert.equal(cli(['check', '--fail', path.join(EX, 'mi300x-node-pass')]).status, 0, 'DIR after --fail');
  for (const bad of [['plan'], ['plan', '--sku'], ['check'], ['check', 'a', 'b'], ['nope'], [], ['plan', '--sku', 'Gaudi3']]) {
    const r = cli(bad);
    assert.equal(r.status, 2, `${bad.join(' ')}: ${r.stderr}`);
  }
  const e = cli(['plan', '--json']);
  assert.match(JSON.parse(e.stdout).error, /--sku/);
});
