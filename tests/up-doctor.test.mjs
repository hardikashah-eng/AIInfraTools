// aiinfra up (picks the target from what this machine has) and aiinfra doctor (is every feed arriving from every GPU
// node), against a real fleetops server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Up from '../bin/up.mjs';
import * as Doctor from '../bin/doctor.mjs';
import { openStore } from '../fleetops/src/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FO = path.join(ROOT, 'fleetops', 'tools', 'fleetops.mjs');
const probe = o => ({ has: c => (o.has || []).includes(c), context: () => o.context ?? null, reaches: () => !!o.reaches, docker: () => o.docker ?? null });

test('aiinfra up picks k8s when kubectl reaches a cluster, else vm with Docker, else says what to install', () => {
  assert.deepEqual(Up.detect(probe({ has: ['kubectl', 'docker'], context: 'coreweave-prod', reaches: true, docker: '27.1' })), { target: 'k8s', why: 'kubectl reaches cluster "coreweave-prod"' });
  const vm = Up.detect(probe({ has: ['kubectl', 'docker'], context: 'old-ctx', reaches: false, docker: '27.1' }));
  assert.equal(vm.target, 'vm'); assert.match(vm.why, /Docker 27\.1 runs here \(kubectl's context "old-ctx" did not answer\)/);
  const none = Up.detect(probe({}));
  assert.equal(none.target, null); assert.ok(none.next.some(x => /install\.sh/.test(x)) && none.next.some(x => /aiinfra up gcp/.test(x)));
});

test('aiinfra up hands the target and options to deploy/cloud/up.sh, and refuses what it cannot do here', () => {
  const calls = [], run = a => { calls.push(a); return { status: 0 }; }, quiet = { write() {} };
  const out = process.stdout.write, err = process.stderr.write; process.stdout.write = quiet.write; process.stderr.write = quiet.write;
  try {
    assert.equal(Up.main(['--dry-run'], probe({ has: ['kubectl'], context: 'c', reaches: true }), run), 0);
    assert.deepEqual(calls[0].slice(1), ['k8s', '--dry-run']); assert.match(calls[0][0], /deploy\/cloud\/up\.sh$/);
    assert.equal(Up.main(['gcp', '--region', 'us-east1'], probe({}), run), 0);
    assert.deepEqual(calls[1].slice(1), ['gcp', '--region', 'us-east1'], 'an explicit target skips detection');
    assert.equal(Up.main(['--detect'], probe({ has: ['docker'], docker: '27' }), run), 0); assert.equal(calls.length, 2, '--detect runs nothing');
    assert.equal(Up.main([], probe({}), run), 2, 'nothing to install onto');
  } finally { process.stdout.write = out; process.stderr.write = err; }
  // the real script, through the real CLI, against a stand-in kubectl and helm: a dry run prints the helm command,
  // with the node agent turned off when asked
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-up-bin-'));
  fs.writeFileSync(path.join(bin, 'kubectl'), '#!/bin/sh\ncase "$*" in "config current-context") echo test-ctx;; *) exit 0;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'helm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'up', 'k8s', '--dry-run', '--no-node-agent'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, AIINFRATOOLS_STATE: fs.mkdtempSync(path.join(os.tmpdir(), 'ait-st-')) } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /helm upgrade --install aiinfratools .* --set nodeAgent\.enabled=false/);
});

test('the npm package carries what aiinfra up needs (deploy/cloud and the chart), and the image carries the node agent', () => {
  const files = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).files;
  for (const f of ['deploy/cloud/', 'deploy/helm/']) assert.ok(files.includes(f), f);
  assert.match(fs.readFileSync(path.join(ROOT, 'fleetops', 'Dockerfile'), 'utf8'), /COPY fleetops\/tools .*\n[\s\S]*ethtool/);
  const chart = fs.readFileSync(path.join(ROOT, 'deploy/helm/aiinfratools/templates/node-agent.yaml'), 'utf8');
  assert.match(chart, /\/app\/fleetops\/tools\/node-agent\.sh/);
  assert.ok(fs.existsSync(path.join(ROOT, 'fleetops/tools/node-agent.sh')));
});

test('doctor judges each feed and names the GPU nodes a feed misses', () => {
  const now = 2e9, sum = {
    device: { records: 10, to: now - 30, sources: { 'remote-write:nvidia': 10 } },
    inventory: { records: 3, to: now - 100, sources: { 'nvidia-smi': 2, kubernetes: 1 } },
    log: { records: 2, to: now - 900, sources: { kernel: 2 } },
    placement: { records: 1, to: now - 60, sources: { kubernetes: 1 } },
  };
  const c = Doctor.judge(sum, { metricNodes: new Set(['g1', 'g2', 'g3']), agentNodes: new Set(['g1']), k8sGpuNodes: new Set(['g1', 'g2', 'g3', 'g4']) }, { now, k8s: true });
  const by = Object.fromEntries(c.map(x => [x.name, x]));
  assert.equal(by['GPU metrics'].status, 'ok');
  assert.equal(by['Kubernetes (nodes, pods, events, DRA)'].status, 'ok');
  assert.match(by['Coverage: GPU metrics'].detail, /1 of 4 GPU node\(s\) missing: g4/);
  assert.match(by['Coverage: node agent'].detail, /3 of 4 GPU node\(s\) missing: g2, g3, g4/);
  assert.equal(by['NIC and InfiniBand counters'].status, 'skip');
  const empty = Doctor.judge({}, { metricNodes: new Set(), agentNodes: new Set(), k8sGpuNodes: new Set() }, { now });
  assert.equal(empty.find(x => x.name === 'GPU metrics').status, 'fail');
  assert.match(empty.find(x => x.name === 'GPU metrics').fix, /dcgm-exporter/);
  const stale = Doctor.judge({ device: { to: now - 3600, sources: {} } }, { metricNodes: new Set(), agentNodes: new Set(), k8sGpuNodes: new Set() }, { now });
  assert.match(stale.find(x => x.name === 'GPU metrics').detail, /60 min ago/);
});

async function server(dir, tokens) {
  const port = 19500 + Math.floor(Math.random() * 400);
  const args = [FO, 'serve', '--port', String(port), '--host', '127.0.0.1', '--store', dir, ...(tokens ? ['--tokens', tokens] : [])];
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('serve did not start')), 15000); p.stdout.on('data', d => { if (/fleetops on http/.test(d)) { clearTimeout(t); res(); } }); });
  return { url: `http://127.0.0.1:${port}`, stop: () => p.kill() };
}

test('doctor against a live fleetops: feeds, coverage, a refused token, and nothing listening', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-doc-')), now = Math.floor(Date.now() / 1000);
  const store = await openStore(dir);
  store.append('device', ['g1', 'g2'].map(node => ({ t: now - 20, node, gpu: '0', sm: 0.5, source: 'remote-write:nvidia' })));
  store.append('inventory', [{ t: now - 60, node: 'g1', gpus: [{ gpu: '0', uuid: 'GPU-1', pci: '0000:18:00.0' }], source: 'nvidia-smi' }]);
  store.append('log', [{ t: now - 60, node: 'g1', code: 'xid79', class: 'bus', severity: 'hard', source: 'kernel' }]);
  const tf = path.join(dir, 'tokens.jsonl');
  const mk = (...a) => (spawnSync(process.execPath, [FO, 'token', 'create', '--tokens', tf, ...a], { encoding: 'utf8' }).stdout.match(/fo_[A-Za-z0-9_-]+/) || [])[0];
  const admin = mk('--name', 'admin', '--roles', 'read,admin'), tok = mk('--name', 'reader', '--roles', 'read', '--namespaces', 'team-a');
  assert.ok(admin && tok, 'tokens made');
  const srv = await server(dir, tf);
  try {
    let text = ''; const log = s => { text += s; };
    const code = await Doctor.run(['--url', srv.url, '--token', admin], { log });
    assert.equal(code, 0, text);
    assert.match(text, /✓ GPU metrics\s+2 node\(s\)/);
    assert.match(text, /! Coverage: node agent\s+1 of 2 GPU node\(s\) missing: g2/);
    assert.match(text, /✓ Kernel log/);
    assert.ok(!text.includes(admin), 'the token is never printed');
    text = ''; assert.equal(await Doctor.run(['--url', srv.url, '--token', 'fo_wrong'], { log }), 1); assert.match(text, /✗ token\s+the token was refused/);
    text = ''; assert.equal(await Doctor.run(['--url', srv.url, '--token', tok], { log }), 1); assert.match(text, /may not read the summary/);
    text = ''; assert.equal(await Doctor.run(['--url', srv.url, '--token', admin, '--json'], { log }), 0); assert.equal(JSON.parse(text).ok, true);
  } finally { srv.stop(); }
  let text = ''; assert.equal(await Doctor.run(['--url', 'http://127.0.0.1:9'], { log: s => { text += s; } }), 1);
  assert.match(text, /✗ fleetops answers/); assert.match(text, /fix: aiinfra up/);
});

// our Grafana image can't be pulled (once GRAFANA_IMAGE names Grafana's own, it can) and isn't on this machine
const FAIL_GRAFANA = 'case "$*" in *"pull --quiet grafana") grep -q "^GRAFANA_IMAGE=grafana/" "$AIINFRATOOLS_STATE/compose/.env" || exit 1;; "image inspect "*aiinfratools-grafana*) exit 1;; esac\n';
// install-docker.sh in a copy of the repository laid out as the npm package ships it (no deploy/web/Dockerfile) and
// as a clone (with it), against a docker that only records what it was asked
function dockerInstall({ clone, args = [], failGrafana = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-pkg-')), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-state-')), log = path.join(bin, 'docker.log');
  for (const f of ['package.json', 'fleetops/install', 'fleetops/deploy/docker-compose.yml', 'fleetops/deploy/grafana-dashboard.json', 'fleetops/deploy/compose/grafana/provisioning'])
    fs.cpSync(path.join(ROOT, f), path.join(root, f), { recursive: true });
  if (clone) { fs.mkdirSync(path.join(root, 'deploy/web'), { recursive: true }); fs.writeFileSync(path.join(root, 'deploy/web/Dockerfile'), 'FROM nginx\n'); }
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> '${log}'\n${failGrafana ? FAIL_GRAFANA : ''}exit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const r = spawnSync('bash', [path.join(root, 'fleetops/install/install-docker.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: state, AIINFRATOOLS_STATE: state, AIINFRATOOLS_COMPOSE_DIR: '' } });
  return { r, root, state, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('from the npm package, the single-machine install pulls the published images and keeps its tokens out of npm\'s cache', () => {
  const { r, root, state, calls } = dockerInstall({ clone: false });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const env = fs.readFileSync(path.join(state, 'compose', '.env'), 'utf8');
  assert.match(env, new RegExp(`^FLEETOPS_IMAGE=ghcr\\.io/hardikashah-eng/aiinfratools-fleetops:${version.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(env, new RegExp(`^WEB_IMAGE=ghcr\\.io/hardikashah-eng/aiinfratools-web:${version.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(env, /^GRAFANA_IMAGE=ghcr\.io\/hardikashah-eng\/aiinfratools-grafana:\d+\.\d+\.\d+-\d+\.\d+\.\d+$/m); assert.match(env, /^GRAFANA_PLUGINS=$/m, 'the plugin is in the image');
  assert.match(env, new RegExp(`^COMPOSE_STATE=${path.join(state, 'compose').replace(/[.]/g, '\\.')}$`, 'm'));
  assert.ok(fs.existsSync(path.join(state, 'compose', 'tokens.txt')), 'tokens in ~/.aiinfratools/compose');
  assert.ok(fs.existsSync(path.join(state, 'compose', 'grafana/provisioning/datasources/fleetops.yaml')), 'Grafana provisioning copied next to them');
  assert.ok(!fs.existsSync(path.join(root, 'fleetops/deploy/compose/tokens.txt')), 'nothing written inside the package');
  assert.match(calls, / pull --quiet fleetops web\n[\s\S]* pull --quiet grafana\n/); assert.match(calls, / up -d --no-build\n/); assert.doesNotMatch(calls, /--build\n/);
});

test('when our Grafana image cannot be pulled, the install falls back to Grafana\'s own and its plugin download', () => {
  const { r, state } = dockerInstall({ clone: false, failGrafana: true });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /using grafana\/grafana:\d+\.\d+\.\d+, which downloads its plugin/);
  const env = fs.readFileSync(path.join(state, 'compose', '.env'), 'utf8');
  assert.match(env, /^GRAFANA_IMAGE=grafana\/grafana:\d+\.\d+\.\d+$/m); assert.match(env, /^GRAFANA_PLUGINS=yesoreyeram-infinity-datasource \d+\.\d+\.\d+$/m);
  assert.ok(!fs.existsSync(path.join(state, 'compose', '.env.bak')), 'no copy of the secrets left behind');
});

test('--demo loads the demo inside the running container, and only when asked', () => {
  assert.match(dockerInstall({ clone: false, args: ['--demo'] }).calls, / exec -T fleetops sh -s\n/);
  assert.doesNotMatch(dockerInstall({ clone: false }).calls, / exec /);
});

test('load-demo.sh: fills an empty store, leaves one with records alone; doctor knows a demo hub', () => {
  // the script runs in the image at /app/fleetops with the store at /data: here, the same commands on a scratch store
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ait-ld-')), 'store');
  const sh = fs.readFileSync(path.join(ROOT, 'fleetops/install/load-demo.sh'), 'utf8').replaceAll('/data', dir);
  const go = () => spawnSync('sh', ['-s'], { input: sh, cwd: path.join(ROOT, 'fleetops'), encoding: 'utf8' });
  const sum = () => JSON.parse(spawnSync(process.execPath, [FO, 'data', 'summary', '--store', dir, '--json'], { encoding: 'utf8' }).stdout);
  let r = go(); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /demo loaded/);
  const a = sum(), kinds = a.summary || a.kinds || a;
  assert.ok(kinds.step.records > 5000, 'the training week'); assert.deepEqual(Object.keys(kinds.device.sources), ['demo']);
  r = go(); assert.equal(r.status, 0); assert.match(r.stdout, /demo not loaded, nothing changed/); assert.deepEqual(sum(), a);
  const none = { metricNodes: new Set(), agentNodes: new Set(), k8sGpuNodes: new Set() };
  const only = Doctor.judge(kinds, none, {}); assert.deepEqual(only.map(c => [c.name, c.status]), [['Demo data', 'ok'], ['Your own GPUs', 'skip']]);
  const mixed = Doctor.judge({ ...kinds, device: { ...kinds.device, sources: { demo: 5, 'remote-write:nvidia': 5 } } }, none, {});
  assert.equal(mixed[0].status, 'warn'); assert.ok(mixed.some(c => c.name === 'GPU metrics'), 'real records are judged as usual');
});

test('from a clone the single-machine install builds as before; --image-tag pulls; --build outside a clone is refused', () => {
  const c = dockerInstall({ clone: true });
  assert.equal(c.r.status, 0, c.r.stdout + c.r.stderr);
  assert.match(c.calls, / up -d --build\n/); assert.doesNotMatch(c.calls, / pull /);
  assert.match(fs.readFileSync(path.join(c.root, 'fleetops/deploy/compose/.env'), 'utf8'), /^FLEETOPS_IMAGE=fleetops:local$/m);
  const t = dockerInstall({ clone: true, args: ['--image-tag', '0.7.0'] });
  assert.match(t.calls, / up -d --no-build\n/);
  assert.match(fs.readFileSync(path.join(t.root, 'fleetops/deploy/compose/.env'), 'utf8'), /aiinfratools-fleetops:0\.7\.0$/m);
  const b = dockerInstall({ clone: false, args: ['--build'] });
  assert.equal(b.r.status, 1); assert.match(b.r.stderr, /--build needs a clone/);
});

test('aiinfra down runs down.sh for the target, and refuses an unknown one', async () => {
  const Down = await import('../bin/down.mjs');
  let ran = null;
  assert.equal(Down.main(['vm', '--dry-run'], a => { ran = a; return { status: 0 }; }), 0);
  assert.match(ran[0], /deploy\/cloud\/down\.sh$/); assert.deepEqual(ran.slice(1), ['vm', '--dry-run']);
  assert.equal(Down.main(['moon'], () => { throw new Error('must not run'); }), 2);
});
