# gpu-health: read `--flag=value`, refuse unknown flags and missing values

Date: 2026-12-22. Status: draft PR (bug fix). Same fix as gpu-ledger's (`docs/design/2026-12-22-ledger-cli-args.md`,
open PR #287).

## Problem

`gpu-health/tools/gpu-health.mjs` parsed its arguments with a hand-written loop: `--k` took the next argument as its
value unless that argument started with `--`, and anything else was `true`. So:

- `--state=DIR` was stored under the key `state=DIR` and never read. `actions list --state=DIR` made an empty
  `./gpu-health-state` and printed "no actions"; `actions approve ID --state=DIR` said "no action ID";
  `actions approve ID --by=alice` said "approver name required (--by)".
- `metrics-lint` and `collectors` scanned the raw argv for `--scrape`, so `--scrape=F` read no scrape at all.
- A misspelt flag (`--stat DIR`) was kept as an unknown key and its value dropped, with no message.
- A flag that takes no value took the next argument: `gpu-health --json actions list` read `actions` as the value of
  `--json` and failed with "unknown command list". `metrics-lint`, `collectors`, `fabric` and `accept check` worked
  around this by adding a string `--fail` or `--json` value back to their file list.

Reproduction on main (demo state from `gpu-health demo --out d`): `actions list --state=d/state` prints "no actions",
`actions list --state d/state` lists the queue.

## Fix

- One flag list for the tool. Flags that take no value: `json`, `help`, `mixed`, `execute`, `live`, `allow-live`,
  `fail`. Value flags: every `o.<flag>` the commands read, plus `accept`'s `val(...)` flags. The list was checked
  against the help text, `gpu-health/README.md` and `gpu-health/docs`, `skills/gpu-health`, the tests,
  `mcp/server.mjs` (`gpu_health_analyze`), `scripts/test-skills.mjs`, `bin/aiinfra.mjs` (passes argv through) and
  `.github/workflows/gpu-health.yml`. Every flag they pass is in it.
- `--k=v` splits at the first `=`, so `--reason=wait=later` keeps `wait=later`.
- `--scrape` may repeat; its values join as one comma list, which `list()` already splits. `metrics-lint` and
  `collectors` read `o.scrape` instead of the raw argv.
- Errors are collected while parsing and thrown as the tool's `UsageError` (exit 2) at the start of `main()`, after
  the `--help` check. Under `--json` the error is one JSON object, as for every other error.
- The "FILE right after --fail is still a FILE" workarounds, and the `--scrape`, `--exporter-version`, `--host`,
  `--expect` "no value" checks they sat with, are removed: the parser now covers both.

## Trade-offs and assumptions

- **Exit 2 for a bad flag, not 1.** gpu-health already exits 2 for usage errors in `metrics-lint`, `collectors`,
  `fabric` and `accept`, and the existing tests expect 2 for `--scrape` with no value. gpu-ledger (#287) uses 1
  because it has no usage exit code. The older commands (`analyze`, `actions`, ...) still exit 1 for their own errors.
- **One flag set for the whole tool, not one per command.** `report --sku H100` is accepted and ignored. A
  per-command set would catch more but is one more list to keep in step with each command.
- **The missing-value messages are generic now** ("--host needs a value") where four commands had their own wording
  ("--host takes the host name of an nvidia-smi -q file without one"). The flag is still named.
- **Defensive `o.x !== true` guards stay** in the commands. They can no longer be true for a value flag, but removing
  them would widen the diff without changing behaviour.
- **Assumption:** a script passing a flag gpu-health never read had a mistake, and its author would want to hear.
  Callers outside this repo that pass such a flag now fail instead of running.
- No `--json` output changes, so no schema update. The tool is not bundled into any dist page.
