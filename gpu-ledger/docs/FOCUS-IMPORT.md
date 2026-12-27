# GPU-hours from any provider's FOCUS export: `gpu-ledger import focus`

gpu-ledger reads AWS's Cost and Usage Report and Google Cloud's billing export with adapters of their own. Everywhere
else GPUs are rented (Azure, OCI, a neocloud, a FinOps platform's normalized table) can export
[FOCUS](https://focus.finops.org/what-is-focus/), the FinOps Foundation's open cost-and-usage format. `import focus`
reads that one format, so their GPU servers land in the same ledger as on-prem, Kubernetes and Slurm usage, priced at
what the bill says, and `gpu-ledger report`, `insights`, `showback` and `focus` work on them unchanged.

```bash
gpu-ledger import focus --bill azure-focus.csv,neocloud-focus.csv --out usage.jsonl
gpu-ledger import focus --bill neocloud-focus.jsonl --gpu-type gpu-h100-sxm-8x=H100,gpu-b200-8x=B200 --out usage.jsonl
gpu-ledger import focus --bill finops-export.json --cost billed --cluster dc-west --out usage.jsonl --json
gpu-ledger report --usage usage.jsonl --by org,team
```

Try it on [`examples/focus/gpu-compute-azure.csv`](../examples/focus/gpu-compute-azure.csv) and
[`gpu-compute-neocloud.csv`](../examples/focus/gpu-compute-neocloud.csv). They are illustrative files written by hand
from the FOCUS column definitions, with made-up prices and IDs, not real bills.

## FOCUS 1.5 and bare metal

[FOCUS 1.5](https://www.finops.org/insights/introducing-focus-1-5/) (ratified 2026-12-03) moves bare-metal servers
out of the `Virtual Machines` service subcategory into a `Bare Metal` subcategory of their own, under `Compute`.
Through FOCUS 1.4 the `Virtual Machines` description covered bare-metal servers too
([1.4 Service Subcategory](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/service-subcategory/)),
so a GPU-spend query filtered on `ServiceSubcategory = 'Virtual Machines'` was right. On a 1.5 export the same query
drops every bare-metal GPU server, which is how most neoclouds sell 8-GPU nodes. `import focus` keeps every `Compute`
subcategory and prints GPU-hours per subcategory, so the gap is visible:

```
focus: 5 GPU usage record(s) from 11 row(s) in 2 file(s); skipped {"notUsage":3,"notCompute":1,"notGpu":2,"noPeriod":0,"noHours":0}
  by ServiceSubcategory: Bare Metal 384 GPU-h, Virtual Machines 278 GPU-h
  Bare Metal GPU-hours (FOCUS 1.5) are not in "Virtual Machines": a query filtered on it misses them
```

## Method

**Rows.** `ChargeCategory` `Usage` and `ServiceCategory` `Compute` (case-insensitive), any `ServiceSubcategory`
(`Virtual Machines`, `Bare Metal`, `Containers`, `Other (Compute)`, none). Purchases, taxes, credits and adjustments
are other charge categories and are skipped, as are storage, network and every other category. Each skip is counted.

**Which GPU.** [`SkuPriceDetails`](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/sku-price-details/)
is a JSON object (a JSON string in CSV) whose FOCUS-defined properties include `InstanceType` and `GpuCount`. The
instance type is looked up in the shared accelerator registry (`inference-sizer/src/accelerators.js`, the one the AWS
and GCP readers use), which gives the GPU and how many each instance has. When `InstanceType` is missing or not in the
registry, any other string value the registry knows as an instance type is used, looked for in this order:
`SkuPriceDetails` (every value, nested ones too), Azure's `x_SkuDetails` (a JSON object that Azure documents as the
precursor of `SkuPriceDetails`; no key name inside it is assumed), `ResourceType`, `SkuMeter` and `x_SkuMeterName`
([Azure's FOCUS schema](https://docs.azure.cn/en-us/cost-management-billing/dataset-schema/cost-usage-details-focus)).

When the registry knows none of them but `GpuCount` is above zero (a neocloud's own instance names), the row still
counts, with `GpuCount` GPUs per instance and the type from `--gpu-type`: one type for every such row (`--gpu-type
H100`), or one per instance type (`--gpu-type gpu-h100-sxm-8x=H100,gpu-b200-8x=B200`, matched case-insensitively).
Without it the record has no `gpuType` and is counted as unknown; the ledger reports it, but can't compare it with
other GPUs or price it from the rate card. A row the registry types always keeps the registry's type and count.

**Hours.** When `ConsumedUnit` is an hour unit (`Hours`, `Hour`, `Hrs`, `Hr`, optionally `1 Hour`; any case),
`ConsumedQuantity` is instance-hours, times the GPUs per instance. When the unit says GPU (`GPU-Hours`, `GPU Hours`,
as `gpu-ledger focus` writes it), `ConsumedQuantity` is GPU-hours as it is. Any other unit, or none, is read as one
instance over the whole charge period, and counted (`assumedOneInstance`) so the assumption shows; seconds,
minutes or instance counts are not converted. A row with no hours (zero, negative: a correction) or no valid charge
period (`ChargePeriodStart` before `ChargePeriodEnd`) is skipped and counted. A record's `gpus` is its GPU-hours spread
evenly over the charge period.

**Cost.** `EffectiveCost` by default: it amortizes commitments, so a reserved hour whose `BilledCost` is 0 still costs
its share. `--cost billed` uses `BilledCost`. The record's rate is that cost per GPU-hour and wins over the rate card,
as for the other bill imports. A usage row with a negative cost keeps it as `billed` but sets no rate; a row with no
cost is priced by the rate card. Each is counted.

**How it was bought.** A `CommitmentDiscountId`, or `PricingCategory` `Committed` → `committed`; `PricingCategory`
`Dynamic` → `spot`; otherwise `on-demand`.

**Who.** `Tags` (a JSON object) become the record's `labels`, and the attribution config maps them to org, team,
user and project as for the AWS and GCP imports; a `cluster` tag sets the cluster, else `--cluster`. The provider is the
registry's cloud name (`aws`, `gcp`, `azure`) when the registry knows the instance type, else `ServiceProviderName`
(or the pre-1.3 `ProviderName`, or `HostProviderName`) lowercased. Region from `RegionId` (else `RegionName`), node
from `ResourceId`, account from `SubAccountId`; every record keeps its `serviceSubcategory` and its source file.

**Ids.** `ResourceId@start`; a second row for the same resource and hour (a commitment covering part of it) gets
`#2`, and the same export read twice gets `~2`, so nothing is merged silently.

**Inputs.** CSV (a UTF-8 byte-order mark is ignored), a JSON array (or an object with `rows`, `items` or `data`) or
JSON lines, and `.gz` files; several with `--bill a.csv,b.json` or one as an argument. Read-only: nothing calls an
API. `--json` prints the record count, GPU-hours and the summary (skips, GPU-hours per subcategory, unknown types,
where types came from, currencies).

## Caveats

- Typing a GPU depends on the registry knowing the instance type. AWS, GCP and Azure's ND GPU sizes are there; OCI
  shapes and neocloud names are not, so those need `GpuCount` in `SkuPriceDetails` and `--gpu-type`.
- The Azure `x_SkuDetails` lookup is a heuristic: any string value that is a known instance type counts, whatever key
  holds it.
- Hours are inferred from the unit; a provider that meters GPU servers in another unit is read as one instance over
  the charge period. Check `assumedOneInstance` in the summary.
- More than one billing currency in the files leaves each record's rate in its own currency; the ledger does not
  convert.
