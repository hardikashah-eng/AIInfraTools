#!/usr/bin/env node
// aiinfra doctor: is every signal arriving at fleetops, from every GPU node? After `aiinfra up` (or any install), it
// checks the server answers, the token works, and each feed is fresh: GPU metrics (the collector), GPU inventory and
// NIC counters (the node agent), the kernel log, and Kubernetes (fleetops reading the cluster). Then it lists the
// GPU nodes a feed misses. Every problem comes with the command that fixes it. Read-only.
//
//   aiinfra doctor [--url http://127.0.0.1:9400] [--token T | FLEETOPS_TOKEN] [--k8s [--namespace aiinfratools]] [--json]
//
// The token: --token, FLEETOPS_TOKEN, the single-machine install's tokens file, or with --k8s the chart's Secret
// (read with kubectl, never printed). --k8s without --url port-forwards to the fleetops Service for the check.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// where the single-machine install keeps its tokens: the repository in a clone, ~/.aiinfratools/compose from npm
const COMPOSE = process.env.AIINFRATOOLS_COMPOSE_DIR
  || (fs.existsSync(path.join(ROOT, 'deploy', 'web', 'Dockerfile')) ? path.join(ROOT, 'fleetops', 'deploy', 'compose')
    : path.join(process.env.AIINFRATOOLS_STATE || path.join(os.homedir(), '.aiinfratools'), 'compose'));
const USAGE = `aiinfra doctor [--url URL] [--token T] [--k8s [--namespace NS]] [--json]
  checks that fleetops answers and that GPU metrics, GPU inventory, NIC counters, the kernel log and Kubernetes
  arrive from every GPU node; each problem comes with its fix. Exit 1 when something is broken, 2 on an argument
  it cannot read.
`;
const MIN = 60, HOUR = 3600;
const ago = s => (s < 90 ? `${Math.round(s)} s` : s < 2 * HOUR ? `${Math.round(s / MIN)} min` : s < 2 * 86400 ? `${Math.round(s / HOUR)} h` : `${Math.round(s / 86400)} d`);
const has = (sum, kind, re) => Object.keys((sum[kind] || {}).sources || {}).some(s => re.test(s));

// The feeds, judged from /api/summary plus the nodes seen recently in each. Pure: → [{ name, status, detail, fix }]
// status: ok | warn | fail | skip. `recent` = { metricNodes, agentNodes, k8sGpuNodes } (sets of node names).
export function judge(sum, recent, { now = Date.now() / 1000, k8s = false } = {}) {
  const out = [], add = (name, status, detail, fix) => out.push({ name, status, detail, ...(fix ? { fix } : {}) });
  const dev = sum.device;
  // `aiinfra up --demo`: synthetic records (source "demo") in the store. A hub with nothing else collects nothing on
  // purpose, so the feeds are not judged; mixed with real records, say so.
  const demo = ['device', 'job'].some(k => ((sum[k] || {}).sources || {}).demo);
  if (demo) {
    const n = Object.values(sum).reduce((s, k) => s + (((k || {}).sources || {}).demo || 0), 0);
    if (dev && Object.keys(dev.sources).every(s => s === 'demo')) {
      add('Demo data', 'ok', `${Object.values(sum).reduce((s, k) => s + ((k || {}).records || 0), 0)} synthetic records, newest GPU sample ${ago(now - dev.to)} old`);
      add('Your own GPUs', 'skip', `not collected: this is a demo hub. For real: ${k8s ? 'aiinfra down k8s, then aiinfra up k8s' : 'aiinfra down vm && docker volume rm fleetops_fleetops-data && aiinfra up vm'}`);
      return out;
    }
    add('Demo data', 'warn', `${n} synthetic records are in the store beside real ones`, 'start over without them: aiinfra down, delete the store\'s volume, aiinfra up');
  }
  if (!dev) add('GPU metrics', 'fail', 'no GPU samples yet', k8s
    ? 'kubectl -n NS logs deploy/collector; is a GPU exporter running? (GPU Operator: dcgm-exporter; GKE: managed DCGM)'
    : 'docker logs aiinfratools-collector; start NVIDIA\'s exporter: docker run -d --gpus all -p 9400:9400 nvcr.io/nvidia/k8s/dcgm-exporter:4.2.3-4.1.3-ubuntu22.04 (move fleetops off 9400 first)');
  else if (now - dev.to > 10 * MIN) add('GPU metrics', 'warn', `last sample ${ago(now - dev.to)} ago`, 'the collector stopped sending: check its logs, and that the hub URL and collector token are right');
  else add('GPU metrics', 'ok', `${recent.metricNodes.size} node(s), last sample ${ago(now - dev.to)} ago`);

  const inv = sum.inventory, agentInv = has(sum, 'inventory', /^(nvidia-smi|amd-smi)/);
  const agentFix = k8s ? 'kubectl -n NS get ds node-agent; kubectl -n NS logs ds/node-agent (pod security must allow it: see nodeAgent in values.yaml)' : 'docker logs aiinfratools-node-agent (or rerun aiinfra up vm)';
  if (!inv || !agentInv) add('GPU inventory (UUID, PCI, serial)', 'warn', 'nothing from nvidia-smi or amd-smi yet: kernel faults (by PCI address) cannot be tied to a GPU UUID', agentFix);
  else add('GPU inventory (UUID, PCI, serial)', recent.agentNodes.size ? 'ok' : 'warn', `${recent.agentNodes.size} node(s) in the last hour`, recent.agentNodes.size ? null : agentFix);

  add('NIC and InfiniBand counters', sum.port ? 'ok' : 'skip', sum.port ? `last ${ago(now - sum.port.to)} ago` : 'none (fine without RDMA NICs; the node agent sends them where they exist)');
  add('Kernel log (XID, AER, NVLink)', has(sum, 'log', /^kernel$/) ? 'ok' : 'warn',
    has(sum, 'log', /^kernel$/) ? `${sum.log.sources.kernel} line(s) kept` : 'none yet: quiet kernels have nothing to say, but check the node agent reads it',
    has(sum, 'log', /^kernel$/) ? null : `${agentFix}; kernelLog needs CAP_SYSLOG (nodeAgent.kernelLog)`);

  const kube = has(sum, 'placement', /^kubernetes/) || has(sum, 'inventory', /^kubernetes/);
  if (k8s || kube) {
    const last = Math.max(...['placement', 'inventory', 'change', 'log'].map(k => (sum[k] && Object.keys(sum[k].sources).some(s => /^kubernetes/.test(s)) ? sum[k].to : 0)));
    if (!kube) add('Kubernetes (nodes, pods, events, DRA)', 'warn', 'fleetops is not reading the cluster', 'helm upgrade … --set fleetops.watchKubernetes=120 (the chart default); check kubectl -n NS logs deploy/fleetops for "k8s:" lines');
    else add('Kubernetes (nodes, pods, events, DRA)', now - last > 15 * MIN ? 'warn' : 'ok', `last read ${ago(now - last)} ago`, now - last > 15 * MIN ? 'kubectl -n NS logs deploy/fleetops | grep k8s: (RBAC: the fleetops ServiceAccount lists nodes, pods, events)' : null);
  }

  // coverage: GPU nodes one feed sees and another does not
  const gpuNodes = new Set([...recent.metricNodes, ...recent.agentNodes, ...recent.k8sGpuNodes]);
  const missing = (set, label, fix) => {
    const m = [...gpuNodes].filter(n => !set.has(n)).sort();
    if (gpuNodes.size && m.length) add(`Coverage: ${label}`, 'warn', `${m.length} of ${gpuNodes.size} GPU node(s) missing: ${m.slice(0, 8).join(', ')}${m.length > 8 ? ', …' : ''}`, fix);
  };
  if (dev) missing(recent.metricNodes, 'GPU metrics', 'no GPU exporter answers on those nodes (or it is not scraped): kubectl get pods -A -o wide | grep -i dcgm');
  if (agentInv) missing(recent.agentNodes, 'node agent', `${agentFix}; a node with a taint the agent does not tolerate: add it to nodeAgent.tolerations`);
  return out;
}

const tokenFile = () => { try { return (fs.readFileSync(path.join(COMPOSE, 'tokens.txt'), 'utf8').match(/^admin=(\S+)/m) || [])[1]; } catch { return undefined; } };
const composePort = () => { try { return (fs.readFileSync(path.join(COMPOSE, '.env'), 'utf8').match(/^FLEETOPS_PORT=(\d+)/m) || [])[1]; } catch { return undefined; } };
function k8sToken(ns) {
  const r = spawnSync('kubectl', ['-n', ns, 'get', 'secret', 'fleetops-tokens', '-o', 'jsonpath={.data.admin}'], { encoding: 'utf8', timeout: 20000 });
  return r.status === 0 && r.stdout ? Buffer.from(r.stdout, 'base64').toString('utf8').trim() : undefined;
}
// kubectl port-forward to the fleetops Service on a free local port → { url, stop }
function portForward(ns) {
  return new Promise((resolve, reject) => {
    const p = spawn('kubectl', ['-n', ns, 'port-forward', 'svc/fleetops', ':9400'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error(`kubectl port-forward to svc/fleetops in ${ns} did not start: ${err.trim() || 'timed out'}`)); }, 20000);
    p.stderr.on('data', d => { err += d; });
    p.stdout.on('data', d => { const m = String(d).match(/127\.0\.0\.1:(\d+)/); if (m) { clearTimeout(t); resolve({ url: `http://127.0.0.1:${m[1]}`, stop: () => p.kill() }); } });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('exit', c => { clearTimeout(t); reject(new Error(`kubectl port-forward exited (${c}): ${err.trim()}`)); });
  });
}

// Every flag doctor reads (the usage above, bin/up.mjs's next step, site/deploy/options.mjs's DOCTOR_FLAGS, the docs and
// tests; the MCP server has no doctor tool). Before, `--url=URL`, `--token=T` and `--namespace=NS` were not found by
// argv.indexOf, so doctor checked http://127.0.0.1:9400 with the local tokens file (or, with --k8s, the Secret and
// Service in namespace aiinfratools): a verdict on the wrong fleetops. A misspelt flag, a bare argument and a value
// flag with nothing after it were dropped the same way.
const BOOL = new Set(['json', 'k8s', 'help']), VALUE = new Set(['url', 'token', 'namespace']);
export function args(argv) {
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

export async function run(argv, { log = s => process.stdout.write(s), err = s => process.stderr.write(s) } = {}) {
  const o = args(argv);
  if (o.help) { log(USAGE); return 0; }
  if (o.bad) { err(`aiinfra doctor: ${o.bad.join('; ')}\n\n${USAGE}`); return 2; }
  const json = !!o.json, k8s = !!o.k8s, ns = o.namespace || 'aiinfratools';
  let url = o.url, pf = null;
  const token = o.token || process.env.FLEETOPS_TOKEN || (k8s ? k8sToken(ns) : tokenFile());
  const checks = [], fail = (name, detail, fix) => checks.push({ name, status: 'fail', detail, fix });
  try {
    if (!url && k8s) { pf = await portForward(ns); url = pf.url; }
    url = (url || `http://127.0.0.1:${composePort() || 9400}`).replace(/\/$/, '');
    const get = async p => fetch(url + p, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(30000) });
    let r;
    try { r = await get('/healthz'); } catch (e) { r = { ok: false, status: e.cause?.code || e.name }; }
    if (!r.ok) fail('fleetops answers', `${url}/healthz: ${r.status}`, k8s ? `kubectl -n ${ns} get pods; kubectl -n ${ns} logs deploy/fleetops` : 'aiinfra up (or --url where fleetops listens; in a cluster add --k8s)');
    else {
      checks.push({ name: 'fleetops answers', status: 'ok', detail: url });
      r = await get('/api/summary');
      if (r.status === 401) fail('token', token ? 'the token was refused' : 'fleetops wants a token', k8s ? 'the chart keeps them in Secret fleetops-tokens (key admin)' : `--token, FLEETOPS_TOKEN, or ${path.join(COMPOSE, 'tokens.txt')} (admin=)`);
      else if (r.status === 403) fail('token', 'this token may not read the summary', 'use the admin token (an unscoped or infra token)');
      else if (!r.ok) fail('summary', `/api/summary: HTTP ${r.status}`, 'the fleetops logs say why');
      else {
        checks.push({ name: 'token', status: 'ok', detail: token ? 'accepted' : 'none needed (open server)' });
        const sum = await r.json(), now = Date.now() / 1000;
        const nodes = async (kind, from, where = []) => {
          const q = new URLSearchParams({ kind, from: String(Math.floor(from)), limit: '100000' });
          for (const w of where) q.append('where', w);
          const x = await get(`/api/query?${q}`);
          return new Set(x.ok ? (await x.json()).map(v => v.node).filter(Boolean) : []);
        };
        const smi = await nodes('inventory', now - HOUR, ['source=nvidia-smi']), amd = await nodes('inventory', now - HOUR, ['source=amd-smi']);
        const kubeInv = await nodes('inventory', now - HOUR, ['source=kubernetes']);
        const recent = { metricNodes: await nodes('device', now - 5 * MIN), agentNodes: new Set([...smi, ...amd]), k8sGpuNodes: kubeInv };
        checks.push(...judge(sum, recent, { now, k8s }).map(c => (c.fix ? Object.assign(c, { fix: c.fix.replace(/\bNS\b/g, ns) }) : c)));
      }
    }
  } catch (e) { fail('doctor', e.message); } finally { if (pf) pf.stop(); }
  const bad = checks.some(c => c.status === 'fail');
  if (json) { log(JSON.stringify({ url, ok: !bad, checks }, null, 2) + '\n'); return bad ? 1 : 0; }
  const mark = { ok: '✓', warn: '!', fail: '✗', skip: '–' }, w = Math.max(...checks.map(c => c.name.length));
  log(checks.map(c => `${mark[c.status]} ${c.name.padEnd(w)}  ${c.detail}${c.fix ? `\n  ${' '.repeat(w)}  fix: ${c.fix}` : ''}`).join('\n') + '\n');
  log(bad ? '\nbroken: fix the ✗ lines first\n' : checks.some(c => c.status === 'warn') ? '\nworking, with gaps (the ! lines)\n' : checks.some(c => c.name === 'Demo data') ? '\nthe demo hub works\n' : '\nall signals arriving\n');
  return bad ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) run(process.argv.slice(2)).then(c => process.exit(c));
