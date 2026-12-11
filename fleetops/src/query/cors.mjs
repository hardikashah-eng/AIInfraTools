// Cross-origin access to the query routes, for the hosted Infrascry page (GitHub Pages) connecting to your own
// fleetops. Off unless origins are named (--cors-origin, or FLEETOPS_CORS_ORIGINS comma-separated); only exact
// origins, never `*`; only the /api/fleet-query routes. Tokens and tenant scoping are unchanged: the browser still
// sends the bearer token and the server still checks it.
//
// A page on https reaching a server on localhost or a private network sends a Private Network Access preflight
// (Access-Control-Request-Private-Network: true); an allowed origin gets Access-Control-Allow-Private-Network: true.
import { isQueryPath } from './handle.mjs';

const ORIGIN_RE = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i;

// "https://a.example, http://localhost:8080" or a list → [origins]; throws on `*`, a path, or anything not an origin
export function parseOrigins(list) {
  const items = (Array.isArray(list) ? list : [list]).flatMap(x => (x === undefined || x === null || x === true || x === '' ? [] : String(x).split(',')))
    .map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const s of items) {
    if (s === '*' || s === 'null') throw new Error(`--cors-origin ${s}: name each origin exactly (e.g. https://hardikashah-eng.github.io); a wildcard would let any site use a signed-in token`);
    const o = s.replace(/\/$/, '');
    if (!ORIGIN_RE.test(o)) throw new Error(`--cors-origin ${s}: not an origin (scheme://host[:port], no path)`);
    if (!out.includes(o.toLowerCase())) out.push(o.toLowerCase());
  }
  return out;
}

// The origins a server allows: the flag's values, then the environment's.
export function originsFrom(flag, env = process.env.FLEETOPS_CORS_ORIGINS) {
  return parseOrigins([...(Array.isArray(flag) ? flag : flag === undefined || flag === true ? [] : [flag]), ...(env ? [env] : [])]);
}

// → { preflight(req, res) → true when it answered an OPTIONS; headers(req, res) sets the headers on a query route }
export function cors(origins = []) {
  const allowed = new Set(origins.map(o => o.toLowerCase()));
  const pathOf = req => String(req.url || '').split('?')[0];
  const originOf = req => { const o = req.headers.origin; return typeof o === 'string' && allowed.has(o.toLowerCase()) ? o : null; };
  const base = (res, origin) => {
    res.setHeader('vary', 'Origin');
    if (!origin) return;
    res.setHeader('access-control-allow-origin', origin);
  };
  return {
    enabled: allowed.size > 0,
    headers(req, res) {
      if (!allowed.size || !isQueryPath(pathOf(req))) return;
      base(res, originOf(req));
    },
    preflight(req, res) {
      if (req.method !== 'OPTIONS' || !isQueryPath(pathOf(req))) return false;
      const origin = allowed.size ? originOf(req) : null;
      if (allowed.size) res.setHeader('vary', 'Origin');
      if (origin) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('access-control-allow-methods', 'GET, POST');
        res.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
        res.setHeader('access-control-max-age', '600');
        if (String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') res.setHeader('access-control-allow-private-network', 'true');
      }
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return true;
    },
  };
}
