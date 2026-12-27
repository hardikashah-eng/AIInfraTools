#!/usr/bin/env node
// aiinfra scan: what this machine can reach, before anything is installed, and which install fits it. The installer's
// first screen: accelerators of every vendor (NVIDIA, AMD, Intel Gaudi, AWS Neuron, Intel GPUs, Cloud TPU), Kubernetes
// contexts and whether the current one answers, Docker, signed-in cloud CLIs, and the services the tools read on this
// machine (GPU exporters, Prometheus, vLLM, SGLang, LiteLLM, Langfuse, Grafana, an existing fleetops). Then the three
// installs of installer v1 (an existing cluster, one GPU server, a laptop demo), each with whether it fits, why, and the
// exact command. Read-only: it runs each vendor's list command and `kubectl config`/`version`, reads local CLI config,
// and sends GET requests to this machine only (127.0.0.1 unless --host); it changes nothing and sends nothing out.
//
//   aiinfra scan [--json] [--host 127.0.0.1] [--timeout-ms 1500]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REG = createRequire(import.meta.url)('../inference-sizer/src/accelerators.js');
const USAGE = `aiinfra scan [--json] [--host H] [--timeout-ms N]: what this machine can reach, and which install fits it

  accelerators (nvidia-smi, amd-smi, hl-smi, neuron-ls, xpu-smi, Cloud TPU devices) · Kubernetes · Docker
  signed-in cloud CLIs (gcloud, aws, az) · local services: GPU exporters, Prometheus, vLLM, SGLang, LiteLLM, Langfuse,
  Grafana, fleetops · then: existing cluster, one GPU server or laptop demo, with the command for each
  --host        where to look for the local services (default 127.0.0.1; only this machine or one you name)
  --timeout-ms  how long each service may take to answer (default 1500, at most 30000)
  Read-only: nothing is installed, changed or sent off this machine.
`;

// ---- probes: the only side effects, injectable for tests ------------------------------------------------------------
const sh = (cmd, args, timeout = 10000) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 16 << 20 });
  return { code: r.error ? 127 : r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
export const probe = {
  has: c => sh('sh', ['-c', `command -v ${c}`]).code === 0,
  run: (c, args, timeout) => sh(c, args, timeout),
  exists: p => fs.existsSync(p),
  list: dir => { try { return fs.readdirSync(dir); } catch { return []; } },
  env: k => process.env[k],
  async get(url, timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
      return { status: r.status, body: (await r.text()).slice(0, 65536) };
    } catch (e) { return { status: 0, body: '', error: e.name === 'TimeoutError' ? 'timed out' : e.cause?.code || e.message }; }
  },
  machine: () => ({ os: `${os.type()} ${os.release()}`, platform: process.platform, arch: process.arch, cpus: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30), node: process.version }),
};

// ---- accelerators -------------------------------------------------------------------------------------------------
const csv = out => out.split('\n').map(l => l.split(',').map(x => x.trim())).filter(r => r[0]);
// several devices of one model → one row each { sku, count }
const group = names => [...names.reduce((m, n) => m.set(n, (m.get(n) || 0) + 1), new Map())].map(([sku, count]) => ({ sku, count }));
// every string under a key matching re, anywhere in a JSON value (vendor JSON shapes change between releases)
function strings(v, re, out = []) {
  if (Array.isArray(v)) v.forEach(x => strings(x, re, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (re.test(k) && typeof x === 'string' && x.trim()) out.push(x.trim()); else strings(x, re, out); }
  return out;
}
const parseJson = s => { try { return JSON.parse(s); } catch { return null; } };

// Each vendor's own list command. → [{ vendor, tool, sku, count, driver?, registryId }]
export const VENDOR_PROBES = [
  { vendor: 'nvidia', tool: 'nvidia-smi', args: ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'],
    parse: out => group(csv(out).map(r => r[0])).map(g => Object.assign(g, { driver: (csv(out)[0] || [])[2] })) },
  { vendor: 'amd', tool: 'amd-smi', args: ['static', '--asic', '--json'],
    parse: out => { const j = parseJson(out); const list = Array.isArray(j) ? j : j && Array.isArray(j.gpu_data) ? j.gpu_data : []; return group(list.map(d => strings(d, /^(market_name|product_name)$/i)[0] || 'AMD GPU')); } },
  { vendor: 'gaudi', tool: 'hl-smi', args: ['-Q', 'name,driver_version', '-f', 'csv,noheader'],
    parse: out => group(csv(out).map(r => r[0])).map(g => Object.assign(g, { driver: (csv(out)[0] || [])[1] })) },
  { vendor: 'neuron', tool: 'neuron-ls', args: ['--json-output'],
    parse: out => { const j = parseJson(out); const list = Array.isArray(j) ? j : []; return list.length ? [{ sku: 'AWS Neuron device', count: list.length, cores: list.reduce((n, d) => n + (+d.nc_count || 0), 0) || undefined }] : []; } },
  { vendor: 'intel', tool: 'xpu-smi', args: ['discovery', '-j'],
    parse: out => { const j = parseJson(out); return group(((j && j.device_list) || []).map(d => d.device_name || 'Intel GPU')); } },
];

export function accelerators(p = probe) {
  const found = [], tried = [];
  for (const v of VENDOR_PROBES) {
    if (!p.has(v.tool)) continue;
    const r = p.run(v.tool, v.args, 15000);
    if (r.code !== 0) { tried.push({ vendor: v.vendor, tool: v.tool, error: (r.err || r.out || `exit ${r.code}`).split('\n')[0].slice(0, 200) }); continue; }
    for (const g of v.parse(r.out)) found.push(Object.assign({ vendor: v.vendor, tool: v.tool }, g, { registryId: (REG.match(g.sku) || {}).id || null }));
  }
  // Cloud TPU VMs expose /dev/accel*; the accelerator type is in the VM's environment when set
  const accel = p.list('/dev').filter(f => /^accel\d+$/.test(f));
  if (accel.length) {
    const sku = p.env('TPU_ACCELERATOR_TYPE') || 'Cloud TPU';
    found.push({ vendor: 'tpu', tool: '/dev/accel*', sku, count: accel.length, registryId: (REG.match(sku) || {}).id || null });
  }
  return { found, tried };
}

// ---- Kubernetes, Docker, cloud CLIs -------------------------------------------------------------------------------
export function kubernetes(p = probe) {
  if (!p.has('kubectl')) return { kubectl: false };
  const ctx = p.run('kubectl', ['config', 'current-context']), all = p.run('kubectl', ['config', 'get-contexts', '-o', 'name']);
  const contexts = all.code === 0 ? all.out.split('\n').filter(Boolean) : [];
  const current = ctx.code === 0 && ctx.out ? ctx.out : null;
  const reach = current ? p.run('kubectl', ['version', '--request-timeout=8s', '-o', 'json'], 15000) : null;
  const server = reach && reach.code === 0 ? ((parseJson(reach.out) || {}).serverVersion || {}).gitVersion || 'unknown' : null;
  return { kubectl: true, current, contexts, reachable: !!server, server, ...(current && !server ? { error: ((reach && reach.err) || '').split('\n')[0].slice(0, 200) || 'did not answer' } : {}) };
}

export function docker(p = probe) {
  if (!p.has('docker')) return { docker: false };
  const r = p.run('docker', ['info', '--format', '{{.ServerVersion}}'], 15000);
  return { docker: true, running: r.code === 0 && !!r.out, version: r.code === 0 ? r.out : null };
}

// signed in, read from each CLI's local configuration (no call to the cloud)
export function clouds(p = probe) {
  const out = [];
  if (p.has('gcloud')) { const r = p.run('gcloud', ['config', 'get-value', 'account']); out.push({ cloud: 'gcp', cli: 'gcloud', signedIn: r.code === 0 && /@/.test(r.out) }); }
  if (p.has('aws')) { const r = p.run('aws', ['configure', 'list-profiles']); out.push({ cloud: 'aws', cli: 'aws', signedIn: r.code === 0 && r.out.length > 0 || !!(p.env('AWS_ACCESS_KEY_ID') || p.env('AWS_PROFILE')) }); }
  if (p.has('az')) { const r = p.run('az', ['account', 'show', '--output', 'none']); out.push({ cloud: 'azure', cli: 'az', signedIn: r.code === 0 }); }
  return out;
}

// ---- local services -----------------------------------------------------------------------------------------------
// name, the URL path to GET, how to recognise it from the answer, and what reads it
export const SERVICES = [
  { id: 'fleetops', port: 9400, path: '/healthz', is: r => r.status === 200 && /ok/i.test(r.body), feeds: 'already installed: aiinfra doctor checks every signal' },
  // up.sh vm moves fleetops to the next free port when dcgm-exporter holds 9400
  { id: 'fleetops', port: 9410, path: '/healthz', is: r => r.status === 200 && /ok/i.test(r.body), feeds: 'already installed: aiinfra doctor checks every signal' },
  { id: 'dcgm-exporter', port: 9400, path: '/metrics', is: r => r.status === 200 && /^DCGM_FI_/m.test(r.body), feeds: 'NVIDIA GPU metrics: gpu-health and fleetops (move fleetops off 9400, or scrape it from the collector)' },
  { id: 'amd-device-metrics-exporter', port: 5000, path: '/metrics', is: r => r.status === 200 && /^gpu_(gfx_activity|used_vram|junction_temperature)/m.test(r.body), feeds: 'AMD GPU metrics: gpu-health and fleetops' },
  { id: 'gaudi-metric-exporter', port: 41611, path: '/metrics', is: r => r.status === 200 && /^habanalabs_/m.test(r.body), feeds: 'Intel Gaudi metrics: gpu-health' },
  { id: 'neuron-monitor', port: 8000, path: '/metrics', is: r => r.status === 200 && /^neuroncore_utilization_ratio/m.test(r.body), feeds: 'AWS Neuron metrics: gpu-health' },
  { id: 'prometheus', port: 9090, path: '/-/ready', is: r => r.status === 200, feeds: 'history for live-twin and doctor; the collector can read from it' },
  { id: 'vllm', port: 8000, path: '/metrics', is: r => r.status === 200 && /^vllm:/m.test(r.body), feeds: 'serving records (TTFT, TPOT, KV cache): fleetops serving, the sizer\'s calibration' },
  { id: 'sglang', port: 30000, path: '/get_model_info', is: r => r.status === 200 && /model_path/.test(r.body), feeds: 'serving records: fleetops serving' },
  { id: 'litellm', port: 4000, path: '/health/liveliness', is: r => r.status === 200, feeds: 'gateway spend and failures: gpu-ledger, inference-ops, Path Doctor' },
  { id: 'langfuse', port: 3000, path: '/api/public/health', is: r => r.status === 200 && /"status"\s*:\s*"OK"/i.test(r.body), feeds: 'agent traces: harness-ledger' },
  { id: 'grafana', port: 3000, path: '/api/health', is: r => r.status === 200 && /"database"/.test(r.body), feeds: 'dashboards: the chart ships its own; suggestions can post here' },
];

export async function services(p = probe, { host = '127.0.0.1', timeoutMs = 1500 } = {}) {
  const seen = new Map(), get = url => { if (!seen.has(url)) seen.set(url, p.get(url, timeoutMs)); return seen.get(url); };
  const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const out = [];
  for (const s of SERVICES) {
    const url = `http://${hostPart}:${s.port}${s.path}`, r = await get(url);
    if (s.is(r)) out.push({ id: s.id, url, feeds: s.feeds });
  }
  return out;
}

// ---- which install fits -------------------------------------------------------------------------------------------
// installer v1's three installs, in the order they are recommended
export function profiles(scan) {
  const k = scan.kubernetes, d = scan.docker, acc = scan.accelerators.found, devices = acc.reduce((n, a) => n + a.count, 0);
  const vendors = [...new Set(acc.map(a => a.vendor))];
  const installed = scan.services.some(s => s.id === 'fleetops');
  // the single-machine hub runs from the npm package too: it pulls the published images there, and builds them in a clone
  const vm = 'npx aiinfra-tools up vm';
  const out = [];
  out.push(k.reachable
    ? { id: 'cluster', fits: true, why: `kubectl reaches "${k.current}" (${k.server})`, command: 'npx aiinfra-tools up k8s', then: 'npx aiinfra-tools doctor --k8s' }
    : { id: 'cluster', fits: false, why: !k.kubectl ? 'no kubectl here' : k.current ? `kubectl's context "${k.current}" did not answer` : 'kubectl has no current context', command: 'npx aiinfra-tools up k8s', needs: 'the cluster\'s kubeconfig (CoreWeave, Nebius, Lambda, on-prem…), or a new one: npx aiinfra-tools up gcp | aws | azure' });
  const server = devices > 0;
  out.push(server && d.running
    ? { id: 'gpu-server', fits: true, why: `${devices} accelerator${devices > 1 ? 's' : ''} (${vendors.join(', ')}) and Docker ${d.version}`, command: vm, then: 'npx aiinfra-tools doctor' }
    : server
      ? { id: 'gpu-server', fits: true, why: `${devices} accelerator${devices > 1 ? 's' : ''} (${vendors.join(', ')}) but ${d.docker ? 'Docker is not running' : 'no Docker'}: fleetops as a user service instead`, command: `bash ${path.join(ROOT, 'fleetops', 'install', 'install.sh')}`, then: 'npx aiinfra-tools doctor' }
      : { id: 'gpu-server', fits: false, why: scan.accelerators.tried.length ? `no accelerator answered (${scan.accelerators.tried.map(t => `${t.tool}: ${t.error}`).join('; ')})` : 'no accelerator found: no nvidia-smi, amd-smi, hl-smi, neuron-ls, xpu-smi or /dev/accel*', command: vm, needs: 'run this scan on the GPU server, where its vendor\'s tools are installed' });
  out.push({ id: 'laptop-demo', fits: true, why: 'needs nothing: a real week of a GPU cluster, observed, diagnosed and optimized on this machine', command: 'npx aiinfra-tools demo', then: 'or open the browser tools: https://hardikashah-eng.github.io/AIInfraTools/' });
  const pick = installed ? null : out.find(x => x.fits);
  return { profiles: out, recommended: pick ? pick.id : null, note: installed ? 'fleetops already answers here: run npx aiinfra-tools doctor instead of installing again' : undefined };
}

export async function scan(p = probe, opts = {}) {
  const s = { machine: p.machine(), fromRepo: p.exists(path.join(ROOT, 'site')), accelerators: accelerators(p), kubernetes: kubernetes(p), docker: docker(p), clouds: clouds(p), services: await services(p, opts) };
  return Object.assign(s, profiles(s));
}

// ---- text ---------------------------------------------------------------------------------------------------------
const mark = b => (b ? '✓' : '·');
export function render(s) {
  const L = [], m = s.machine;
  L.push(`This machine: ${m.os}, ${m.arch}, ${m.cpus} CPUs, ${m.memGB} GB, Node.js ${m.node}`, '');
  L.push('Accelerators');
  if (!s.accelerators.found.length) L.push('  · none found');
  for (const a of s.accelerators.found) L.push(`  ✓ ${a.count} × ${a.sku} (${a.vendor}, ${a.tool}${a.driver ? `, driver ${a.driver}` : ''})${a.registryId ? ` → sizer chip ${a.registryId}` : ''}`);
  for (const t of s.accelerators.tried) L.push(`  ! ${t.tool} is installed but failed: ${t.error}`);
  const k = s.kubernetes;
  L.push('', 'Kubernetes', `  ${mark(k.reachable)} ${!k.kubectl ? 'no kubectl' : k.reachable ? `"${k.current}" answers (${k.server})` : k.current ? `"${k.current}" did not answer${k.error ? `: ${k.error}` : ''}` : 'no current context'}${k.contexts && k.contexts.length > 1 ? `; ${k.contexts.length} contexts` : ''}`);
  L.push('', 'Docker', `  ${mark(s.docker.running)} ${!s.docker.docker ? 'not installed' : s.docker.running ? `running (${s.docker.version})` : 'installed, not running'}`);
  L.push('', 'Cloud CLIs');
  if (!s.clouds.length) L.push('  · none (gcloud, aws, az)');
  for (const c of s.clouds) L.push(`  ${mark(c.signedIn)} ${c.cli}: ${c.signedIn ? 'signed in' : 'not signed in'}`);
  L.push('', 'Services on this machine');
  if (!s.services.length) L.push('  · none answered');
  for (const x of s.services) L.push(`  ✓ ${x.id} at ${x.url}: ${x.feeds}`);
  L.push('', 'Install');
  for (const p of s.profiles) L.push(`  ${p.id === s.recommended ? '→' : p.fits ? '✓' : '·'} ${p.id.padEnd(11)} ${p.why}`, `    ${p.command}${p.then ? `   then: ${p.then}` : ''}${p.needs ? `   needs: ${p.needs}` : ''}`);
  if (s.note) L.push('', s.note);
  L.push('', 'Nothing was installed or changed. The deploy page writes the options for a hub, a site or a cloud: https://hardikashah-eng.github.io/AIInfraTools/deploy/');
  return L.join('\n') + '\n';
}

// Every flag scan reads (the usage above, docs/DEPLOY.md, tests/scan.test.mjs; aiinfra.mjs passes the rest of the
// command line through and the MCP server reaches it through run_command with any args). Before, it looked each flag up
// with argv.indexOf, so `--host=10.0.0.5` scanned 127.0.0.1 and `--timeout-ms=200` waited 1500 ms, with exit 0; a
// misspelt flag, a bare argument and `--host` with no value after it were dropped the same way.
const BOOL = new Set(['json', 'help']), VALUE = new Set(['host', 'timeout-ms']);
function args(argv) {
  const o = {}, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { o.help = true; continue; }
    if (!a.startsWith('--')) { bad.push(`unexpected argument ${a}`); continue; }
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL.has(k)) { if (eq >= 0) bad.push(`--${k} takes no value`); else o[k] = true; continue; }
    if (!VALUE.has(k)) { bad.push(`unknown flag --${k}`); continue; }
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : '';
    if (v === '') bad.push(`--${k} needs a value`);
    else if (k in o) bad.push(`--${k} is given twice`);
    else o[k] = v;
  }
  if (bad.length) o.bad = bad;
  return o;
}
export async function main(argv, p = probe, log = s => process.stdout.write(s), err = s => process.stderr.write(s)) {
  const o = args(argv);
  if (o.help) { log(USAGE); return 0; }
  if (o.bad) { err(`aiinfra scan: ${o.bad.join('; ')}\n\n${USAGE}`); return 2; }
  const host = o.host || '127.0.0.1', timeoutMs = Number(o['timeout-ms'] || 1500);
  if (!/^[\w.:[\]-]+$/.test(host)) { err(`aiinfra scan: --host takes a host name or address (got ${JSON.stringify(host)})\n`); return 2; }
  if (!(timeoutMs > 0 && timeoutMs <= 30000)) { err('aiinfra scan: --timeout-ms takes 1 to 30000\n'); return 2; }
  const s = await scan(p, { host, timeoutMs });
  log(o.json ? JSON.stringify(s, null, 2) + '\n' : render(s));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => process.exit(c));
