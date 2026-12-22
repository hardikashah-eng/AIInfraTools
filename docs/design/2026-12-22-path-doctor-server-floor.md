# Path Doctor network legs: an absolute floor on the `server` lead

Date: 2026-12-22. Status: draft PR.

## Problem

`analyzeNetwork` (`hybrid-tracing/src/path-network.mjs`) gives each site-to-site leg one lead. The `dns`, `handshake`
and `distance` leads each need a phase over an absolute threshold (50 ms DNS at p95, 150 ms connect + TLS at p95,
60 ms median connect). The `server` lead needed only that the p95 time to first byte be more than twice the sum of the
network phases. Nothing stopped it on a fast leg.

Reproduction on `main`: 30 probes from `gw` to `onprem` with DNS 0, connect 0.4, TLS 0.4, server 4 and transfer
0.2 ms give `lead: "server"`, "the destination takes 4 ms to first byte at p95", and "look at the destination
(queueing, load, cold replicas), not the network". The leg is healthy. Because `server` ranks above `ok`, it is also
listed ahead of every healthy leg in the report and the browser page. Any same-site or LAN leg, where the network
phases are near zero, read this way.

## Change

The `server` lead now needs p95 `serverMs` over a floor as well as dominance. The floor defaults to 100 ms and is
`network.options.serverMs`, beside `dnsMs`, `handshakeMs` and `rttMs`. Below it the leg falls through to `ok`
("every phase within its threshold", which is now true of the server phase too).

## Where 100 ms comes from

The Path Doctor already has one threshold for "a large component" of first-content time: `diagnosePaths`'s
`thresholdMs`, default 100 (`hybrid-tracing/src/path-diagnose.mjs`, documented as `pathOptions.thresholdMs` in
`hybrid-tracing/docs/PATH-DOCTOR.md`). It is applied to the engine's first content, which is what a probe's server
phase measures at the destination. Using the same number keeps the two sections of one report agreeing on when the
destination's time is worth a lead.

## Trade-offs and assumptions

- A strict `>` (over 100 ms), as the other network leads use, not `>=` as `diagnosePaths` uses. A leg at exactly
  100 ms is `ok`. The difference is one boundary value.
- The constant is restated in `path-network.mjs` with a comment rather than imported from `path-diagnose.mjs`, so the
  network module keeps no import of the paths module. If `thresholdMs`'s default changes, this one must be changed by
  hand.
- A destination at 60–100 ms on a sub-millisecond link is now `ok`. For an interactive endpoint that may matter; the
  floor is an option for teams with tighter targets.
- `--json` shape is unchanged; only the lead on legs under the floor changes. The synthetic example's server leg is
  at 696 ms and keeps its lead.
