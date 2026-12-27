# fleetops OIDC: a namespaced groups claim

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

`groupsOf(claims, name)` in `fleetops/src/oidc.mjs` reads the groups claim named by `groupsClaim`. It always split the
name on dots and walked the claims as a nested path, which is how `realm_access.roles` (Keycloak realm roles) works.

Auth0 recommends namespaced custom claims and says to "Use a URL that you control as a namespace identifier"
([Create Custom Claims](https://auth0.com/docs/secure/tokens/json-web-tokens/create-custom-claims)). A groups claim
added that way is a flat claim named like `https://fleetops.example.com/groups`. Split on dots, that name becomes
`https://fleetops`, `example`, `com/groups`, none of which is a claim, so `groupsOf` returned `[]`, `mapGroups` returned
null, and every such person was refused at the callback with 403 "none of their groups ... is mapped".

Reproduction on main: `groupsOf({ 'https://fleetops.example.com/groups': ['gpu-sre'] }, 'https://fleetops.example.com/groups')`
returns `[]`.

## Fix

Try the exact claim name first, as an own property of the claims object. Only if the token has no claim by that exact
name, read the name as a dotted path, as before.

## Trade-offs and assumptions

- **An exact name wins over a path.** A token with both a flat claim `a.b` and a nested `a: { b }` is read from the flat
  claim. The provider named the flat claim exactly as configured, so that is the more likely intent; no provider we
  document sends both.
- **A present but empty exact claim is not read past.** If the token has the exact claim with `null` or a non-list
  value, fleetops does not fall back to the dotted path. Falling back would let a nested claim the operator did not
  name decide access.
- **Own properties only for the exact name.** `hasOwnProperty`, so a claim name such as `toString` never reads
  `Object.prototype`.
- **No config change.** Existing configs (`groups`, `hd`, `email`, `roles`, `realm_access.roles`) read the same claims
  as before, because none of those names is also a flat claim in the token.

## Not checked

- Not run against a real Auth0 tenant. The test builds the claims object a namespaced claim would produce.
- The Entra overage check (`_claim_names[groupsClaim]`) already used the exact name and is unchanged.

## Tests

`fleetops/tests/oidc-namespaced-claim.test.mjs` (new): a namespaced list claim, a namespaced single-valued claim, the
mapping end to end through `normalize` and `mapGroups`, dotted paths still working, and exact-name precedence. All
three tests fail on main (the third on exact-name precedence).
