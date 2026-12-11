// Infrascry: the hosted page runs the same engine as the CLI (parity on every saved query), the build is up to date,
// CORS for the query routes is off by default and exact when on, and the page and the --html export carry the name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { MemStore } from '../src/memstore.mjs';
import * as G from '../src/ingest.mjs';
import * as Sec from '../src/security.mjs';
import { run } from '../src/query/engine.mjs';
import { listSaved, savedTree } from '../src/query/saved.mjs';
import { answer } from '../src/query/handle.mjs';
import { loadExample } from '../src/query/example.mjs';
import { loadRecords } from '../src/query/load.mjs';
import { uiServer } from '../src/query/api.mjs';
import { parseOrigins, originsFrom } from '../src/query/cors.mjs';
import { NAME, TAGLINE, PAGES_URL, QUERY_HTML, PAGE_CSP, SCRIPT, pageHtml, resultHtml } from '../src/query/page.mjs';
import { build, bundle, OUT, CSP } from '../build-infrascry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const PARAMS = { gpu_blast_radius: { node: 'sd-gpu-01', gpu: '0' } };
const same = r => ({ columns: r.columns, rows: r.rows, status: r.status, warnings: r.warnings, clock: r.clock, grain: r.grain });

let jsonl;
const disk = () => { if (!jsonl) { jsonl = new DataStore(tmp('infrascry-')); loadExample(jsonl); } return jsonl; };
// the bundled engine exactly as the page carries it, run in a fresh context with only what a browser provides
function pageEngine() {
  const win = {};
  vm.runInNewContext(bundle(), { window: win, URL, structuredClone, Date, Math, JSON, Object, Array, Number, String, Set, Map });
  return win.InfrascryEngine;
}

test('parity: every saved query gives the same rows on the page (bundled, in memory) as on the CLI (JSONL store)', () => {
  const engine = pageEngine(), mem = new MemStore();
  loadRecords(mem, JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records);
  for (const s of listSaved()) {
    const params = PARAMS[s.name] || {};
    const cli = run(disk(), savedTree(s.name, Object.assign(Object.create(null), params)));
    const inMem = run(mem, savedTree(s.name, Object.assign(Object.create(null), params)));
    const r = engine.call('POST', '/api/fleet-query/saved', JSON.stringify({ name: s.name, params }));
    assert.equal(r.status, 200, `${s.name}: ${r.body}`);
    const page = JSON.parse(r.body);
    assert.deepEqual(same(inMem), same(cli), `${s.name}: memory store = JSONL store`);
    assert.deepEqual(same(page), same(cli), `${s.name}: the page = the CLI`);
  }
  // a text query and an error with its position, through the page's routes
  const text = JSON.stringify({ query: 'FROM log | SINCE 1d | SUMMARIZE n = count() BY severity | SORT severity' });
  const ok = JSON.parse(engine.call('POST', '/api/fleet-query', text).body);
  assert.ok(ok.rows.length >= 2);
  assert.deepEqual(ok.rows, JSON.parse(answer(disk(), 'POST', '/api/fleet-query', text).body).rows);
  const bad = engine.call('POST', '/api/fleet-query', JSON.stringify({ query: 'FROM log |\n| WHERE' }));
  assert.equal(bad.status, 400);
  assert.ok(JSON.parse(bad.body).line >= 1);
  const schema = JSON.parse(engine.call('GET', '/api/fleet-query/schema', '').body);
  assert.equal(schema.store, undefined, 'the hosted page names no store path');
  assert.equal(schema.datasets.filter(d => d.coverage).length, 12);
  assert.equal(engine.call('GET', '/api/elsewhere', '').status, 404);
});

test('dist/infrascry/index.html is what build-infrascry.mjs builds (run npm run build in fleetops/)', () => {
  const html = build();
  assert.equal(fs.readFileSync(OUT, 'utf8'), html, 'dist/infrascry/index.html is out of date: run npm run build in fleetops/');
  assert.match(html, /<html lang="en" data-mode="hosted">/);
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${CSP.replace(/'/g, '&#39;')}">`));
  assert.ok(html.includes(`<title>${NAME}: ${TAGLINE}</title>`));
  assert.ok(html.includes('id="srv"') && html.includes('Use the demo fleet'), 'Connect asks for the server and a token');
  assert.ok(!/<\/script/i.test(bundle()), 'the engine closes no script tag');
  assert.ok(!html.includes('aiinfra-tools-menu'), 'the side menu is added by the site build, not here');
});

test('the name is in one place; the page and the --html export carry it; time columns say UTC', () => {
  assert.equal(NAME, 'Infrascry');
  assert.ok(QUERY_HTML.includes(`<title>${NAME}: `) && QUERY_HTML.includes(`<h1>${NAME}</h1>`));
  assert.ok(pageHtml({ hosted: true }).includes(`<h2>Connect ${NAME} to your fleetops</h2>`));
  assert.ok(SCRIPT.includes("c.time?'UTC':"), 'the page labels a time column UTC, the way its cells show it');
  const r = { text: 'FROM log', clock: { at: 1796083200, from: 'latest log record' }, grain: 'one meaningful log line', status: 'complete', warnings: [], stats: { scanned: 1, rows: 1, elapsedMs: 0 },
    columns: [{ name: 't', type: 'number', unit: 'epoch s', time: true }, { name: 'tempC', type: 'number', unit: '°C' }], rows: [{ t: 1796083200, tempC: 71 }] };
  const h = resultHtml(r);
  assert.ok(h.includes(`<title>${NAME} result</title>`) && h.includes(`<h1>${NAME} <small class="tag">`));
  assert.ok(h.includes('t<span class="u">UTC</span>') && h.includes('tempC<span class="u">°C</span>') && !h.includes('epoch s'));
  assert.equal(r.columns[0].unit, 'epoch s', 'the JSON result keeps the store\'s unit');
});

test('the server\'s page carries the side menu, linking to the hosted tools, allowed by hash', () => {
  assert.ok(QUERY_HTML.includes(`<script data-root="${PAGES_URL}" data-current="infrascry">`));
  assert.equal(QUERY_HTML.split('aiinfra-tools-menu').length - 1, 1);
  const hashes = PAGE_CSP.match(/script-src ([^;]+);/)[1].split(' ');
  assert.equal(hashes.length, 2, 'the page script and the menu script');
  assert.equal(PAGE_CSP.match(/style-src ([^;]+);/)[1].split(' ').length, 2, 'the page style and the menu\'s shadow-root style');
  assert.match(PAGE_CSP, /connect-src 'self'/);
});

// ---- CORS -------------------------------------------------------------------------------------------------------

test('CORS origins: exact origins only, never a wildcard', () => {
  assert.deepEqual(parseOrigins(['https://hardikashah-eng.github.io/', 'http://localhost:8080,https://A.example']), ['https://hardikashah-eng.github.io', 'http://localhost:8080', 'https://a.example']);
  assert.deepEqual(parseOrigins([undefined, true, '']), []);
  for (const bad of ['*', 'null', 'https://a.example/path', 'a.example', 'ftp://a.example', 'https://a.example?x=1']) assert.throws(() => parseOrigins(bad), /--cors-origin/, bad);
  assert.deepEqual(originsFrom(['https://a.example'], 'https://b.example, https://a.example'), ['https://a.example', 'https://b.example']);
  assert.deepEqual(originsFrom(undefined, undefined), []);
  assert.throws(() => originsFrom(['https://ok.example'], '*'), /wildcard/);
});

async function withServer(make, fn) {
  const srv = make();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try { await fn(base); } finally { await new Promise(r => srv.close(r)); }
}
const ALLOWED = 'https://hardikashah-eng.github.io', OTHER = 'https://evil.example';
const preflight = (base, origin, extra = {}) => fetch(base + '/api/fleet-query', { method: 'OPTIONS', headers: Object.assign({ origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' }, extra) });
const post = (base, origin, token) => fetch(base + '/api/fleet-query', { method: 'POST', headers: Object.assign({ origin, 'content-type': 'application/json' }, token ? { authorization: `Bearer ${token}` } : {}), body: JSON.stringify({ query: 'FROM log | SINCE 1d | SUMMARIZE n = count()' }) });

test('CORS is off by default: no Access-Control headers at all', async () => {
  const store = new MemStore(); loadRecords(store, JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records);
  await withServer(() => uiServer(store), async base => {
    const p = await preflight(base, ALLOWED);
    assert.equal(p.status, 204);
    assert.equal(p.headers.get('access-control-allow-origin'), null);
    const r = await post(base, ALLOWED);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  });
});

test('CORS on: the named origin gets the headers on the preflight and the query routes; others and other routes do not', async () => {
  const store = new MemStore(); loadRecords(store, JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records);
  const f = path.join(tmp('infrascry-tok-'), 't.jsonl'), token = Sec.addToken(f, { name: 'r', roles: ['read'], tenant: '*' }).token, tokens = Sec.loadTokens(f);
  for (const make of [() => uiServer(store, { tokens, corsOrigins: [ALLOWED] }), () => G.server(new G.Pipeline(store, { batch: 1e6 }), { tokens, store, corsOrigins: [ALLOWED] })]) {
    await withServer(make, async base => {
      const p = await preflight(base, ALLOWED);
      assert.equal(p.status, 204);
      assert.equal(p.headers.get('access-control-allow-origin'), ALLOWED);
      assert.match(p.headers.get('access-control-allow-methods'), /POST/);
      assert.match(p.headers.get('access-control-allow-headers'), /Authorization/);
      assert.match(p.headers.get('vary'), /Origin/);
      assert.equal(p.headers.get('access-control-allow-private-network'), null, 'only when the preflight asks');
      const pna = await preflight(base, ALLOWED, { 'access-control-request-private-network': 'true' });
      assert.equal(pna.headers.get('access-control-allow-private-network'), 'true');
      const evil = await preflight(base, OTHER, { 'access-control-request-private-network': 'true' });
      assert.equal(evil.headers.get('access-control-allow-origin'), null);
      assert.equal(evil.headers.get('access-control-allow-private-network'), null);
      // the actual requests: the token is still required, and the 401 is readable by the allowed page
      const anon = await post(base, ALLOWED);
      assert.equal(anon.status, 401);
      assert.equal(anon.headers.get('access-control-allow-origin'), ALLOWED);
      const ok = await post(base, ALLOWED, token);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('access-control-allow-origin'), ALLOWED);
      assert.equal((await ok.json()).rows[0].n, 8);
      assert.equal((await post(base, OTHER, token)).headers.get('access-control-allow-origin'), null);
      const sch = await fetch(base + '/api/fleet-query/schema', { headers: { origin: ALLOWED, authorization: `Bearer ${token}` } });
      assert.equal(sch.headers.get('access-control-allow-origin'), ALLOWED);
      // other routes never get CORS
      const health = await fetch(base + '/healthz', { headers: { origin: ALLOWED } });
      assert.equal(health.headers.get('access-control-allow-origin'), null);
      const other = await fetch(base + '/api/summary', { method: 'OPTIONS', headers: { origin: ALLOWED } });
      assert.equal(other.headers.get('access-control-allow-origin'), null);
    });
  }
});

test('fleetops query ui and serve refuse a wildcard origin at startup', () => {
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fleetops.mjs'), ...a], { encoding: 'utf8', timeout: 20000 });
  for (const area of [['query', 'ui'], ['serve']]) {
    const r = cli(...area, '--store', path.join(tmp('infrascry-cli-'), 's'), '--port', '0', '--cors-origin', '*');
    assert.notEqual(r.status, 0, area.join(' '));
    assert.match(r.stderr, /wildcard/, area.join(' '));
  }
  const env = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fleetops.mjs'), 'query', 'ui', '--store', path.join(tmp('infrascry-cli-'), 's'), '--port', '0'], { encoding: 'utf8', timeout: 20000, env: Object.assign({}, process.env, { FLEETOPS_CORS_ORIGINS: 'https://a.example,*' }) });
  assert.notEqual(env.status, 0);
  assert.match(env.stderr, /wildcard/);
});

test('offline snapshot uses a distinct local store, validates atomically, never falls back to demo', () => {
  const engine = pageEngine();
  const query = JSON.stringify({ query: 'FROM serving | SUMMARIZE n = count()' });
  const call = (body, local) => JSON.parse(engine.call('POST', '/api/fleet-query', body, local).body);
  const demo = call(query, false);
  assert.throws(() => call(query, true), /Open a snapshot/);
  const t = 1796083500;
  const rec = { t, pool: 'private-pool', site: 'private', region: 'eu-west', rate: 10, ttftP99: 1 };
  assert.equal(engine.loadSnapshot({version: 1, records: {serving: [rec]}}).serving, 1);
  assert.equal(call(query, true).rows[0].n, 1);
  const scoped = JSON.stringify({ query: 'FROM serving | SUMMARIZE n = count()', scope: {from:t, to:t+1, servingRegion:'eu-west'} });
  assert.equal(call(scoped, true).rows[0].n, 1);
  assert.deepEqual(call(query, false).rows, demo.rows);
  assert.throws(() => engine.loadSnapshot({records: {serving: [{ t }]}}), /pool is required/);
  assert.throws(() => engine.loadSnapshot({records: {invented: [rec]}}), /Unknown dataset/);
  assert.equal(call(query, true).rows[0].n, 1);
  engine.clearSnapshot();
  assert.throws(() => call(query, true), /Open a snapshot/);
});

test('snapshot exporter requires dates; time bounds, version, and input limits are enforced', async () => {
  const { makeSnapshot, snapshotRecords, SNAPSHOT_MAX_RECORDS } = await import('../src/query/snapshot.mjs');
  const mem = new MemStore();
  mem.append('serving', [1, 2, 3].map(t => ({ t, pool: 'a' })));
  assert.throws(() => makeSnapshot(mem, 2, 2), /valid --from/);
  const s = makeSnapshot(mem, 1, 3);
  assert.equal(s.version, 1);
  assert.deepEqual(s.records.serving.map(r => r.t), [1,2]);
  assert.throws(() => snapshotRecords({records: {serving: Array(SNAPSHOT_MAX_RECORDS+1).fill({t:1,pool:'a'})}}), /50,000/);
  assert.throws(() => snapshotRecords({version:2, records:s.records}), /version 1/);
  assert.throws(() => makeSnapshot(mem, 4, 5), /no records/);
});
