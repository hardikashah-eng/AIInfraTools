# Vendor kit, step 2: Gaudi 3, Trainium2/3, SambaNova SN50 and Crescent Island in the sizer, marked estimated

Date: 2026-12-12 · Status: proposed (draft PR) · Area: accelerator registry, Inference Sizer, FleetScope, fleetops

## Problem

The Inference Sizer's chip list holds NVIDIA, AMD and Google TPU. A platform team weighing a second vendor (the
roadmap cites 39.4% of AI-infrastructure leaders expecting to evaluate non-NVIDIA accelerators within a year) can't put
Intel Gaudi 3, AWS Trainium, SambaNova SN50 or Intel Crescent Island beside an H200 or an MI355X and see GPU count,
layout and cost for the same model and targets. Some of these chips have no complete datasheet yet, so adding them
quietly with guessed figures would mislead.

## Goal it serves and the competitive gap

AIInfraTools aims to be the vendor-neutral place to compare chips honestly. Vendors' calculators cover only their own
parts: NVIDIA's Dynamo AIConfigurator ranks layouts for NVIDIA, AWS and Intel publish their own sizing guides, and
SambaNova sells racks. None marks which of its figures are measured and which are assumed. The roadmap's Month 1 vendor
kit asks for exactly these four chips "from spec sheets, each marked as estimated".

Sources opened for the figures:
- Gaudi 3: https://www.tomshardware.com/pc-components/cpus/intel-details-guadi-3-at-vision-2024-new-ai-accelerator-sampling-to-partners-now-volume-production-in-q3 and https://supermicro.com/products/brief/Product-Brief-Gaudi3.pdf
- Trainium2: https://aws.amazon.com/ec2/instance-types/trn2 ; Trainium3: https://aws.amazon.com/ec2/instance-types/trn3/
- SN50: https://sambanova.ai/hubfs/SambaNova%20SN50%20RDU.pdf and https://www.servethehome.com/sambanovas-sn50-rdu-for-ai-at-hot-chips-2026/
- Crescent Island: https://www.servethehome.com/intel-crescent-island-160gb-to-480gb-lpddr5x-ai-gpu-at-hot-chips-2026/

## Goals

- Five chips in the shared registry with an `estimated` object `{ basis, assumed, note }` and a label ending in
  "(estimated)", so every reader (Sizer page, CLI, `--compare`, `--list`, FleetScope) shows it.
- The CLI's text names the assumed figures; `--json` carries `gpuEstimated`, absent for measured chips.
- Vendor adapters for `gaudi`, `neuron`, `sambanova`, `intel`, so fleetops' Kubernetes inventory counts their nodes and
  serving manifests refuse what they can't render instead of guessing an image or resource.

## Non-goals

- gpu-health profiles (Gaudi and Neuron arrive in the sibling vendor-kit PR, #183; Crescent Island has no exporter yet).
  The registry test lists these vendors, with the reason, instead of failing.
- Calibration against measured runs; validated vLLM images for these vendors; Crescent Island's partner 480 GB cards.

## Design

```mermaid
flowchart LR
  R[accelerators.js<br/>ACCELERATORS + estimated<br/>VENDORS gaudi/neuron/sambanova/intel] --> C[Sizer catalog.js<br/>keeps estimated]
  R --> F[FleetScope engine<br/>chips with board power]
  R --> L[fleetops live.mjs<br/>device plugin resources]
  R --> S[fleetops serving.mjs<br/>refuse: no resource / no image]
  C --> U[Sizer page: hint line warns]
  C --> CLI[size.mjs: text line,<br/>gpuEstimated in JSON,<br/>compare banner]
```

- **Registry.** `E(basis, assumed, note)` builds the object; `assumed` lists field names that must exist on the entry
  (tested). Derivations stay in the source comment and the note: instance totals divided by chips (Trainium), FP8 halved
  for BF16 where only FP8 is published, port counts times speed for links, and for Crescent Island a bus-width and
  XMX-rate estimate, every throughput figure flagged.
- **Matching.** `HL-3xx`/`Gaudi 3`, `Trainium2`/`trn2`, `Trainium3`/`trn3`, `SN50`, `Crescent Island`; `trn2.3xlarge`
  and `trn2.48xlarge` in `INSTANCES`, so EKS node labels and bills name the chip. Older SKUs resolve as before.
- **Vendors.** `k8sResource` is a device-plugin resource or `null` (SambaNova publishes none); `images` has no `vllm`
  where none is validated. `planDeployment` and the llm-d path throw a clear error for either case; `--image` renders.
- **FleetScope** picks up chips that publish board power (Gaudi 3, Crescent Island); cloud-only chips stay out of its
  power model, as TPUs do. Both pages are rebuilt.

## Alternatives considered

- **A separate "preview chips" list.** Two lists drift; one registry with a mark keeps every reader consistent.
- **Leaving unpublished figures blank.** The sizer needs bandwidth and throughput to size anything; an explicit,
  named assumption is more useful and more honest than no answer. Crescent Island is the extreme case and says so.
- **Guessing vendor vLLM images.** A wrong image is worse than asking for `--image`.

## Testing

- `tests/accelerators.test.mjs`: label ↔ mark consistency, assumed fields exist, SKU and instance matching (new and
  old), the catalog keeps the mark, FleetScope membership by board power, Gaudi/Neuron/Intel nodes counted from their
  device plugin resources with the instance type naming Trainium2, and serving refusals and `--image` rendering.
- `inference-sizer/tests/cli.test.mjs`: the text line, `gpuEstimated` in JSON (absent for H100), the compare banner,
  `--list --json`.
- Rebuilt `inference-sizer/dist` and `fleetscope/dist`; their test suites with coverage floors, fleetops, root tests,
  `node scripts/schemas.mjs` (sizer.list schema now documents `estimated`), ESLint.

## Risks and follow-ups

- Estimates can be wrong; the mark and the named fields bound the damage. Replace each with datasheet figures when they
  publish, and with calibration once a measured run exists (Month 2's neutral benchmark).
- Placeholder prices, like every chip's here, are not quotes.
- Follow-ups: drop `gaudi`/`neuron` from the pending-health list when #183 merges; Studio's "Compare chips" view can show
  the estimated badge next to measured and calibrated ones.
