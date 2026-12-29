// aiinfra airgap: the chart, ready for an air-gapped cluster. Everything is read from the chart, so these tests fail
// when the chart gains an image, a ClusterRole rule, a port or a values key that the bundle doesn't carry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Airgap from '../bin/airgap.mjs';
import { TOOLS } from '../bin/aiinfra.mjs';
import { CATALOG } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHART = path.join(ROOT, 'deploy', 'helm', 'aiinfratools');
const chart = Airgap.readChart(CHART);
const REG = 'registry.corp.example/aiinfra';
const p = Airgap.plan({ registry: REG }, chart);

test('values.yaml is read as dotted scalars; flow maps and lists are skipped', () => {
  const v = Airgap.scalars('a:\n  b: "x"   # note\n  c:\n    d: 1\n  e: { f: 2 }\n  - item\ng: \'y\'\n');
  assert.deepEqual(v, { 'a.b': 'x', 'a.c.d': '1', g: 'y' });
  assert.equal(chart.values['image.registry'], 'ghcr.io/hardikashah-eng');
  assert.match(chart.values['grafana.image'], /^aiinfratools-grafana:\d/);
  assert.match(chart.chart.appVersion, /^\d+\.\d+\.\d+/);
});

test('every image the chart runs is in the bundle, and every one is pulled from the private registry', () => {
  // the templates name images only through ait.image or a values key: a hard-coded image would escape the bundle
  for (const [f, text] of Object.entries(chart.templates)) {
    for (const m of text.matchAll(/^\s*image:\s*(.+)$/gm)) assert.match(m[1], /^\{\{ (include "ait\.image" \(list \. \.Values\.[a-zA-Z]+\.image\)|include "ait\.grafanaImage" \.|\.Values\.[a-zA-Z]+\.image) \}\}$/, `${f}: ${m[1]}`);
  }
  const keys = Object.keys(chart.values).filter(k => /^[a-zA-Z]+\.image$/.test(k)).sort();
  assert.deepEqual(keys, ['collector.image', 'fleetops.image', 'grafana.image', 'web.image']);
  assert.deepEqual(p.images.map(i => i.id).sort(), ['collector', 'fleetops', 'grafana', 'web']);
  for (const i of p.images) assert.ok(i.to.startsWith(`${REG}/`), i.to);
  assert.equal(p.images.find(i => i.id === 'fleetops').to, `${REG}/aiinfratools-fleetops:${chart.chart.appVersion}`);
  assert.equal(p.images.find(i => i.id === 'collector').to, `${REG}/prom/prometheus:${chart.values['collector.image'].split(':')[1]}`);
  // Grafana's plugin is baked in, so nothing is downloaded at start
  const g = p.images.find(i => i.id === 'grafana');
  assert.equal(g.from, `ghcr.io/hardikashah-eng/${chart.values['grafana.image']}`); assert.equal(g.to, `${REG}/${chart.values['grafana.image']}`, 'its own tag, whatever --tag says');
  assert.equal(chart.values['grafana.plugins'], '');
  assert.match(fs.readFileSync(path.join(ROOT, 'deploy/grafana/Dockerfile'), 'utf8'), /GF_PATHS_PLUGINS=\/opt\/grafana-plugins/, 'not under /var/lib/grafana, where the chart mounts a volume');
  assert.ok(chart.templates['grafana.yaml'].includes('mountPath: /var/lib/grafana }'), 'the volume the Dockerfile works around');
  assert.equal(Airgap.plan({ registry: REG, tag: 'sha-abc123' }, chart).images[0].to, `${REG}/aiinfratools-fleetops:sha-abc123`);
});

test('the values file sets only keys the chart has, and points every image at the private registry', () => {
  const ours = Airgap.scalars(p.valuesFile);
  for (const k of Object.keys(ours)) assert.ok(k in chart.values, `values-airgap.yaml sets ${k}, which values.yaml doesn't have`);
  assert.deepEqual(ours, {
    'image.registry': REG, 'image.tag': chart.chart.appVersion, 'image.pullPolicy': 'IfNotPresent',
    'fleetops.egressAllow': '*.svc.cluster.local', // Grafana follows image.registry
    'collector.image': p.images.find(i => i.id === 'collector').to,
  });
});

test('the security sheet is the chart\'s own: every ClusterRole rule and container port', () => {
  const ruleCount = Object.values(chart.templates).reduce((n, t) => n + (t.match(/apiGroups:/g) || []).length, 0);
  assert.equal(p.rbac.length, ruleCount);
  assert.deepEqual(p.rbac.map(r => `${r.role}:${r.apiGroups}:${r.verbs}`), ['cluster-watcher:core:get,list,watch', 'cluster-watcher:resource.k8s.io:get,list', 'collector:core:get,list,watch', 'fleetops:core:get,list,watch', 'fleetops:resource.k8s.io:get,list']);
  assert.ok(p.rbac.every(r => r.verbs.every(v => ['get', 'list', 'watch'].includes(v))), 'read-only roles');
  const portCount = Object.values(chart.templates).reduce((n, t) => n + (t.match(/containerPort:/g) || []).length, 0);
  assert.equal(p.ports.length, portCount); assert.ok(p.ports.some(x => x.component === 'fleetops' && x.port === 9400));
  const sheet = Airgap.securitySheet(p);
  for (const s of ['## What runs', '## Ports', '## Egress', '## Kubernetes permissions', '## Privileges', '## What is stored']) assert.ok(sheet.includes(s), s);
  for (const i of p.images) assert.ok(sheet.includes(i.to));
  assert.match(sheet, /CAP_SYSLOG/); assert.match(sheet, /request-content attributes are dropped/);
});

test('mirror.sh: valid bash, every image saved, checked and pushed; the registry and tag are validated', () => {
  const sh = Airgap.mirrorScript(p);
  const r = spawnSync('bash', ['-n'], { input: sh, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const i of p.images) { assert.ok(sh.includes(`docker save -o images/${i.id}.tar '${i.to}'`)); assert.ok(sh.includes(`docker push '${i.to}'`)); }
  assert.match(sh, /sha256sum -c SHA256SUMS/);
  assert.ok(!/\bdocker push\b/.test(sh.split('push)')[0]), 'nothing is pushed on the connected side');
  for (const bad of ['', 'Registry.Corp/x', 'reg.example/a b', "reg.example/x';rm -rf /;'", 'https://reg.example/x']) assert.throws(() => Airgap.plan({ registry: bad }, chart), /--registry/, bad);
  assert.throws(() => Airgap.plan({ registry: REG, tag: 'v1;ls' }, chart), /--tag/);
  assert.doesNotThrow(() => Airgap.plan({ registry: 'harbor.corp.example:5443/ai-infra/tools' }, chart));
});

test('aiinfra airgap writes the bundle to a new directory and never over another', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ait-airgap-')), 'bundle');
  let out = '';
  assert.equal(Airgap.main(['--registry', REG, '--out', dir], s => { out += s; }), 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['SECURITY-SHEET.md', 'bundle.json', 'mirror.sh', 'values-airgap.yaml']);
  assert.ok(fs.statSync(path.join(dir, 'mirror.sh')).mode & 0o100, 'mirror.sh is executable');
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  assert.equal(b.chart.package, `aiinfratools-${chart.chart.version}.tgz`); assert.equal(b.images.length, 4);
  assert.match(out, /Next: read mirror\.sh and SECURITY-SHEET\.md/);
  let err = '';
  assert.equal(Airgap.main(['--registry', REG, '--out', dir], () => {}, s => { err += s; }), 2);
  assert.match(err, /is not empty/);
  assert.equal(Airgap.main([], () => {}, () => {}), 2, '--registry is required');
  out = ''; assert.equal(Airgap.main(['--registry', REG, '--json'], s => { out += s; }), 0);
  assert.equal(JSON.parse(out).written, null, 'without --out nothing is written');
  assert.equal(TOOLS.airgap.file, 'bin/airgap.mjs');
  assert.equal(CATALOG.airgap, 'run_command');
});

test('helm renders the chart with values-airgap.yaml, every image from the private registry', { skip: spawnSync('helm', ['version'], { encoding: 'utf8' }).status !== 0 && 'helm is not installed here (CI\'s chart job has it)' }, () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ait-airgap-')), 'values-airgap.yaml');
  fs.writeFileSync(f, p.valuesFile);
  const r = spawnSync('helm', ['template', 'ait', CHART, '-f', f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const images = [...r.stdout.matchAll(/^\s*image:\s*"?([^"\s]+)"?/gm)].map(m => m[1]);
  assert.ok(images.length >= 4);
  for (const i of images) assert.ok(i.startsWith(`${REG}/`), i);
  assert.ok(images.includes(`${REG}/${chart.values['grafana.image']}`), 'Grafana with its plugin baked in');
  // so Grafana is told to download none; only someone who sets grafana.plugins gets the variable
  assert.doesNotMatch(r.stdout, /GF_INSTALL_PLUGINS/);
  const own = spawnSync('helm', ['template', 'ait', CHART, '-f', f, '--set', 'grafana.plugins=some-plugin 1.0.0'], { encoding: 'utf8' });
  assert.match(own.stdout, /name: GF_INSTALL_PLUGINS, value: "some-plugin 1\.0\.0"/);
});
