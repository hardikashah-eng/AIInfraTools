# `aiinfra review`: the Hybrid Inference Review report

An enterprise running inference on its own GPUs, on a neocloud and through an API asks three questions before it
moves anything: **what should run where, what does a token cost on each site, and does any of it break our residency
policy?** `aiinfra review` answers them on one page from a short review file, with the source of every number. It is
the report of the Hybrid Inference Review offering (roadmap phase 3, backlog item AIT-25).

```bash
aiinfra review --demo                                  # three sites (NVIDIA H100, AMD MI300X, Intel Gaudi 3) and an API
aiinfra review --demo --format html --out review.html  # one page to forward; print it to PDF from the browser
aiinfra review --example > review.yaml                 # the demo's review file, to edit into your own
aiinfra review review.yaml --format md                 # Markdown, for a ticket or a wiki
aiinfra review review.yaml --json                      # for scripts and agents (schemas/aiinfra.review.schema.json)
aiinfra review review.yaml --fail                      # exit 3 on a residency violation (CI)
```

It only reads. It runs the Inference Sizer and `aiinfra inference residency` with `--json`, and writes nothing but
`--out`. Agents reach it through the MCP server's `run_command`.

## The review file

YAML or JSON. Relative paths are read from the review file's folder.

```yaml
name: Acme hybrid inference review
policy: residency-policy.yaml      # data classes and where each may go: the aiinfra inference residency policy
gateway: litellm.yaml              # optional: audit the gateway's own routing too (LiteLLM or Agent Router)
sites:
  - name: fra-dc1
    kind: onprem                   # onprem | neocloud | cloud | api
    region: fra-dc1                # matched against the policy's allowed regions
    gpu: H100                      # an Inference Sizer id: H100, B200, MI300X, MI355X, Gaudi3, …
    gpus: 32                       # optional: GPUs this site can give the workloads below
    price_per_gpu_hour: 1.4        # amortized for on-prem, your contract rate for rented GPUs
    price_source: finance model 2027-Q1
  - name: api-us
    kind: api
    region: us
    models: [llama33-70b, "qwen3-*"]   # optional: the models it serves (patterns); default all
    in_per_mtok: 0.88
    out_per_mtok: 0.88
workloads:
  - name: support-agent            # also the gateway model group, so the policy's groups: can class it
    model: llama33-70b             # an Inference Sizer model id
    data: eu-personal              # optional: the policy class; else the class whose groups name the workload
    rps: 3                         # mean requests per second
    peak_factor: 2                 # peak over mean (default 3, the sizer's)
    isl: 2000                      # mean prompt tokens (default 2000)
    osl: 400                       # mean output tokens (default 400)
    ttft_ms: 1000                  # targets (defaults: the sizer's, 1000 and 30)
    tpot_ms: 30
    current: api-us                # where it runs today, for the savings
    sizer: { prefixHit: 40 }       # optional: any other Inference Sizer input
```

## Method

**Cost per site.** For a GPU site, the Inference Sizer sizes the workload on the site's chip at its average rate
(`dau` = rps × 86,400 requests a day, one each) times its peak factor, its token lengths and its TTFT/TPOT targets,
with the sizer's headroom (15%) and N+1 spare, packed into whole nodes. The site pays for those GPUs every hour of
the year at its `price_per_gpu_hour`. Without a price, the catalog's placeholder is used and the Sources section
says so: its amortized on-prem figure for an `onprem` site, its rent figure for a `neocloud` or `cloud` site (or a chip
the catalog has no on-prem figure for). Give your own. For an API site, the cost is the year's input and output
tokens at its prices. Each cell shows $ per million tokens (input and output together) and the GPUs provisioned.

**Placement.** Each workload goes to the cheapest site that its data may go to and that can serve its model at its
targets. Sites with `gpus:` hand them out as workloads are placed; the workload that would lose most by missing its
cheapest site (the gap to its second cheapest) picks first. `gpus:` counts what the site can give these workloads,
including GPUs they use there today. Savings are today's cost (`current:`) minus the proposed one.

**Residency.** A workload's data class comes from `data:` or from the policy class whose `groups` name it. A site is
allowed when its `region` matches one of the class's `allowed` patterns; a site with no region is never shown as
allowed for classed data. Findings:

| Finding | Severity |
| --- | --- |
| a workload runs today on a site its data may not go to | violation |
| no allowed site can serve a workload (or the allowed ones are out of GPUs) | violation |
| a gateway path, fallbacks included, reaches a deployment outside the allowed regions (`gateway:`) | violation |
| a gateway deployment whose region can't be told, or a model group in no class | warning |
| a workload with no data class: placed anywhere, not checked | warning |

## What is and isn't validated

- Tested on synthetic data only: the demo's three sites and three workloads, and hand-built cases in
  `tests/review.test.mjs` (cost arithmetic, placement under a GPU limit, residency by region, escaping in HTML).
- Not run on a real fleet or a design partner's data yet.
- GPU counts are Inference Sizer estimates from spec-sheet efficiencies, not measurements. Calibrate the sizer
  (`fleetops calibrate`) and pass the measured efficiencies through `sizer:` before trusting a close call.
- The demo's prices are examples, not quotes: the sizer catalog's placeholders and the API price of
  `inference-ops/examples/spill-options.yaml`.

## Limits

- Always-on GPUs sized to the peak: bursts spilled to a neocloud or an API are not modelled here; see
  `aiinfra inference spill`.
- One site per workload. Splitting a workload across sites, egress charges, API rate limits and quality differences
  between a self-hosted model and an API's are not priced.
- PDF is the browser's: open the HTML and print it. There is no PDF writer (no dependencies).
