# `--engine-metrics URL`: HTTP errors by status (harness-ledger)

Date: 2026-12-22. Status: draft PR.

## Problem

`harness-ledger doctor|assess|advise|optimize --engine-metrics URL` reads the serving engine's Prometheus metrics (vLLM,
SGLang) for its own prefix-cache hit rate. In `harness-ledger/tools/harness-ledger.mjs` (`engineMetrics`) the response
went straight to `.text()` with no `ok` check. A 503 or 404 page has none of the engine's series, so it failed later as
`--engine-metrics: no prefix-cache metrics in URL`. That reads as "this engine exposes no prefix-cache counters", not
as "the request failed", and the status never shows. Reproduced on `main` with a local `node:http` server answering 503.
An unreachable engine failed with Node's bare `fetch failed`, without the URL.

`src/opencost.mjs` (`--opencost-prom`) already checks `r.ok` and reports `prometheus: HTTP <status>`; open PR #320 does
the same for `--opencost URL` and names this gap as left for a separate change.

## Change

- A response that is not `ok` throws `--engine-metrics: HTTP <status> <statusText> from <url>`; the CLI prints it and
  exits 1, as for any other error.
- A network failure throws `--engine-metrics: cannot reach <url> (<cause code or message>)`, for example
  `ECONNREFUSED` (the `cause` Node's `fetch` attaches to its `TypeError`).
- The URL in both messages is `origin + pathname`: no `user:password` and no query, either of which can carry a
  credential. Node's own error text is scrubbed of the full URL for the same reason.
- File inputs and a 200 answer are unchanged; a 200 without engine series still says "no prefix-cache metrics".

## Trade-offs and assumptions

- The URL is shown (host, port, path) unlike #320's path-only message, because the commonest cause of a 404 here is
  the wrong port or path, and the host and port are not secrets. Credentials and query strings are dropped.
- A URL with `user:password` never worked with Node's `fetch` (it refuses such a request); this change only stops the
  error from echoing the password. Basic auth for `--engine-metrics` is not added.
- A URL with a query (`…/metrics?x=1`) still gets `/metrics` appended after the query, as before; not changed here.
- No `--json` output changes, so no schema update.
