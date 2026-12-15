# Studio Decide: which chips for one workload

Decide is a view of the Intelligence Studio. For a model, a traffic shape and TTFT and TPOT targets, it sizes every
candidate chip with the [Inference Sizer](../../inference-sizer/README.md)'s engine and ranks them on one page by:

- **Cost:** chips and nodes needed, $/hour and $ per million output tokens. Prices are rented (the catalog's
  placeholders) or owned (the accelerator registry's amortized on-prem $/chip-hour, where it has one). You can enter
  your own price per chip.
- **Latency headroom:** peak-prompt TTFT and TPOT at the operating point, and how far each sits under its target.
- **How the figures were obtained:** spec-sheet chips, and chips whose figures are estimated (Gaudi 3, Trainium2,
  SN50), with what was assumed.
- **What this stack can see on that vendor:** which of gpu-health's ten checks the vendor's profile can run, and
  whether the Helm chart's collector keeps that exporter's metrics at all.

It shortlists the cheapest modeled fit using vendor specifications and identifies cheaper alternatives that rely on estimated inputs. No row is a workload measurement. The memo records each effective price; the `aiinfra sizer --compare` command replays sizing at catalog rental prices only, not owned prices or custom overrides.

Open it on the [Pages site](https://hardikashah-eng.github.io/AIInfraTools/studio/decide/) or from
`fleetops/dist/studio/decide/index.html`. The page is self-contained, works offline, and fetches and sends nothing.
The inputs are kept in the address, so a link shares the decision. **Copy decision memo** copies a Markdown summary
for a review or a ticket.

## What "what this stack can see" means

| Vendor | Health checks (of 10) | Chart collector keeps its metrics |
| --- | --- | --- |
| NVIDIA | 9 (all but throttle) | yes (DCGM) |
| AMD | 8 | yes (device-metrics-exporter) |
| Intel Gaudi | 7 | **no**: `habanalabs_*` series are not in the keep-list |
| AWS Neuron | 3 | **no**: `neuroncore_*` series are not in the keep-list |
| Google TPU | 2 | its own JSONL collector (`gpu-health/tools/tpu-collect.py`) |
| SambaNova | 1 | yes (`sambanova_*`) |

`fleetops/build-decide.mjs` computes this table from `gpu-health/src/vendors.mjs` and
`deploy/helm/aiinfratools/templates/collector.yaml` each time it builds. A change to either shows up in the page,
and CI fails if the committed page is stale. Check a real cluster with `aiinfra preflight`, which also reports
whether the node agent lands on each vendor's nodes.

## Build

```sh
cd fleetops
npm run build                  # writes dist/infrascry, dist/studio and dist/studio/decide
node build-decide.mjs --check  # fails if dist/studio/decide/index.html is out of date
```

## Limits

- Sizing is first-order: roofline and queueing, the Inference Sizer's method. Calibrate with your own benchmarks
  before you buy.
- Prices are placeholders unless you set them. Owned prices exist only for chips you can buy, not cloud-only parts.
- One chip per deployment. For prefill on one chip and decode on another, use the sizer's
  `--prefill-gpu`/`--decode-gpu`.
- The page does not read your fleet. It describes what the stack can observe on each vendor, not what a given
  cluster reports.
