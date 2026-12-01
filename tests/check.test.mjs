// deploy/cloud/check.sh against stand-ins: fleetops, Grafana, the pages and a GPU exporter as local HTTP servers, and a
// docker that answers for the collector container. Each failure found on a real Lambda VM (2026-11-30) must show up
// as a FAIL: a plugin that doesn't support the running Grafana, a collector that can't read its config, no data.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { satisfies } from '../deploy/cloud/grafana-check.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const serve = handler => new Promise(res => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => res(s)); });
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

async function world({ grafana = '11.6.16', pluginDep = '>=11.6.11-0 <12 || >=12.2.5-0', dsOk = true, records = 3, serving = 2, gateway = 1, collectorLog = 'level=info msg="Server is ready"', collector = 'running 0', exporter = true } = {}) {
  const now = () => Math.floor(Date.now() / 1000);
  const fo = await serve((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/healthz') return res.end('ok');
    if (!req.headers.authorization) { res.writeHead(401); return res.end(); }
    if (u.pathname === '/api/query') {
      const k = u.searchParams.get('kind'), n = { device: records, serving, gateway }[k] || 0;
      return json(res, 200, Array.from({ length: n }, (_, i) => ({ t: now(), site: 'ci-vm', node: 'ci-vm', gpu: String(i), vendor: i % 2 ? 'amd' : 'nvidia', pool: 'llama31-8b', model: 'gpt-5-mini' })));
    }
    json(res, 200, {});
  });
  const gf = await serve((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/health') return json(res, 200, { version: grafana, database: 'ok' });
    if (req.headers.authorization !== 'Basic ' + Buffer.from('admin:pw').toString('base64')) { res.writeHead(401); return res.end(); }
    if (u.pathname === '/api/plugins') return json(res, 200, [{ id: 'yesoreyeram-infinity-datasource', info: { version: '4.1.8' } }]);
    if (u.pathname === '/api/plugins/yesoreyeram-infinity-datasource/settings') return json(res, 200, { info: { version: '4.1.8' }, dependencies: { grafanaDependency: pluginDep } });
    if (u.pathname === '/api/datasources/uid/fleetops/health') return json(res, dsOk ? 200 : 400, { status: dsOk ? 'OK' : 'ERROR', message: dsOk ? 'ok' : 'unauthorized' });
    if (u.pathname === '/api/search') return json(res, 200, [{ title: 'fleetops' }]);
    res.writeHead(404); res.end();
  });
  // pages as large as the real ones (the Sizer is ~180 KB, FleetScope ~650 KB): a check that stops reading at the
  // first match must not turn a page that loads into a FAIL (curl | grep -q under pipefail did, in CI)
  const big = '<!doctype html><html><body>' + 'x'.repeat(700000) + '</body></html>';
  const web = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(big); });
  // the exporter must be on :9400 or :5000 (where the collector looks); skip when this machine already uses both
  let exp = null;
  if (exporter) for (const p of [9400, 5000]) { try { exp = await new Promise((res, rej) => { const s = http.createServer((q, r) => r.end('# TYPE DCGM_FI_DEV_GPU_TEMP gauge\n' + 'DCGM_FI_DEV_GPU_TEMP{gpu="0"} 50\n'.repeat(20000))); s.once('error', rej); s.listen(p, '127.0.0.1', () => res(s)); }); break; } catch { /* in use */ } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-')), env = path.join(dir, '.env');
  fs.writeFileSync(env, `FLEETOPS_PORT=${fo.address().port}\nGRAFANA_PORT=${gf.address().port}\nWEB_PORT=${web.address().port}\nFLEETOPS_READ_TOKEN=fo_read\nGRAFANA_ADMIN_PASSWORD=pw\n`);
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\ncase "$1" in inspect) echo '${collector}';; logs) echo '${collectorLog}';; esac\n`, { mode: 0o755 });
  const run = () => new Promise(res => {
    const p = spawn(path.join(ROOT, 'deploy/cloud/check.sh'), ['vm', '--site', 'ci-vm', '--wait', '0'], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AIINFRATOOLS_COMPOSE_ENV: env } });
    let out = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (out += d)); p.on('close', code => res({ code, out }));
  });
  const close = () => [fo, gf, web, exp].filter(Boolean).forEach(s => s.close());
  return { run, close, exporterUp: !!exp };
}

test('check.sh: everything up and data flowing → all PASS, exit 0', async () => {
  const w = await world();
  try {
    const r = await w.run();
    assert.equal(r.code, 0, r.out);
    for (const s of [/PASS\s+fleetops\s+answers/, /PASS\s+fleetops\s+refuses a request without a token/, /PASS\s+grafana\s+plugins support this Grafana/, /PASS\s+pages\s+.*\/sizer\//, /PASS\s+pages\s+.*\/fleetscope\//, /PASS\s+collector\s+running, no errors/, /PASS\s+data flowing\s+3 device records from site ci-vm .*vendor: amd,nvidia/, /PASS\s+vllm\s+2 serving records .*pool: llama31-8b/, /PASS\s+litellm\s+1 gateway records .*model: gpt-5-mini/, /all good/]) assert.match(r.out, s);
    if (w.exporterUp) assert.match(r.out, /PASS\s+gpu exporter/);
  } finally { w.close(); }
});

test('check.sh: the failures seen on the Lambda VM each show up as FAIL', async () => {
  let w = await world({ grafana: '11.3.0', pluginDep: '>=11.6.11-0 <12 || >=12.2.5-0' });   // Infinity 4.x on Grafana 11.3
  try { const r = await w.run(); assert.equal(r.code, 1); assert.match(r.out, /FAIL\s+grafana\s+.*needs Grafana >=11\.6\.11/); } finally { w.close(); }
  w = await world({ collectorLog: 'time=… level=ERROR msg="Error loading config" err="open /etc/collector/prometheus.yml: permission denied"' });
  try { const r = await w.run(); assert.equal(r.code, 1); assert.match(r.out, /FAIL\s+collector\s+.*permission denied/); } finally { w.close(); }
  w = await world({ collector: 'restarting 4' });
  try { const r = await w.run(); assert.match(r.out, /FAIL\s+collector\s+container is restarting/); } finally { w.close(); }
  w = await world({ dsOk: false });
  try { const r = await w.run(); assert.match(r.out, /FAIL\s+grafana\s+.*data source fleetops/); } finally { w.close(); }
  // no vLLM or LiteLLM on this machine and no records from them: a WARN, not a failure (CI runs both for real)
  w = await world({ serving: 0, gateway: 0 });
  try { const r = await w.run(); assert.equal(r.code, 0, r.out); assert.match(r.out, /WARN\s+vllm\s+no serving records .*no vLLM answers on :8000/); assert.match(r.out, /WARN\s+litellm\s+no gateway records/); } finally { w.close(); }
  w = await world({ records: 0 });
  try { const r = await w.run(); if (w.exporterUp) { assert.equal(r.code, 1); assert.match(r.out, /FAIL\s+data flowing\s+no device records from site ci-vm/); } } finally { w.close(); }
});

test('grafana-check: plugin ranges as Grafana plugins write them', () => {
  const R = '>=11.6.11-0 <12 || >=12.0.10-0 <12.1 || >=12.1.7-0 <12.2 || >=12.2.5-0';
  for (const [v, ok] of [['11.3.0', false], ['11.6.10', false], ['11.6.16', true], ['12.0.9', false], ['12.0.10', true], ['12.1.6', false], ['12.2.5', true], ['13.3.2', true]]) assert.equal(satisfies(v, R), ok, v);
  assert.ok(satisfies('10.4.8', '^10.4.0') && !satisfies('11.0.0', '^10.4.0') && satisfies('11.6.16', '>=11.6.0-0'));
  assert.throws(() => satisfies('11.6.0', 'about 11'), /can't read range part/);
});
