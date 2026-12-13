# Prefill on one chip, decode on another: mixed-vendor P/D sizing

Date: 2026-12-13. Status: draft PR.

## Problem

The Inference Sizer answers "how many of chip X" and `--compare` ranks chips, but every plan uses one chip for the
whole deployment. Prefill is compute-bound and decode is memory-bandwidth-bound, so a fleet with more than one kind
of accelerator raises an obvious question: should prefill run on one chip and decode on another, and does that pay
once you count whole nodes, spares and the KV transfer between them? The tool that wants to be the most
heterogeneous-hardware-friendly should answer it with numbers, including "no, it does not pay here".

## Goal and competitive gap

- Intel and SambaNova announced a heterogeneous inference design: prefill on GPUs, decode on SambaNova SN50, and
  agentic tools on Xeon 6
  ([Tom's Hardware](https://www.tomshardware.com/tech-industry/artificial-intelligence/intel-and-sambanova-team-up-on-heterogenous-ai-inference-platform-different-hardware-performs-different-workloads),
  [Intel newsroom](https://newsroom.intel.com/artificial-intelligence/intel-and-sambanova-advance-agentic-ai-with-xeon-6)).
- NVIDIA Dynamo's disaggregated serving sizes prefill and decode workers separately but on NVIDIA GPUs
  ([Dynamo docs](https://docs.nvidia.com/dynamo/v1.0.0/user-guides/disaggregated-serving)).
- No sizing tool we know of prices a prefill pool on one vendor's chips against a decode pool on another's. This adds
  that, next to every chip alone, under the same targets and traffic.

## Goals

- `planMixed(sP, sD)` in the engine: prefill sized on chip P, decode on chip D, with the same load and targets.
- CLI: `--prefill-gpu A --decode-gpu B` (the pair against each chip alone), and `--pd-search A,B,…` (2 to 8 chips:
  each alone and every ordered pair), cheapest first, with a one-line verdict and the estimated chips named.
- MCP: `size_inference` takes `prefillGpu`, `decodeGpu`, `pdSearch`; output schema `sizer.mixed`.

## Non-goals

- The browser page. The engine is shared, so the page can add a "split across chips" view later (the Studio
  Decide page is the natural home).
- KV format conversion between vendors' engines, and a KV-cache-aware router across pools. The model assumes the
  engines share the model's KV layout (same KV precision) and an RDMA fabric (NIXL / UCX).
- Mixed pools inside one stage (half the decode pool on each chip).

## Design

```mermaid
flowchart LR
  T[traffic + targets] --> L[computeLoad]
  A[chip A figures] --> PA[sizeDisagg on A: prefill pool]
  B[chip B figures] --> PB[sizeDisagg on B: decode pool]
  L --> PA
  L --> PB
  N["min(NIC A, NIC B)"] --> PA
  PA --> K[packNodes on A's nodes + spare]
  PB --> J[packNodes on B's nodes + spare]
  K --> C[cost = provisioned A × price A + provisioned B × price B]
  J --> C
```

- `sizeDisagg` gains an optional NIC rate for the KV transfer (`kvXfer`). With the default unset, every existing plan
  is unchanged. The test checks the same chip on both sides against `plan()`'s disaggregated pools.
- Each pool packs into its own nodes, and with N+1 keeps its own spare: a failed MI355X is not replaced by a Gaudi
  3. This is the real cost of a second chip kind, so a pair is never cheaper than a shared pool of one chip just
  because of packing.
- `--pd-search` options share one shape (`kind: single | mixed`, pools with their chip, estimates, KV transfer,
  estimated chips), so agents read one schema.

## Alternatives

- Price a pair as a whole node of each chip with no packing. That is simpler but hides the spare and packing cost
  that decides most cases.
- Optimise over pool splits (some decode on each chip). That is a larger search, and the result is harder to run.
  Ranking whole pairs covers the main decision.

## Testing

`inference-sizer/tests/mixed.test.mjs` covers:
- the same chip on both sides matching `plan()`'s disaggregated pools (three models);
- half the NIC doubling the KV transfer;
- per-pool cost, spares and $/M;
- infeasible pools naming their side;
- the pair CLI (JSON and text) and `--pd-search` (9 options from 3 chips, sorted, exit 1 when nothing fits, usage
  errors).

`tests/mcp.test.mjs` calls `size_inference` with `pdSearch` and with `prefillGpu`/`decodeGpu`. `node scripts/schemas.mjs`
checks `sizer.mixed`.

## Risks

- Estimated chips (Gaudi 3, Trainium, SN50) drive several winning pairs. The verdict names them, and their
  figures should be calibrated before any purchase.
- First-order model: a saving under 5% is flagged as small next to the cost of running two kinds of chip.
