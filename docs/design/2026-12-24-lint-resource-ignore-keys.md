# hybrid lint: `ignore_keys` skips resource attributes too

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra hybrid lint` reads a rules file (`--rules`, [hybrid-tracing/docs/LINT.md](../../hybrid-tracing/docs/LINT.md))
whose `ignore_keys` lists attribute keys the trace's owner has accepted. `hybrid-tracing/src/lint.mjs` honoured it in
three of four places:

- span attributes: `if (ignore.has(x.key)) continue;` before the content, user-id and value checks;
- the PII and credential scan (`checkValue`), for resource, span and event attributes alike;
- not the resource attributes' user-id check, which ran `USER_KEYS.has(a.key)` with no look at `ignore_keys`.

So on main, with `{"ignore_keys": ["enduser.id"]}`, a trace whose resource carries `enduser.id` (or `user.id`,
`user.email`, `user.name`, `user.full_name`, `enduser.pseudo.id`) still gets a `privacy/user-id` warning, while the
same key on a span is skipped. `hybrid lint --fail --strict`, the CI gate, exits 3 on that warning, so the only way
past it was to stop running `--strict` or to strip the attribute. Reproduced on origin/main (c866c75) with a one-span
trace: one `privacy/user-id` finding, `gw: the resource records enduser.id`, exit 3 under `--fail --strict`.

## Fix

The resource loop skips a key in `ignore_keys` before either check, the same `continue` the span loop has. One line
in `hybrid-tracing/src/lint.mjs`, copied into the two skills that vendor it (`hybrid-tracing`, `hybrid-path-doctor`)
by `scripts/build-skills.mjs`. `docs/LINT.md` now says what `ignore_keys` covers: resource and span attribute keys
(nested as `parent.child`), and event attributes by the name their finding shows (`event NAME: key`).

## Not changed

- Event attributes are still matched by `event NAME: key`, as `checkValue` already did; a bare key does not reach
  them. Widening that is a behaviour change of its own, not this bug.
- No `--json` field changes: the findings that remain are the same objects.
- `lint.mjs` is not bundled into `hybrid-tracing/dist/index.html` (`hybrid-tracing/build.mjs` lists the path-*
  modules only), so no dist rebuild.

## Tests

`hybrid-tracing/tests/lint-resource-ignore-keys.test.mjs` (new): the resource and span user-id finding without the
rules file and none with it; another user key on the resource still reported; a nested resource key skipped by its
flattened name, only that one; and the CLI with `--fail --strict` exiting 0 with the rules file and 3 without. Three of
the four fail on origin/main; the nested-key test guards the value scan, which already honoured `ignore_keys`.
