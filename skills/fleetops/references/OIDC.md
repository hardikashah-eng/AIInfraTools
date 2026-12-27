# Signing in with your identity provider (OIDC)

People sign in to `fleetops serve` and the pages it serves (Intelligence Studio, Infrascry, the query page, the live
dashboard) through your company's identity provider, with no bearer token to paste. It works with Okta, Google,
Microsoft Entra ID, Keycloak and any other OpenID Connect provider. Each person's groups map to the roles and tenant
scopes that bearer tokens already have ([SERVICE.md](SERVICE.md#access)).

OIDC is **off by default.** Bearer tokens work exactly as before whether it is on or off: collectors, Grafana, agents
and scripts keep their tokens.

Backlog item AIT-06 (roadmap: January, "Focus and trust, part 1"). Design: [docs/design/2026-12-21-oidc-login.md](../../docs/design/2026-12-21-oidc-login.md).

## How it works

1. A person opens `https://fleetops.example.com/auth/login`. fleetops sends them to the provider's sign-in page with a
   random `state`, a `nonce` and a PKCE S256 code challenge. These three values travel in a sealed cookie that lives
   for 10 minutes.
2. The provider sends them back to the callback (`redirectUrl`, e.g. `/auth/callback`) with a code. fleetops checks
   `state`, exchanges the code at the provider's token endpoint with the PKCE verifier, and verifies the ID token. The
   checks are the signature (RS256 or ES256, with a key from the provider's JWKS), `iss`, `aud` (and `azp` when there
   are several audiences), `exp`, `iat` and `nbf` with a bounded clock skew, and `nonce`.
3. The person's groups (the `groups` claim, or another claim you name) are matched against your mapping. If no group
   is mapped, the sign-in is refused and no session is made.
4. fleetops sets a session cookie and sends the browser to `/studio/?source=self`, or to the `return` path that was
   given to `/auth/login`. Studio opens in Live mode on this server, signed in.

Each request then works like this:

- **A request with `Authorization: Bearer …`** is decided by the token alone, as before. A wrong token is a 401 even
  if the browser also has a valid session.
- **A request with no token and a valid session cookie** gets the roles and tenant of the session's groups, worked out
  again from the current mapping on every request. So if you take a group out of the mapping, its people lose access
  at once.
- **A request that changes something** (anything but GET or HEAD) and is authenticated by the cookie must come from
  this server's own pages (`Origin` header). Otherwise it is refused with 403.
- **`GET /auth/me`** says who the caller is: name, roles, tenant, and `via` (`oidc`, `token` or `open`).
- **`GET` or `POST /auth/logout`** clears the session cookie. The provider's own session is left alone: a person who
  signs in again may not be asked for a password.

`fleetops serve` also serves Studio at `/studio/` and Infrascry at `/infrascry/`. These are the same files as on the
Pages site, and they hold no data. They are served without auth, so a signed-in browser calls this server from its
own origin and the cookie goes along.

Inside the pages:

- **Studio.** With no token typed, a 401 shows **Sign in**. When signed in, the same link reads **Sign out**.
- **The query page (`/query`) and the live dashboard (`/live`).** These use the session when no token is typed.
- **Approvals on the live dashboard.** They are recorded under the signed-in name, for example
  `oidc:alice@example.com`.

## Set up

### 1. Register fleetops with your provider

The redirect URI is always `https://<your fleetops>/auth/callback`. These steps were written from each provider's
documentation and were **not run against a real tenant** (see "What was tested" below):

- **Okta.** Go to Applications, then Create App Integration. Choose OIDC and Web Application. Grant type:
  Authorization Code. Client authentication: client secret. Sign-in redirect URI: as above. Assign the groups that
  should use fleetops.
  - With a custom authorization server (issuer `https://<org>.okta.com/oauth2/default`), add a `groups` claim to the
    ID token under Security, then API, then the server, then Claims. Use a filter such as "starts with `fleetops-`".
  - With the org authorization server (issuer `https://<org>.okta.com`), set the app's groups claim filter on its
    Sign On tab, and add the `groups` scope to `scopes`.
- **Google.** In the Cloud console, go to APIs & Services, then Credentials. Create an OAuth client ID of type Web
  application, and add the redirect URI. The issuer is `https://accounts.google.com`.
  - **Google ID tokens carry no groups claim.** You can map the Workspace domain with `"groupsClaim": "hd"` and a
    group named `example.com`.
  - Or you can map individual people with `"groupsClaim": "email"` and their addresses as the group names. fleetops
    maps an address only when the token says `email_verified: true`.
  - Mapping Google Groups needs the Cloud Identity API. That is not supported yet (AIT-07).
- **Microsoft Entra ID.** Go to App registrations, then New registration. Choose platform Web and add the redirect URI.
  Then:
  - Make a client secret under Certificates & secrets.
  - Under Token configuration, add a groups claim (security groups, in the ID token).
  - The issuer is `https://login.microsoftonline.com/<tenant-id>/v2.0`.
  - The groups claim carries **group object IDs** (GUIDs), so map those.
  - A person in more than 200 groups gets an "overage" token with no groups. fleetops refuses them and says so. To
    avoid this, limit the claim to "Groups assigned to the application", or use app roles with `"groupsClaim": "roles"`.
- **Keycloak.** Go to Clients, then Create client (OpenID Connect). Turn on Client authentication and turn on the
  Standard flow. Add the valid redirect URI. Then:
  - Under Client scopes, open the dedicated scope and add a mapper: Group Membership, with token claim name `groups`,
    added to the ID token.
  - With "Full group path" on, the groups read `/gpu-sre`, so map them with the slash.
  - Realm roles work too: `"groupsClaim": "realm_access.roles"`.
  - The issuer is `https://<host>/realms/<realm>`.
- **Auth0.** Auth0 recommends namespaced custom claims, named by a URL you control, so a groups claim added by a
  post-login Action reads like `https://fleetops.example.com/groups`. Set `groupsClaim` to that exact name: fleetops
  tries the whole name before reading it as a dotted path.

### 2. Write the config

`oidc.json` holds no secrets, so it can live in a ConfigMap:

```json
{
  "issuer": "https://dev-123456.okta.com/oauth2/default",
  "clientId": "0oa1example",
  "redirectUrl": "https://fleetops.example.com/auth/callback",
  "clientSecretFile": "/etc/fleetops-oidc/client-secret",
  "sessionKeyFile": "/etc/fleetops-oidc/session-key",
  "scopes": ["openid", "email", "profile"],
  "groupsClaim": "groups",
  "groups": {
    "fleetops-sre":       { "roles": ["read", "approve"], "tenant": "*" },
    "fleetops-admins":    { "roles": ["admin"], "tenant": "*" },
    "team-chat":          { "roles": ["read"], "tenant": { "pools": ["chat-70b"], "namespaces": ["ns-chat"] } },
    "hw-ops":             { "roles": ["read"], "tenant": { "infra": true } }
  }
}
```

Make a session key once and keep it: `openssl rand -base64 48 > session-key`.

### 3. Run it

```bash
fleetops serve --host 0.0.0.0 --store /data --tokens tokens.jsonl --oidc oidc.json
```

Bearer tokens still work beside OIDC. Without `--tokens`, there are no bearer tokens at all: with OIDC on, fleetops
never runs in open mode. The redirect URL must be https except on `localhost`, so put fleetops behind TLS (an
ingress, or a reverse proxy).

If your nodes use `--on-prem` or `FLEETOPS_EGRESS_ALLOW`, add the provider's host to the list. fleetops calls the
discovery URL, the JWKS URL and the token endpoint.

**Helm.** Make a Secret with three keys:

```bash
kubectl create secret generic fleetops-oidc --from-file=oidc.json --from-file=client-secret --from-file=session-key
helm upgrade --install aiinfratools deploy/helm/aiinfratools --reuse-values \
  --set fleetops.oidc.enabled=true --set fleetops.oidc.existingSecret=fleetops-oidc \
  --set ingress.enabled=true --set ingress.hosts.fleetops=fleetops.example.com --set ingress.tls.secretName=fleetops-tls
```

The chart mounts the Secret at `/etc/fleetops-oidc/` and points `FLEETOPS_OIDC_CLIENT_SECRET_FILE` and
`FLEETOPS_OIDC_SESSION_KEY_FILE` at it, so `oidc.json` doesn't need to name those files.

**Docker Compose.** Mount the three files read-only, and add `--oidc /etc/fleetops-oidc/oidc.json` to the service's
`command`, plus the two `*_FILE` variables to its `environment`.

## Configuration reference

| Key (`oidc.json`) | Environment override | Default | Meaning |
|---|---|---|---|
| `issuer` | `FLEETOPS_OIDC_ISSUER` | required | The provider's issuer. Discovery must report exactly this value. https, except on localhost. |
| `clientId` | `FLEETOPS_OIDC_CLIENT_ID` | required | The client (application) id. |
| `redirectUrl` | `FLEETOPS_OIDC_REDIRECT_URL` | required | This server's callback, under `/auth/`. https, except on localhost. Its origin is the one that cookie-authenticated POSTs must come from. |
| `clientSecretFile` | `FLEETOPS_OIDC_CLIENT_SECRET_FILE`, or `FLEETOPS_OIDC_CLIENT_SECRET` | none (public client) | The client secret. Never put it in the JSON: `clientSecret` there is refused. |
| `tokenEndpointAuth` | | `client_secret_basic` with a secret, else `none` | Or `client_secret_post`. |
| `sessionKeyFile` | `FLEETOPS_OIDC_SESSION_KEY_FILE`, or `FLEETOPS_OIDC_SESSION_KEY` | generated at start | 32 characters or more. Without one, fleetops makes a key at start and says so: sessions end when it restarts. |
| `groupsClaim` | `FLEETOPS_OIDC_GROUPS_CLAIM` | `groups` | The claim with the groups: a list or a single string. The exact claim name is tried first, so a namespaced claim such as `https://fleetops.example.com/groups` works. Otherwise a dotted path reaches nested claims (`realm_access.roles`). `email` maps verified addresses. |
| `groups` | | required | `{ "<group>": { "roles": [...], "tenant": "*" or {...} } }`. Roles: `read`, `ingest`, `approve`, `admin`. Tenant: `*`, or any of `namespaces`, `owners`, `pools`, `clusters` and `infra: true`. Every group must name its tenant. |
| `scopes` | | `openid email profile` | Must include `openid`. Some providers need `groups`. |
| `algs` | | `RS256, ES256` | Only these two can be allowed. `none` and `HS*` are never accepted. |
| `clockSkewS` | | 60 | 0 to 300 seconds of leeway on `exp`, `iat` and `nbf`. |
| `sessionHours` | | 8 | Session lifetime, at most 24. There is no sliding refresh: sign in again after it ends. |
| `nameClaims` | | `email, preferred_username, sub` | The first one present names the person (shown as `oidc:<name>` in the audit trail and on approvals). |
| `defaultReturn` | | `/studio/?source=self` | Where a sign-in lands when `/auth/login` gets no `return` path. |

The config file comes from `--oidc FILE` or `FLEETOPS_OIDC_CONFIG`. With no file, `FLEETOPS_OIDC_ISSUER` and the
other variables alone can turn OIDC on, but `groups` has to come from a file.

## Group mapping

A person in several mapped groups gets **the union**:

- **Roles.** All the roles of all their groups.
- **Tenant.** `*` if any of their groups has it. Otherwise the union of each list, plus `infra` if any group has it.
  fleetops shows a record when it matches any of these, the same rule as for a token's scope.

A person whose groups match nothing is refused at sign-in.

The session stores only the groups that the mapping names, which keeps the cookie small. So adding a new group to
the mapping takes effect at each person's next sign-in, while removing one takes effect at once.

A UI and a config command for the mapping are AIT-07. Finer roles (viewer, operator, approver, admin) are AIT-08.
Both build on `mapGroups()` in `src/oidc.mjs`.

## Security notes and threat model

| Threat | What stops it |
|---|---|
| A forged or altered ID token | The signature is verified with a key from the provider's JWKS. The `alg` is checked before any key is looked at: `none`, `HS*` (a public key used as an HMAC secret), an alg the config doesn't allow, a key of the wrong type or curve, a key marked `use: enc`, or an RSA key under 2048 bits is refused. A JWS `crit` header is refused. |
| A token for another app or provider | `aud` must name the client id, and `azp` must be the client id when there are several audiences. `iss` must equal the configured issuer, and so must the discovery document's issuer. |
| A replayed or injected authorization response; login CSRF | `state` and `nonce` are 256-bit random values, single-use, and bound to the browser by the sealed cookie. They are compared in constant time. PKCE (S256) binds the code to the verifier. An `iss` response parameter (RFC 9207) must match. |
| Cross-site requests riding the session | The session cookie is `SameSite=Lax`. Cookie-authenticated requests other than GET and HEAD need this server's `Origin`. CORS never allows credentials. |
| A stolen session cookie | The cookie is `HttpOnly`, and `Secure` with the `__Host-` prefix behind https. Its lifetime is bounded (8 h by default, at most 24 h). It is sealed with AES-256-GCM, so a changed byte fails to open. |
| An open redirect through `?return=` | Only a path on this server is accepted: no scheme, no `//`, no backslash, no control characters. |
| Secrets in logs | The client secret, codes, tokens, cookies and `state` are never logged or audited. Sign-ins, refusals and sign-outs go to `<store>/audit/api.jsonl` with the person's name, roles and tenant. |
| The provider changes its keys | On an ID token with an unknown `kid`, the JWKS is fetched again, at most once every 30 s. Discovery and the JWKS are cached for an hour. |

Not covered yet:

- Logging out at the provider (RP-initiated logout).
- Back-channel logout.
- Refresh tokens. Sessions don't extend themselves.
- mTLS or `private_key_jwt` client authentication.
- Encrypted ID tokens (JWE).
- Signing in to `fleetops query ui` or `fleetops shadow serve`. Those still use bearer tokens only.

## What was tested, and what was not

**Tested in CI** (`tests/oidc.test.mjs`) against a test OpenID provider that runs inside the test. It serves
discovery, a JWKS, an authorize endpoint and a token endpoint, and signs ID tokens with RSA-2048 and P-256 keys made
by `node:crypto`. The tests cover:

- **The whole sign-in.** Login redirect, the provider, the callback, the session cookie, and then API and query-route
  calls authorized with the mapped role and tenant.
- **Team scoping.** Team groups only see their own records.
- **Refused sign-ins.** No mapped group; Entra's groups overage.
- **Token checks.** A bad signature; another issuer, audience or `azp`; an expired token; a token issued in the
  future; `nbf`; `alg: none`; HS256 signed with the public key; a weak RSA key; `crit`.
- **Response checks.** State and nonce mismatches; a callback with no sign-in cookie; an `iss` mismatch; a sign-in older
  than 10 minutes; the token endpoint refusing the code.
- **Keys and discovery.** An unknown `kid` refreshes the JWKS, and the refresh is rate-limited. Discovery problems:
  another issuer, http endpoints, no S256, no allowed alg.
- **Cross-origin POSTs.** They are refused.
- **Sessions.** Logout works, and the live dashboard records approvals under the signed-in name.
- **Bearer tokens.** They still work with OIDC on, and a wrong token is never rescued by a cookie.
- **Configuration.** Secrets in the config file are refused. Every group must name its tenant.
- **Studio's Sign in and Sign out** (`tests/studio.test.mjs`).

**Not validated:**

- A real Okta, Google, Entra ID or Keycloak tenant.
- A real browser. The tests use `fetch` with a cookie jar, and Studio runs in a minimal document.
- The Helm values in a cluster. Helm wasn't available where this was written; CI's `helm lint` and `helm template`
  cover rendering.

Real tenants differ in their claims (groups, `email_verified`, the overage claim) and in client authentication.

**To validate on a real tenant (pilot setup):**

1. Register fleetops as above, with redirect URI `https://<pilot host>/auth/callback`. Make two test groups, for
   example `fleetops-sre` (read, approve, `*`) and `team-a` (read, one pool). Put a test user in each, and a third
   user in neither.
2. Deploy with `fleetops.oidc.enabled=true` behind TLS. Check the start-up line: `sign-in: <issuer> (2 group(s) mapped)`.
3. Open `/auth/login` as the first user. Expect the provider's page, then Studio Live, signed in, with data.
   `/auth/me` should show `via: "oidc"`, roles `read,approve` and tenant `*`. In Infrascry, run a query.
4. Sign in as the `team-a` user. Studio and `/api/query?kind=serving` show only that pool, and `/api/summary` is 403.
5. Sign in as the third user. Expect "none of their groups … is mapped", and no session cookie (check in the
   browser's dev tools).
6. Check the session cookie: `HttpOnly`, `Secure`, `SameSite=Lax`, name `__Host-fo_session`.
7. Approve or pause on `/live` as the SRE user. `<store>/agent/agent.jsonl` should record `oidc:<their email>`.
8. `curl -H "Authorization: Bearer <collector token>"` to an ingest endpoint and a read endpoint: both work as before.
9. Remove the test user from `team-a` at the provider, then sign in again: refused. Remove `team-a` from the mapping
   and restart: the old session stops working at once.
10. Read `<store>/audit/api.jsonl`: logins, refusals and logouts are there, and no code, token or secret is.
