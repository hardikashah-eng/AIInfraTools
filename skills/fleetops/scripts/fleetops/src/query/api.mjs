// The query layer over HTTP: the routes `fleetops serve` and `fleetops query ui` answer, and the page at /query.
//
//   POST /api/fleet-query          { query: "text" | {tree}, at?, maxRows?, maxScan?, deadlineMs?, explain? }
//                                  → what `fleetops query run --json` returns (or the plan, with explain)
//   GET  /api/fleet-query/schema[?dataset=X]   → what `fleetops query schema --json` returns
//   GET  /api/fleet-query/saved                → the saved queries
//   POST /api/fleet-query/saved    { name, params?, at?, maxRows?, … }   → a saved query's result
//
// Role `read`, every call audited. A scoped token queries a view of the store that holds only its tenant's records
// (scoped-store.mjs). The server's budgets are the CLI's: a caller can lower them, never raise them. A bad query is a
// 400 with the line and column; running out of a budget is a 422, never a partial result.
import http from 'node:http';
import * as Catalog from './catalog.mjs';
import * as Parse from './parse.mjs';
import * as Engine from './engine.mjs';
import * as Saved from './saved.mjs';
import { scopedStore } from './scoped-store.mjs';
import { authenticate, can } from '../security.mjs';
import { QUERY_HTML, PAGE_HEADERS } from './page.mjs';

export const MAX_BODY = 64 << 10;
const PREFIX = '/api/fleet-query';
const json = (status, body, records) => ({ status, type: 'application/json', body: JSON.stringify(body), records });

// at: epoch seconds or an ISO time
function atOf(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const t = typeof v === 'number' ? v : /^\d+(\.\d+)?$/.test(String(v)) ? +v : Date.parse(String(v)) / 1000;
  if (!Number.isFinite(t)) throw new Parse.QueryError(`at takes a time: "2026-12-01T00:00:00Z" or epoch seconds (got ${JSON.stringify(v)})`);
  return t;
}
const optsOf = b => ({ at: atOf(b.at), maxRows: b.maxRows, maxScan: b.maxScan, deadlineMs: b.deadlineMs });

function errorOf(e) {
  const at = e.at || {};
  const body = { error: e.reason || e.message, message: e.message };
  if (at.line) Object.assign(body, { line: at.line, column: at.col });
  if (at.path) body.path = at.path;
  return json(e instanceof Engine.BudgetError ? 422 : 400, body);
}

// → { status, type, body, records } or null when the path is not one of these routes
export function handleQueryApi(store, who, method, rawUrl, body) {
  const u = new URL(rawUrl, 'http://x'), p = u.pathname;
  if (p !== PREFIX && !p.startsWith(PREFIX + '/')) return null;
  if (!can(who, 'read')) return { status: 403, type: 'text/plain', body: 'needs the read role\n' };
  const view = scopedStore(store, who.tenant);
  if (store.flush) store.flush();
  try {
    if (p === `${PREFIX}/schema` && method === 'GET') {
      const ds = u.searchParams.get('dataset');
      const s = Catalog.schemaOf(view, { dataset: ds === null || ds === '' ? undefined : ds });
      if (who.tenant !== '*') delete s.store;                           // a scoped caller doesn't learn the server's paths
      return json(200, s, s.datasets.length);
    }
    if (p === `${PREFIX}/saved` && method === 'GET') { const l = Saved.listSaved(); return json(200, l, l.length); }
    if (![PREFIX, `${PREFIX}/saved`, `${PREFIX}/schema`].includes(p)) return { status: 404, type: 'text/plain', body: 'not found\n' };
    if (method !== 'POST' || p === `${PREFIX}/schema`) return { status: 405, type: 'text/plain', body: 'method not allowed\n' };
    let b;
    try { b = JSON.parse(body && body.length ? body.toString('utf8') : '{}'); } catch (e) { return json(400, { error: `the body is not JSON (${e.message})` }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'the body must be a JSON object' });
    let tree;
    if (p === `${PREFIX}/saved`) {
      if (typeof b.name !== 'string') return json(400, { error: 'name is required: one of the saved queries (GET /api/fleet-query/saved)' });
      const params = b.params && typeof b.params === 'object' && !Array.isArray(b.params) ? Object.assign(Object.create(null), b.params) : Object.create(null);
      tree = Saved.savedTree(b.name, params);
    } else if (typeof b.query === 'string') tree = Parse.parse(b.query);
    else if (b.query && typeof b.query === 'object' && !Array.isArray(b.query)) tree = Parse.checkTree(b.query);
    else return json(400, { error: 'query is required: the query text, or the JSON query tree' });
    const opts = optsOf(b);
    if (b.explain === true) return json(200, Engine.explain(tree, opts), 0);
    const r = Engine.run(view, tree, opts);
    return json(200, r, r.rows.length);
  } catch (e) {
    if (e instanceof Parse.QueryError) return errorOf(e);
    return json(400, { error: e.message });
  }
}

// Read a request body up to MAX_BODY; past it, a 413.
export function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0, done = false;
    req.on('data', d => { if (done) return; n += d.length; if (n > max) { done = true; reject(Object.assign(new Error(`the request body is larger than ${max} bytes`), { code: 413 })); req.resume(); } else parts.push(d); });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
}

// The routes as a handler for an http server that has already authenticated the caller: true when it answered.
export function queryRoutes(store, { audit = null } = {}) {
  return async (req, res, who, send) => {
    const p = String(req.url || '').split('?')[0];
    if (p !== PREFIX && !p.startsWith(PREFIX + '/')) return false;
    let body = null;
    if (req.method === 'POST') {
      try { body = await readBody(req); } catch (e) { send(res, e.code === 413 ? 413 : 400, JSON.stringify({ error: e.message }), 'application/json'); return true; }
    }
    const r = handleQueryApi(store, who, req.method, req.url, body);
    if (audit) audit({ who: who.name, tenant: who.tenant === '*' ? '*' : who.tenant, method: req.method, path: p, status: r.status, records: r.records });
    send(res, r.status, r.body, r.type);
    return true;
  };
}

// The page holds no data, so it is served without a token; its API calls carry one.
export function servePage(req, res) {
  if (req.method !== 'GET') return false;
  const p = String(req.url || '').split('?')[0];
  if (p !== '/query' && p !== '/query/') return false;
  res.writeHead(200, PAGE_HEADERS);
  res.end(QUERY_HTML);
  return true;
}

const LOCAL = ['127.0.0.1', 'localhost', '::1'];
// `fleetops query ui`: only the page and the query routes; no ingest, no agent, no other API.
export function uiServer(store, { tokens = null, audit = null, host = '127.0.0.1', noAuth = false } = {}) {
  if (!tokens && !LOCAL.includes(host) && !noAuth) throw new Error(`--host ${host} needs --tokens FILE (or --no-auth to run open on a trusted network)`);
  const routes = queryRoutes(store, { audit });
  const send = (res, code, body = '', type = 'text/plain') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(body); };
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, 'ok\n');
      if (req.method === 'GET' && req.url === '/') { res.writeHead(302, { location: '/query' }); return res.end(); }
      if (servePage(req, res)) return;
      const who = authenticate(tokens, req.headers.authorization);
      if (!who) return send(res, 401, 'a valid bearer token is required\n');
      if (await routes(req, res, who, send)) return;
      return send(res, 404, 'not found\n');
    } catch (e) { return send(res, 500, `${e.message}\n`); }
  });
}
