# fleetops logs: an ECC rise is measured from the GPU's last ECC reading

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops logs` (`logView` in `fleetops/src/logview.mjs`) turns device samples into hard `ecc_dbe` events when a GPU's
uncorrectable ECC count goes up. It compared each sample with the same GPU's previous sample in the window, whatever
that sample held, and read a missing `eccDbeTotal` as 0:

```js
if (p && (d.eccDbeTotal ?? 0) > (p.eccDbeTotal ?? 0)) push({ … code: 'ecc_dbe', msg: `uncorrectable ECC +${…}` });
```

`eccDbeTotal` is a running total per GPU (the query catalog marks it a cumulative counter,
`fleetops/src/query/catalog.mjs`; `docs/design/2026-12-21-admission-ecc-per-gpu.md` traces it to
`DCGM_FI_DEV_ECC_DBE_AGG_TOTAL` and AMD's `gpu_ecc_uncorrect_total`). Two failures follow:

- **A false hard event.** A sample without the field sits between two that have it: a device record from a source
  that doesn't export ECC, or a scrape where gpu-health's ingest left the field out because DCGM returned one of its
  blank sentinels (`gpu-health/src/ingest.mjs`, 0.8.0's "not-supported sentinels" fix). The next reading is compared
  with 0, so a GPU with 2 errors from months ago gets `uncorrectable ECC +2` at that time. `storyOf` opens with the
  first hard event, so it can name the wrong GPU as where the failure started.
- **A lost event.** The first sample in the window has no predecessor, so a rise there is never reported. That is the
  sample a user lands on with `--from` or `--around` at the time of an alert.

Reproduction on main (MemStore, one GPU):

| samples | window | main | expected |
| --- | --- | --- | --- |
| 2 at T, no field at T+15, 2 at T+60 | (T-60, T+120] | `ecc_dbe +2` at T+60 | none |
| 0 at T-60, 1 at T+1 | (T, T+120] | none | `ecc_dbe +1` at T+1 |

## Fix

Per GPU, keep the last finite `eccDbeTotal` (the baseline) instead of the last sample:

- Before the loop, when `from` is finite, read the device samples at or before `from` that carry the field and keep
  each GPU's newest one. Stores return records with `from < t <= to` (MemStore, the JSON-lines store and the Parquet
  worker), so the baseline query `{ to: from }` and the window query `{ from, to }` don't overlap.
- In the loop, a sample without a finite field is skipped for ECC. A sample with one is a rise when it is above the
  baseline, by the difference; either way it becomes the baseline.
- With no baseline at all (the first reading ever), nothing is reported, as before. A fall (counter reset after a
  reboot or `nvidia-smi --reset-ecc-errors`) is not a rise, and rises after it count. This is the same reading
  `newDbe` in `fleetops/src/admission.mjs` uses since 0.8.0.

## Trade-offs and assumptions

- The baseline query reads every device sample before `from` that has the field, with no lower bound. `holders()` in
  the same function already reads every device sample with a pod label up to `to`, so this adds a scan of the same
  kind, not a new order of cost. A lookback bound would need a number with a source; none was found, so none is set.
- A baseline from long before the window turns errors that happened in the gap into one rise at the first sample in
  the window. That is when the log view first sees them, so it is reported there, as the gap between any two samples
  already was.
- Faults (`faults`) and pending remaps (`remapPending`) still compare with the previous sample and are still reported
  on the first sample in the window. They are states, not counters, and showing a fault already present at the start
  is arguably useful; a sample without `faults` between two with the same fault does re-report it. Left for a
  separate change, as are NIC and switch port counters (`port` records), which have the same first-record gap.

## Not changed

No `--json` shape changes: the `ecc_dbe` event keeps its fields and message format. Only which events appear changes.

## Checked

- `fleetops/tests/logs-ecc-baseline.test.mjs` (new): 3 of its 4 tests fail on main and all pass with the fix; the
  counter-reset test passes on both.
- `fleetops/tests/logs.test.mjs` unchanged and passing (its seeded GPU 2 has a reading of 0 inside the window before
  the rise to 1).
