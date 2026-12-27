# gpu-health: an action id names one action, not every id that begins with it

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

Every action in gpu-health's queue has an id `kind:target` (`gpu-health/src/actions.mjs`, `suggest`). When the same
action is queued again after it ran, `Store.merge` gives it `kind:target#2`, `#3`, and so on, and already matches
those with `a.id === s.id || a.id.startsWith(s.id + '#')`.

Two other places in the same file matched ids with a bare `startsWith`:

```js
get(id)  { … || this.data.actions.find(a => a.id.startsWith(id) && OPEN.has(a.status)); }
execute  … ids.some(i => a.id === i || a.id.startsWith(i))
```

So on main:

- `gpu-health actions execute reclaim-idle:job-1` ran the approved `reclaim-idle:job-10` (and `job-11` … `job-19`)
  as well. Reproduced with two approved actions in a state directory: the CLI printed two `DRY-RUN` blocks, the
  second `kubectl -n ml delete pod job-10 --wait=false`. With `--live` and `policy.dryRun: false` both run.
- The same holds for node and device targets: `cordon-node:node:n1` takes `n10`, `n11`…; `quarantine:n1/1` takes
  `n1/10` and up where a node has more than 10 devices. `rollout-stage:PLAN#1` takes `PLAN#10` and up.
- The approval page's Run button (`POST /api/actions/ID/execute`, `gpu-health/src/server.mjs`) calls
  `store.execute(cfg, { ids: [a.id] })`, audits `execute-requested` for one action, runs all the matches, and
  answers with `r[0]`. `execute` runs high severity first, so the answer could be another action's result.
- The fleetops agent (`fleetops/src/agent.mjs`) skips an action it already dry-ran and one past the hourly limit on
  autonomous actions, then passes the remaining ids to `execute`; a prefix match brought the skipped ones back. This
  follows from the code; it was not run end to end.
- `actions approve ID` (and the page's Approve) with an id that matches no action approved the first open action
  whose id begins with it, instead of saying "no action ID".

## Fix

Three helpers in `gpu-health/src/actions.mjs`:

```js
const own = (id, given) => id === given || id.startsWith(given + '#');
const under = (id, given) => id.startsWith(given) && '@/:'.includes(id[given.length]);
const named = (actions, given) => { const o = actions.filter(a => own(a.id, given)); return o.length ? o : actions.filter(a => under(a.id, given)); };
```

- An id names that action and its re-queued instances (`own`, the rule `merge` already used).
- Only when no action has that id, a shorter id names the actions under it up to one of the separators the targets
  use (`@` job at device, `/` node and device, `:` kind and target): `swap-at-checkpoint:train-llm` still reaches
  `swap-at-checkpoint:train-llm@n1/3` (fleetops' agent test approves it that way), `quarantine:n1` still reaches
  `quarantine:n1/3`, and a kind alone (`reclaim-idle`) still selects that kind's approved actions.
- `execute` picks `named(...)` for each given id; `get` tries the exact id, then an open `own` instance, then (only when
  no action has that id) an open action `under` it. A whole id that a caller passes (the CLI after `list`, the
  approval page, the fleetops agent) therefore never reaches past itself: `exporter-check:n1` is not
  `exporter-check:n1/3`.

## Trade-offs and assumptions

- The shorthands above are kept because a test (`fleetops/tests/agent.test.mjs`) and possibly people use them; they
  are not documented. What stops working is only a cut in the middle of a name (`reclaim-idle:job-1` for `job-10`,
  `quarantine:n1/` with a trailing separator).
- `get` with a shorthand that fits several open actions still returns the first; `approve` approves only that one,
  as before. `execute` with the same shorthand runs all of them, as before.
- An id that matches nothing still exits 0 from `actions execute`, as before; making it an error is a separate change.
- `get('ID')` still returns the exact `ID` when it exists and is closed, even if `ID#2` is open; unchanged here.

## Tests

`gpu-health/tests/action-id-match.test.mjs`: `Store.execute` with one id (dry run and live), the `#2` instance,
`approve` with an id that only begins another, the shorthands that still work, the CLI, and the approval page's Run button. All seven fail on main;
the shorthand test fails only on its last check (a whole node-level id also ran the device-level action).
