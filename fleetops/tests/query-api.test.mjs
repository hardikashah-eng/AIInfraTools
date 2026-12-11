// The query layer over HTTP and in the browser: the API on `fleetops serve` and `fleetops query ui`, tenant scoping,
// the page's headers, and the standalone --html page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import * as G from '../src/ingest.mjs';
import * as Sec from '../src/security.mjs';
import { parse } from '../src/query/parse.mjs';
import { run } from '../src/query/engine.mjs';
import { scopedStore } from '../src/query/scoped-store.mjs';
import { schemaOf } from '../src/query/catalog.mjs';
import { uiServer, handleQueryApi, MAX_BODY } from '../src/query/api.mjs';
import { QUERY_HTML, PAGE_HEADERS, SCRIPT, resultHtml } from '../src/query/page.mjs';
import { loadExample } from '../src/query/example.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
let shared;
const fleet = () => { if (!shared) { shared = new DataStore(tmp('fq-api-')); loadExample(shared); } return shared; };
const CHAT = { owners: ['team-chat'] }, DATA = { owners: ['team-data'] }, POOL = { pools: ['chat-70b'] }, INFRA = { infra: true };
const q = (store, text, opts) => run(store, parse(text), opts);
const total = rows => rows.reduce((t, r) => t + r.n, 0);

// ---- the scoped view ----------------------------------------------------------------------------------------------

test('a scoped view holds only the tenant\'s records: rows, aggregates, summary and days', () => {
  const chat = scopedStore(fleet(), CHAT), data = scopedStore(fleet(), DATA);
  assert.equal(scopedStore(fleet(), '*'), fleet(), 'an unscoped token reads the store itself');
  assert.deepEqual([...new Set(chat.query('placement').map(p => p.owner))], ['team-chat']);
  assert.deepEqual([...new Set(data.query('placement').map(p => p.owner))], ['team-data']);
  const byOwner = s => q(s, 'FROM placement | SINCE 30d | SUMMARIZE n = count() BY owner').rows;
  assert.deepEqual(byOwner(chat), [{ owner: 'team-chat', n: 3 }]);
  assert.deepEqual(byOwner(data), [{ owner: 'team-data', n: 1 }]);
  assert.ok(byOwner(fleet()).length >= 6, 'unscoped sees every owner');
  // job records carry no owner: their placements say whose they are
  assert.deepEqual(q(data, 'FROM job | SINCE 30d | SELECT job').rows.map(r => r.job), ['batch-x']);
  assert.deepEqual(q(chat, 'FROM job | SINCE 30d | SELECT job').rows, []);
  // infrastructure kinds are infra-only; the summary is counted from what is visible
  const sum = chat.summary();
  assert.equal(sum.placement.records, 3);
  for (const k of ['log', 'device', 'inventory', 'finding', 'serving']) assert.equal(sum[k], undefined, k);
  assert.deepEqual(chat.days('log'), []);
  assert.ok(chat.days('placement').length >= 1);
  assert.ok(scopedStore(fleet(), INFRA).summary().log.records > 0);
});

test('a FOLLOW hop to a record the tenant may not see finds nothing (unknown), the same as a missing one', () => {
  // the node's inventory is infrastructure: a team scope reaches the pod's GPUs, but not the node record behind them
  const text = 'FROM placement | SINCE 30d | WHERE pod = "chat-a" | FOLLOW gpus AS g | FOLLOW node AS i | SELECT g.gpu, i.sku, i.certainty';
  const all = q(fleet(), text).rows, chat = q(scopedStore(fleet(), CHAT), text).rows, infra = q(scopedStore(fleet(), { owners: ['team-chat'], infra: true }), text).rows;
  assert.ok(all.length >= 1 && all.every(r => r['i.sku'] && r['i.certainty'] !== 'unknown'), 'unscoped: the node is known');
  assert.deepEqual(chat.map(r => r['g.gpu']), all.map(r => r['g.gpu']), 'the pod\'s own GPUs are its own');
  for (const r of chat) { assert.equal(r['i.sku'] ?? null, null); assert.equal(r['i.certainty'], 'unknown'); }
  assert.deepEqual(infra, all, 'the team scope with infra sees the node');
  // a pool hop with no visible window reads exactly like a pool with no window at all
  const pool = q(scopedStore(fleet(), CHAT), 'FROM placement | SINCE 30d | WHERE pod = "chat-a" | FOLLOW pool AS s | SELECT s.t, s.certainty').rows;
  assert.ok(pool.length && pool.every(r => r['s.t'] == null && r['s.certainty'] === 'unknown'));
});

test('the schema of a scoped view counts only the tenant\'s records', () => {
  const s = schemaOf(scopedStore(fleet(), CHAT));
  const cov = Object.fromEntries(s.datasets.map(d => [d.name, d.coverage]));
  assert.equal(cov.placement.records, 3);
  assert.equal(cov.log, null);
  assert.ok(s.absent.includes('log') && s.absent.includes('device'));
  assert.equal(schemaOf(fleet()).datasets.find(d => d.name === 'placement').coverage.records, 8);
});

// ---- the handler ----------------------------------------------------------------------------------------------------

const who = (tenant, roles = ['read']) => ({ name: 't', roles, tenant });
const call = (w, method, url, body) => {
  const r = handleQueryApi(fleet(), w, method, url, body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
  return Object.assign(r, { json: r.type === 'application/json' ? JSON.parse(r.body) : null });
};

test('handler: text, tree, explain, saved, schema; errors carry line and column; budgets can only be lowered', () => {
  const a = call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM log | SINCE 1d | WHERE severity = "hard" | SUMMARIZE n = count() BY node | SORT n DESC' });
  assert.equal(a.status, 200);
  assert.equal(a.json.rows[0].node, 'sd-gpu-01');
  const tree = a.json.query;
  const b = call(who('*'), 'POST', '/api/fleet-query', { query: tree });
  assert.deepEqual(b.json.rows, a.json.rows, 'the JSON tree gives the same rows as the text');
  const e = call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM log\n| SINCE 1d\n| WHERE =' });
  assert.equal(e.status, 400);
  assert.deepEqual([e.json.line, e.json.column], [3, 9]);
  assert.match(e.json.error, /unexpected/);
  const x = call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM log | SINCE 1d', explain: true, maxRows: 999999, maxScan: 1e12, deadlineMs: 1e9 });
  assert.equal(x.status, 200);
  assert.ok(x.json.budgets.maxRows <= 10000 && x.json.budgets.maxScan <= 2000000 && x.json.budgets.deadlineMs <= 10000, 'a client cannot raise a budget');
  assert.equal(call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM log | SINCE 1d', explain: true, maxRows: 5 }).json.budgets.maxRows, 5);
  const over = call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM device | SINCE 30d | SUMMARIZE n = count()', maxScan: 5 });
  assert.equal(over.status, 422);
  assert.ok(!('rows' in over.json), 'over budget: an error, never a partial aggregate');
  const s = call(who('*'), 'POST', '/api/fleet-query/saved', { name: 'gpu_blast_radius', params: { node: 'sd-gpu-01', gpu: '0' } });
  assert.equal(s.status, 200);
  assert.ok(s.json.rows.some(r => r['h.pod'] === 'chat-a'));
  assert.equal(call(who('*'), 'POST', '/api/fleet-query/saved', { name: 'no_such' }).status, 400);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query/saved', { name: 'gpu_blast_radius', params: {} }).status, 400, 'a required parameter is missing');
  assert.equal(call(who('*'), 'GET', '/api/fleet-query/saved').json.length >= 12, true);
  const sch = call(who('*'), 'GET', '/api/fleet-query/schema?dataset=log');
  assert.equal(sch.json.datasets.length, 1);
  assert.equal(sch.json.store, fleet().dir);
  assert.equal(call(who('*'), 'GET', '/api/fleet-query/schema?dataset=nope').status, 400);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query', 'not json').status, 400);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query', [1]).status, 400);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query', {}).status, 400);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query', { query: 'FROM log | SINCE 1d', at: 'yesterday' }).status, 400);
  assert.equal(call(who('*'), 'GET', '/api/fleet-query').status, 405);
  assert.equal(call(who('*'), 'POST', '/api/fleet-query/schema').status, 405);
  assert.equal(call(who('*'), 'GET', '/api/fleet-query/other').status, 404);
  assert.equal(handleQueryApi(fleet(), who('*'), 'GET', '/api/summary', null), null, 'not one of these routes');
  assert.equal(call(who('*', ['ingest']), 'POST', '/api/fleet-query', { query: 'FROM log' }).status, 403);
});

test('handler: a scoped token sees its own records, and not the server\'s store path', () => {
  const r = call(who(CHAT), 'POST', '/api/fleet-query', { query: 'FROM placement | SINCE 30d | SUMMARIZE n = count() BY owner' });
  assert.deepEqual(r.json.rows, [{ owner: 'team-chat', n: 3 }]);
  const logs = call(who(CHAT), 'POST', '/api/fleet-query', { query: 'FROM log | SINCE 30d | SUMMARIZE n = count()' });
  assert.equal(logs.status, 200);
  assert.equal(total(logs.json.rows), 0, 'infra records are not there for a team scope');
  const sch = call(who(CHAT), 'GET', '/api/fleet-query/schema');
  assert.equal(sch.json.store, undefined);
  assert.equal(sch.json.datasets.find(d => d.name === 'placement').coverage.records, 3);
  const pool = call(who(POOL), 'POST', '/api/fleet-query', { query: 'FROM serving | SINCE 1d | SUMMARIZE n = count() BY pool' });
  assert.deepEqual(pool.json.rows.map(x => x.pool), ['chat-70b'], 'a pool scope sees its own pool, not embed');
  const f = call(who(CHAT), 'POST', '/api/fleet-query/saved', { name: 'critical_findings' });
  assert.equal(f.status, 200);
  assert.deepEqual(f.json.rows, [], 'findings are infra-only');
  assert.ok(call(who(INFRA), 'POST', '/api/fleet-query/saved', { name: 'critical_findings' }).json.rows.length > 0);
});

// ---- over HTTP --------------------------------------------------------------------------------------------------------

async function withServer(make, fn) {
  const srv = make();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try { await fn(base); } finally { await new Promise(r => srv.close(r)); }
}
function tokensFile() {
  const f = path.join(tmp('fq-tok-'), 'tokens.jsonl'), t = {};
  t.all = Sec.addToken(f, { name: 'all', roles: ['read'], tenant: '*' }).token;
  t.chat = Sec.addToken(f, { name: 'chat', roles: ['read'], tenant: CHAT }).token;
  t.data = Sec.addToken(f, { name: 'data', roles: ['read'], tenant: DATA }).token;
  t.ingest = Sec.addToken(f, { name: 'ingest', roles: ['ingest'], tenant: '*' }).token;
  return { tokens: Sec.loadTokens(f), t };
}
const post = (base, p, body, token, raw) => fetch(base + p, { method: 'POST', body: raw ?? JSON.stringify(body), headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: `Bearer ${token}` } : {}) });

test('fleetops serve: /query without a token, the API with one; roles, tenants, audit, 413', async () => {
  const { tokens, t } = tokensFile(), store = fleet(), audited = [];
  await withServer(() => G.server(new G.Pipeline(store, { batch: 1e6 }), { tokens, audit: e => audited.push(e) }), async base => {
    const page = await fetch(base + '/query');
    assert.equal(page.status, 200);
    for (const [k, v] of Object.entries(PAGE_HEADERS)) assert.equal(page.headers.get(k), v, k);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'; script-src 'sha256-[^']+'( 'sha256-[^']+')*; style-src 'sha256-[^']+'( 'sha256-[^']+')*; connect-src 'self'/);
    const html = await page.text();
    assert.equal(html, QUERY_HTML);
    for (const s of ['sd-gpu-01', 'chat-a', 'team-chat', store.dir]) assert.ok(!html.includes(s), `the page carries no store data (${s})`);
    const body = { query: 'FROM placement | SINCE 30d | SUMMARIZE n = count() BY owner | SORT owner' };
    assert.equal((await post(base, '/api/fleet-query', body)).status, 401);
    assert.equal((await post(base, '/api/fleet-query', body, 'wrong')).status, 401);
    assert.equal((await post(base, '/api/fleet-query', body, t.ingest)).status, 403);
    const all = await (await post(base, '/api/fleet-query', body, t.all)).json();
    assert.ok(all.rows.length >= 6);
    assert.deepEqual((await (await post(base, '/api/fleet-query', body, t.chat)).json()).rows, [{ owner: 'team-chat', n: 3 }]);
    assert.deepEqual((await (await post(base, '/api/fleet-query', body, t.data)).json()).rows, [{ owner: 'team-data', n: 1 }]);
    const sch = await fetch(base + '/api/fleet-query/schema', { headers: { authorization: `Bearer ${t.data}` } });
    assert.equal(sch.status, 200);
    assert.equal((await sch.json()).datasets.find(d => d.name === 'placement').coverage.records, 1);
    const big = await post(base, '/api/fleet-query', null, t.all, JSON.stringify({ query: 'FROM log | SINCE 1d', pad: 'x'.repeat(MAX_BODY) }));
    assert.equal(big.status, 413);
    const bad = await post(base, '/api/fleet-query', { query: 'FROM log |' }, t.all);
    assert.equal(bad.status, 400);
    assert.ok((await bad.json()).line);
    // the other read API is unchanged
    assert.equal((await fetch(base + '/api/query?kind=log', { headers: { authorization: `Bearer ${t.all}` } })).status, 200);
  });
  const q1 = audited.filter(e => e.path === '/api/fleet-query');
  assert.ok(q1.some(e => e.who === 'chat' && e.status === 200 && e.records === 1));
  assert.ok(q1.some(e => e.who === 'ingest' && e.status === 403));
});

test('fleetops query ui: only the page and the query routes; refuses a public host without tokens', async () => {
  assert.throws(() => uiServer(fleet(), { host: '0.0.0.0' }), /needs --tokens FILE/);
  assert.doesNotThrow(() => uiServer(fleet(), { host: '0.0.0.0', noAuth: true }));
  assert.doesNotThrow(() => uiServer(fleet(), { host: '0.0.0.0', tokens: [] }));
  await withServer(() => uiServer(fleet()), async base => {
    assert.equal((await fetch(base + '/query')).headers.get('content-security-policy'), PAGE_HEADERS['content-security-policy']);
    const r = await post(base, '/api/fleet-query', { query: 'FROM log | SINCE 1d | SUMMARIZE n = count()' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).rows[0].n, 8);
    assert.equal((await fetch(base + '/api/summary')).status, 404, 'no other API');
    assert.equal((await fetch(base + '/live')).status, 404);
    assert.equal((await post(base, '/v1/logs', {})).status, 404, 'no ingest');
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).headers.get('location'), '/query');
  });
  const { tokens, t } = tokensFile();
  await withServer(() => uiServer(fleet(), { tokens }), async base => {
    assert.equal((await fetch(base + '/query')).status, 200, 'the page needs no token');
    assert.equal((await post(base, '/api/fleet-query', { query: 'FROM log | SINCE 1d' })).status, 401);
    assert.equal((await post(base, '/api/fleet-query', { query: 'FROM log | SINCE 1d' }, t.ingest)).status, 403);
    assert.equal(total((await (await post(base, '/api/fleet-query', { query: 'FROM log | SINCE 1d | SUMMARIZE n = count()' }, t.chat)).json()).rows), 0);
  });
});

// ---- the page and the standalone export ----------------------------------------------------------------------------

test('the page puts values on the page as text, never as HTML', () => {
  const script = SCRIPT;
  assert.ok(QUERY_HTML.includes(`<script>${script}</script>`));
  assert.doesNotThrow(() => new Function(script), 'the script parses');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(script), 'no HTML sinks and no eval in the page script');
  assert.ok(!/localStorage/.test(script) && /storage\.getItem\('fo_token'\)/.test(script) && /sessionStorage\.getItem\(k\)/.test(script), 'the token stays in this tab, as /live keeps it');
  assert.ok(!/(src|action)="https?:|fetch\('https?:|url\(https?:/.test(QUERY_HTML), 'no external requests (links to the other tools are links, not requests)');
  assert.ok(!/ style="/.test(QUERY_HTML), 'no inline style attributes (the CSP would block them)');
});

const hostile = {
  text: 'FROM log | WHERE msg = "</pre><script>alert(1)</script>"', clock: { at: 1796083200, from: 'latest log record' }, grain: 'one meaningful log line',
  columns: [{ name: 't', type: 'number', unit: 'epoch s', time: true }, { name: 'msg', type: 'string' }, { name: 'h.certainty', type: 'string' }, { name: 'n', type: 'number' }, { name: 'attrs', type: 'object' }, { name: 'x"><img src=x onerror=alert(1)>', type: 'string' }],
  rows: [{ t: 1796083200, msg: '<script>alert("x")</script> & \'quoted\'', 'h.certainty': '"><b>observed', n: 2.123456, attrs: { a: '<i>' }, 'x"><img src=x onerror=alert(1)>': null }],
  warnings: ['<b>note</b>'], status: 'complete', stats: { scanned: 1, rows: 1, elapsedMs: 0 },
};

test('--html: one standalone page, no script, every value escaped', () => {
  const h = resultHtml(hostile);
  assert.ok(!/<script/i.test(h), 'no script tag at all');
  for (const m of ['<img', '<b>note', '<b>observed', '<i>', '</pre><script']) assert.ok(!h.includes(m), `no markup from data (${m})`);
  assert.ok(h.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;'));
  assert.ok(h.includes('<span class="badge unknown">&quot;&gt;&lt;b&gt;observed</span>'), 'an unexpected certainty value is shown as text, styled unknown');
  assert.ok(h.includes('<td class="time">2026-12-01T00:00:00Z</td>') && h.includes('<td class="num">2.1235</td>'));
  assert.ok(h.includes('<span class="unk">unknown</span>'));
  assert.match(h, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-[^']+'">/);
});

test('fleetops query run --html FILE writes the page', () => {
  const dir = tmp('fq-html-'), out = path.join(dir, 'r.html');
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fleetops.mjs'), ...a], { encoding: 'utf8' });
  assert.equal(cli('query', 'demo', '--store', path.join(dir, 's')).status, 0);
  const r = cli('query', 'run', 'xid_timeline', '--store', path.join(dir, 's'), '--html', out);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wrote .*r\.html: 8 row\(s\)/);
  const h = fs.readFileSync(out, 'utf8');
  assert.ok(h.includes('chat-a') && h.includes('badge observed') && !/<script/i.test(h));
});
