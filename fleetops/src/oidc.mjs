// OpenID Connect login for `fleetops serve` and the pages it serves (Studio, Infrascry, the query page): people sign in
// with the company's identity provider (Okta, Google, Entra ID, Keycloak, any OIDC provider) instead of pasting a
// bearer token. Off unless configured; bearer tokens work exactly as before whether it is on or off.
//
// The flow is the Authorization Code flow with PKCE (OpenID Connect Core 1.0 §3.1, RFC 7636), with Node's own crypto
// and fetch, no dependencies:
//   GET /auth/login[?return=/path]   → 302 to the provider's authorization endpoint, with state, nonce and an S256 code
//                                      challenge; the state, nonce and verifier ride in a sealed, HttpOnly cookie
//   GET <redirect path>?code&state   → state checked, the code exchanged at the token endpoint with the verifier, the ID
//                                      token verified (signature by the provider's JWKS, RS256 or ES256; issuer;
//                                      audience; expiry, issued-at and not-before with a bounded clock skew; nonce),
//                                      the groups mapped to a role set and tenant scope, a session cookie set
//   GET|POST /auth/logout            → the session cookie cleared (the provider's own session is left alone)
// The session cookie is sealed with AES-256-GCM (authenticated encryption: a changed byte fails to open), HttpOnly,
// SameSite=Lax, Path=/, Secure and __Host- prefixed when the redirect URL is https. It holds the subject, the display
// name and only the groups the mapping names; roles and tenant are mapped from them on every request, so taking a group
// out of the mapping takes its access away at once.
//
// Threat model, briefly (docs/OIDC.md has the rest):
//   - a forged or altered ID token: refused (signature by a key from the provider's JWKS; alg none, HS*, an alg the
//     config does not allow, a key of the wrong type or an RSA key under 2048 bits are refused before any check)
//   - a token for another app or provider: refused (aud must name the client id, azp too when there are several
//     audiences; iss must be the configured issuer, and the discovery document must say the same issuer)
//   - a replayed or injected authorization response: refused (state and nonce are single-use, random, bound to the
//     browser by the sealed cookie and compared in constant time; PKCE binds the code to that browser's verifier;
//     an `iss` response parameter, RFC 9207, must match)
//   - cross-site requests riding the session cookie: SameSite=Lax keeps it off cross-site POSTs, and a cookie-
//     authenticated request that is not GET/HEAD must also come from this server's own origin (Origin header)
//   - an open redirect through ?return=: only a path on this server is accepted
//   - secrets in logs: the client secret, codes, tokens, cookies and state never go to a log or the audit trail
//
// AIT-07 (group-to-role mapping UI) and AIT-08 (viewer/operator/approver/admin RBAC) build on mapGroups(): this item
// maps IdP groups to the roles and tenant scopes bearer tokens already have (security.mjs), from configuration.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { checkEgress } from './security.mjs';

// the roles a token can hold today (security.mjs, live.mjs): ingest, read, approve, admin
export const ROLES = ['read', 'ingest', 'approve', 'admin'];
export const ALGS = ['RS256', 'ES256'];
const TENANT_KEYS = ['namespaces', 'owners', 'pools', 'clusters'];
const MAX_SKEW_S = 300, MAX_SESSION_H = 24, TX_TTL_S = 600;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const b64u = b => Buffer.from(b).toString('base64url');
const fromB64u = s => Buffer.from(String(s), 'base64url');

// Constant-time equality for two strings of any length (both hashed first, so lengths don't leak through timing).
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest(), hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

// https, or http only on this machine (a local test provider or a laptop setup)
function checkUrl(what, u) {
  let url;
  try { url = new URL(u); } catch { throw new Error(`oidc: ${what} is not a URL (${String(u).slice(0, 80)})`); }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return url;
  throw new Error(`oidc: ${what} must be https (http only for localhost): ${url.origin}`);
}

// ---------- configuration ----------
// A JSON file (--oidc FILE or FLEETOPS_OIDC_CONFIG), with environment overrides for what a deployment sets per cluster:
//   FLEETOPS_OIDC_ISSUER, FLEETOPS_OIDC_CLIENT_ID, FLEETOPS_OIDC_REDIRECT_URL, FLEETOPS_OIDC_GROUPS_CLAIM,
//   FLEETOPS_OIDC_CLIENT_SECRET or FLEETOPS_OIDC_CLIENT_SECRET_FILE, FLEETOPS_OIDC_SESSION_KEY or …_SESSION_KEY_FILE.
// The client secret and the session key are never read from the JSON itself, only from a file it names or the
// environment, so the config can live in a ConfigMap and the secrets in a Secret.
// → the normalized config, or null when OIDC is not configured (no file, no issuer in the environment)
export function oidcConfig(file, env = process.env) {
  const path = file && file !== true ? String(file) : env.FLEETOPS_OIDC_CONFIG || '';
  if (!path && !env.FLEETOPS_OIDC_ISSUER) return null;
  const j = path ? JSON.parse(fs.readFileSync(path, 'utf8')) : {};
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('oidc: the config is a JSON object');
  for (const k of ['clientSecret', 'sessionKey']) if (k in j) throw new Error(`oidc: ${k} does not go in the config file; use ${k}File or the environment (FLEETOPS_OIDC_${k === 'clientSecret' ? 'CLIENT_SECRET' : 'SESSION_KEY'})`);
  const readSecret = (f, what) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { throw new Error(`oidc: cannot read the ${what} file ${f} (${e.code || e.message})`); } };
  const secretFile = env.FLEETOPS_OIDC_CLIENT_SECRET_FILE || j.clientSecretFile;
  const keyFile = env.FLEETOPS_OIDC_SESSION_KEY_FILE || j.sessionKeyFile;
  return normalize(Object.assign({}, j, {
    issuer: env.FLEETOPS_OIDC_ISSUER || j.issuer,
    clientId: env.FLEETOPS_OIDC_CLIENT_ID || j.clientId,
    redirectUrl: env.FLEETOPS_OIDC_REDIRECT_URL || j.redirectUrl,
    groupsClaim: env.FLEETOPS_OIDC_GROUPS_CLAIM || j.groupsClaim,
    clientSecret: env.FLEETOPS_OIDC_CLIENT_SECRET || (secretFile ? readSecret(secretFile, 'client secret') : undefined),
    sessionKey: env.FLEETOPS_OIDC_SESSION_KEY || (keyFile ? readSecret(keyFile, 'session key') : undefined),
  }));
}

// Checks a config object and fills the defaults. Exported for tests and for callers that build the config themselves.
export function normalize(c) {
  const need = k => { if (!c[k] || typeof c[k] !== 'string') throw new Error(`oidc: ${k} is required`); return c[k]; };
  const issuer = need('issuer'), clientId = need('clientId'), redirect = checkUrl('redirectUrl', need('redirectUrl'));
  checkUrl('issuer', issuer);
  if (redirect.search || redirect.hash) throw new Error('oidc: redirectUrl has no query or fragment');
  if (redirect.pathname === '/' || !redirect.pathname.startsWith('/auth/')) throw new Error('oidc: redirectUrl is this server\'s callback path under /auth/, e.g. https://fleetops.example.com/auth/callback');
  const skew = c.clockSkewS == null ? 60 : +c.clockSkewS;
  if (!(skew >= 0 && skew <= MAX_SKEW_S)) throw new Error(`oidc: clockSkewS is 0 to ${MAX_SKEW_S} seconds`);
  const hours = c.sessionHours == null ? 8 : +c.sessionHours;
  if (!(hours > 0 && hours <= MAX_SESSION_H)) throw new Error(`oidc: sessionHours is more than 0 and at most ${MAX_SESSION_H}`);
  const algs = c.algs == null ? ALGS.slice() : c.algs;
  if (!Array.isArray(algs) || !algs.length || algs.some(a => !ALGS.includes(a))) throw new Error(`oidc: algs is a list of ${ALGS.join(', ')} (no none, no HS*)`);
  const scopes = c.scopes == null ? ['openid', 'email', 'profile'] : c.scopes;
  if (!Array.isArray(scopes) || !scopes.includes('openid') || scopes.some(s => typeof s !== 'string' || /\s/.test(s))) throw new Error('oidc: scopes is a list that includes openid');
  const auth = c.tokenEndpointAuth || (c.clientSecret ? 'client_secret_basic' : 'none');
  if (!['client_secret_basic', 'client_secret_post', 'none'].includes(auth)) throw new Error('oidc: tokenEndpointAuth is client_secret_basic, client_secret_post or none');
  if (auth !== 'none' && !c.clientSecret) throw new Error(`oidc: tokenEndpointAuth ${auth} needs the client secret (clientSecretFile or FLEETOPS_OIDC_CLIENT_SECRET)`);
  if (c.sessionKey != null && String(c.sessionKey).length < 32) throw new Error('oidc: the session key is at least 32 characters (e.g. openssl rand -base64 48)');
  return {
    issuer, clientId, clientSecret: c.clientSecret || null, tokenEndpointAuth: auth, redirectUrl: redirect.href, callbackPath: redirect.pathname,
    origin: redirect.origin, secure: redirect.protocol === 'https:', scopes, algs, clockSkewS: skew, sessionS: Math.round(hours * 3600),
    groupsClaim: c.groupsClaim || 'groups', nameClaims: Array.isArray(c.nameClaims) && c.nameClaims.length ? c.nameClaims : ['email', 'preferred_username', 'sub'],
    groups: checkMapping(c.groups), sessionKey: c.sessionKey ? String(c.sessionKey) : null, defaultReturn: typeof c.defaultReturn === 'string' && safeReturn(c.defaultReturn) ? c.defaultReturn : '/studio/?source=self',
  };
}

// groups: { "<group as the provider sends it>": { roles: [...], tenant: "*" | { namespaces?, owners?, pools?, clusters?, infra? } } }
// Every entry names its tenant on purpose: a group that only should see one team's pools must not default to all.
export function checkMapping(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || !Object.keys(m).length) throw new Error('oidc: groups maps at least one group to { roles, tenant }');
  const out = {};
  for (const [g, v] of Object.entries(m)) {
    if (!v || !Array.isArray(v.roles) || !v.roles.length) throw new Error(`oidc: groups["${g}"].roles is a list of ${ROLES.join(', ')}`);
    for (const r of v.roles) if (!ROLES.includes(r)) throw new Error(`oidc: groups["${g}"]: unknown role ${r} (${ROLES.join(', ')})`);
    if (v.tenant === undefined) throw new Error(`oidc: groups["${g}"].tenant is required: "*" for everything, or { namespaces, owners, pools, clusters, infra }`);
    if (v.tenant !== '*') {
      if (!v.tenant || typeof v.tenant !== 'object' || Array.isArray(v.tenant)) throw new Error(`oidc: groups["${g}"].tenant is "*" or an object`);
      for (const k of Object.keys(v.tenant)) if (![...TENANT_KEYS, 'infra'].includes(k)) throw new Error(`oidc: groups["${g}"].tenant: unknown key ${k}`);
      for (const k of TENANT_KEYS) if (v.tenant[k] !== undefined && (!Array.isArray(v.tenant[k]) || v.tenant[k].some(x => typeof x !== 'string'))) throw new Error(`oidc: groups["${g}"].tenant.${k} is a list of names`);
    }
    out[g] = { roles: [...new Set(v.roles)], tenant: v.tenant };
  }
  return out;
}

// The seam AIT-07/AIT-08 build on: a person's groups → { roles, tenant } (the shape security.mjs's can() and
// visible() read), or null when no group is mapped (no access). Several groups add up: the union of their roles, and
// a tenant of "*" if any group has it, else the union of their lists (visible() matches any of them) and infra if any.
export function mapGroups(groups, mapping) {
  const hit = [...new Set((groups || []).map(String))].filter(g => Object.prototype.hasOwnProperty.call(mapping, g));
  if (!hit.length) return null;
  const roles = [...new Set(hit.flatMap(g => mapping[g].roles))];
  const tenants = hit.map(g => mapping[g].tenant);
  if (tenants.includes('*')) return { roles, tenant: '*', groups: hit };
  const tenant = {};
  for (const k of TENANT_KEYS) { const v = [...new Set(tenants.flatMap(t => t[k] || []))]; if (v.length) tenant[k] = v; }
  if (tenants.some(t => t.infra)) tenant.infra = true;
  return { roles, tenant, groups: hit };
}

// the groups claim: a list (Okta, Keycloak, Entra), or a single string (e.g. Google Workspace's `hd` domain claim).
// The exact claim name first, so a namespaced claim with dots in it (Auth0's `https://fleetops.example.com/groups`)
// is found; then a dotted path into nested claims (Keycloak's `realm_access.roles`).
export function groupsOf(claims, name) {
  const v = claims && typeof claims === 'object' && Object.prototype.hasOwnProperty.call(claims, name) ? claims[name]
    : name.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), claims);
  if (Array.isArray(v)) return v.filter(x => typeof x === 'string' || typeof x === 'number').map(String);
  return typeof v === 'string' || typeof v === 'number' ? [String(v)] : [];
}

// ---------- sealed cookies ----------
// AES-256-GCM with a key derived (HKDF-SHA256) from the session key; the cookie's name is the associated data, so a
// value sealed for one cookie does not open as another. → base64url(iv | tag | ciphertext)
export function sealer(secret) {
  const key = name => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.from('fleetops-oidc-v1'), Buffer.from(name), 32));
  const keys = new Map();
  const k = name => { if (!keys.has(name)) keys.set(name, key(name)); return keys.get(name); };
  return {
    seal(name, obj) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k(name), iv);
      c.setAAD(Buffer.from(name));
      const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
      return b64u(Buffer.concat([iv, c.getAuthTag(), ct]));
    },
    open(name, s) {
      try {
        const b = fromB64u(s);
        if (b.length < 29) return null;
        const d = crypto.createDecipheriv('aes-256-gcm', k(name), b.subarray(0, 12));
        d.setAAD(Buffer.from(name)); d.setAuthTag(b.subarray(12, 28));
        return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
      } catch { return null; }
    },
  };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { const k = part.slice(0, i).trim(); if (!(k in out)) out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

// ---------- ID token verification ----------
// jwks: { keys: [...] } as the provider serves it. → the claims, or throws with what failed (no token content in it).
export function verifyIdToken(jwt, { jwks, issuer, clientId, nonce, now = Date.now() / 1000, skewS = 60, algs = ALGS }) {
  if (typeof jwt !== 'string' || jwt.length > 16384) throw new Error('the ID token is missing or too large');
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]*$/.test(p)) || !parts[2]) throw new Error('the ID token is not a signed JWT (JWS compact form)');
  let header, claims;
  try { header = JSON.parse(fromB64u(parts[0]).toString('utf8')); claims = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch { throw new Error('the ID token header or claims are not JSON'); }
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') throw new Error('the ID token header or claims are not JSON objects');
  // the algorithm first, before any key is looked at: none and HS* (a public key used as an HMAC secret) never pass
  if (typeof header.alg !== 'string' || !algs.includes(header.alg)) throw new Error(`ID token alg ${String(header.alg).slice(0, 16)} is not allowed (${algs.join(', ')})`);
  if (header.crit !== undefined) throw new Error('ID token header has crit extensions, which are not supported');
  const key = pickKey(jwks, header);
  if (!key) throw Object.assign(new Error(`no key in the provider's JWKS for kid ${String(header.kid ?? '(none)').slice(0, 64)}`), { code: 'NO_KEY' });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`), sig = fromB64u(parts[2]);
  const ok = header.alg === 'ES256' ? sig.length === 64 && crypto.verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig) : crypto.verify('sha256', data, key, sig);
  if (!ok) throw new Error('the ID token signature does not verify');
  if (claims.iss !== issuer) throw new Error(`ID token issuer ${String(claims.iss).slice(0, 120)} is not the configured issuer`);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error('the ID token is not for this client (aud)');
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) throw new Error('the ID token\'s authorized party (azp) is not this client');
  if (typeof claims.exp !== 'number' || now > claims.exp + skewS) throw new Error('the ID token has expired');
  if (typeof claims.iat !== 'number' || claims.iat > now + skewS) throw new Error('the ID token was issued in the future (check the clocks)');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || now + skewS < claims.nbf)) throw new Error('the ID token is not valid yet (nbf)');
  if (!safeEqual(String(claims.nonce ?? ''), String(nonce ?? '')) || !nonce) throw new Error('the ID token nonce does not match this login');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('the ID token has no subject');
  return claims;
}

// The key for a JWS header from a JWKS: by kid when the header has one, else the only key that fits; the key's type,
// curve, use and alg must fit the header's alg, and an RSA key is at least 2048 bits.
function pickKey(jwks, header) {
  const keys = (jwks && Array.isArray(jwks.keys) ? jwks.keys : []).filter(k => k && typeof k === 'object'
    && (header.alg === 'ES256' ? k.kty === 'EC' && k.crv === 'P-256' : k.kty === 'RSA')
    && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === header.alg));
  const cand = header.kid !== undefined ? keys.filter(k => k.kid === header.kid) : keys.length === 1 ? keys : [];
  if (cand.length !== 1) return null;
  try {
    const jwk = cand[0].kty === 'RSA' ? { kty: 'RSA', n: cand[0].n, e: cand[0].e } : { kty: 'EC', crv: 'P-256', x: cand[0].x, y: cand[0].y };
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength < 2048) return null;
    return key;
  } catch { return null; }
}

// ---------- the provider and the routes ----------
// cfg: normalize()d. opts: { audit(entry), log(line), now() seconds, jwksMinRefreshMs, metadataTtlMs, timeoutMs }
// → { cfg, routes(req, res) → Promise<bool>, session(req) → who | null, sameOrigin(req) → bool, metadata(), keyNote }
export function createOidc(cfg, opts = {}) {
  const now = opts.now || (() => Date.now() / 1000), log = opts.log || (() => {}), audit = opts.audit || (() => {});
  const jwksMinRefreshMs = opts.jwksMinRefreshMs ?? 30000, metadataTtlMs = opts.metadataTtlMs ?? 3600000, timeoutMs = opts.timeoutMs ?? 10000;
  const keyNote = cfg.sessionKey ? null : 'oidc: no session key configured (sessionKeyFile or FLEETOPS_OIDC_SESSION_KEY): generated one for this process, so sessions end when it restarts';
  const box = sealer(cfg.sessionKey || crypto.randomBytes(48).toString('base64'));
  const SESSION = cfg.secure ? '__Host-fo_session' : 'fo_session', TX = cfg.secure ? '__Host-fo_oidc' : 'fo_oidc';
  const attrs = maxAge => `Path=/; HttpOnly; SameSite=Lax${cfg.secure ? '; Secure' : ''}; Max-Age=${maxAge}`;
  let meta = null, metaAt = 0, jwks = null, jwksAt = 0, jwksPending = null;

  async function getJson(url, init = {}) {
    checkEgress(url);
    const r = await fetch(url, Object.assign({ redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }, init));
    const text = await r.text();
    if (text.length > 1 << 20) throw new Error(`${new URL(url).host} answered with more than 1 MiB`);
    let j = null; try { j = JSON.parse(text); } catch {}
    return { status: r.status, json: j };
  }
  async function metadata() {
    if (meta && Date.now() - metaAt < metadataTtlMs) return meta;
    const url = cfg.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration';
    const r = await getJson(url);
    if (r.status !== 200 || !r.json) throw new Error(`discovery at ${url} answered HTTP ${r.status}`);
    const m = r.json;
    if (m.issuer !== cfg.issuer) throw new Error(`the provider's discovery says issuer ${String(m.issuer).slice(0, 120)}, not the configured ${cfg.issuer}`);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) checkUrl(`the provider's ${k}`, m[k]);
    if (Array.isArray(m.code_challenge_methods_supported) && !m.code_challenge_methods_supported.includes('S256')) throw new Error('the provider does not support PKCE with S256');
    if (Array.isArray(m.id_token_signing_alg_values_supported) && !m.id_token_signing_alg_values_supported.some(a => cfg.algs.includes(a))) throw new Error(`the provider signs ID tokens with ${m.id_token_signing_alg_values_supported.join(', ')}; fleetops allows ${cfg.algs.join(', ')}`);
    meta = m; metaAt = Date.now();
    return meta;
  }
  // the JWKS, cached; refreshed when stale, or (at most every jwksMinRefreshMs) when a token names a kid it lacks
  async function keys(force) {
    const stale = !jwks || Date.now() - jwksAt > metadataTtlMs;
    if (!stale && !(force && Date.now() - jwksAt >= jwksMinRefreshMs)) return jwks;
    if (!jwksPending) jwksPending = (async () => {
      const m = await metadata(), r = await getJson(m.jwks_uri);
      if (r.status !== 200 || !r.json || !Array.isArray(r.json.keys)) throw new Error(`the provider's JWKS answered HTTP ${r.status}`);
      jwks = r.json; jwksAt = Date.now(); return jwks;
    })().finally(() => { jwksPending = null; });
    return jwksPending;
  }
  async function verify(idToken, nonce) {
    const o = { issuer: cfg.issuer, clientId: cfg.clientId, nonce, now: now(), skewS: cfg.clockSkewS, algs: cfg.algs };
    try { return verifyIdToken(idToken, Object.assign({ jwks: await keys(false) }, o)); }
    catch (e) { if (e.code !== 'NO_KEY') throw e; return verifyIdToken(idToken, Object.assign({ jwks: await keys(true) }, o)); }
  }

  const headers = extra => Object.assign({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' }, extra);
  const text = (res, code, body, cookies = []) => { res.writeHead(code, headers({ 'content-type': 'text/plain; charset=utf-8', ...(cookies.length ? { 'set-cookie': cookies } : {}) })); res.end(body.endsWith('\n') ? body : body + '\n'); };
  const redirect = (res, to, cookies = []) => { res.writeHead(302, headers({ location: to, ...(cookies.length ? { 'set-cookie': cookies } : {}) })); res.end(); };
  const clearTx = `${TX}=; ${attrs(0)}`, clearSession = `${SESSION}=; ${attrs(0)}`;

  async function login(req, res, url) {
    const ret = url.searchParams.get('return');
    const back = ret && safeReturn(ret) ? ret : cfg.defaultReturn;
    let m;
    try { m = await metadata(); } catch (e) { log(`oidc: ${e.message}`); return text(res, 502, `The identity provider could not be reached or is misconfigured: ${e.message}`); }
    const state = b64u(crypto.randomBytes(32)), nonce = b64u(crypto.randomBytes(32)), verifier = b64u(crypto.randomBytes(32));
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const tx = box.seal(TX, { state, nonce, verifier, ret: back, exp: now() + TX_TTL_S });
    const to = new URL(m.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.redirectUrl, scope: cfg.scopes.join(' '), state, nonce, code_challenge: challenge, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
    return redirect(res, to.href, [`${TX}=${tx}; ${attrs(TX_TTL_S)}`]);
  }

  async function callback(req, res, url) {
    const fail = (code, why, note) => { audit({ who: note || '-', method: 'GET', path: cfg.callbackPath, status: code, oidc: 'login refused', reason: why }); return text(res, code, `Sign-in failed: ${why}\nStart again at /auth/login.`, [clearTx]); };
    const tx = box.open(TX, parseCookies(req.headers.cookie)[TX]);
    if (!tx || typeof tx.exp !== 'number' || tx.exp < now()) return fail(400, 'this sign-in expired or was started in another browser');
    const p = url.searchParams;
    if (p.get('error')) return fail(401, `the identity provider said ${String(p.get('error')).replace(/[^\w.-]/g, '').slice(0, 64)}`);
    if (!safeEqual(String(p.get('state') || ''), tx.state)) return fail(400, 'the state does not match this sign-in');
    if (p.has('iss') && p.get('iss') !== cfg.issuer) return fail(400, 'the response came from another issuer');
    const code = p.get('code');
    if (!code) return fail(400, 'no authorization code');
    let claims;
    try {
      const m = await metadata();
      const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUrl, code_verifier: tx.verifier });
      const h = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      // RFC 6749 §2.3.1: client_secret_basic form-encodes the id and secret before base64
      if (cfg.tokenEndpointAuth === 'client_secret_basic') h.authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64');
      else { form.set('client_id', cfg.clientId); if (cfg.tokenEndpointAuth === 'client_secret_post') form.set('client_secret', cfg.clientSecret); }
      const r = await getJson(m.token_endpoint, { method: 'POST', headers: h, body: form.toString() });
      if (r.status !== 200 || !r.json || typeof r.json.id_token !== 'string') {
        const err = r.json && typeof r.json.error === 'string' ? r.json.error.replace(/[^\w.-]/g, '').slice(0, 64) : `HTTP ${r.status}`;
        return fail(502, `the token endpoint refused the code (${err})`);
      }
      claims = await verify(r.json.id_token, tx.nonce);
    } catch (e) { log(`oidc: sign-in refused: ${e.message}`); return fail(401, e.message); }
    const name = cfg.nameClaims.map(k => claims[k]).find(v => typeof v === 'string' && v) || claims.sub;
    // mapping people by address (groupsClaim email) needs an address the provider has verified
    const groups = cfg.groupsClaim === 'email' && claims.email_verified !== true ? [] : groupsOf(claims, cfg.groupsClaim);
    const mapped = mapGroups(groups, cfg.groups);
    if (!mapped) {
      // Entra ID sends _claim_names instead of groups when a person is in more than 200 groups (the overage claim)
      const overage = claims._claim_names && claims._claim_names[cfg.groupsClaim] ? ' (the provider left the groups out of the token: too many groups; see docs/OIDC.md)' : '';
      return fail(403, `${name} signed in, but none of their groups (${cfg.groupsClaim}) is mapped to a fleetops role${overage}`, `oidc:${name}`);
    }
    const t = now(), s = { v: 1, sub: claims.sub, name: String(name).slice(0, 200), groups: mapped.groups, iat: t, exp: t + cfg.sessionS };
    const sealed = box.seal(SESSION, s);
    if (sealed.length > 3800) return fail(500, 'the session would not fit in a cookie: map fewer groups');
    audit({ who: `oidc:${s.name}`, method: 'GET', path: cfg.callbackPath, status: 302, oidc: 'login', roles: mapped.roles, tenant: mapped.tenant });
    return redirect(res, tx.ret && safeReturn(tx.ret) ? tx.ret : cfg.defaultReturn, [clearTx, `${SESSION}=${sealed}; ${attrs(cfg.sessionS)}`]);
  }

  // the caller of a request that carries a session cookie, mapped through the current config; null if none or invalid
  function session(req) {
    const s = box.open(SESSION, parseCookies(req.headers.cookie)[SESSION]);
    if (!s || s.v !== 1 || typeof s.exp !== 'number' || s.exp <= now() || !Array.isArray(s.groups)) return null;
    const m = mapGroups(s.groups, cfg.groups);
    return m ? { name: `oidc:${s.name}`, roles: m.roles, tenant: m.tenant, via: 'oidc', sub: s.sub, exp: s.exp } : null;
  }
  // a cookie-authenticated request that changes something must come from this server's own pages
  function sameOrigin(req) {
    const o = req.headers.origin;
    if (typeof o === 'string') return o.toLowerCase() === cfg.origin.toLowerCase();
    return req.headers['sec-fetch-site'] === 'same-origin';
  }
  async function routes(req, res) {
    const url = new URL(req.url || '/', cfg.origin);
    if (url.pathname === '/auth/login' && req.method === 'GET') { await login(req, res, url); return true; }
    if (url.pathname === cfg.callbackPath && req.method === 'GET') { await callback(req, res, url); return true; }
    if (url.pathname === '/auth/logout' && (req.method === 'GET' || req.method === 'POST')) {
      const who = session(req);
      if (who) audit({ who: who.name, method: req.method, path: '/auth/logout', status: 200, oidc: 'logout' });
      text(res, 200, 'Signed out of fleetops. Your identity provider session is unchanged; /auth/login signs you in again.', [clearSession]);
      return true;
    }
    return false;
  }
  return { cfg, routes, session, sameOrigin, metadata, keyNote, cookieName: SESSION };
}

// a path on this server: starts with one slash, no scheme, no host, no backslash or control characters
export function safeReturn(p) {
  return typeof p === 'string' && p.length <= 512 && /^\/(?![/\\])/.test(p) && !/[\\\s]/.test(p) && ![...p].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}
