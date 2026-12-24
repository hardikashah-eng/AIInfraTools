# fleetops: `pull k8s --every` and `serve --watch-k8s` values a timer can't keep

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops pull k8s --every SECONDS` and `fleetops serve --watch-k8s SECONDS` (also `FLEETOPS_WATCH_K8S`) read the
cluster's nodes, pods, events and DRA objects every SECONDS through `watch()` in `fleetops/src/k8s-watch.mjs`, which
schedules the next round with `setTimeout(round, everyS * 1000)`. The commands passed `Math.max(15, +o.every)` and
`Math.max(15, +wk || 120)`.

Node.js runs a timer whose delay is NaN, below 1 ms or above 2,147,483,647 ms (2^31 - 1) after 1 ms instead
([nodejs.org/api/timers.html](https://nodejs.org/api/timers.html), `setTimeout`: "When delay is larger than
2147483647 or less than 1 or NaN, the delay will be set to 1"). So on main:

- `pull k8s --every 2m` (or `abc`) gave `Math.max(15, NaN)`, which is NaN: the next round started 1 ms after the last
  one finished. Against a fake API server that answers at once, `watch()` with that delay made 1,830 requests in
  500 ms (measured on main with Node.js 22.24.0). In a cluster that is back-to-back LIST calls
  for every node, pod and event, all written to the store.
- `--every 3000000` (about 35 days) and `--watch-k8s 3000000` did the same: above the timer's ceiling.
- `serve --watch-k8s abc` fell back to 120 s without a word, so a typo was never seen.
- `pull k8s --every` with no value silently took one snapshot and exited.

The Helm chart passes `--watch-k8s` as `watchKubernetes | int | max 15`, so a values file with a very large number
hit the second case.

## Fix

- `everySeconds(v, flag)` in `fleetops/src/k8s-watch.mjs`: a value is used when `Number(v)` is finite, above 0 and at
  most `EVERY_MAX_S` = 2,147,483 s (`floor((2^31 - 1) / 1000)`, the longest whole-second delay the timer keeps).
  Under `EVERY_MIN_S` = 15 s reads as 15 s, as both commands always did. Anything else returns an error that names
  the flag (`--every`, `--watch-k8s` or `FLEETOPS_WATCH_K8S`), the range and the value given.
- `pull k8s` checks `--every` first, before the in-cluster check, so a usage error reads the same inside the cluster
  and out, and exits 2 (`usageError` in `fleetops/tools/cmd/common.mjs`) with nothing read.
- `serve` checks `--watch-k8s` at its very top, before the ingest pipeline, the agent or the listener start, and
  exits 2. `false`, `0` and no value keep their meanings (off, off, 120 s).
- `watch()` itself throws a `RangeError` for a delay outside (0, 2,147,483] s, so no other caller can start the
  1 ms loop. Sub-15 s delays stay allowed there; the existing test uses 0.05 s.

## Not changed

`fleetops/tools/cmd/help.mjs` (several open PRs edit it) still says `--every S` and `--watch-k8s [SECONDS]`; the
error message says the range. No `--json` output changed: the error object is the one other commands print.

## Trade-offs

- `--every 0` or a negative value used to mean 15 s; it is now a usage error. A zero or negative period reads as a
  mistake more than a request for the floor. `serve --watch-k8s 0` still means off.
- `serve --watch-k8s abc` used to run with 120 s; it now refuses to start. A server that stops at startup with a
  named flag is easier to fix than a watch running on a period nobody asked for.
- The 15 s floor is this code's own choice, kept as it was, not an upstream number.

## Tests

`fleetops/tests/k8s-watch-every.test.mjs`: the parser, `watch()` refusing NaN, 0, negative, Infinity and 3,000,000 s
before any request, one round only for a 120 s delay, and the CLI exit codes for `pull k8s` and `serve` (flag and
environment). Four of the six fail on main.
