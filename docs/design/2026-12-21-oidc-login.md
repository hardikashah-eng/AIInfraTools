# OIDC login for `fleetops serve` and Intelligence Studio

Date: 2026-12-21 · Status: proposed (draft PR) · Area: `fleetops/src/oidc.mjs`, `fleetops/src/ingest.mjs`,
`fleetops/src/studio/page.mjs`, the Helm chart

## Problem

Today, reading `fleetops serve` from a browser means pasting a bearer token. Studio, Infrascry and the live dashboard
all ask for one, and an admin has to make it with `fleetops token create`, hand it over, and remember to revoke it.

This doesn't scale past a pilot:

- Enterprise buyers list SSO/OIDC as a must-have to get in the door (`docs/product/ROADMAP-2027H1.md`, "Trust").
- Security reviews ask how access ends when someone leaves.
- Approvals on the live dashboard are recorded under a token's name, not a person's.

## Backlog item and goal

**AIT-06** (P0, about 3 days), roadmap week 4 ("January: Focus and trust, part 1"): "OIDC login for `fleetops serve`
and Studio (map IdP groups to existing roles and tenant scopes)".

- **Verification:** CI logs in through a test OIDC provider, and existing tokens still work.
- **Validation:** login works against a real Okta or Google test tenant in the pilot setup.

The goal it serves: AIInfraTools as the most enterprise-friendly, heterogeneous-hardware platform. Signing in through
the customer's own identity provider, with on-prem and no-egress options, is table stakes for that.

## Goals

- People sign in through any OpenID Connect provider (Okta, Google, Entra ID, Keycloak) with the Authorization Code
  flow and PKCE.
- IdP groups map, by configuration, to the **existing** roles (`read`, `ingest`, `approve`, `admin`) and tenant scopes
  (`namespaces`, `owners`, `pools`, `clusters`, `infra`). A person in no mapped group gets nothing.
- Off by default. Bearer tokens behave exactly as before, with OIDC on or off.
- Studio works signed in, with no token and no CORS setup.
- No new dependencies: Node 22's `crypto` and `fetch` only.
- Safe by default: the algorithms are pinned, the clock skew is bounded, cookies are sealed and HttpOnly, and secrets
  never appear in logs.

## Non-goals (follow-ups)

- **AIT-07:** a UI or command to edit the group mapping. This item reads it from config.
- **AIT-08:** finer roles (viewer, operator, approver, admin). This item reuses today's roles.
- Logging out at the provider, back-channel logout, refresh tokens and sliding sessions.
- `private_key_jwt` or mTLS client authentication, and encrypted ID tokens.
- Sign-in for `fleetops query ui` and `fleetops shadow serve`, which keep bearer tokens.
- Google Groups through the Cloud Identity API. Google maps by Workspace domain (`hd`) or by verified address for now.

## Design

`src/oidc.mjs` has four parts:

1. **Config.** `oidcConfig(file, env)` reads a JSON file (`--oidc FILE` or `FLEETOPS_OIDC_CONFIG`) and environment
   overrides. The client secret and the session key come only from files or the environment: the JSON refuses them.
   `normalize()` checks the config:
   - https URLs, except on localhost;
   - a callback under `/auth/`;
   - `algs` only from `RS256` and `ES256`;
   - skew 0 to 300 s, sessions of at most 24 h;
   - every group names its tenant.
2. **ID token verification.** `verifyIdToken()` checks, in this order:
   - the JWS shape and size;
   - the `alg`, against an allowlist and before any key is looked at;
   - no `crit` header;
   - the key, picked from the JWKS by `kid`, with the right type and curve, `use: sig`, and RSA of at least 2048 bits;
   - the signature (`ieee-p1363` for ES256);
   - `iss`, `aud`, `azp`, `exp`, `iat` and `nbf` with skew, then `nonce` (constant-time) and `sub`.
3. **Provider client.**
   - Discovery is cached for an hour. Its `issuer` must equal the configured one, its endpoints must be https, and it
     must support S256 PKCE and an allowed alg.
   - The JWKS is cached and fetched again on an unknown `kid`, at most every 30 s.
   - Every call goes through the egress allowlist, with a timeout.
4. **Routes and sessions.**
   - `/auth/login`, the callback and `/auth/logout`.
   - `session(req)` turns the cookie back into a caller.
   - `sameOrigin(req)` checks the Origin of requests that change something.
   - Cookies are sealed with AES-256-GCM. The key is derived with HKDF from the session key, and the cookie name is the
     associated data.
   - The session holds `{sub, name, groups that the mapping names, iat, exp}`. Roles and tenant are mapped on every
     request, by `mapGroups()`, the seam for AIT-07 and AIT-08.

`ingest.server()` takes `oidc` and `pages`:

- The pages (Studio, Infrascry) are served without auth.
- The OIDC routes come next. Then a request with a bearer token goes through `authenticate()` as before. Only with no
  `Bearer <token>` does the session cookie count.
- A session request other than GET or HEAD must pass `sameOrigin`.
- With OIDC on and no tokens file, `tokens` is `[]`, so open mode can never happen by accident.

`fleetops serve` builds all this from `--oidc`. The Helm chart adds `fleetops.oidc { enabled, existingSecret }`,
which mounts `oidc.json`, `client-secret` and `session-key`. The image now carries the built Studio and Infrascry
pages.

Studio (`src/studio/page.mjs`):

- `?source=self` opens Live on the page's own origin.
- With no token, calls carry no `Authorization` header. The browser sends the same-origin cookie on its own.
- A 401 shows **Sign in**, which links to `/auth/login?return=…`. When signed in, the same link reads **Sign out**. A
  403 says the groups give no read role.

The live dashboard no longer sends a placeholder `Bearer -`, which a server with OIDC would have refused as a bad
token.

## Architecture

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (Studio)
  participant F as fleetops serve
  participant P as OIDC provider
  B->>F: GET /auth/login?return=/studio/?source=self
  F->>P: GET /.well-known/openid-configuration (cached 1 h)
  F-->>B: 302 to authorize_endpoint (state, nonce, S256 challenge)<br/>Set-Cookie fo_oidc = seal(state, nonce, verifier, return), 10 min
  B->>P: GET /authorize …
  P-->>B: sign-in page, then 302 to /auth/callback?code&state&iss
  B->>F: GET /auth/callback (cookie fo_oidc)
  F->>F: open fo_oidc, compare state (constant time), check iss
  F->>P: POST token_endpoint (code, verifier, client auth)
  P-->>F: { id_token }
  F->>P: GET jwks_uri (cached; again on an unknown kid, ≤ 1 per 30 s)
  F->>F: verify signature (RS256/ES256), iss, aud/azp, exp/iat/nbf ± skew, nonce
  F->>F: groups claim → mapGroups → roles + tenant (none mapped: 403, no session)
  F-->>B: 302 /studio/?source=self<br/>Set-Cookie __Host-fo_session = seal(sub, name, groups, exp); HttpOnly; Secure; SameSite=Lax
  B->>F: POST /api/fleet-query (cookie, Origin = this server)
  F->>F: no bearer token → session → mapGroups(current config) → can(read) → tenant-scoped view
  F-->>B: 200 rows for this person's scope
```

## Alternatives considered

- **A dependency (openid-client, jose).** These are mature, but the repository's first rule is no run-time
  dependencies. The verification surface we need (two algorithms, the JWKS, the code flow) is small, and the tests
  cover each check.
- **A sidecar proxy (oauth2-proxy) in front of fleetops.** No code in fleetops, but:
  - It gives one identity, not role and tenant mapping into fleetops' own scopes.
  - Every deployment carries one more component.
  - Air-gapped installs would need another image.
  The docs can still mention it for providers that need SAML.
- **Server-side session store.** Easy to revoke one session, but it needs state shared across replicas and restarts.
  Sealed cookies with a short life, mapped on every request, give immediate revocation by group, which is what
  admins act on. Revoking a single person's session is a follow-up (a deny list by `sub`).
- **Bearer ID tokens from the browser (implicit-style).** This would put tokens in JavaScript. An HttpOnly cookie keeps
  them out of reach of the page's own scripts.
- **The session as an HMAC-signed JWT.** This would expose the groups and tenant to anyone holding the cookie.
  AES-GCM gives integrity and confidentiality for the same cost.

## Testing

`fleetops/tests/oidc.test.mjs` runs an OpenID provider in the test process:

- discovery, a JWKS, an authorize endpoint and a token endpoint;
- a check of the PKCE verifier and of client_secret_basic with a secret that needs form-encoding;
- RSA-2048 and P-256 keys made by `node:crypto`.

CI signs in end to end and calls the API and the query routes with the cookie. Separate tests cover:

- **Token checks.** Bad signature; wrong `iss`, `aud` or `azp`; expired; issued in the future; `nbf`; `alg: none`;
  HS256 signed with the public key; a weak RSA key; `crit`; `use: enc`.
- **Response checks.** State and nonce mismatches; no sign-in cookie (login CSRF); an RFC 9207 `iss` mismatch; a
  sign-in past 10 minutes; the token endpoint refusing the code.
- **Keys and discovery.** JWKS rotation and its rate limit; discovery issuer, endpoint, PKCE and alg checks.
- **Groups.** Group union and team scoping; refusal with no mapped group, and with Entra's overage claim; access
  revoked when the mapping changes; mapping by verified address only.
- **Cookies and requests.** Cross-origin POSTs refused; logout; approvals on the live dashboard under the signed-in
  name.
- **Bearer tokens.** Tokens work unchanged; a wrong token is never rescued by a cookie; no open mode with OIDC on and
  no tokens.
- **Config.** All the validation rules.

`fleetops/tests/studio.test.mjs` covers Sign in and Sign out and the behaviour on the page's own origin. The whole
fleetops suite runs under the coverage floors (`npm run test:coverage`).

Not tested here:

- A real tenant (Okta, Google, Entra ID, Keycloak).
- A real browser's cookie handling.
- `helm lint` and `helm template` with the new values, because Helm was not installed. The chart's CI job runs them.

## Risks

| Risk | Mitigation |
|---|---|
| Providers differ in claims (where the groups are, overage, `email_verified`) | `groupsClaim` takes a dotted path or a single-valued claim. The overage claim is detected and named. Mapping by email requires `email_verified: true`. Pilot validation steps are in `fleetops/docs/OIDC.md`. |
| No session key configured, so sessions end on every restart | The server says so at start. The Helm chart requires a `session-key` in the Secret. |
| A session stays valid for up to `sessionHours` after a person leaves the IdP | Removing a group from the mapping revokes at once. The default is 8 h and the cap is 24 h. A deny list and back-channel logout are follow-ups. |
| A misconfigured `redirectUrl` origin breaks POSTs from Studio | The Origin check uses the redirect URL's origin, and the docs say to set it to the public URL. |
| Clock drift between fleetops and the IdP | Skew is configurable from 0 to 300 s, 60 s by default. The error says to check the clocks. |

## Follow-ups

- **AIT-07:** edit the group mapping from Studio or the CLI, with a dry-run "who gets what".
- **AIT-08:** viewer, operator, approver and admin roles on top of `mapGroups()`.
- Sign-in for `fleetops query ui` and `fleetops shadow serve`.
- Logging out at the provider (`end_session_endpoint`), and a deny list for one person's sessions by `sub`.
- Google Groups through Cloud Identity, and Entra's Graph lookup on overage.
