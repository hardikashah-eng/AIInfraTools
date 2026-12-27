# gpu-health watch: say why a scrape failed

Date: 2026-12-22 · Status: implemented · Code: `gpu-health/src/scrape.mjs`, `gpu-health/tools/gpu-health.mjs` (`watch`)

## Problem

`gpu-health watch --scrape URL[,URL]` fetched each exporter and passed `await r.text()` to `samplesFromExporter`
without looking at the status. A wrong path or port (`/metric`, the node exporter's port) answers with a text page
such as `404 page not found`. That text has no metric gpu-health reads, so it became zero samples:

- on a fresh state directory the first tick stopped with `error: no samples`, with nothing about the 404;
- on a state directory with earlier samples, every interval logged `… 0 samples · healthy N …` while the GPUs aged
  into "stale", and nothing said the scrape had failed.

Other failures were unclear too: a refused connection printed `fetch failed`; a URL with `user:password@` was refused by
`fetch()` itself ("Request cannot be constructed from a URL that includes credentials") and the log line printed the
whole URL, password and query included.

## Change

A small module, `gpu-health/src/scrape.mjs`:

- `scrapeExporter(url)` returns the body only for a 2xx answer. Otherwise it throws a `ScrapeError` naming the URL and
  the cause: `HTTP <status> <text>` (with a hint for 404 and 401/403), `connection refused`, `host not found`, `no answer
  in 10 s` (the timeout `watch` already used), or `unreachable (<code>)`.
- `urlLabel(url)` is what a log shows of a URL: scheme, host, port and path. No user, password, query or fragment.
- `user:password@` in a `--scrape` URL is sent as an `Authorization: Basic` header, since `fetch()` will not take it in
  the URL.
- `badScrapeUrls(urls)` lets `watch` refuse an entry that is not an http(s) URL before the first tick (exit 2, naming
  its position, not its text).

In `watch`, the status line counts failed scrapes (`12 samples (1 of 2 scrapes failed) · …`), a 2xx answer with no GPU
metrics gets its own stderr line, and a first tick with no samples at all says whether scrapes failed or answered empty.
The loop keeps running on later failures, as before: an exporter that restarts comes back on the next interval.

## Trade-offs

- Each failing exporter writes one stderr line per interval. That is the point (the old behaviour was silence), but a
  long outage on many nodes is noisy; rate-limiting the lines was left out to keep the change small.
- The "no GPU metrics" line fires for any 2xx answer that yields zero samples, including a GPU exporter on a node whose
  GPUs are all gone. That is worth a line too.
- Basic auth is sent as given, over http too, the same as curl would.

## Tests

`gpu-health/tests/watch-scrape-http.test.mjs` runs the CLI against local `node:http` servers: 404, 401 with credentials
and a token in the URL (nothing leaks; the header arrives), a refused port, one exporter up and one down, a 2xx answer
with no GPU metrics, and non-http entries; plus unit tests of the messages with a stub `fetch`. Six of the CLI cases
fail on the code before this change.
