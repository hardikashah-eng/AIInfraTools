// The deploy targets (docs/DEPLOY.md) stay consistent with each other and with fleetops. Helm and Terraform themselves
// run in .github/workflows/deploy.yml (lint, render, validate, and a hybrid install on kind).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { stale } from '../deploy/helm/sync-files.mjs';
import { SITE_RE } from '../fleetops/src/ingest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CHART = 'deploy/helm/aiinfratools';

test('the chart carries the same Grafana provisioning and dashboard as the Docker install', () => {
  assert.deepEqual(stale(), [], 'run node deploy/helm/sync-files.mjs');
});

test('site names: the chart, the scripts and fleetops ingest accept the same ones', () => {
  const helper = read(`${CHART}/templates/_helpers.tpl`).match(/regexMatch "([^"]+)"/)[1];
  assert.equal(helper, SITE_RE.source, 'chart helper regex = fleetops SITE_RE');
  for (const ok of ['onprem-sd', 'gcp-us-central1', 'kind.site_1']) assert.ok(SITE_RE.test(ok), ok);
  for (const bad of ['', 'bad site', '-x', 'a/b', 'x'.repeat(65)]) assert.ok(!SITE_RE.test(bad), bad);
  assert.match(read(`${CHART}/templates/collector.yaml`), /X-Fleetops-Site/, 'the collector sends the header ingest reads');
});

test('the chart: every template file is referenced data, and hub and site defaults are what the docs say', () => {
  const values = read(`${CHART}/values.yaml`);
  for (const k of ['platform: generic', 'tag: ""', 'type: ClusterIP', 'size: 50Gi', 'keep: true']) assert.ok(values.includes(k), k);
  for (const f of fs.readdirSync(path.join(ROOT, CHART, 'files/grafana'))) assert.ok(read(`${CHART}/templates/grafana.yaml`).includes(`files/grafana/${f}`), f);
  // every .Values path the templates use exists in values.yaml (top-level and second-level keys)
  const used = new Set([...fs.readdirSync(path.join(ROOT, CHART, 'templates')).map(f => read(`${CHART}/templates/${f}`)).join('\n').matchAll(/\.Values\.([A-Za-z]+)(?:\.([A-Za-z]+))?/g)].map(m => m.slice(1).filter(Boolean).join('.')));
  const top = new Set([...values.matchAll(/^([A-Za-z]+):/gm)].map(m => m[1]));
  for (const u of used) {
    const [a, b] = u.split('.');
    assert.ok(top.has(a), `.Values.${a} is not in values.yaml`);
    if (b) assert.ok(new RegExp(`^${a}:[\\s\\S]*?^  ${b}:|^${a}:.*\\b${b}:`, 'm').test(values), `.Values.${u} is not in values.yaml`);
  }
});

test('up.sh and down.sh: valid bash, every target documented, bad input refused before touching anything', () => {
  for (const f of ['up.sh', 'down.sh', 'lib.sh']) execFileSync('bash', ['-n', path.join(ROOT, 'deploy/cloud', f)]);
  const up = path.join(ROOT, 'deploy/cloud/up.sh'), help = execFileSync(up, ['--help'], { encoding: 'utf8' });
  for (const t of ['gcp', 'aws', 'azure', 'k8s', 'vm']) assert.match(help, new RegExp(`up\\.sh ${t}\\b`), t);
  const env = { ...process.env, PATH: '/usr/bin:/bin', AIINFRATOOLS_STATE: fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ait-')) };
  const refuse = (args, re) => { const r = spawnSync(up, args, { encoding: 'utf8', env }); assert.notEqual(r.status, 0, args.join(' ')); assert.match(r.stderr, re, args.join(' ')); };
  refuse(['nowhere'], /unknown target/);
  refuse(['k8s', '--cluster', 'Bad_Name'], /--cluster must be/);
  refuse(['k8s', '--hub', 'https://hub.example.com'], /needs --hub-token/);
  refuse(['k8s', '--hub', 'not a url', '--hub-token', 'x'], /--hub is the hub/);
  refuse(['k8s', '--expose', 'everywhere'], /--expose private, internal or public/);
  refuse(['k8s', '--image-tag', 'a;b'], /--image-tag/);
});

test('up.sh vm on a GPU server: fleetops moves off a port dcgm-exporter already uses, and an explicit busy --port is refused', async () => {
  const srv = net.createServer(); const bound = await new Promise(r => { srv.once('error', () => r(false)); srv.listen(9400, '127.0.0.1', () => r(true)); });
  try {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-')); fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, AIINFRATOOLS_STATE: fs.mkdtempSync(path.join(os.tmpdir(), 'ait-')) };
    const up = path.join(ROOT, 'deploy/cloud/up.sh'), run = args => new Promise(res => { const p = spawn(up, args, { env }); let o = '', e = ''; p.stdout.on('data', d => (o += d)); p.stderr.on('data', d => (e += d)); p.on('close', c => res({ status: c, out: o, err: e })); });
    let r = await run(['vm', '--dry-run']);
    assert.equal(r.status, 0, r.err);
    if (bound) { assert.match(r.out, /port 9400 is in use .*fleetops listens on 9410/); assert.match(r.out, /install-docker\.sh --port 9410/); }
    else assert.match(r.out, /install-docker\.sh --port \d+/);
    r = await run(['vm', '--dry-run', '--port', 'abc']); assert.notEqual(r.status, 0); assert.match(r.err, /--port is a port number/);
    if (bound) { r = await run(['vm', '--dry-run', '--port', '9400']); assert.notEqual(r.status, 0); assert.match(r.err, /port 9400 is in use/); }
  } finally { srv.close(); }
});

test('up.sh vm --hub: the collector runs as this user, so it can read its private config folder and write its data', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-')), log = path.join(bin, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`, { mode: 0o755 });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-')), env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, AIINFRATOOLS_STATE: state };
  const r = spawnSync(path.join(ROOT, 'deploy/cloud/up.sh'), ['vm', '--site', 'lambda-1', '--hub', 'http://127.0.0.1:9420', '--hub-token', 'fo_test'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const conf = path.join(state, 'collector-lambda-1');
  assert.equal(fs.statSync(conf).mode & 0o777, 0o700, 'the folder with the token stays private');
  assert.ok(fs.statSync(path.join(conf, 'data')).isDirectory());
  assert.equal(fs.readFileSync(path.join(conf, 'token'), 'utf8'), 'fo_test');
  assert.match(fs.readFileSync(path.join(conf, 'prometheus.yml'), 'utf8'), /url: 'http:\/\/127\.0\.0\.1:9420\/api\/v1\/write'/);
  const run = fs.readFileSync(log, 'utf8').split('\n').find(l => l.startsWith('run '));
  assert.ok(run, 'docker run was called');
  assert.match(run, new RegExp(`--user ${process.getuid()}:${process.getgid()}`), 'runs as this user, not the image\'s nobody (2026-11-30: permission denied on prometheus.yml)');
  assert.ok(run.includes(`-v ${conf}/data:/data`) && !/aiinfratools-collector:\/data/.test(run), 'data in the private folder, not a root-owned named volume');
});

test('Terraform: each root passes only variables the shared module declares, and points at the chart', () => {
  const modVars = new Set([...read('deploy/terraform/modules/aiinfratools/variables.tf').matchAll(/^variable "([a-z_]+)"/gm)].map(m => m[1]));
  for (const r of ['gcp', 'aws', 'azure', 'existing-cluster']) {
    for (const f of ['main.tf', 'variables.tf', 'outputs.tf']) assert.ok(fs.existsSync(path.join(ROOT, 'deploy/terraform', r, f)), `${r}/${f}`);
    const block = read(`deploy/terraform/${r}/main.tf`).match(/module "aiinfratools" \{([\s\S]*?)\n\}/)[1];
    for (const [, k] of block.matchAll(/^\s+([a-z_]+)\s+=/gm)) if (!['source', 'depends_on'].includes(k)) assert.ok(modVars.has(k), `${r}: ${k} is not a module variable`);
    const rootVars = new Set([...read(`deploy/terraform/${r}/variables.tf`).matchAll(/^variable "([a-z_]+)"/gm)].map(m => m[1]));
    for (const [, v] of read(`deploy/terraform/${r}/main.tf`).matchAll(/var\.([a-z_]+)/g)) assert.ok(rootVars.has(v), `${r}: var.${v} undeclared`);
  }
  const chart = read('deploy/terraform/modules/aiinfratools/main.tf').match(/chart\s+= "\$\{path\.module\}\/([^"]+)"/)[1];
  assert.ok(fs.existsSync(path.join(ROOT, 'deploy/terraform/modules/aiinfratools', chart, 'Chart.yaml')));
});

test('docs/DEPLOY.md covers every target, hybrid and teardown', () => {
  const d = read('docs/DEPLOY.md');
  for (const s of ['up.sh gcp', 'up.sh aws', 'up.sh azure', 'up.sh k8s', 'up.sh vm', '--hub', 'down.sh', 'terraform', 'X-Fleetops-Site']) assert.ok(d.includes(s), s);
});
