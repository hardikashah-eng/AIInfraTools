# The inference chips already in service: Gaudi 2, Inferentia2 and SN40L

Date: 2026-12-21. Status: proposed (draft PR).

## Problem

The accelerator registry (`inference-sizer/src/accelerators.js`) sizes the newest chip from each non-NVIDIA vendor
(Gaudi 3, Trainium2 and 3, SN50, Crescent Island), but not the ones most enterprise and neocloud fleets serve on today:

- Intel Gaudi 2 (HL-225H), Gaudi 3's predecessor, sold in 8-card OEM servers;
- AWS Inferentia2, AWS's inference chip (`inf2.*` instances);
- SambaNova SN40L, SN50's predecessor.

A bill line for `inf2.48xlarge`, an `hl-smi` product name `HL-225H` or a `SN40L` label matches nothing, so fleetops
can't name the chip, the Sizer can't compare it, and FleetScope can't simulate moving off it. The test suite even
pinned `HL-225` and `SN40L` to `null`.

## Item and goal

Backlog theme: the Dec 20 competitor watch (heterogeneous hardware). The remaining P1/P2 AIInfraTools items depend on
an open PR (AIT-23 on AIT-22, PR #228; AIT-39 on #223; AIT-40 on #231; AIT-10 and AIT-15 on #222; AIT-12 on #221;
AIT-14 on #230; AIT-27, AIT-28 on #226) or on a pilot. This change is the registry half that AIT-23 and any
Gaudi 2 or SN40L pilot will need. Goal it serves: the most heterogeneous-hardware-friendly inference intelligence
platform for enterprises and neoclouds.

## Goals and non-goals

Goals:

- Three registry entries with every number from a primary source, and the fields no source gives named in `assumed`.
- Telemetry, label and instance names resolve to them; Inf2 instance types map to a chip count.
- FleetScope simulates the one with board power (Gaudi 2); the others are listed as not simulated, as today.

Non-goals:

- Trainium1 and Inferentia1 (older; can follow the same pattern).
- A vLLM image for Gaudi or Neuron (none validated here; serving manifests still ask for `--image`).
- Modelling SN40L's DDR tier or SRAM dataflow (the Sizer is an HBM roofline model).
- Changing Gaudi 3's figures (see follow-ups).

## Design

```mermaid
flowchart LR
  S1[Intel Gaudi 3 white paper\nTables 1 and 8] --> G2[Gaudi2 entry\nnot estimated]
  S2[Intel Gaudi 2 article\n21 + 3 ports] --> G2
  S3[AWS Inferentia2 blog\nInf2 instance page] --> I2[Inferentia2 entry\nestimated]
  S4[arXiv 2405.07518\nSN40L paper] --> SN[SN40L entry\nestimated]
  G2 & I2 & SN --> R[accelerators.js]
  R --> C[Sizer catalog]
  R --> F[FleetScope GPUS\nonly chips with tdpW]
  R --> P[fleetops power model,\nK8s inventory, bills]
  R --> D[3 built pages\ninline the registry]
```

| Chip | From the source | Derived or assumed |
| --- | --- | --- |
| Gaudi 2 | 96 GB, 2.46 TB/s, 432 / 865 BF16 / FP8 TFLOPS, 600 W, 24 × 100 GbE (21 all-to-all, 3 out) | scale-up 21 × 100 Gb/s = 262.5 GB/s per direction (arithmetic, as for Gaudi 3) |
| Inferentia2 | 32 GB, 820 GB/s, 190 TFLOPS BF16 and cFP8, NeuronLink 384 GB/s per device, 12 per inf2.48xlarge, 100 Gb/s, $12.98/h | NeuronLink 192 GB/s per direction; 100 Gb/s ÷ 12 = 8.3 Gb/s per chip; 190 TF taken as dense |
| SN40L | 638 BF16 TFLOPS, 64 GB HBM at 1.8 TB/s, 520 MB SRAM, 1.5 TB DDR, 8 per node, no FP8 named | RDU-to-RDU and network bandwidth: SN50's assumed values; 638 TF taken as dense |

Gaudi 2 is not marked estimated because every figure is Intel's; the other two are, and their labels say so.
Placeholder prices (not quotes): Inferentia2 is AWS's on-demand price ÷ 12; Gaudi 2 and SN40L scale their successor's
placeholder by HBM bandwidth (decode is bandwidth-bound).

## Alternatives

- Put them in `OTHER_SKUS` (power and vendor only). Rejected: they have full spec sheets, and sizing them is the point.
- Mark Gaudi 2 estimated too. Rejected: nothing is assumed, and the label would wrongly read "(estimated)". The cost is
  that FleetScope's Intel fallback (no representative set) now picks Gaudi 2 over Gaudi 3; the representative itself
  stays Gaudi 3.
- Use SambaNova's own datasheet for SN40L. Its download failed; the peer-reviewed paper by SambaNova's authors is the
  source used, with its Table II bandwidth (1.8 TB/s, lower than the text's "about 2 TB/s", so capacity is not overstated).

## Testing

- `tests/accelerators.test.mjs`: each chip's figures equal its source, Gaudi 2 is not estimated, telemetry names and
  `inf2.*` instances resolve, `tdpOf('HL-225H')` is 600, a Kubernetes node labelled `inf2.48xlarge` reads as 12
  Inferentia2, FleetScope simulates Gaudi 2 and not the other two.
- Updated expectations: the estimated-chip lists (root and Sizer CLI tests), FleetScope's not-simulated line and its
  Intel fallback.
- `npm test` in inference-sizer, fleetscope, fleetops, gpu-health and the root; the three built pages rebuilt and
  `build-decide.mjs --check` passes.

## Risks

- SN40L's real throughput is not an HBM roofline: SambaNova serves from SRAM with dataflow. The Sizer will understate
  it, and the note says so.
- AWS doesn't say whether 190 TFLOPS is dense. If it is a sparse figure, Inferentia2 is overstated by up to 2×.
- `Gaudi ?2\b` could match a future product string like "Gaudi 2E"; there is none in telemetry today.

## Trade-offs and assumptions

- Ids (`Gaudi2`, `Inferentia2`/`Inf2`, `SN40L`) become `--gpu` values and appear in `--json`; renaming later would break
  users' scripts, so they follow the vendors' own names.
- Placeholder prices for Gaudi 2 and SN40L have no public per-chip rent behind them; they are labelled placeholders like
  every other price in the registry.
- Nothing was run on real hardware: all figures are spec-sheet figures.

## Follow-ups

- Gaudi 3: Intel's white paper gives 1,678 TFLOPS for both BF16 and FP8, against the 1,835 launch figure the registry
  uses; replacing it would remove Gaudi 3's only assumed field but changes existing sizing results, so it is a
  separate change.
- AIT-23 (Gaudi and SambaNova rows in the parity audit) can now name Gaudi 2 and SN40L fixtures.
- Trainium1 and Inferentia1; a measured run for any of the three in `docs/VALIDATION-*.md`.
