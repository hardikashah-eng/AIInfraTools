# A Prometheus guard that cannot be read (`fleetops optimize advance`)

Date: 2026-12-22. Status: implemented in `fleetops/src/optimize.mjs` (`promGuard`, `advance`).

## Problem

A rollout stage from `fleetops optimize plan` can carry a guard read from Prometheus at advance time:
`{ prometheus: URL, query: PromQL, limit }`. `promGuard` fetched `/api/v1/query` and called `.json()` on the
response without checking `ok`.

- **Bad query.** Prometheus answers a PromQL syntax error with HTTP 400 and
  `{"status":"error","errorType":"bad_data","error":"…"}`
  ([HTTP API, format overview](https://prometheus.io/docs/prometheus/latest/querying/api/#format-overview)). That body
  parses, has no `data.result`, so the guard read "no value from Prometheus for QUERY" and `advance` logged
  "waiting for data before going on". Every later `advance` said the same: the rollout never moved and never said why.
- **Proxy or load balancer error.** An HTML 502/503 page made `.json()` throw, and the command stopped with
  "Unexpected token '<' … is not valid JSON", which names neither Prometheus nor the status.
- **Prometheus down.** The command stopped with Node's bare "fetch failed".

Reproduced on `main` with a local HTTP server standing in for Prometheus (the cases in
`fleetops/tests/optimize-prom-guard-http.test.mjs`).

## Change

- `promFetch` (the default fetcher) reads the body as text, parses it if it can, and throws
  `Prometheus answered HTTP <status> (<errorType>: <error>)` when `!r.ok`, `… with no JSON` when a 2xx body is not
  JSON, and `could not reach Prometheus: <code>` on a network error. 10 s timeout, the same as gpu-health's exporter
  scrape (`gpu-health watch`).
- `promGuard` catches that error, and also an answer whose `status` is `"error"` (from a custom `fetcher`), and
  returns `{ ok: null, error, note }`. The egress allowlist check still throws before anything is sent.
- `advance` keeps treating `ok: null` as "do not verify, do not roll back", but with `error` set its log says
  `…could not be read: …; fix the guard or Prometheus, then advance again` instead of "waiting for data".

An empty result (`status: success`, `result: []`) is unchanged: still "no value … waiting for data".

## Trade-offs and assumptions

- **Unreadable is not a regression.** A guard that cannot be read does not roll the stage back: an outage of the
  monitoring system should not undo changes by itself. It also does not verify the stage. The person running
  `advance` sees the error and decides. Assumed; matches how `ok: null` was already handled.
- **No throw.** The 503 and network cases used to throw (exit 1, plan file not rewritten). They now return a log line
  and the plan is saved with the stage's `guardResult.error`; the exit code is 0, as for "waiting for data". A script
  that relied on the non-zero exit for an outage should read `guardResult.error` in `--json`.
- **Timeout added.** 10 s; a Prometheus that hangs used to hang `advance` with no limit.
- The URL is not repeated in the message (it may carry credentials); the query is, as before.

## Not changed

`fleetops shadow prom` and `incidents pull --prom` read Prometheus through `src/pull.mjs`, which already checks the
status. The
gpu-health `watch` scrape loop does not check `ok` either (a 404 page parses as zero samples); left for a separate fix.
