// --engine-metrics URL: an HTTP error answer is reported by its status, not read as metrics text. A 503 or 404 page has
// no vllm:/sglang: series, so before this fix it failed as "no prefix-cache metrics in URL" and hid the status.
// The engine here is a local node:http server; the metrics text is the demo engine's (src/workload-demo.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mixedWorkload, demoEngineMetrics } from '../src/workload-demo.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
// async, not spawnSync: the fake engine answers from this process's event loop
const run = (...a) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [CLI, ...a]); let stdout = '', stderr = '';
  p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
  p.on('error', reject); p.on('close', status => resolve({ status, stdout, stderr }));
});
const callsFile = () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hl-em-')), 'calls.jsonl');
  fs.writeFileSync(f, mixedWorkload().map(c => JSON.stringify(c)).join('\n') + '\n');
  return f;
};
// A fake engine: answers each path with [status, body]; records the paths asked for
async function engine(routes) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    const [status, body] = routes[req.url] || [404, 'Not Found'];
    res.writeHead(status, { 'content-type': 'text/plain' }); res.end(body);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise(r => srv.close(r)) };
}

test('--engine-metrics URL: a 503 is reported as HTTP 503, not as "no prefix-cache metrics"', async () => {
  const E = await engine({ '/metrics': [503, '<html><body><h1>503 Service Unavailable</h1></body></html>'] });
  try {
    const p = await run('doctor', callsFile(), '--engine-metrics', E.url);
    assert.equal(p.status, 1, p.stderr);
    assert.match(p.stderr, /--engine-metrics: HTTP 503 Service Unavailable from http:\/\/127\.0\.0\.1:\d+\/metrics/);
    assert.doesNotMatch(p.stderr, /no prefix-cache metrics/);
    assert.deepEqual(E.seen, ['/metrics']);
  } finally { await E.close(); }
});

test('--engine-metrics URL: a 404 (wrong port or path) names the status and the URL it asked', async () => {
  const E = await engine({});
  try {
    const p = await run('doctor', callsFile(), '--engine-metrics', `${E.url}/v1/`);
    assert.equal(p.status, 1, p.stderr);
    assert.match(p.stderr, /HTTP 404 Not Found from http:\/\/127\.0\.0\.1:\d+\/v1\/metrics/);
  } finally { await E.close(); }
});

test('--engine-metrics URL: a 200 with metrics still reads; a 200 without them still says no prefix-cache metrics', async () => {
  const E = await engine({ '/metrics': [200, demoEngineMetrics()], '/other/metrics': [200, '# no engine series here\nup 1\n'] });
  try {
    let p = await run('doctor', callsFile(), '--engine-metrics', `${E.url}/metrics`, '--json');
    assert.equal(p.status, 0, p.stderr);
    assert.ok(JSON.parse(p.stdout).server.hitRate >= 0);
    p = await run('doctor', callsFile(), '--engine-metrics', `${E.url}/other`);
    assert.equal(p.status, 1); assert.match(p.stderr, /no prefix-cache metrics/);
  } finally { await E.close(); }
});

test('--engine-metrics URL: nothing listening is reported with the URL, not a bare "fetch failed"', async () => {
  const E = await engine({}); const { url } = E; await E.close();
  const p = await run('doctor', callsFile(), '--engine-metrics', url);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /--engine-metrics: cannot reach http:\/\/127\.0\.0\.1:\d+\/metrics \(ECONNREFUSED\)/);
});

test('--engine-metrics URL: user:password in the URL is not echoed in the error', async () => {
  const E = await engine({ '/metrics': [503, 'down'] });
  try {
    const p = await run('doctor', callsFile(), '--engine-metrics', E.url.replace('//', '//scraper:hunter2@'));
    assert.equal(p.status, 1);
    assert.match(p.stderr, /--engine-metrics: cannot reach http:\/\/127\.0\.0\.1:\d+\/metrics/);
    assert.doesNotMatch(p.stderr, /hunter2|scraper/);
  } finally { await E.close(); }
});
