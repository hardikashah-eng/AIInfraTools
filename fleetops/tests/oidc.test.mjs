// OIDC login (AIT-06): CI signs in end to end through a test OpenID provider that runs in this process (discovery,
// JWKS, authorize, token endpoint, ID tokens signed with keys made here), then calls the API with the session cookie.
// What this does not show: a real Okta, Google, Entra ID or Keycloak tenant (docs/OIDC.md says how to check one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../src/store.mjs';
import * as G from '../src/ingest.mjs';
import * as S from '../src/security.mjs';
import * as O from '../src/oidc.mjs';
import { builtPages } from '../tools/cmd/server.mjs';
import { liveRoutes } from '../src/live.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-oidc-'));
const b64u = x => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const CLIENT = 'fleetops-ci', SECRET = 'ci-secret with spaces&symbols';
const now = () => Math.floor(Date.now() / 1000);

function keyPair(kind, kid) {
  const { privateKey, publicKey } = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, alg: kind === 'ec' ? 'ES256' : 'RS256', privateKey, jwk: Object.assign(publicKey.export({ format: 'jwk' }), { kid, use: 'sig', alg: kind === 'ec' ? 'ES256' : 'RS256' }) };
}
function sign(header, claims, k) {
  const data = `${b64u(header)}.${b64u(claims)}`;
  const sig = header.alg === 'ES256' ? crypto.sign('sha256', Buffer.from(data), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }) : crypto.sign('sha256', Buffer.from(data), k.privateKey);
  return `${data}.${sig.toString('base64url')}`;
}

// ---- the test provider ------------------------------------------------------------------------------------------------
async function provider() {
  const p = { keys: [keyPair('rsa', 'k1')], signer: 0, user: { sub: 'u-1', email: 'alice@example.com', groups: ['gpu-sre'] }, codes: new Map(), jwksFetches: 0, tamper: null, tokenStatus: 200, discovery: {} };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, p.issuer), json = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (url.pathname === '/.well-known/openid-configuration') return json(200, Object.assign({ issuer: p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, jwks_uri: `${p.issuer}/jwks`, code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256', 'ES256'] }, p.discovery));
    if (url.pathname === '/jwks') { p.jwksFetches++; return json(200, { keys: p.keys.map(k => k.jwk) }); }
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      assert.equal(q.get('response_type'), 'code'); assert.equal(q.get('client_id'), CLIENT); assert.equal(q.get('code_challenge_method'), 'S256');
      assert.match(q.get('scope'), /\bopenid\b/); assert.ok(q.get('state') && q.get('nonce') && q.get('code_challenge'));
      const code = crypto.randomBytes(16).toString('hex');
      p.codes.set(code, { nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri') });
      const back = new URL(q.get('redirect_uri')); back.searchParams.set('code', code); back.searchParams.set('state', q.get('state')); back.searchParams.set('iss', p.issuer);
      res.writeHead(302, { location: back.href }); return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body), basic = String(req.headers.authorization || '').replace(/^Basic /, '');
      const [id, sec] = Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent);
      if (id !== CLIENT || sec !== SECRET) return json(401, { error: 'invalid_client' });
      const c = p.codes.get(f.get('code')); p.codes.delete(f.get('code'));
      if (!c || f.get('grant_type') !== 'authorization_code' || f.get('redirect_uri') !== c.redirect) return json(400, { error: 'invalid_grant' });
      if (crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
      if (p.tokenStatus !== 200) return json(p.tokenStatus, { error: 'server_error' });
      const k = p.keys[p.signer], t = now();
      let header = { alg: k.alg, kid: k.kid, typ: 'JWT' }, claims = Object.assign({ iss: p.issuer, aud: CLIENT, iat: t, exp: t + 300, nonce: c.nonce }, p.user);
      let token = sign(header, claims, k);
      if (p.tamper) token = p.tamper({ header, claims, k, token });
      return json(200, { id_token: token, access_token: 'opaque', token_type: 'Bearer', expires_in: 300 });
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  p.issuer = `http://127.0.0.1:${srv.address().port}`;
  p.close = () => srv.close();
  return p;
}

// ---- fleetops with OIDC on, and a browser with a cookie jar ---------------------------------------------------------
async function fleetops(idp, { tokens = null, groups, extra = {}, routes = null } = {}) {
  const dir = tmp(), store = new DataStore(dir), pipe = new G.Pipeline(store, { batch: 1e6 }), holder = {};
  const proxy = { routes: (q, r) => holder.o.routes(q, r), session: q => holder.o.session(q), sameOrigin: q => holder.o.sameOrigin(q) };
  const srv = G.server(pipe, { tokens, audit: S.auditor(dir), oidc: proxy, extra: routes ? routes(store, dir) : null, pages: { '/studio/': '<!doctype html><p>studio</p>' } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cfg = O.normalize(Object.assign({ issuer: idp.issuer, clientId: CLIENT, clientSecret: SECRET, redirectUrl: `${base}/auth/callback`, sessionKey: 'k'.repeat(40),
    groups: groups || { 'gpu-sre': { roles: ['read', 'approve'], tenant: '*' }, 'team-chat': { roles: ['read'], tenant: { pools: ['chat'] } } } }, extra));
  const logs = [];
  holder.o = O.createOidc(cfg, { audit: S.auditor(dir), log: l => logs.push(l), jwksMinRefreshMs: 0 });
  return { dir, store, srv, base, cfg, logs, oidc: holder.o, holder };
}
function browser() {
  const jar = new Map();
  const go = async (url, init = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(url, Object.assign({ redirect: 'manual' }, init, { headers: Object.assign(cookie ? { cookie } : {}, init.headers || {}) }));
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (!v || /Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v); }
    return r;
  };
  return { jar, go };
}
// login → provider → callback; returns the callback's response
async function signIn(b, fo, ret = '/studio/?source=self') {
  const r1 = await b.go(`${fo.base}/auth/login?return=${encodeURIComponent(ret)}`);
  assert.equal(r1.status, 302);
  const r2 = await b.go(r1.headers.get('location'));
  assert.equal(r2.status, 302);
  return { login: r1, callback: await b.go(r2.headers.get('location')) };
}

test('end to end: login redirect → provider → callback → session cookie → an API call with the mapped role and tenant', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    const t = Date.now() / 1000;
    fo.store.append('serving', [{ t: t - 60, pool: 'chat', ttftP99: 0.5 }, { t: t - 60, pool: 'billing', ttftP99: 0.9 }]);
    const b = browser();
    assert.equal((await b.go(`${fo.base}/api/query?kind=serving`)).status, 401, 'nothing without a session or a token');
    assert.match(await (await b.go(`${fo.base}/api/query?kind=serving`)).text(), /sign in at \/auth\/login/);
    const { login, callback } = await signIn(b, fo);
    const to = new URL(login.headers.get('location'));
    assert.equal(to.origin + to.pathname, `${idp.issuer}/authorize`);
    assert.equal(to.searchParams.get('redirect_uri'), `${fo.base}/auth/callback`);
    const txCookie = login.headers.getSetCookie()[0];
    assert.match(txCookie, /^fo_oidc=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/, 'the sign-in cookie: HttpOnly, Lax, short-lived (no Secure on http)');
    assert.ok(!txCookie.includes(to.searchParams.get('state')), 'state, nonce and verifier are sealed, not readable in the cookie');
    assert.equal(callback.status, 302); assert.equal(callback.headers.get('location'), '/studio/?source=self');
    const sc = callback.headers.getSetCookie().find(c => c.startsWith('fo_session='));
    assert.match(sc, /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800$/);
    assert.ok(!sc.includes('alice') && !sc.includes('gpu-sre'), 'the session is sealed');
    assert.ok(!b.jar.has('fo_oidc'), 'the sign-in cookie is cleared');
    const me = await (await b.go(`${fo.base}/auth/me`)).json();
    assert.deepEqual([me.name, me.roles, me.tenant, me.via], ['oidc:alice@example.com', ['read', 'approve'], '*', 'oidc']);
    assert.equal((await (await b.go(`${fo.base}/api/query?kind=serving`)).json()).length, 2, 'read role, all tenants');
    // the query routes (Studio, Infrascry): a POST from this server's own page works; from another origin it doesn't
    const q = (origin) => b.go(`${fo.base}/api/fleet-query/saved`, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, origin ? { origin } : {}), body: JSON.stringify({ name: 'nope' }) });
    assert.notEqual((await q(fo.base)).status, 403);
    assert.equal((await q('https://evil.example')).status, 403, 'cross-origin POST with the cookie is refused');
    assert.equal((await q(null)).status, 403, 'no Origin and no Sec-Fetch-Site: refused');
    assert.notEqual((await b.go(`${fo.base}/api/fleet-query/saved`, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{"name":"x"}' })).status, 403);
    assert.equal((await b.go(`${fo.base}/v1/logs`, { method: 'POST', headers: { origin: fo.base, 'content-type': 'application/json' }, body: '{}' })).status, 403, 'no ingest role: the role mapping holds');
    // the pages are served without auth (they hold no data)
    assert.equal(await (await fetch(`${fo.base}/studio/`)).text(), '<!doctype html><p>studio</p>');
    const audit = fs.readFileSync(path.join(fo.dir, 'audit', 'api.jsonl'), 'utf8');
    assert.match(audit, /"who":"oidc:alice@example.com".*"oidc":"login"/);
    for (const secret of [SECRET, b.jar.get('fo_session'), to.searchParams.get('state')]) assert.ok(!audit.includes(secret), 'no secret in the audit trail');
    // logout
    const out = await b.go(`${fo.base}/auth/logout`, { method: 'POST' });
    assert.equal(out.status, 200); assert.match(out.headers.getSetCookie()[0], /^fo_session=; .*Max-Age=0/);
    assert.equal((await b.go(`${fo.base}/auth/me`)).status, 401, 'signed out');
    assert.match(fs.readFileSync(path.join(fo.dir, 'audit', 'api.jsonl'), 'utf8'), /"oidc":"logout"/);
  } finally { fo.srv.close(); idp.close(); }
});

test('a team group: the tenant scope applies to every read; a person in no mapped group gets no session', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    const t = Date.now() / 1000;
    fo.store.append('serving', [{ t: t - 60, pool: 'chat', ttftP99: 0.5 }, { t: t - 60, pool: 'billing', ttftP99: 0.9 }]);
    idp.user = { sub: 'u-2', email: 'bob@example.com', groups: ['team-chat', 'unmapped'] };
    const b = browser();
    assert.equal((await signIn(b, fo)).callback.status, 302);
    assert.deepEqual((await (await b.go(`${fo.base}/api/query?kind=serving`)).json()).map(r => r.pool), ['chat'], 'only the team\'s pool');
    assert.equal((await b.go(`${fo.base}/api/summary`)).status, 403, 'a team scope does not see the store summary');
    idp.user = { sub: 'u-3', email: 'eve@example.com', groups: ['contractors'] };
    const c = browser(), r = (await signIn(c, fo)).callback;
    assert.equal(r.status, 403); assert.match(await r.text(), /eve@example\.com signed in, but none of their groups \(groups\) is mapped/);
    assert.ok(!c.jar.has('fo_session'), 'no session'); assert.equal((await c.go(`${fo.base}/auth/me`)).status, 401);
    // Entra ID's overage claim: the groups are left out of the token; say so
    idp.user = { sub: 'u-4', email: 'many@example.com', _claim_names: { groups: 'src1' } };
    const d = (await signIn(browser(), fo)).callback;
    assert.equal(d.status, 403); assert.match(await d.text(), /too many groups/);
    // a mapping change applies to sessions already open: taking the group out takes the access away
    delete fo.cfg.groups['team-chat'];
    assert.equal((await b.go(`${fo.base}/auth/me`)).status, 401);
  } finally { fo.srv.close(); idp.close(); }
});

test('existing bearer tokens work unchanged with OIDC on; a presented token is never overridden by a cookie', async () => {
  const idp = await provider(), file = path.join(tmp(), 'tokens.jsonl');
  const admin = S.addToken(file, { name: 'platform', roles: ['admin'] }).token, collector = S.addToken(file, { name: 'collector', roles: ['ingest'] }).token;
  const fo = await fleetops(idp, { tokens: S.loadTokens(file) });
  try {
    const call = (p, token, init = {}) => fetch(fo.base + p, Object.assign({}, init, { headers: Object.assign({ authorization: `Bearer ${token}` }, init.headers || {}) }));
    assert.equal((await call('/api/summary', admin)).status, 200);
    assert.deepEqual((await (await call('/auth/me', admin)).json()).via, 'token');
    assert.equal((await call('/v1/logs', collector, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200, 'collectors ingest as before, no Origin needed');
    assert.equal((await call('/api/summary', 'fo_wrong')).status, 401);
    const b = browser(); await signIn(b, fo);
    assert.equal((await b.go(`${fo.base}/api/summary`, { headers: { authorization: 'Bearer fo_wrong' } })).status, 401, 'a wrong token with a good cookie is still refused');
    assert.equal((await b.go(`${fo.base}/api/summary`, { headers: { authorization: 'Bearer ' } })).status, 200, 'an empty Bearer (the live page with no token) falls back to the session');
  } finally { fo.srv.close(); idp.close(); }
  // with OIDC on and no tokens file there are no bearer tokens: never open mode
  const idp2 = await provider(), fo2 = await fleetops(idp2);
  try { assert.equal((await fetch(`${fo2.base}/api/summary`)).status, 401); } finally { fo2.srv.close(); idp2.close(); }
});

test('refused sign-ins: state and nonce mismatches, a bad signature, another issuer or audience, an expired token, alg none', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    const refused = async (tamper, re, status = 401) => {
      idp.tamper = tamper; const r = (await signIn(browser(), fo)).callback; idp.tamper = null;
      assert.equal(r.status, status, String(re)); assert.match(await r.text(), re);
    };
    await refused(({ token }) => token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA'), /signature does not verify/);
    await refused(({ header, claims, k }) => sign(header, Object.assign(claims, { iss: 'https://other.example' }), k), /not the configured issuer/);
    await refused(({ header, claims, k }) => sign(header, Object.assign(claims, { aud: 'another-app' }), k), /not for this client/);
    await refused(({ header, claims, k }) => sign(header, Object.assign(claims, { aud: [CLIENT, 'x'], azp: 'x' }), k), /azp/);
    await refused(({ header, claims, k }) => sign(header, Object.assign(claims, { exp: now() - 120 }), k), /expired/);
    await refused(({ header, claims, k }) => sign(header, Object.assign(claims, { nonce: 'replayed' }), k), /nonce does not match/);
    await refused(({ claims }) => `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(claims)}.`, /not a signed JWT|alg none/);
    await refused(({ claims }) => `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(claims)}.AAAA`, /alg none is not allowed/);
    // state: an authorization response that this browser did not start, or a forged one
    const b = browser();
    const r1 = await b.go(`${fo.base}/auth/login`);
    const r2 = await b.go(r1.headers.get('location'));
    const forged = new URL(r2.headers.get('location')); forged.searchParams.set('state', 'attacker');
    const r3 = await b.go(forged.href);
    assert.equal(r3.status, 400); assert.match(await r3.text(), /state does not match/);
    const r4 = await browser().go(r2.headers.get('location'));
    assert.equal(r4.status, 400); assert.match(await r4.text(), /expired or was started in another browser/, 'no sign-in cookie: refused (login CSRF)');
    // the provider said no; a response from another issuer (RFC 9207); no code
    const c = browser(); await c.go(`${fo.base}/auth/login`);
    const state = (u => new URL(u).searchParams.get('state'));
    const l = await (async () => { const x = browser(); const a = await x.go(`${fo.base}/auth/login`); return { x, st: state(a.headers.get('location')) }; })();
    assert.match(await (await l.x.go(`${fo.base}/auth/callback?error=access_denied<b>&state=${l.st}`)).text(), /provider said access_denied/);
    const m = await (async () => { const x = browser(); const a = await x.go(`${fo.base}/auth/login`); return { x, st: state(a.headers.get('location')) }; })();
    assert.equal((await m.x.go(`${fo.base}/auth/callback?code=x&state=${m.st}&iss=https%3A%2F%2Fevil.example`)).status, 400);
    const n = await (async () => { const x = browser(); const a = await x.go(`${fo.base}/auth/login`); return { x, st: state(a.headers.get('location')) }; })();
    assert.match(await (await n.x.go(`${fo.base}/auth/callback?state=${n.st}`)).text(), /no authorization code/);
    // the token endpoint refuses the code
    idp.tokenStatus = 500; const t = (await signIn(browser(), fo)).callback; idp.tokenStatus = 200;
    assert.equal(t.status, 502); assert.match(await t.text(), /token endpoint refused the code \(server_error\)/);
    assert.ok(fo.logs.every(line => !line.includes(SECRET)), 'no client secret in the log');
  } finally { fo.srv.close(); idp.close(); }
});

test('key rotation: an unknown kid refreshes the JWKS (rate-limited); ES256 tokens verify', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    assert.equal((await signIn(browser(), fo)).callback.status, 302); assert.equal(idp.jwksFetches, 1);
    assert.equal((await signIn(browser(), fo)).callback.status, 302); assert.equal(idp.jwksFetches, 1, 'cached');
    idp.keys = [keyPair('ec', 'k2')]; idp.signer = 0;
    assert.equal((await signIn(browser(), fo)).callback.status, 302, 'an ES256 key the cache did not have: fetched and used'); assert.equal(idp.jwksFetches, 2);
    // with a refresh floor, a token naming a kid the cache lacks does not make fleetops call the provider again
    fo.holder.o = O.createOidc(fo.cfg, { jwksMinRefreshMs: 60000 });
    assert.equal((await signIn(browser(), fo)).callback.status, 302); assert.equal(idp.jwksFetches, 3, 'a new instance fetches once');
    idp.keys = [keyPair('rsa', 'k3')];
    const r = (await signIn(browser(), fo)).callback;
    assert.equal(r.status, 401); assert.match(await r.text(), /no key in the provider's JWKS for kid k3/); assert.equal(idp.jwksFetches, 3, 'not refetched within the floor');
    // the unit path: a kid that is not in the JWKS
    assert.throws(() => O.verifyIdToken(sign({ alg: 'RS256', kid: 'zz' }, { iss: 'i', aud: 'c', exp: now() + 60, iat: now(), nonce: 'n', sub: 's' }, keyPair('rsa', 'zz')), { jwks: { keys: idp.keys.map(k => k.jwk) }, issuer: 'i', clientId: 'c', nonce: 'n' }), /no key in the provider's JWKS for kid zz/);
  } finally { fo.srv.close(); idp.close(); }
});

test('the provider: discovery must name the configured issuer, https endpoints, S256 and an allowed alg', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    const fresh = () => O.createOidc(fo.cfg, {});
    idp.discovery = { issuer: 'https://someone-else.example' };
    await assert.rejects(fresh().metadata(), /discovery says issuer https:\/\/someone-else\.example/);
    idp.discovery = { token_endpoint: 'http://idp.example/token' };
    await assert.rejects(fresh().metadata(), /token_endpoint must be https/);
    idp.discovery = { code_challenge_methods_supported: ['plain'] };
    await assert.rejects(fresh().metadata(), /PKCE with S256/);
    idp.discovery = { id_token_signing_alg_values_supported: ['HS256'] };
    await assert.rejects(fresh().metadata(), /fleetops allows RS256, ES256/);
    // the login page says the provider is misconfigured instead of redirecting anywhere
    const r = await fetch(`${fo.base}/auth/login`, { redirect: 'manual' });
    assert.equal(r.status, 502); assert.match(await r.text(), /could not be reached or is misconfigured/);
    idp.discovery = {};
    // an unreachable provider
    const gone = O.createOidc(O.normalize(Object.assign({}, fo.cfg, { issuer: 'http://127.0.0.1:1', clientSecret: SECRET, redirectUrl: fo.cfg.redirectUrl, groups: fo.cfg.groups })), { timeoutMs: 2000 });
    await assert.rejects(gone.metadata());
  } finally { fo.srv.close(); idp.close(); }
});

test('ID token checks one by one (verifyIdToken)', () => {
  const rsa = keyPair('rsa', 'r1'), ec = keyPair('ec', 'e1'), jwks = { keys: [rsa.jwk, ec.jwk] };
  const t = now(), base = { iss: 'https://idp.example', aud: 'c', exp: t + 300, iat: t, nonce: 'n1', sub: 's' };
  const opts = (o = {}) => Object.assign({ jwks, issuer: 'https://idp.example', clientId: 'c', nonce: 'n1', now: t, skewS: 60 }, o);
  assert.equal(O.verifyIdToken(sign({ alg: 'RS256', kid: 'r1' }, base, rsa), opts()).sub, 's');
  assert.equal(O.verifyIdToken(sign({ alg: 'ES256', kid: 'e1' }, base, ec), opts()).sub, 's');
  const bad = (tok, re, o) => assert.throws(() => O.verifyIdToken(tok, opts(o)), re);
  // HS256 with the provider's public key as the HMAC secret (the classic key-confusion attack)
  const pem = crypto.createPublicKey({ key: rsa.jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
  const hsData = `${b64u({ alg: 'HS256', kid: 'r1' })}.${b64u(base)}`;
  bad(`${hsData}.${crypto.createHmac('sha256', pem).update(hsData).digest('base64url')}`, /alg HS256 is not allowed/);
  bad(sign({ alg: 'RS256', kid: 'r1' }, base, rsa), /alg RS256 is not allowed/, { algs: ['ES256'] });
  bad(sign({ alg: 'ES256', kid: 'r1' }, base, ec), /no key/, {}); // an EC signature naming the RSA key
  bad(sign({ alg: 'RS256', kid: 'r1', crit: ['exp'] }, base, rsa), /crit/);
  bad(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { exp: t - 61 }), rsa), /expired/);
  assert.ok(O.verifyIdToken(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { exp: t - 30 }), rsa), opts()), 'within the clock skew');
  bad(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { iat: t + 120 }), rsa), /issued in the future/);
  bad(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { nbf: t + 120 }), rsa), /not valid yet/);
  bad(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { sub: '' }), rsa), /no subject/);
  bad(sign({ alg: 'RS256', kid: 'r1' }, base, rsa), /nonce/, { nonce: '' });
  bad(sign({ alg: 'RS256', kid: 'r1' }, Object.assign({}, base, { aud: ['c'], azp: 'other' }), rsa), /azp/);
  bad('a.b', /not a signed JWT/); bad('x'.repeat(20000), /too large/); bad(`${b64u('nope')}.${b64u(base)}.AAAA`, /not JSON/);
  bad(`${b64u('1')}.${b64u('2')}.AAAA`, /not JSON objects/);
  // a 1024-bit RSA key is refused; a key marked for encryption is not used to verify
  const weak = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const wk = { kid: 'w', privateKey: weak.privateKey, jwk: Object.assign(weak.publicKey.export({ format: 'jwk' }), { kid: 'w' }) };
  bad(sign({ alg: 'RS256', kid: 'w' }, base, wk), /no key/, { jwks: { keys: [wk.jwk] } });
  bad(sign({ alg: 'RS256', kid: 'r1' }, base, rsa), /no key/, { jwks: { keys: [Object.assign({}, rsa.jwk, { use: 'enc' })] } });
  // no kid: the only key that fits is used
  assert.ok(O.verifyIdToken(sign({ alg: 'RS256' }, base, rsa), opts({ jwks: { keys: [rsa.jwk] } })));
  bad(sign({ alg: 'RS256' }, base, rsa), /no key/, { jwks: { keys: [rsa.jwk, Object.assign({}, rsa.jwk, { kid: 'r2' })] } });
  bad(sign({ alg: 'RS256', kid: 'r1' }, base, rsa), /no key/, { jwks: { keys: [Object.assign({}, rsa.jwk, { n: 'broken' })] } });
});

test('configuration: secrets only from files or the environment, every group names its tenant, safe defaults', () => {
  const ok = { issuer: 'https://idp.example', clientId: 'c', redirectUrl: 'https://fo.example/auth/callback', groups: { g: { roles: ['read'], tenant: '*' } } };
  const c = O.normalize(ok);
  assert.deepEqual([c.secure, c.origin, c.callbackPath, c.clockSkewS, c.sessionS, c.tokenEndpointAuth, c.groupsClaim, c.algs], [true, 'https://fo.example', '/auth/callback', 60, 28800, 'none', 'groups', ['RS256', 'ES256']]);
  const bad = (o, re) => assert.throws(() => O.normalize(Object.assign({}, ok, o)), re);
  bad({ issuer: 'http://idp.example' }, /issuer must be https/);
  bad({ redirectUrl: 'http://fo.example/auth/callback' }, /redirectUrl must be https/);
  bad({ redirectUrl: 'https://fo.example/callback' }, /under \/auth\//);
  bad({ redirectUrl: 'https://fo.example/auth/callback?x=1' }, /no query/);
  bad({ redirectUrl: 'nope' }, /not a URL/);
  bad({ clientId: '' }, /clientId is required/);
  bad({ clockSkewS: 3600 }, /clockSkewS is 0 to 300/);
  bad({ sessionHours: 48 }, /sessionHours/);
  bad({ algs: ['HS256'] }, /no none, no HS\*/); bad({ algs: ['none'] }, /no none/);
  bad({ scopes: ['email'] }, /includes openid/);
  bad({ tokenEndpointAuth: 'client_secret_post' }, /needs the client secret/); bad({ tokenEndpointAuth: 'private_key_jwt' }, /tokenEndpointAuth is/);
  bad({ sessionKey: 'short' }, /at least 32/);
  bad({ groups: {} }, /at least one group/);
  bad({ groups: { g: { roles: ['read'] } } }, /tenant is required/);
  bad({ groups: { g: { roles: ['root'], tenant: '*' } } }, /unknown role root/);
  bad({ groups: { g: { roles: [], tenant: '*' } } }, /roles is a list/);
  bad({ groups: { g: { roles: ['read'], tenant: { teams: ['x'] } } } }, /unknown key teams/);
  bad({ groups: { g: { roles: ['read'], tenant: { pools: 'x' } } } }, /tenant\.pools is a list/);
  bad({ groups: { g: { roles: ['read'], tenant: ['x'] } } }, /"\*" or an object/);
  assert.equal(O.normalize(Object.assign({}, ok, { redirectUrl: 'http://localhost:9400/auth/callback' })).secure, false, 'http on this machine only');
  assert.equal(O.normalize(Object.assign({}, ok, { clientSecret: 's' })).tokenEndpointAuth, 'client_secret_basic');
  assert.equal(O.normalize(Object.assign({}, ok, { defaultReturn: '//evil.example' })).defaultReturn, '/studio/?source=self');
  // the file and the environment
  const dir = tmp(), f = path.join(dir, 'oidc.json'), sec = path.join(dir, 'secret');
  fs.writeFileSync(sec, 'from-a-file\n');
  fs.writeFileSync(f, JSON.stringify(Object.assign({}, ok, { clientSecretFile: sec })));
  assert.equal(O.oidcConfig(undefined, {}), null, 'off unless configured');
  assert.equal(O.oidcConfig(f, {}).clientSecret, 'from-a-file');
  const e = O.oidcConfig(undefined, { FLEETOPS_OIDC_CONFIG: f, FLEETOPS_OIDC_CLIENT_SECRET: 'env', FLEETOPS_OIDC_ISSUER: 'https://idp2.example', FLEETOPS_OIDC_GROUPS_CLAIM: 'roles', FLEETOPS_OIDC_SESSION_KEY: 'x'.repeat(32) });
  assert.deepEqual([e.clientSecret, e.issuer, e.groupsClaim, e.sessionKey], ['env', 'https://idp2.example', 'roles', 'x'.repeat(32)]);
  fs.writeFileSync(f, JSON.stringify(Object.assign({}, ok, { clientSecret: 'inline' })));
  assert.throws(() => O.oidcConfig(f, {}), /clientSecret does not go in the config file/);
  fs.writeFileSync(f, JSON.stringify(Object.assign({}, ok, { clientSecretFile: path.join(dir, 'missing') })));
  assert.throws(() => O.oidcConfig(f, {}), /cannot read the client secret file/);
  fs.writeFileSync(f, '[]'); assert.throws(() => O.oidcConfig(f, {}), /JSON object/);
  // no session key: one is generated for the process, and the server says so
  assert.match(O.createOidc(c).keyNote, /sessions end when it restarts/);
  assert.equal(O.createOidc(O.normalize(Object.assign({}, ok, { sessionKey: 'y'.repeat(40) }))).keyNote, null);
  assert.equal(O.createOidc(c).cookieName, '__Host-fo_session', 'the __Host- prefix behind https');
});

test('group mapping, the groups claim, sealed cookies, return paths', () => {
  const m = O.checkMapping({ sre: { roles: ['read', 'approve'], tenant: '*' }, chat: { roles: ['read'], tenant: { pools: ['chat'], namespaces: ['ns-chat'] } }, search: { roles: ['read'], tenant: { pools: ['search'], infra: true } } });
  assert.equal(O.mapGroups(['nobody'], m), null); assert.equal(O.mapGroups(undefined, m), null);
  assert.deepEqual(O.mapGroups(['chat', 'search'], m), { roles: ['read'], tenant: { namespaces: ['ns-chat'], pools: ['chat', 'search'], infra: true }, groups: ['chat', 'search'] });
  assert.deepEqual(O.mapGroups(['chat', 'sre'], m).tenant, '*'); assert.deepEqual(O.mapGroups(['chat', 'sre'], m).roles, ['read', 'approve']);
  assert.equal(O.mapGroups(['toString'], m), null, 'only the mapping\'s own keys');
  assert.deepEqual(O.groupsOf({ groups: ['a', 2, {}] }, 'groups'), ['a', '2']);
  assert.deepEqual(O.groupsOf({ hd: 'example.com' }, 'hd'), ['example.com'], 'a single-valued claim, e.g. Google\'s hosted domain');
  assert.deepEqual(O.groupsOf({ realm_access: { roles: ['fleet-admin'] } }, 'realm_access.roles'), ['fleet-admin'], 'a nested claim (Keycloak realm roles)');
  assert.deepEqual(O.groupsOf({}, 'groups'), []);
  const box = O.sealer('s'.repeat(40)), sealed = box.seal('a', { x: 1 });
  assert.deepEqual(box.open('a', sealed), { x: 1 });
  assert.equal(box.open('b', sealed), null, 'sealed for another cookie');
  assert.equal(box.open('a', sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA')), null, 'tampered');
  assert.equal(O.sealer('t'.repeat(40)).open('a', sealed), null, 'another key'); assert.equal(box.open('a', 'short'), null); assert.equal(box.open('a', undefined), null);
  assert.deepEqual(O.parseCookies('a=1; b=x=y; a=2; junk'), { a: '1', b: 'x=y' });
  for (const p of ['/studio/', '/studio/?source=self', '/query']) assert.ok(O.safeReturn(p), p);
  for (const p of ['//evil.example', '/\\evil.example', 'https://evil.example', 'studio', '/a b', '/a\nb', '/x\u007f', 1, '/' + 'x'.repeat(600)]) assert.ok(!O.safeReturn(p), String(p));
  assert.ok(O.safeEqual('abc', 'abc')); assert.ok(!O.safeEqual('abc', 'abd')); assert.ok(!O.safeEqual('abc', 'ab')); assert.ok(!O.safeEqual(1, 1));
});

test('a return path that is not this server\'s falls back to Studio; a sign-in past its 10 minutes is refused', async () => {
  const idp = await provider(), fo = await fleetops(idp);
  try {
    const { callback } = await signIn(browser(), fo, 'https://evil.example/phish');
    assert.equal(callback.headers.get('location'), '/studio/?source=self');
    // the clock moves 11 minutes between login and callback
    let clock = now();
    const late = O.createOidc(fo.cfg, { now: () => clock });
    const req = (url, cookie) => Object.assign(new http.IncomingMessage(null), { method: 'GET', url, headers: cookie ? { cookie } : {} });
    const res = () => { const r = { code: 0, h: {}, body: '' }; return Object.assign(r, { writeHead(c, h) { r.code = c; r.h = h; }, end(b) { r.body = String(b || ''); } }); };
    const r1 = res(); await late.routes(req('/auth/login'), r1);
    assert.equal(r1.code, 302);
    const tx = r1.h['set-cookie'][0].split(';')[0], st = new URL(r1.h.location).searchParams.get('state');
    clock += 11 * 60;
    const r2 = res(); await late.routes(req(`/auth/callback?code=x&state=${st}`, tx), r2);
    assert.equal(r2.code, 400); assert.match(r2.body, /expired/);
    assert.equal(await late.routes(req('/elsewhere'), res()), false);
  } finally { fo.srv.close(); idp.close(); }
});

test('fleetops serve finds the built Studio and Infrascry pages to serve', () => {
  const pages = builtPages();
  assert.match(pages['/studio/'], /Intelligence Studio/); assert.equal(pages['/studio'], pages['/studio/']);
  assert.match(pages['/infrascry/'], /Infrascry/);
  assert.deepEqual(builtPages(tmp()), {}, 'an image without dist/ serves none');
});

test('the live dashboard: a signed-in approver acts under their own name; the same POST from another site is refused', async () => {
  const idp = await provider(), fo = await fleetops(idp, { routes: (store, dir) => liveRoutes({ store, stateDir: path.join(dir, 'agent') }) });
  try {
    const b = browser(); await signIn(b, fo);
    const pause = origin => b.go(`${fo.base}/api/agent/pause`, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, origin ? { origin } : {}), body: JSON.stringify({ by: 'someone-else' }) });
    assert.equal((await pause('https://evil.example')).status, 403);
    const r = await pause(fo.base);
    assert.equal(r.status, 200); assert.equal((await r.json()).by, 'oidc:alice@example.com', 'the approver is the signed-in person, not a name in the body');
    // a read-only group cannot approve
    idp.user = { sub: 'u-2', email: 'bob@example.com', groups: ['team-chat'] };
    const c = browser(); await signIn(c, fo);
    assert.equal((await c.go(`${fo.base}/api/agent/pause`, { method: 'POST', headers: { origin: fo.base, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  } finally { fo.srv.close(); idp.close(); }
});

test('mapping people by address (groupsClaim email) only with a verified address', async () => {
  const idp = await provider(), fo = await fleetops(idp, { extra: { groupsClaim: 'email' }, groups: { 'alice@example.com': { roles: ['read'], tenant: '*' } } });
  try {
    idp.user = { sub: 'u-1', email: 'alice@example.com', email_verified: true };
    assert.equal((await signIn(browser(), fo)).callback.status, 302);
    idp.user = { sub: 'u-9', email: 'alice@example.com' };
    assert.equal((await signIn(browser(), fo)).callback.status, 403, 'not verified: no mapping by address');
  } finally { fo.srv.close(); idp.close(); }
});
