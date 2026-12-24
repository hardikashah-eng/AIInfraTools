# inference survive: a site, zone or provider with a colon in its name has a failure scenario

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference survive` names each failure as `kind:value` terms: the scenarios it makes itself are
`site:${site}`, `zone:${zone}` and `provider:${provider}`, and a listed scenario gives `down: [site:X, zone:Y, …]`
(`inference-ops/docs/survive.md`). `isDown` in `inference-ops/src/survive.mjs` read a term with

```js
const [k, v] = t.split(':'); return d[k] === v;
```

so a name holding a colon was cut at its first colon. Nothing in the docs or `normalize` forbids a colon in a name,
and a prefix such as `aws:us-east-1a` or `colo:sjc1` is a natural way to keep zones and sites unique across
providers. On main,
with two rows of a colocation site (`colo:sjc1`, 5 replicas × 8 req/s) and a neocloud (1 × 8), peak 30 req/s:

- `site:colo:sjc1` compared every site with `colo`, matched nothing, and the scenario took nothing down.
- `scenarios()` merges scenarios that take the same deployments down, so it was merged into "all up" and dropped,
  as were both zone scenarios.
- The report said `Failure domains: 1 scenarios × 1 models; every model carries its peak in every scenario`, and
  `--fail` exited 0. With the site down, 8 of 30 req/s are left.
- A listed scenario naming such a zone (`zone:colo:sjc1/row-a`) silently did nothing, and `repair` never added the
  replicas the site needs.

## Fix

`isDown` splits a term at its first colon only: the kind is before it, the name (colons and all) after. A term with
no colon, or one that starts with a colon, matches nothing, as before. The docs say how to name such a domain in a
listed scenario.

## Trade-offs and assumptions

- **Kinds never hold a colon.** The kinds are `site`, `zone` and `provider`, so the first colon is always the
  separator. A name may hold any number of colons.
- **Output for affected fleets changes.** Fleets with colon-holding names now list the scenarios they were missing,
  and some now fail `--fail`. That is the fix; no `--json` field changes. Fleets without such names read the same.
- **Unknown kinds are still not refused.** A listed term such as `region:eu` or `site:typo` still takes nothing down
  without a word. Refusing it is a separate behaviour change (it would turn some configs into errors), left out of a
  one-line fix.
- **`exit`** imports `normalize` from `survive.mjs` but not `isDown`, so its behaviour is unchanged.

## Tests

`inference-ops/tests/survive-colon-names.test.mjs` (all four fail on main):

- the generated scenarios include `site colo:sjc1 down` and both zones, with 8 req/s left when the site is down;
- listed scenarios naming `zone:aws:us-east-1a` and `provider:aws:prod` take those deployments down;
- `analyse` names `site colo:sjc1 down` as the worst case, 22 req/s short;
- the CLI with `--fail` exits 3 and prints the worst case, not "every model carries its peak".
