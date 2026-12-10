// The query routes' answers, with no HTTP and no node built-ins: the same function answers `fleetops serve` and
// `fleetops query ui` (api.mjs, after it authenticates and scopes the store) and the hosted Infrascry page, which
// bundles this module with the engine and runs it on the demo fleet in the browser (build-infrascry.mjs).
//
//   POST /api/fleet-query          { query: "text" | {tree}, at?, maxRows?, maxScan?, deadlineMs?, explain? }
//   GET  /api/fleet-query/schema[?dataset=X]
//   GET  /api/fleet-query/saved
//   POST /api/fleet-query/saved    { name, params?, at?, maxRows?, … }
//
// A bad query is a 400 with the line and column; running out of a budget is a 422, never a partial result.
import * as Catalog from './catalog.mjs';
import * as Parse from './parse.mjs';
import * as Engine from './engine.mjs';
import * as Saved from './saved.mjs';

export const PREFIX = '/api/fleet-query';
export const isQueryPath = p => p === PREFIX || p.startsWith(PREFIX + '/');
const json = (status, body, records) => ({ status, type: 'application/json', body: JSON.stringify(body), records });

// at: epoch seconds or an ISO time
export function atOf(v) {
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

// view: the store the caller may see (already scoped). text: the request body as a string (or empty).
// → { status, type, body (JSON text), records } or null when the path is not one of these routes
export function answer(view, method, rawUrl, text, { hideStore = false } = {}) {
  const u = new URL(rawUrl, 'http://x'), p = u.pathname;
  if (!isQueryPath(p)) return null;
  try {
    if (p === `${PREFIX}/schema` && method === 'GET') {
      const ds = u.searchParams.get('dataset');
      const s = Catalog.schemaOf(view, { dataset: ds === null || ds === '' ? undefined : ds });
      if (hideStore) delete s.store;                                    // a scoped caller doesn't learn the server's paths
      return json(200, s, s.datasets.length);
    }
    if (p === `${PREFIX}/saved` && method === 'GET') { const l = Saved.listSaved(); return json(200, l, l.length); }
    if (![PREFIX, `${PREFIX}/saved`, `${PREFIX}/schema`].includes(p)) return { status: 404, type: 'text/plain', body: 'not found\n' };
    if (method !== 'POST' || p === `${PREFIX}/schema`) return { status: 405, type: 'text/plain', body: 'method not allowed\n' };
    let b;
    try { b = JSON.parse(text && text.length ? text : '{}'); } catch (e) { return json(400, { error: `the body is not JSON (${e.message})` }); }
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
