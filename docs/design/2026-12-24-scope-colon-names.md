# `fleetops whatif` and `power plan`: names with a colon in them

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

Two fleetops commands take a `TYPE:NAME` key and split it with `key.split(':')`, keeping the first two pieces:

- `measure` in `fleetops/src/whatif.mjs` (`fleetops whatif job:NAME|pool:NAME`), and `verify` in the same file, which
  looks for a `change` record whose `target` is `NAME`.
- `inGroup` in `plan` in `fleetops/src/power.mjs` (`fleetops power plan`, and the agent's `power.budgets` in
  `fleetops/src/agent.mjs`), which matches a job's nodes to a group key such as `rack:r1`.

So a name holding a colon is cut at it. That is not hypothetical:

- A serving pool is named from `gen_ai.request.model` by default (`requestsFromSpans` in `fleetops/src/traces.mjs`).
  Model ids carry colons: Ollama tags them `name:tag` (`llama3:70b`) and Bedrock versions them with one
  (`meta.llama3-70b-instruct-v1:0`) (from memory of both products' naming; not fetched for this change).
- Rack and PDU names come from `topology` and `inventory` records as written by the operator; `groupsOf` strips only
  a leading `rack:`/`pdu:`/`row:`/`site:` and keeps any colon after it (`sjc1:r12`).

Reproduced on main through the CLI:

- `fleetops data import otlp-traces traces.json --derive` with 20 vLLM-style request spans for model `llama3:70b`,
  then `fleetops whatif pool:llama3:70b --speedup decode=1.25` → `error: no requests with prefill or decode stages
  for pool llama3`, exit 1. With a second pool really named `llama3`, it would measure that pool instead.
- `fleetops power demo`, with the racks renamed `rack:sjc1:r1` / `rack:sjc1:r2` in the topology and the budgets:
  `power report` shows `rack:sjc1:r1` 2.7 kW over its 24 kW budget, and `power plan` says "STILL OVER with caps
  saving 0.0 of 2.7 kW needed" and queues no stage. With plain rack names the same data gets two caps saving 4.2 kW.

## Fix

Split at the first colon only: `TYPE` is what comes before it, `NAME` is everything after. `fleetops/src/rca.mjs`
already reads group ids this way (`id.split(':').slice(1).join(':')`). In `power.mjs`, a key with no colon at all
matches no node (before, `name` was `undefined` and could match every node lacking that dimension).

## Trade-offs and assumptions

- Assumes no `TYPE` contains a colon. The types are fixed words (`job`, `pool`, `rack`, `pdu`, `row`, `site`,
  `fleet`), so this holds.
- Not changed: `--json` shapes; `whatif`'s `measured.name` now holds the whole name.
- Not changed: other `split(':')` calls in fleetops (`tune.mjs` on rule ids, `bench.mjs` on scenario names,
  `adapters/logs.mjs` on PCI addresses) split values whose parts are fixed by their own format.
- Neither module is bundled into a committed dist page (Infrascry, Studio, Decide bundle `src/query/*`,
  `src/studio/*` and their imports), so no dist is rebuilt. The fleetops and fleet-query skills carry copies of both
  files and are regenerated.
