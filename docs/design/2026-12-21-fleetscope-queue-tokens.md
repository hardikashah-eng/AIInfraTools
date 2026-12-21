# FleetScope: a pool's queued prompt tokens leave the queue as they entered it

Date: 2026-12-21. Status: draft PR.

## Problem

FleetScope's router estimates a pool's wait as the prompt tokens in its queue divided by its prefill speed
(`estWait` in `fleetscope/src/engine.js`). Primary-first routers spill to the next pool when that wait passes the
burst threshold, and autoscaled pools behind them scale up on the same signal.

A request adds `max(1, isl − cached)` to the pool's backlog when it is queued. When the router models prefix-cache
locality (cache-oblivious or KV-aware routing), admission can then change the request: an instance other than the
one holding the session's prefix leaves only the system prompt cached, and a CPU offload tier adds a load. The
admission path took the new prefill work out of the backlog instead of what the request had put in. Every such
miss pushed the backlog further below zero; on the Coding agent fleet template it reached about −41 million tokens
under cache-oblivious routing. A negative backlog is a negative wait, so the pool never looked busy: no request
spilled and the neocloud pool never scaled, at any load.

## Fix

The request keeps the tokens it queued with (`r.qTok`, set by one helper used for every enqueue and re-queue), and
admission and the KV-too-large rejection subtract exactly that. The prefill work a request does is unchanged: it
still pays for the lost cache hit and the offload load.

## Effect

Coding agent fleet template (6 on-prem H100s, primary-first, neocloud H200 burst pool, seed 7):

| Router affinity | SLO met, before | after | Requests on the neocloud, before | after |
| --- | --- | --- | --- | --- |
| ideal (default) | 46.5% | 46.5% | 482 | 482 |
| KV-aware (`session`) | 14.6% | 52.6% | 0 | 586 |
| cache-oblivious (`none`) | 7.1% | 7.3% | 0 | 454 |

Ideal prefix caching never changes a request at admission, so those runs are identical. The figures in
`fleetscope/docs/PHYSICS.md` (14 on-prem instances, no spill needed) are unchanged.

## Trade-offs and assumptions

- The backlog counts what a request was expected to cost when it was queued, not what it costs once admitted. The
  router cannot know at queue time which instance will take the request, so this is the estimate it had; the gap
  between the two is now a bounded estimation error rather than an unbounded drift.
- Under cache-oblivious routing the wait estimate still undercounts real prefill work (each miss costs more than it
  queued with). That is a modelling choice of the oblivious mode, left as is.
- Tested on the synthetic templates only.
