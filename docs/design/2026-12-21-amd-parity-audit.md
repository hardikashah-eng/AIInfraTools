# AMD parity audit: every neocloud feature on MI300X and MI355X

Date: 2026-12-21 · Roadmap item AIT-22 (P0, Mar: 0.9 Neocloud Fleet Evidence) · Status: draft PR

## Problem

The neocloud offering promises "AMD + NVIDIA parity" (docs/product/ROADMAP-2027H1.md, section 3). gpu-health reads
MI300X and MI355X well since the MI3xx vendor-kit work (2026-12-13-amd-mi3xx-health.md), but nobody had checked the
rest of the neocloud path on AMD. Running every neocloud feature on the AMD fixtures found a serious silent gap:

- `fleetops serve` takes Prometheus remote_write and OTLP metrics and routes **each series** to a vendor by the
  vendor's `detect` pattern. NVIDIA's pattern (`DCGM_FI_`) matches every DCGM metric; AMD's names four metrics. So
  on an MI300X or MI355X, 104 of 136 series per scrape were dropped as unmapped: socket power, thermal violation
  residency, both ECC counters, total VRAM, clocks, memory temperature and PCIe speed. An MI355X with an
  uncorrectable ECC error was quarantined by gpu-health's scrape and looked healthy in `fleetops serve`.
- `fleetops pull` (backtests, game days) asked Prometheus for a fixed list of 21 metrics: six AMD ones and no
  SambaNova, Gaudi or Neuron metric at all, though the module's comment said it pulled SambaNova.
- The straggler diagnosis told the operator to run `nvidia-smi -q -d PERFORMANCE` on whatever GPU was slow.

## Item and goal

AIT-22: "AMD parity audit on MI300X and MI355X fixtures". Verification: a parity test matrix in CI and no NVIDIA-only
path in neocloud features. Validation: the parity table published in docs. It depends on AIT-17 (node acceptance,
PR #220) only for the acceptance rows, so this change builds everything that needs only `main` and leaves those rows
to follow the PR, as AIT-19 did.

This serves the repo's goal directly: the most heterogeneous-hardware-friendly fleet platform for neoclouds and
enterprises, where an MI300X and an H200 are judged the same way.

## Goals

- One table of neocloud features × MI300X and MI355X, each row with its status and the test behind it.
- A CI check that fails when a neocloud source names NVIDIA tooling and has no AMD path, unless the doc lists it.
- Fix the NVIDIA-only paths the audit finds when the fix is small and sourced; list the rest as gaps with follow-ups.

## Non-goals

- Validating on AMD hardware. Every row runs on fixtures written from AMD's documented formats.
- The node acceptance and per-tenant report rows: those features are in open PRs #220 and #227.
- New AMD features (DRA taints, fault injection, exporter config checks, rename lint): listed as gaps.
- Intel Gaudi and SambaNova parity rows (AIT-23). Their pull query is fixed here as a side effect, untested on them.

## Design

```mermaid
flowchart LR
  P[gpu-health VENDORS profiles] -->|field keys + fault metric| M[VENDOR_METRICS: metric → vendor]
  M --> R{route a series}
  D[detect patterns] -->|fallback| R
  RW[remote_write / OTLP series] --> R
  M --> Q[DEVICE_QUERY for fleetops pull]
  Q --> PR[Prometheus query_range] --> R
  R --> S[exporterScrape with the vendor] --> ST[(device records)]
  T[tests/amd-parity.test.mjs] -->|reads| DOC[docs/AMD-PARITY.md]
  T -->|scans| SRC[fleetops, gpu-health, gpu-ledger sources]
```

- `fleetops/src/ingest.mjs` builds `VENDOR_METRICS` once from gpu-health's profiles: every mapped field key (a
  `{label=value}` selector is dropped, as Neuron's ECC keys carry one) and the fault metric, each to its vendor. A
  series is routed by that map first and by the detect patterns after, so metrics no profile maps still reach a
  vendor exactly as before.
- `fleetops/src/pull.mjs` builds `DEVICE_QUERY` from the same map. A pull now keeps what a scrape keeps, for every
  vendor with a profile. Package-power (PPT) residency stays out, as the AMD profile leaves it unmapped on purpose.
- `fleetops/src/rca.mjs` picks the straggler's check step by the vendor on the slow GPU's samples: nvidia-smi and a
  level-2 diag on NVIDIA (and when no vendor is recorded, as before), amd-smi and the ROCm Validation Suite on AMD (the
  tools `admit-node.sh` already runs), the vendor's own tool otherwise.
- `docs/AMD-PARITY.md` holds the table. `tests/amd-parity.test.mjs` runs the fixed paths on the MI300X (SPX, CPX,
  DPX) and MI355X fixtures against a direct scrape, quarantines an MI355X from pulled history, checks the straggler
  step on both vendors, parses the table (each `parity` or `fixed here` row cites a test that exists; each gap names a
  follow-up), and scans the neocloud sources for NVIDIA-only names with no AMD path.

## Alternatives

- **Widen AMD's detect pattern.** One regex per vendor that must list every metric drifts from the mapping each time
  a field is added; the map is built from the mapping, so it can't.
- **Group a remote_write batch by host and detect on the whole batch.** Closer to a scrape, but a batch can hold
  several vendors' series, and the detect patterns were written for whole exporter pages.
- **Keep the parity table in the test file.** One place, but the table is the deliverable people read; the test reads
  the doc instead, so the two can't disagree.
- **A new `aiinfra parity` command.** A JSON parity report could feed the readiness scorecard (AIT-21), but it adds
  packed bytes and MCP and schema entries now; the doc and test meet the item's verification without it.

## Testing

- `tests/amd-parity.test.mjs` (8 tests, root `npm test`). With the old routing put back, the remote_write, OTLP and pull tests
  fail (power, throttle and ECC missing; the MI355X is not quarantined).
- fleetops, gpu-health and gpu-ledger suites unchanged and passing.

## Risks

- **More series pulled.** The query now names 63 metrics, not 21, so `fleetops pull` reads more from
  Prometheus. Only metrics a profile maps are asked for, and each one was already read on the scrape path.
- **A metric name shared by two vendors** would be routed to one of them. None is today; the test fails if one appears.
- **Generic Neuron metric names** (`hardware_ecc_events_total`, `execution_errors_total`) now route to Neuron by
  name. That is what the Neuron profile maps; another exporter with the same names would be read as Neuron.
- **The static check is a heuristic.** It looks for NVIDIA names (DCGM fields, dcgmi, nvidia-smi, NVLink,
  `nvidia.com/` labels) in files with no AMD word at all. A file with both passes even if one of its paths is
  NVIDIA-only; the table carries those cases.

## Trade-offs and assumptions

- Fixtures stand in for hardware. The AMD exporter fixtures were written from device-metrics-exporter's metric list,
  not captured; the doc says so on its first screen.
- When a straggler's samples carry no vendor, the NVIDIA step stays, as before (the store's default vendor elsewhere
  is NVIDIA too). Reversible in one line.
- The AMD node labeller's driver-version label was not added: its exact name couldn't be checked against the
  labeller's source from here, so it stays a gap rather than a guessed label.
- No ADR: every change here is reversible in a few lines and changes no `--json` output.

## Follow-ups

- AMD DRA driver taints in `dra-health` (gap).
- AMD node labeller driver version in `k8sNodes` (gap; confirm the label name first).
- amd-smi faults in `fleetops inject` for game days (gap).
- device-metrics-exporter field config check beside `gpu-health collectors` (gap).
- device-metrics-exporter renames in `metric-renames.mjs` (gap).
- Node acceptance rows after PR #220 merges; tenant report row after PR #227 merges.
- MI355X fixtures for partitions and amd-smi; captures from real MI300X and MI355X nodes (AIT-30).
- Gaudi and SambaNova rows (AIT-23).
