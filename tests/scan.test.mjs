// aiinfra scan: what this machine can reach before anything is installed, and which of installer v1's three installs
// fits. Vendor outputs below are the shapes each vendor's list command prints; the last test runs the real CLI with
// stand-in vendor tools on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Scan from '../bin/scan.mjs';
import { TOOLS } from '../bin/aiinfra.mjs';
import { CATALOG } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// a machine described by what its commands print and what its ports answer
function machine({ tools = {}, dev = [], env = {}, http = {}, repo = true } = {}) {
  const calls = [];
  return {
    calls,
    has: c => c in tools,
    run: (c, args) => { calls.push([c, ...args].join(' ')); const t = tools[c]; const r = typeof t === 'function' ? t(args) : t; return r || { code: 1, out: '', err: `${c}: no answer` }; },
    exists: p => repo && /site$/.test(p),
    list: d => (d === '/dev' ? dev : []),
    env: k => env[k],
    get: async url => { calls.push(`GET ${url}`); return http[url] || { status: 0, body: '', error: 'ECONNREFUSED' }; },
    machine: () => ({ os: 'Linux 6.8', platform: 'linux', arch: 'x64', cpus: 64, memGB: 512, node: 'v22.0.0' }),
  };
}
const ok = out => ({ code: 0, out, err: '' });

test('accelerators: every vendor\'s own list command, grouped by model and matched to the sizer\'s chips', () => {
  const m = machine({
    tools: {
      'nvidia-smi': ok('NVIDIA H100 80GB HBM3, 81559, 550.90.07\nNVIDIA H100 80GB HBM3, 81559, 550.90.07\nNVIDIA L4, 23034, 550.90.07'),
      'amd-smi': ok(JSON.stringify([{ gpu: 0, asic: { market_name: 'AMD Instinct MI300X', vendor_id: '0x1002' } }, { gpu: 1, asic: { market_name: 'AMD Instinct MI300X' } }])),
      'hl-smi': ok('HL-325L, 1.21.0-fw-58.1.0\nHL-325L, 1.21.0-fw-58.1.0'),
      'neuron-ls': ok(JSON.stringify([{ neuron_device: 0, nc_count: 8 }, { neuron_device: 1, nc_count: 8 }])),
      'xpu-smi': ok(JSON.stringify({ device_list: [{ device_id: 0, device_name: 'Intel(R) Data Center GPU Max 1550' }] })),
    },
    dev: ['accel0', 'accel1', 'accel2', 'accel3', 'null'], env: { TPU_ACCELERATOR_TYPE: 'v6e-4' },
  });
  const { found, tried } = Scan.accelerators(m);
  assert.deepEqual(tried, []);
  const by = Object.fromEntries(found.map(a => [`${a.vendor}:${a.sku}`, a]));
  assert.deepEqual([by['nvidia:NVIDIA H100 80GB HBM3'].count, by['nvidia:NVIDIA H100 80GB HBM3'].registryId, by['nvidia:NVIDIA H100 80GB HBM3'].driver], [2, 'H100', '550.90.07']);
  assert.equal(by['nvidia:NVIDIA L4'].registryId, 'L4');
  assert.deepEqual([by['amd:AMD Instinct MI300X'].count, by['amd:AMD Instinct MI300X'].registryId], [2, 'MI300X']);
  assert.deepEqual([by['gaudi:HL-325L'].count, by['gaudi:HL-325L'].driver], [2, '1.21.0-fw-58.1.0']);
  assert.deepEqual([by['neuron:AWS Neuron device'].count, by['neuron:AWS Neuron device'].cores], [2, 16]);
  assert.equal(by['intel:Intel(R) Data Center GPU Max 1550'].count, 1);
  assert.deepEqual([by['tpu:v6e-4'].count, by['tpu:v6e-4'].registryId], [4, 'TPU-v6e'], '/dev/accel* and the VM\'s accelerator type');
});

test('accelerators: a vendor tool that fails is reported, not counted; JSON shapes vary between releases', () => {
  const m = machine({ tools: {
    'nvidia-smi': { code: 9, out: '', err: 'NVIDIA-SMI has failed because it couldn\'t communicate with the NVIDIA driver.\nMore' },
    'amd-smi': ok(JSON.stringify({ gpu_data: [{ gpu: 0, asic: { product_name: 'AMD Instinct MI325X' } }] })),
    'xpu-smi': ok('not json'),
  } });
  const { found, tried } = Scan.accelerators(m);
  assert.deepEqual(tried, [{ vendor: 'nvidia', tool: 'nvidia-smi', error: 'NVIDIA-SMI has failed because it couldn\'t communicate with the NVIDIA driver.' }]);
  assert.deepEqual(found.map(a => [a.sku, a.registryId]), [['AMD Instinct MI325X', 'MI325X']]);
});

test('Kubernetes, Docker and cloud CLIs: read from local configuration, nothing sent to a cloud', () => {
  const k = Scan.kubernetes(machine({ tools: { kubectl: a => (a[1] === 'current-context' ? ok('coreweave-prod') : a[1] === 'get-contexts' ? ok('coreweave-prod\nnebius-dev') : ok(JSON.stringify({ serverVersion: { gitVersion: 'v1.31.2' } }))) } }));
  assert.deepEqual(k, { kubectl: true, current: 'coreweave-prod', contexts: ['coreweave-prod', 'nebius-dev'], reachable: true, server: 'v1.31.2' });
  const down = Scan.kubernetes(machine({ tools: { kubectl: a => (a[0] === 'config' ? ok('old') : { code: 1, out: '', err: 'Unable to connect to the server: dial tcp: i/o timeout' }) } }));
  assert.equal(down.reachable, false); assert.match(down.error, /Unable to connect/);
  assert.deepEqual(Scan.kubernetes(machine()), { kubectl: false });
  assert.deepEqual(Scan.docker(machine({ tools: { docker: ok('27.3.1') } })), { docker: true, running: true, version: '27.3.1' });
  assert.deepEqual(Scan.docker(machine({ tools: { docker: { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } } })), { docker: true, running: false, version: null });
  const m = machine({ tools: { gcloud: ok('me@example.com'), aws: ok(''), az: { code: 1, out: '', err: 'Please run az login' } }, env: { AWS_PROFILE: 'prod' } });
  assert.deepEqual(Scan.clouds(m), [{ cloud: 'gcp', cli: 'gcloud', signedIn: true }, { cloud: 'aws', cli: 'aws', signedIn: true }, { cloud: 'azure', cli: 'az', signedIn: false }]);
  assert.ok(m.calls.every(c => /^(gcloud config get-value|aws configure list-profiles|az account show)/.test(c)), 'local-configuration commands only');
});

test('local services: recognised from what they answer, each URL fetched once, only on this machine', async () => {
  const H = 'http://127.0.0.1';
  const m = machine({ http: {
    [`${H}:9400/metrics`]: { status: 200, body: '# HELP DCGM_FI_DEV_GPU_UTIL\nDCGM_FI_DEV_GPU_UTIL{gpu="0"} 93\n' },
    [`${H}:8000/metrics`]: { status: 200, body: 'vllm:num_requests_running{model_name="llama"} 4\n' },
    [`${H}:41611/metrics`]: { status: 200, body: 'habanalabs_utilization{device="0"} 71\n' },
    [`${H}:9090/-/ready`]: { status: 200, body: 'Prometheus Server is Ready.' },
    [`${H}:4000/health/liveliness`]: { status: 200, body: '"I\'m alive!"' },
    [`${H}:3000/api/health`]: { status: 200, body: '{"database":"ok","version":"11.2.0"}' },
    [`${H}:3000/api/public/health`]: { status: 404, body: 'Not found' },
  } });
  const s = await Scan.services(m);
  assert.deepEqual(s.map(x => x.id), ['dcgm-exporter', 'gaudi-metric-exporter', 'prometheus', 'vllm', 'litellm', 'grafana']);
  const gets = m.calls.filter(c => c.startsWith('GET '));
  assert.equal(new Set(gets).size, gets.length, 'no URL fetched twice (vLLM and neuron-monitor share :8000/metrics)');
  assert.ok(gets.every(g => g.startsWith(`GET ${H}:`)), 'this machine only');
  const v6 = machine(); await Scan.services(v6, { host: '::1' });
  assert.ok(v6.calls.every(c => c.startsWith('GET http://[::1]:')), 'an IPv6 host is bracketed');
});

test('which install fits: an existing cluster first, then one GPU server, else the laptop demo', () => {
  const base = { accelerators: { found: [], tried: [] }, kubernetes: { kubectl: false }, docker: { docker: false }, services: [], fromRepo: true };
  const cluster = Scan.profiles({ ...base, kubernetes: { kubectl: true, current: 'nebius-prod', reachable: true, server: 'v1.31.2' } });
  assert.equal(cluster.recommended, 'cluster'); assert.equal(cluster.profiles[0].command, 'npx aiinfra-tools up k8s'); assert.match(cluster.profiles[0].then, /doctor --k8s/);
  const gpus = { found: [{ vendor: 'amd', sku: 'AMD Instinct MI300X', count: 8 }, { vendor: 'nvidia', sku: 'NVIDIA L4', count: 1 }], tried: [] };
  const server = Scan.profiles({ ...base, accelerators: gpus, docker: { docker: true, running: true, version: '27.3.1' } });
  assert.equal(server.recommended, 'gpu-server'); assert.match(server.profiles[1].why, /^9 accelerators \(amd, nvidia\) and Docker 27\.3\.1/);
  assert.equal(server.profiles[1].command, 'npx aiinfra-tools up vm');
  const fromNpm = Scan.profiles({ ...base, accelerators: gpus, docker: { docker: true, running: true, version: '27' }, fromRepo: false });
  assert.match(fromNpm.profiles[1].command, /^git clone .* && \.\/deploy\/cloud\/up\.sh vm$/, 'the hub builds from a checkout, as aiinfra up vm says');
  const noDocker = Scan.profiles({ ...base, accelerators: gpus });
  assert.equal(noDocker.recommended, 'gpu-server'); assert.match(noDocker.profiles[1].command, /fleetops\/install\/install\.sh$/);
  const laptop = Scan.profiles({ ...base, accelerators: { found: [], tried: [{ tool: 'nvidia-smi', error: 'driver not loaded' }] } });
  assert.equal(laptop.recommended, 'laptop-demo'); assert.match(laptop.profiles[1].why, /nvidia-smi: driver not loaded/); assert.equal(laptop.profiles[2].command, 'npx aiinfra-tools demo');
  const installed = Scan.profiles({ ...base, services: [{ id: 'fleetops' }] });
  assert.equal(installed.recommended, null); assert.match(installed.note, /already answers here: run npx aiinfra-tools doctor/);
});

test('aiinfra scan: text and --json, read-only, exposed to agents through the MCP server', async () => {
  const m = machine({ tools: { 'nvidia-smi': ok('NVIDIA H100 80GB HBM3, 81559, 550.90.07'), docker: ok('27.3.1') } });
  let out = '';
  assert.equal(await Scan.main([], m, s => { out += s; }), 0);
  assert.match(out, /✓ 1 × NVIDIA H100 80GB HBM3 \(nvidia, nvidia-smi, driver 550\.90\.07\) → sizer chip H100/);
  assert.match(out, /→ gpu-server +1 accelerator \(nvidia\) and Docker 27\.3\.1/);
  assert.match(out, /Nothing was installed or changed/);
  out = ''; assert.equal(await Scan.main(['--json'], m, s => { out += s; }), 0);
  const j = JSON.parse(out);
  assert.equal(j.recommended, 'gpu-server'); assert.deepEqual(j.profiles.map(p => p.id), ['cluster', 'gpu-server', 'laptop-demo']);
  // nothing it runs changes anything: list and version commands only
  assert.ok(m.calls.filter(c => !c.startsWith('GET ')).every(c => /^(nvidia-smi --query-gpu|docker info)/.test(c)), m.calls.join('\n'));
  assert.equal(await Scan.main(['--host', 'a b'], m, () => {}), 2);
  assert.equal(TOOLS.scan.file, 'bin/scan.mjs');
  assert.equal(CATALOG.scan, 'run_command', 'agents may run it: it reads and changes nothing');
});

test('the real CLI with stand-in vendor tools on PATH', { skip: process.platform === 'win32' }, () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-scan-bin-'));
  fs.writeFileSync(path.join(bin, 'hl-smi'), '#!/bin/sh\nprintf "HL-325L, 1.21.0\\nHL-325L, 1.21.0\\n"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'amd-smi'), '#!/bin/sh\necho \'[{"gpu":0,"asic":{"market_name":"AMD Instinct MI300X"}}]\'\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'scan', '--json', '--timeout-ms', '200', '--host', '127.0.0.2'],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout), skus = j.accelerators.found.map(a => `${a.count}×${a.sku}`);
  assert.ok(skus.includes('2×HL-325L') && skus.includes('1×AMD Instinct MI300X'), skus.join(', '));
  assert.equal(j.recommended === 'cluster' || j.recommended === 'gpu-server', true);
});
