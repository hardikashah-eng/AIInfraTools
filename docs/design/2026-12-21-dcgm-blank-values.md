# gpu-health: DCGM's "no value" sentinels read as no value, not as 9.2e18

Date: 2026-12-21 · Area: gpu-health ingest (NVIDIA, dcgm-exporter) · Status: draft PR

## Problem

When DCGM can't read a field it does not leave it out. It returns a sentinel, and dcgm-exporter prints the sentinel
as the sample's value. The
[DCGM API reference (Enums and Macros)](https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-api/dcgm-api-enums.html)
defines them:

| Type | BLANK | NOT_FOUND | NOT_SUPPORTED | NOT_PERMISSIONED |
|---|---|---|---|---|
| INT64 | `0x7ffffffffffffff0` (9223372036854775792) | BLANK + 1 | BLANK + 2 | BLANK + 3 |
| FP64 | `140737488355328.0` (2^47) | BLANK + 1.0 | BLANK + 2.0 | BLANK + 3.0 |

`DCGM_INT64_IS_BLANK(v)` and `DCGM_FP64_IS_BLANK(v)` count any value at or above BLANK as blank. NVIDIA's own
[dcgm-exporter page](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html) shows
one in its example output: `DCGM_FI_DEV_MEMORY_TEMP{gpu="0", …} 9223372036854775794` (INT64 NOT_SUPPORTED).

`samplesFromExporter` in `gpu-health/src/ingest.mjs` took every value as a reading. On a GPU where DCGM reports a
field as not supported (no HBM sensor on a GDDR card, no row remapping before Ampere, ECC off), or briefly has no
value (after a reset, before the first sample), the sample got 9.2e18:

- `DCGM_FI_DEV_ROW_REMAP_FAILURE` → `remapFailed` 9.2e18 → hard signal "row remapping failed (no spare rows)" →
  **every such GPU quarantined**. A 4-GPU T4 node, healthy, came out 4 of 4 quarantined.
- `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL` flipping between 0 and a blank → `lastIncrease` counts 9.2e18 new uncorrectable
  ECC errors → hard `dbe` signal.
- `DCGM_FI_DEV_MEMORY_TEMP` → `memTempC` 9.2e18 °C, which skews peer medians and the HBM trend.
- `DCGM_FI_DEV_XID_ERRORS` → fault code `xid9223372036854776000`, a soft fault of class `default`.
- `DCGM_FI_DEV_POWER_USAGE` at 2^47 W, `DCGM_FI_DEV_CLOCKS_EVENT_REASONS` decoded as a bitmask.

fleetops' live exporter scrape (`fleetops/src/adapters/live.mjs`) calls the same function, so it stored the same
numbers.

## Goal

A DCGM sentinel means "no reading": the field is absent from the sample, so the checks that need it don't run and
`coverage()` reports them blind, the way every other missing field already works.

## Goals and non-goals

Goals:

- Drop the documented INT64 and FP64 sentinels from DCGM series in `samplesFromExporter`, for every field and for
  the XID fault field.
- Keep the device: a GPU whose fields are all blank still yields a sample (so telemetry-thinning and coverage see it).
- Leave every other vendor's values alone.

Non-goals:

- fleetops' Prometheus pull and import paths (`fleetops/src/ingest.mjs`, `pull.mjs`). They are edited by open pull
  requests (#219, #228); the same screen belongs there in a follow-up.
- `gpu-ledger`'s `--prom` reader (busy share and peak memory per pod from query_range results). Follow-up.
- Reporting which fields came back blank (for example a per-sample list). The existing signals already cover it:
  `coverage()` lists the check as blind, and a field that turns blank after reporting raises the `telemetry` signal
  ("metrics stopped reporting").

## Design

```mermaid
flowchart LR
  T["dcgm-exporter /metrics"] --> P["parsePrometheus (unchanged)"]
  P --> F{"name starts DCGM_ and value is a sentinel?"}
  F -- no --> S["field set on the sample"]
  F -- yes --> D["device sample created, field left absent"]
  D --> C["coverage: check blind, not clean"]
```

- `DCGM_BLANK` and `isDcgmBlank(v)` in `gpu-health/src/ingest.mjs`:
  - INT64: `v >= 9223372036854775792`. As a double all four sentinels (and int64 max) parse to 2^63, so this matches
    them and nothing a real int64 field can hold below them.
  - FP64: `v` is one of 2^47, 2^47 + 1, + 2, + 3 (an integer in that range).
- In the scrape loop, after the device's sample exists and before any value is used: a blank DCGM series is skipped.
  Node-level fields skip before they are summed.
- Only series named `DCGM_…` are screened. dcgm-exporter is the only exporter that emits these sentinels.

## Alternatives

| Option | Why not |
|---|---|
| The macros as written: FP64 blank is anything ≥ 2^47 | A real cumulative counter (energy in mJ, a byte count mapped through a custom mapping) can pass 2^47 and would silently vanish. The four defined FP64 values are enough to catch what DCGM sends. |
| Also drop the INT32 sentinels (2147483632…) | DCGM field values are INT64 or FP64; INT32 blanks are for API structs. A real counter reaches 2.1e9 (energy in mJ in under an hour at 700 W), so dropping them would lose readings. |
| Screen in `parsePrometheus` | It is shared by non-DCGM readers (fleetops `custom`, `flow`, `memtier` adapters); a vendor rule belongs where the vendor mapping is applied. |
| Screen per field in `vendors.mjs` mapping | `vendors.mjs` is edited by open PR #233, and the sentinel is a property of DCGM, not of one field. |
| Clamp to a plausible range per field (temperature < 200 °C) | Needs a number per field with a source; the sentinels are exact and documented. |

## Testing

`gpu-health/tests/dcgm-blank.test.mjs`:

- All eight documented INT64 and FP64 sentinel values are blank; 0, 81, 700.5, 2147483632, 2^47 − 1, 2^47 + 0.5,
  2^47 + 4 and 1e15 are not.
- A T4-shaped scrape (`modelName="Tesla T4"`) with real temperature and SM activity next to blank HBM temperature,
  row-remap failure and pending, DBE total, XID, power and clock-event reasons: the real fields are kept, the blank
  ones absent, no fault code.
- A GPU whose only series is blank still appears.
- A Gaudi series at 2^47 keeps its value (only DCGM series are screened).
- End to end: four T4 GPUs, 4 h of minute scrapes, row remapping and HBM temperature not supported throughout, GPU 0's
  DBE counter blank every fifth sample: all four `serving`, no hard signal; `coverage()` lists `rowRemap` as blind.
  Before the fix the same input quarantined all four ("row remapping failed") and GPU 0 showed 4.4e20 uncorrectable
  ECC errors.

`gpu-health` `npm test`: 121 tests before this change, 126 after, all pass. Root `npm test` passes.

## Risks

- **An exporter that sends a real value at a sentinel.** INT64 fields can't hold a value above BLANK + 3 below int64
  max; FP64 readings of exactly 2^47 … 2^47 + 3 are not physical for any field gpu-health maps.
- **A blank that hides a real problem.** A GPU whose DCGM can no longer read its ECC counters now shows the ECC check
  as blind rather than raising a false alarm. The `telemetry` signal still fires when a field that used to report
  stops, so the change is visible.

## Trade-offs and assumptions

- Safer default kept: only the defined FP64 sentinels are dropped, not everything ≥ 2^47 (the macro's rule). A
  reading is never dropped on a guess.
- Assumed: dcgm-exporter prints the sentinel as the sample's value for the fields gpu-health maps, as NVIDIA's page
  shows for `DCGM_FI_DEV_MEMORY_TEMP`. Not checked on a live T4, V100 or ECC-off GPU; newer dcgm-exporter releases may
  skip some blanks themselves, in which case this changes nothing.
- Reversible: one function and one `continue` in the scrape loop; no output schema changes (a field that was a
  sentinel is now absent, which every reader already handles).

## Follow-ups

- The same screen in fleetops' Prometheus pull and import (`fleetops/src/ingest.mjs`, `pull.mjs`) once #219 and #228
  merge.
- `gpu-ledger --prom`: drop sentinel values before computing busy share and peak memory.
- `gpu-health collectors --scrape` could list fields a scrape exports only as sentinels ("listed, never readable").
