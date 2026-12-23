# FleetScope agentic: numeric flags it cannot use are a usage error, not a wrong answer

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetscope/tools/agentic.mjs` (`aiinfra agentic`, and the MCP `run` tool's `agentic fit|synth|stats|size|validate`)
read every numeric flag as `+(o.flag || default)`. A value that is not a number became `NaN`, and `0` (or an empty
value) fell back to the default. Reproduced on main with a 200-session JSON-lines trace and its fitted profile:

- `stats TRACE --cache-ttl abc` printed `KV working set p95 0.00 tokens` (452.5k with the default 300 s), exit 0.
  `A.workloadStats` ends a session's hold at `r.t + api + cacheTtlS`, which is `NaN`, so nothing is held.
  `validate --cache-ttl abc` compared held-out and synthetic KV working sets of 0 and 0 (`err: null`). `size` was
  spared only because `sizeReport` has its own `|| 300`.
- `fit TRACE --cache-ttl abc -o p.json` wrote a profile with `cacheTtlS: null` and no long-gap reuse (`g > NaN` is
  never true), exit 0.
- `synth PROFILE --sessions-per-hour abc` (or `0`) synthesized the 600 sessions/hour default; `-5` wrote 987 calls.
  `--seed abc` ran seed 1 (`A.rng` maps `NaN >>> 0 = 0` to 1). `--hours -1` wrote an empty trace. All exit 0.
- `size … --tpot -3` printed `agentic null GPUs … bound by none`; `--ttft 0` sized at the 2000 ms default;
  `--kv-offload --cpu-kv-gb abc` printed `NaN GB host memory per GPU`. All exit 0.
- `validate … --seeds 0`, `--holdout 2` or `--holdout abc` stopped with JavaScript errors (`Cannot read properties of
  undefined (reading 'seed')`, `pr is not iterable`), exit 2 but no word about which flag.

## Fix

`numberFlags(o)` in `agentic.mjs` reads each numeric flag once, before the trace is read or TraceLab is fetched. A flag
left out keeps its default, as before. A flag given with no value (`--hours --json`) or a value that is not a finite
number in range throws `--NAME takes … (got VALUE)`; `main` already turns a thrown error into `agentic: …` on stderr
and exit 2, the usage-error code `fleetscope/tests/cli.test.mjs` documents for these tools. The ranges:

| Flag | Accepts | Why |
| --- | --- | --- |
| `--hours`, `--sessions-per-hour`, `--cache-ttl` | more than 0 | a horizon, a rate and a lifetime; `0` fell back to the default |
| `--ttft`, `--tpot` | more than 0 (ms) | a latency target; `0` fell back to the default, below 0 sized nothing |
| `--cpu-kv-gb`, `--pcie-gbs` | more than 0 | `0` GB reported offload as "used" with no memory; `0` GB/s divides by zero |
| `--seed` | whole number, 1 to 4294967295 | `A.rng` keeps a 32-bit state (`seed >>> 0`, `|| 1`): 0 and larger seeds alias smaller ones |
| `--seeds` | whole number, 1 or more | the number of validation runs |
| `--holdout` | between 0 and 1 | the share of sessions held out; at 0 or 1 one side is empty |

`settings()` now takes the parsed TTFT and TPOT (`?? default` instead of `|| default`); `size` and `validate` pass
them. Nothing else in the tool changes.

## Trade-offs and assumptions

- `--seed 0` is now refused. It ran seed 1 before, so a run that relied on it gets an error instead of the same
  output; `--seed 1` gives that output. Refusing it says plainly that 0 is not a distinct seed.
- No upper bound on `--hours`, `--sessions-per-hour` or `--seeds`: the repo has no sourced limit, and a value too
  large for memory still stops with exit 2 as before.
- `--holdout` near 0 or 1 can still leave too few sessions on one side for a given trace; that depends on the data and
  is not checked here.
- Number syntax is JavaScript's `Number()` (so `1e3` and `0x10` read as numbers), as the `+value` it replaces.

## Not changed

Commands with usable values print the same text and the same `--json` (no schema changes); the existing
`fleetscope/tests/agentic*.test.mjs` and `cli.test.mjs` pass unchanged. `agentic.mjs` is not bundled into
`fleetscope/dist/index.html`; its skill copy (`skills/fleetscope/scripts/fleetscope/tools/agentic.mjs`) and
`skills/fleetscope/references/AGENTIC.md` are rebuilt. `fleetscope/src/agentic.js` (the library harness-ledger also
uses) is not changed. Regression tests in `fleetscope/tests/agentic-flag-values.test.mjs`; the first fails on main.
