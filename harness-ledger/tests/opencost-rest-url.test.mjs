// economics --opencost URL: what goes on the wire to OpenCost's /inferenceCost/total, and what an HTTP error reads as.
// The window can be an RFC 3339 range (OpenCost's API takes "start,end" timestamps as well as "7d"; RFC 3339 section
// 5.6 allows a "+hh:mm" offset). In a query string "+" reads as a space and "&" starts a new parameter (WHATWG URL
// Standard, application/x-www-form-urlencoded parsing), so the value has to be percent-encoded. The OpenCost answer
// served here is the fixture other tests use (OpenCost's docs/inference-cost-tracking.md example).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'tools', 'harness-ledger.mjs');
const ANSWER = fs.readFileSync(path.join(HERE, 'fixtures', 'opencost-inference-total.json'), 'utf8');

// A local OpenCost stand-in: records each request URL and answers with `status` (the fixture on 200, an HTML page otherwise)
async function opencost(status) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (status === 200) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(ANSWER); return; }
    res.writeHead(status, { 'content-type': 'text/html' }); res.end('<html><body><h1>Service Unavailable</h1></body></html>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
// The CLI runs in a child process so the server in this one can answer it
const run = args => new Promise(resolve => {
  execFile(process.execPath, [CLI, 'economics', '--demo', '--days', '30', ...args], { encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
});

test('--opencost-window reaches OpenCost as one value: a "+" offset and an "&" are not read as a space or a new parameter', async () => {
  const oc = await opencost(200);
  try {
    for (const w of ['2026-11-19T00:00:00+05:30,2026-11-26T00:00:00+05:30', '7d&costBasis=list', '7d']) {
      oc.seen.length = 0;
      const r = await run(['--opencost', oc.url, '--opencost-model', 'Qwen/Qwen3-32B', '--opencost-window', w]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /OpenCost allocation cost for Qwen\/Qwen3-32B/);
      assert.equal(oc.seen.length, 1);
      const q = new URL(oc.seen[0], oc.url);
      assert.equal(q.pathname, '/inferenceCost/total');
      assert.equal(q.searchParams.get('window'), w, oc.seen[0]);
      assert.deepEqual(q.searchParams.getAll('costBasis'), ['allocation'], 'the window adds no parameter');
      assert.equal(q.searchParams.get('aggregate'), 'model_name,namespace');
    }
  } finally { await oc.close(); }
});

test('an HTTP error from OpenCost says its status, not a JSON parse error about the error page', async () => {
  for (const status of [503, 404]) {
    const oc = await opencost(status);
    try {
      const r = await run(['--opencost', `${oc.url}/`, '--opencost-model', 'Qwen/Qwen3-32B']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, new RegExp(`opencost: HTTP ${status}\\b.*/inferenceCost/total`), r.stderr);
      assert.doesNotMatch(r.stderr, /JSON|Unexpected token/, r.stderr);
      assert.equal(r.stdout, '');
    } finally { await oc.close(); }
  }
});
