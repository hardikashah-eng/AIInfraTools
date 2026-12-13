# Studio Decide: which chips for one workload, across vendors

Date: 2026-12-13. Status: draft PR.

## Problem

AIInfraTools sizes a model on any of 30-odd accelerators (Inference Sizer), checks GPU health on six vendors
(gpu-health), and installs a collector and node agent with one chart. A buyer comparing chips still has to stitch
these together by hand:

- `aiinfra sizer --compare` ranks by cost but does not say which figures are estimated.
- Nothing says whether this stack can actually see a chip once it is running, for example that the chart's collector
  drops Gaudi and Neuron metrics today.

The Intelligence Studio is meant to be the one place a person decides from. It has no view for the first decision
a heterogeneous fleet makes: which chips to buy or rent for a workload.

## Goal and competitive gap

- Cast AI, Datadog and NVIDIA's tools each cover one slice:
  - Cast AI optimises LLM inference cost on the clouds it manages
    ([Cast AI](https://cast.ai/blog/llm-inference-cost-optimization/)).
  - Datadog's GPU monitoring reports on the fleet you already run
    ([Datadog GPU Monitoring](https://docs.datadoghq.com/gpu_monitoring/)).
  - NVIDIA Fleet Intelligence covers NVIDIA fleets
    ([NVIDIA Fleet Intelligence](https://developer.nvidia.com/blog/introducing-nvidia-fleet-intelligence-for-real-time-gpu-fleet-visibility-and-optimization/)).
- None of them puts a vendor-neutral sizing next to an honest "how good are these numbers" flag and a "what will
  you be able to observe on it" verdict.
- Intel and SambaNova now pitch mixing vendors per workload stage
  ([Intel newsroom](https://newsroom.intel.com/artificial-intelligence/intel-and-sambanova-advance-agentic-ai-with-xeon-6)),
  so buyers need a neutral comparison that names its own blind spots.
- Gap served: the Intelligence Studio, plus the heterogeneous-hardware goal. A decision page that a reviewer can
  open from a link.

## Goals

- One page with the model, traffic, TTFT/TPOT targets and the candidate chips (8 by default, any of the catalog).
- A ranking with cost (rented, owned, or your own price), headroom, how the figures were obtained, health checks
  available, collector coverage and the vLLM image, each risk in words.
- A recommendation: the cheapest chip with measured figures, plus what cheaper estimated chips would save.
- Shareable (inputs in the URL hash), a Markdown memo, and the CLI line that reproduces the sizing.
- Built from sources, never hand-maintained: the telemetry table is computed from gpu-health and the chart, so it
  goes stale only if the page is not rebuilt, and CI checks that.

## Non-goals

- Reading a live fleet. That is the Studio Home and `aiinfra preflight`.
- Mixed prefill/decode chips. That is the sizer's `--prefill-gpu/--decode-gpu`; a later step can add it here.
- Fixing the collector's Gaudi and Neuron gap. That needs the real exporter labels and ports confirmed; it is listed
  as a follow-up.

## Design

```mermaid
flowchart LR
  A[inference-sizer accelerators.js, catalog.js, model.js] --> P
  V[gpu-health vendors.mjs VENDORS and CHECKS] --> T[telemetry: checks and blind per vendor]
  C[chart collector.yaml keep-list] --> T
  K[gpu-health tpu-collect.py fields] --> T
  T --> P[build-decide.mjs]
  M[src/studio/decide-model.mjs decide, view, memo] --> P
  P --> H[dist/studio/decide/index.html self-contained, CSP, no fetch]
  H --> S[scripts/build-site.mjs: studio/decide/ with the side menu]
```

- `decide-model.mjs` has no imports. It receives `{ Model, Catalog, Registry, telemetry }`, so node tests and the
  page run the same code on the same engine.
- For each chip it builds the sizer's settings (catalog model, chip, overrides and price) and calls
  `Model.plan(s, { noSens: true })`. It reads the chosen layout, chip and node counts, $/M output and the operating
  point's TTFT and TPOT.
- Ranking: chips that fit first, then by $/h. Pick: the first fitting chip with spec-sheet figures, or the cheapest
  estimated one when only estimated chips fit, said plainly.
- `build-decide.mjs` does three things:
  - Derives the telemetry table. The checks come from each profile's mapped fields. Collection is a test of the
    vendor's utilization metric against the chart's `__name__` keep regex.
  - Bundles the scripts, refusing any `</script`.
  - Writes the page. `--check` fails when the page is stale, and fleetops CI runs it. CI now also triggers on
    changes to the chart collector and the TPU collector.
- The site's `withMenu` takes the page's depth, so `studio/decide/` gets `data-root="../../"`. The side menu lists
  Decide under the Studio.

## Alternatives considered

- **A `--decide` flag on `aiinfra sizer`.** Useful, but buyers and reviewers decide in a browser and share links.
  The CLI line is printed for reproduction instead.
- **Extending the Studio page itself.** PR #198 is rewriting that page (data sources). A separate page under
  `studio/` avoids a heavy conflict, and it can become a view inside the shell later.
- **A hand-written support matrix.** It would drift. Deriving it from the code it describes is what makes
  "Gaudi metrics are not collected" trustworthy.

## Testing

`fleetops/tests/studio-decide.test.mjs` (6 tests) covers:

- Telemetry derivation from the real sources, including a synthetic keep-all collector that flips the answer.
- Ranking order, the pick having measured figures, and agreement with a direct `Model.plan`.
- Risks: estimated figures, thin headroom, unknown vendor and collector drop.
- Owned and custom prices, input overrides, impossible targets and bad requests.
- HTML escaping and the memo table.
- The built page:
  - It is up to date and carries the CSP.
  - Its six scripts run in a VM with a minimal document. The page's answer equals node's.
  - Changing chips and basis re-decides, the memo opens, and an empty selection says so.
  - A shared hash restores the form.

`tests/site.test.mjs` checks the new menu target and the depth-aware `data-root`.

## Risks and follow-ups

- **Staleness across PRs.** The page embeds `inference-sizer/src/model.js` (changed by the mixed P/D PR) and gpu-health
  profiles (changed by the AMD MI3xx PR). Whichever merges later must rebuild (`npm run build` in `fleetops/`). CI's
  `--check` catches it.
- **Placeholder prices drive the pick.** The page and memo say so, and accept your own prices.
- **Follow-ups:**
  - Fix the chart for Gaudi and Neuron, with the collector regex and node agent affinity and tolerations.
  - Add a mixed prefill/decode row.
  - Link Decide from the Studio's own navigation once #198 lands.
