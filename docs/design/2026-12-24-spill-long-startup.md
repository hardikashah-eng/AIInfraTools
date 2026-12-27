# Spillover: a cloud replica's startup spans every interval it covers

Date: 2026-12-24. Status: draft PR.

## Problem

`aiinfra inference spill` (`inference-ops/src/spill.mjs`, `simulate`) models an on-demand cloud replica that serves
nothing for `startup_min` after it starts (`inference-ops/docs/spill.md`, "Method"). The simulation applied that only in
the interval the replica started in: there it served `max(0, 1 − startup / interval)` of the interval, and from the next
interval on it counted at full capacity. When the interval is shorter than the startup, the rest of the startup was
lost. The doc suggests 5- or 15-minute points for short peaks, and the example options use an 8-minute startup, so the
documented setup hits it.

Reproduction on `main`, 20 req/s of overflow carried by two replicas (10 req/s each) with an 8-minute startup, one
hour of constant demand. The API should carry 20 × 480 s = 9,600 requests at any spacing:

| points | API requests, before | after |
|---|---|---|
| 1 min | 1,200 | 9,600 |
| 5 min | 6,000 | 9,600 |
| 15 min | 9,600 | 9,600 |
| 60 min | 9,600 | 9,600 |

On the example week (`examples/spill-demand.csv`, each hourly point repeated at 1-minute spacing) with the example
options, the cheapest plan's API cost was $1,221 a year before and is $2,444 after (11,090 against 22,195 requests a
week to the API). Finer points made on-demand replicas look cheaper than they are.

## Change

Each running on-demand replica now carries its start time as well as the end of its minimum run. Its capacity in an
interval `[t, t + dt)` is `r × clamp((t + dt − (start + startup)) / dt, 0, 1)`: zero while the startup covers the whole
interval, the part after the startup in the interval it ends in, and full after that. For a replica started in the
current interval this is the old `max(0, 1 − startup / dt)`, so hourly points and startups shorter than the interval
plan exactly as before. Billing is unchanged: a replica bills from the interval it starts in.

## Trade-offs and assumptions

- Which replicas are kept past their minimum run is unchanged (the earliest started first), so a replica still in its
  startup could in principle be stopped before an older, ready one only when `startup_min` is longer than `min_hours`;
  not a realistic setting, and not changed here.
- Interval averaging is still the model: at hourly points a started replica counts 52 of its 60 minutes of capacity, spread over the hour,
  rather than nothing for 8 minutes and then full. The doc already says to use finer points where peaks are short; the
  fix makes finer points agree with that.
- `--json` keeps its shape; values change only when the interval is shorter than `startup_min`.
- Not fixed here: `strategies` takes `Math.max(...demand)` over the whole series, which throws past about 125,000
  points (for example 30 days at 15-second points). Left for its own change.
