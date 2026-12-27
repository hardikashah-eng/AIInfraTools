# Path Doctor network legs: handshake phases over new connections only

Date: 2026-12-21. Status: draft PR.

## Problem

`hybrid-tracing/src/path-network.mjs` gives each site-to-site leg percentiles of five phases (DNS, TCP connect, TLS,
server, transfer) and a lead. It already knew which probes reused a connection (`fromCurl` sets `reused` when curl
reports `num_connects` 0, curl's "number of new connects made in the recent transfer"), but it used that only for
`reusedShare`. Every successful probe went into every phase's percentiles.

A reused connection does no DNS lookup, no TCP connect and no TLS handshake, so its times for those phases are near
zero and measure nothing about the path. When most probes of a leg reused a connection (one curl run probing several
URLs, or a pooled client), those zeros set the median. The `distance` lead tests the median connect against 60 ms,
so a far site disappeared: 10 new connections at 80 ms and 20 reused ones at ~0.1 ms gave a median connect of
0.1 ms and the lead `ok`.

## Decision

- DNS, connect and TLS percentiles count only successful probes that opened a new connection. Server and transfer
  still count every successful probe: a reused connection still waits for the server and the body.
- Each leg reports `newConnections`, the number of probes behind those three percentiles.
- With no new connection on a leg, those percentiles are `null` (the UI shows "–") and the lead's `why` ends with
  "DNS, connect and TLS not measured: every probe reused a connection", instead of reporting ~0 ms.
- The `distance` lead names how many new connections its median comes from.

The `handshake` lead keeps its rule (connect + TLS over 150 ms at p95, fewer than half the connections reused); its
p95 is now the handshake's own p95 rather than a mix.

## Alternatives

- **A separate `newConnection` block beside `p50`/`p95`, leaving those as they were.** Additive, but the UI table and
  any reader of `p95.connectMs` would keep showing a mixed value that is neither the handshake's cost nor a request's.
- **Drop reused probes from the leg entirely.** Would lose their server and transfer times, which are real.
- **A minimum number of new connections before `distance` or `handshake` can fire.** It would need a new threshold
  with no source to set it from; the leg's own `minSamples` floor still applies, and the `why` now names the count
  so a thin median is visible.

## Trade-offs and assumptions

- `blackbox_exporter` probes are always new connections (`reused: false`); nothing changes for them.
- `network.samples` callers who set `reused: true` on a sample that did measure a handshake will now see that
  handshake left out. That is what `reused` means in the documented input.
- DNS is included with connect and TLS because a reused connection skips the lookup too. A probe on a new
  connection that hit curl's DNS cache still counts: that is the lookup a new connection really paid.
- A fully pooled leg can now read `server` where a mixed value hid it; the server rule itself (server time over twice
  the network phases) is unchanged.

## Checks

Regression test in `hybrid-tracing/tests/path-network.test.mjs` (fails on `main`: the far leg reads `ok`, median
connect 0.1 ms). `hybrid-tracing/dist/index.html` rebuilt, since it bundles `path-network.mjs`.
