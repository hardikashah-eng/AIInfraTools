// The only way out of an agent's container: a proxy to one model provider. It holds the API key, so the agent never
// sees it; counts the tokens of every answer; and refuses further calls once the run has used up its money.
// With MOCK=1 it answers by itself instead, playing the reference solution, so a dry run costs nothing.
import http from 'node:http';
import { add, cost, usage, ZERO } from './pricing.mjs';
import { answer } from './mock.mjs';

const UPSTREAM = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com', google: 'https://generativelanguage.googleapis.com' };
// the calls an agent needs; anything else (files, batches, admin) is refused
const ALLOWED = { anthropic: /^\/v1\/messages(\/count_tokens)?(\?|$)/, openai: /^\/v1\/(responses|models)(\?|\/|$)/, google: /^\/v1(beta)?\/models(\/|\?|$)/ };
const KEY = { anthropic: k => ({ 'x-api-key': k }), openai: k => ({ authorization: `Bearer ${k}` }), google: k => ({ 'x-goog-api-key': k }) };
const DROP = new Set(['host', 'connection', 'content-length', 'authorization', 'x-api-key', 'x-goog-api-key', 'accept-encoding', 'transfer-encoding']);

// Reads usage out of an answer, streamed (server-sent events) or whole. Later reports in one answer replace earlier ones.
export function meter(provider) {
  let buf = '', last = null;
  const take = s => {
    let j; try { j = JSON.parse(s); } catch { return; }
    for (const x of Array.isArray(j) ? j : [j]) { const u = provider === 'anthropic' ? x.message?.usage || x.usage : provider === 'openai' ? x.response?.usage || (x.object === 'response' ? x.usage : null) : x.usageMetadata; if (u) last = { ...last, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) }; }
  };
  return { push(chunk) { buf += chunk; }, done() { const ev = buf.split(/\r?\n/).filter(l => l.startsWith('data:')); if (ev.length) ev.forEach(l => take(l.slice(5).trim())); else take(buf); return usage(provider, last); } };
}

export function start({ provider, model, key, cap, mock, sim, token, port = 8080, upstream = UPSTREAM[provider] }) {
  let used = { ...ZERO }, stopped = false; const bytes = [], errors = [], asked = new Set();
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/usage') return req.headers.authorization === `Bearer ${token}` ? send(200, { used, usd: mock ? 0 : cost(model, used), stopped, bytes, errors, asked: [...asked] }) : send(403, {});
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (!ALLOWED[provider].test(req.url)) return send(404, { error: { type: 'not_found_error', message: 'this path is not available in the exercise' } });
    // the model is the one that was priced: an agent cannot fall back to, or ask for, another
    const named = provider === 'google' ? /models\/([^:/?]+)/.exec(req.url)?.[1] : (() => { try { return JSON.parse(body.toString() || '{}').model; } catch { return null; } })();
    if (named) asked.add(named);
    if (mock) { bytes.push(body.length); used.requests++; return answer(provider, { url: req.url, body, res, sim, token, model }); }
    if (req.method === 'POST' && named !== model) return send(404, { error: { type: 'not_found_error', message: `only ${model} is available` } });
    if (cost(model, used) >= cap) { stopped = true; return send(403, { error: { type: 'permission_error', message: `this run has reached its limit of $${cap}` } }); }
    try {
      const r = await fetch(upstream + req.url, { method: req.method, headers: { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !DROP.has(k))), ...KEY[provider](key) }, body: body.length ? body : undefined });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k))));
      const m = meter(provider), dec = new TextDecoder();
      if (r.status >= 400) errors.push(r.status);
      for await (const c of r.body || []) { m.push(dec.decode(c, { stream: true })); res.write(c); }
      const u = m.done(); if (u && !/count_tokens/.test(req.url)) used = add(used, { ...u, requests: 1 });
      bytes.push(body.length); res.end();
    } catch (e) { errors.push(e.cause?.code || e.message); if (res.headersSent) res.end(); else send(502, { error: { type: 'api_error', message: 'the model provider did not answer' } }); }
  });
  return new Promise(ok => server.listen(port, '0.0.0.0', () => ok(server)));
}
if (import.meta.url === `file://${process.argv[1]}`) start({ provider: process.env.PROVIDER, model: process.env.MODEL, key: process.env.API_KEY, cap: +process.env.CAP, mock: process.env.MOCK === '1', sim: process.env.SIM || 'http://sim:8070', token: process.env.TOKEN });
