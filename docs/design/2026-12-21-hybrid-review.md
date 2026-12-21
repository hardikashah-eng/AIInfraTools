# `aiinfra review`: the Hybrid Inference Review pilot report

Date: 2026-12-21. Status: draft PR. Backlog item: AIT-25 (P0, "Apr: Hybrid Inference Review").

## Problem

The Hybrid Inference Review offering (docs/product/ROADMAP-2027H1.md, offering B) promises an enterprise platform
team "a two-week pilot report: placement plan, cost per token per site, residency findings, savings with evidence".
The pieces exist, spread over tools: the Inference Sizer prices a model on one chip, `aiinfra inference spill` prices
overflow, `aiinfra inference residency` audits a gateway's routes, FleetScope simulates a fleet. None of them answers
the buyer's question on one page: for each workload, where should it run, at what cost per token on each site, and
does where it runs today break our residency policy? A platform lead can't forward four CLI outputs.

## Item and goal

AIT-25: "aiinfra review pilot report: placement, cost per token per site, residency". Verification on the backlog:
a golden-file HTML and PDF report from demo data. Validation: an enterprise platform lead says it answers "what runs
where". It serves the repo goal directly: one decision across heterogeneous hardware (the demo prices NVIDIA H100,
AMD MI300X and Intel Gaudi 3 sites against an API) with evidence for every number.

## Goals

- `aiinfra review FILE`: one review file (sites, workloads, a residency policy, optionally the gateway config) in, one
  report out: placement with savings, a cost-per-million-tokens matrix (workload × site), residency findings, sources.
- Text, Markdown and a self-contained HTML page (printable to PDF); `--json` with a schema; `--fail` for CI.
- `--demo` and `--example` so a reader gets a report and a template with nothing to prepare.
- Read-only, so agents reach it through `run_command`.

## Non-goals

- A PDF writer. The repo has no run-time dependencies; the HTML has print styles, and the browser's print to PDF is
  the PDF. (Recorded as a trade-off; a follow-up can add one if a partner needs files without a browser.)
- Spill and bursts. Every GPU site is sized to the workload's peak and paid all year; `aiinfra inference spill`
  already prices overflow to reserved, on-demand and API capacity.
- Splitting one workload across sites, egress prices, API rate limits, model quality differences.
- Reading live metrics. The rates come from the review file; a later step can fill them from the fleetops store.

## Design

```mermaid
flowchart LR
  F[review.yaml] --> N[normalize: check sites, workloads, read policy]
  N --> C{for each workload × site}
  C -->|GPU site| S[Inference Sizer --json: GPUs at the peak, $ per hour]
  C -->|API site| A[token prices × tokens a year]
  S --> M[cost matrix: $/year, $/M tokens]
  A --> M
  N --> K[data class: data: or policy groups]
  K --> L[allowed sites: region matches the class's patterns]
  M --> P[placement: cheapest allowed site, GPUs used up, biggest regret first]
  L --> P
  N -->|gateway:| G[aiinfra inference residency --json]
  P --> R[report: placement, matrix, findings, sources]
  G --> R
  R --> O[text / md / html / json]
```

- `bin/review.mjs` (next to `bin/report.mjs`, which composes tools the same way): `normalize`, `classOf`, `option`
  (one workload on one site), `review` (placement and findings) and `render` (text, md, html from one list of
  sections, so the three formats can't disagree).
- The sizer is run as a CLI with `--set` inputs (`dau` = rps × 86,400, `rpu` 1, `concSource` dau, the peak factor,
  token lengths, targets, the site's price and any `sizer:` passthrough). That is the sizer's public contract, which
  its schema already pins; the review imports no sizer internals.
- Residency reuses `inference-ops/src/residency.mjs`'s `matches` (the same region patterns as `aiinfra inference
  residency`) and runs that command for the gateway audit, so the review and the CI gate agree.
- Placement is greedy: workloads ordered by regret (second cheapest allowed option minus cheapest), each takes its
  cheapest allowed option with GPUs left. Exact assignment would need an integer program; with a handful of
  workloads per pilot, greedy-by-regret is easy to explain and to check by hand.
- Registered in `bin/aiinfra.mjs` (`TOOLS.review`), `mcp/catalog.mjs` (`review: RUN`) and `schemas/commands.mjs`
  (`aiinfra.review`, schema `schemas/aiinfra.review.schema.json`).

## Alternatives

- A FleetScope scenario per workload: simulates queues and bursts better, but needs a graph per site and minutes
  per run; the review needs a cost per site in seconds. FleetScope stays the tool for the follow-up what-ifs.
- A subcommand of `aiinfra inference`: inference-ops owns the parts (residency, spill), but the review also drives
  the sizer and is the offering's top-level deliverable, as `aiinfra report` is for the plan → verify → account loop.
- Import the sizer's model directly: faster, but ties the review to the sizer's internals; the CLI costs about
  0.1 s per call (the demo's 9 calls run in under a second).

## Testing

`tests/review.test.mjs`: the demo end to end (three chips' vendors, the EU workload moved into the EU, the small
workload to the API, 3 violations, totals add up, sources present, `--fail` exits 3); cost arithmetic for API and GPU
sites with a stub sizer; the real sizer scales cost with the site's price; data class resolution; placement under a
GPU limit, a site without a region, a workload with no compliant site; refused inputs; `--example` round-trips to the
demo; HTML is self-contained, escapes every value and `--out` writes it; `run_command` reaches it. Root `npm test`,
`node scripts/schemas.mjs` and `tests/mcp-coverage.test.mjs` cover the registrations.

## Risks

- Estimates read as facts. Mitigation: the Sources section names the sizer as an uncalibrated estimate and every
  price's origin; the docs say what is validated.
- The greedy placement can miss the cheapest assignment when sites run out of GPUs. With `gpus:` absent (the
  default) it is exact per workload. A follow-up can compare against exhaustive search for small inputs.
- The demo's prices are placeholders; a reader could quote them. Every demo price carries "example, not a quote".

## Trade-offs and assumptions

- **Unclassified workloads are placed anywhere, with a warning** rather than nowhere. Assumption: a pilot starts
  before every workload has a class; refusing to place them would hide the cost picture. Reversible by a flag later.
- **A site with no region is never allowed for classed data** (safer: nothing unproven passes).
- **GPU sites are paid every hour at the peak size**; on-prem prices are amortized $/GPU-hour given by the user. No
  price: the sizer's placeholder, flagged in Sources.
- **Peak factor defaults to 3**, the sizer's default, so a review and a sizer run agree when nothing is given.
- **`gpus:` counts GPUs available to the reviewed workloads**, including those they use there today.
- **HTML is the forwardable format; PDF is the browser's print**, to stay dependency-free.
- **The review file format is a public input** (see the ADR, `2026-12-21-hybrid-review-adr.md`).

## Follow-ups

- Fill `rps`, token lengths and today's site from the fleetops store or gateway logs instead of the file.
- A spill column per workload from `aiinfra inference spill` (AIT-27 covers the Studio simulator).
- Exports to Grafana and Datadog (AIT-26); the residency and allow-list evidence pack (AIT-28) can hash this JSON.
- A Studio page that renders the same JSON.
