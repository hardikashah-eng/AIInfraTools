# Spillover: read epoch-second demand times as seconds

Date: 2026-12-22. Status: draft PR.

## Problem

`aiinfra inference spill` (`inference-ops/src/spill.mjs`, `normalizeDemand`) works out the interval of the demand
series as the median spacing between times, in hours. A numeric time above 1e6 was taken for epoch milliseconds (ISO
dates parse to those) and divided by 3.6e6; anything smaller was hours. Epoch seconds, which is what a Prometheus
`query_range` export and most CSV exports of it carry, are above 1e6 too, so an hourly series in epoch seconds read as
3,600 / 3.6e6 = 0.001 h steps.

Reproduction on `main`: `examples/spill-demand.csv` with its ISO times rewritten as epoch seconds.

| | ISO times | epoch seconds, before | epoch seconds, after |
|---|---|---|---|
| hours of demand | 168 | 0 (0.168) | 168 |
| interval | 1 h | 0.001 h | 1 h |
| cheapest plan | on-demand neocloud-h100, $19,972 a year | overflow to the API, $69,082 a year | on-demand neocloud-h100, $19,972 a year |
| one more on-prem replica saves | $17,348 a year | $59,115 a year | $17,348 a year |

Costs that scale with the interval cancel out in the yearly figure, but the on-demand model does not: the one-hour
`min_hours` became 1,000 intervals (the whole week) and a 0.001 h interval was shorter than any `startup_min`, so a
started replica served nothing in the interval it started in. On-demand looked dear and the API won.

## Change

The unit is chosen by the first time's size:

- from 1e11 up: epoch milliseconds (1e11 ms is 1973-03-03; ISO dates parse to milliseconds);
- above 1e6 up to 1e11: epoch seconds (1e11 s is past the year 5000). This is the same cut
  `hybrid-tracing/src/token-limits.mjs` uses for its times;
- 1e6 and below: hours, as before.

The docs (`inference-ops/docs/spill.md`) now list the time forms the command reads.

## Trade-offs and assumptions

- A series given in hours above one million hours (114 years) would now be read as epoch seconds. No real demand
  series is that long.
- A series of epoch milliseconds before March 1973 would read as seconds. Not a real case for serving demand.
- Times given as numeric strings in JSON (`"t": "1794787200"`) still don't parse as dates and fall back to row order
  (one hour per row), as before; unchanged here.
- `--json` keeps its shape; only values for epoch-second inputs change. ISO, millisecond and hour inputs plan exactly
  as before.
