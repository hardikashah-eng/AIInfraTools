# Node admission: burn-in hours at each GPU's own sampling interval

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops admit check NODE` passes the burn-in check once the node has `burnInS` (6 h by default) under load. It
estimated the time under load as the number of distinct timestamps among the node's loaded device samples times the
median gap between consecutive distinct timestamps.

That holds only when every GPU of the node is sampled at the same timestamp. When each GPU's samples carry their own
time, the distinct timestamps include the small offsets between GPUs inside one scrape, and the median gap is that
offset, not the sampling interval. Ways this happens:

- each GPU (or each exporter pod) is its own scrape target: Prometheus spreads targets' scrape starts over the
  interval with a per-target offset, and `seriesToDevices` (`fleetops/src/ingest.mjs`) keeps each sample's second;
- OTLP metrics, where every data point has its own `timeUnixNano`;
- imported rows stamped per GPU (`toEpoch` in `fleetops/src/adapters/time.mjs` keeps fractional seconds).

Reproduction on main: 8 GPUs, a scrape a minute (the cadence of the existing admission tests), 7 h at 85% tensor
load, GPU g sampled g seconds into each scrape: `burn-in: missing, "0.9 h under load of 6 h"`. With the GPUs 4 ms
apart: `0.0 h`. Samples taken together: `7.0 h`, pass. So a node that finished its burn-in stayed `incomplete`: at 1 s
apart it needed about 45 h of load to read 6 h (inside the 3-day lookback only if the burn-in kept running), and at
4 ms apart it never got there.

## Fix

`loadedSeconds(loaded)` in `fleetops/src/admission.mjs`:

1. **Step:** the median (upper, as before) of the gaps between each GPU's own consecutive distinct timestamps, so the
   offsets between GPUs never enter it. 60 s when no GPU has two loaded samples, as before.
2. **Time under load:** each loaded sample covers `[t, t + step)`; the node's time under load is the length of the
   union of those intervals. GPUs loaded at the same moment count once, and a gap without load counts nothing.

For samples taken together, the union of `n` distinct timestamps at least one step apart is `n × step`, the old
result; the existing admission tests pass unchanged.

## Trade-offs and assumptions

- The union adds the last GPU's offset once per contiguous run of load (7 s on a 7 h run in the fixture), not once per
  scrape, so staggered samples can over-count by at most the stagger. A 5 h run with 1 s stagger still reads 5.0 h and
  stays `missing`.
- One step for the node: GPUs sampled at different intervals get the median of all their gaps, as one step did before.
- The node counts as under load whenever any GPU is (unchanged): a node whose GPUs take turns at load still passes
  on the union. Requiring every GPU under load would be a policy change, not this fix.
- Samples without a `gpu` field are one series (`"undefined"`), as in `newDbe`.
- Timestamps that jitter by less than a step between scrapes now overlap a little instead of each counting a full
  step; that reads slightly lower than before and closer to the wall-clock time.

## Not changed

No `--json` shape changes. Temperature, ECC, remap and fault parts of the check, the burn-in record path from
`tools/admit-node.sh`, and the policy defaults are untouched. Tested on synthetic samples only; no real exporter
capture with per-GPU timestamps is in `fleetops/tests/fixtures/real/` yet.
