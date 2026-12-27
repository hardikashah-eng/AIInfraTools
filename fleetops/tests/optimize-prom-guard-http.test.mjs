// A Prometheus guard that Prometheus refuses (bad PromQL: HTTP 400 with status "error"), or that a proxy answers with
// an HTML error page, is "the guard could not be read" with the HTTP status and Prometheus' own error, not "no value
// from Prometheus … waiting for data" (which waited forever on a typo) and not a JSON parse error.
// Error format: https://prometheus.io/docs/prometheus/latest/querying/api/#format-overview
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DataStore } from '../src/store.mjs';
import * as O from '../src/optimize.mjs';
import { Store } from '../../gpu-health/src/actions.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-promguard-'));

// A stand-in Prometheus: /api/v1/query answers by the query text.
async function prometheus() {
  const srv = http.createServer((q, r) => {
    const query = new URL(q.url, 'http://x').searchParams.get('query');
    if (query === 'ttft_p99') { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [0, '0.4'] }] } })); return; }
    if (query === 'no_series') { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [] } })); return; }
    if (query.startsWith('sum(')) { r.writeHead(400, { 'content-type': 'application/json' }); r.end(JSON.stringify({ status: 'error', errorType: 'bad_data', error: 'invalid parameter "query": 1:5: parse error: unclosed left parenthesis' })); return; }
    r.writeHead(503, { 'content-type': 'text/html' }); r.end('<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>');
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

test('promGuard: a query Prometheus refuses (HTTP 400 bad_data) is an unreadable guard, not "no value"', async () => {
  const { srv, url } = await prometheus();
  try {
    const g = await O.promGuard({ prometheus: url, query: 'sum(rate(vllm:time_to_first_token_seconds_sum[5m]', limit: 1 });
    assert.equal(g.ok, null);
    assert.match(g.error, /HTTP 400 \(bad_data: invalid parameter "query".*unclosed left parenthesis\)/);
    assert.doesNotMatch(g.note, /no value/);
  } finally { srv.close(); }
});

test('promGuard: an HTML error page from a proxy is reported by status, not thrown as a JSON parse error', async () => {
  const { srv, url } = await prometheus();
  try {
    const g = await O.promGuard({ prometheus: url, query: 'down', limit: 1 });
    assert.equal(g.ok, null);
    assert.match(g.error, /HTTP 503/);
  } finally { srv.close(); }
});

test('promGuard: a Prometheus that is not listening is an unreadable guard naming the cause', async () => {
  const srv = http.createServer(); await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${srv.address().port}`; await new Promise(ok => srv.close(ok));
  const g = await O.promGuard({ prometheus: url, query: 'up', limit: 1 });
  assert.equal(g.ok, null); assert.match(g.error, /could not reach Prometheus: ECONNREFUSED/);
});

test('promGuard: a readable guard still passes, and an empty result is still "no value" (waiting for data)', async () => {
  const { srv, url } = await prometheus();
  try {
    const g = await O.promGuard({ prometheus: url, query: 'ttft_p99', limit: 1 });
    assert.equal(g.ok, true); assert.equal(g.value, 0.4);
    const e = await O.promGuard({ prometheus: url, query: 'no_series', limit: 1 });
    assert.equal(e.ok, null); assert.equal(e.error, undefined); assert.match(e.note, /no value from Prometheus/);
  } finally { srv.close(); }
});

test('promGuard: an answer with status "error" from a custom fetcher is an unreadable guard', async () => {
  const g = await O.promGuard({ prometheus: 'http://127.0.0.1:9090', query: 'up', limit: 1 }, { fetcher: async () => ({ status: 'error', errorType: 'timeout', error: 'query timed out in expression evaluation' }) });
  assert.equal(g.ok, null); assert.match(g.error, /timeout: query timed out/);
});

test('optimize advance: a guard Prometheus refuses neither verifies, rolls back nor says it is waiting for data', async () => {
  const { srv, url } = await prometheus();
  try {
    const s = new DataStore(tmp()), state = tmp();
    const cand = [{ id: 'c', resource: 'job:embed', title: 'scale-in embed', savingsWeekly: 9, risk: 'low', protected: false, slo: {}, change: { action: 'scale-in', job: 'embed', namespace: 'serving', replicasNow: 2, replicasTarget: 1 } }];
    const plan = O.planRollout(O.select(cand, {}), { id: 'p', guards: { 'job:embed': { prometheus: url, query: 'sum(rate(ttft[5m]', limit: 1 } }, bakeS: 60 });
    const ids = O.enqueue(plan, state, 1000);
    new Store(state).approve(ids[0], 'ana', 1000);
    await O.advance(plan, { store: s, stateDir: state, now: 1010 });
    const r = await O.advance(plan, { store: s, stateDir: state, now: 1100 });
    assert.equal(plan.stages[0].status, 'applied');
    assert.notEqual(plan.status, 'rolled-back');
    assert.match(r.log[0], /could not be read: Prometheus answered HTTP 400 \(bad_data/);
    assert.doesNotMatch(r.log[0], /waiting for data/);
  } finally { srv.close(); }
});
