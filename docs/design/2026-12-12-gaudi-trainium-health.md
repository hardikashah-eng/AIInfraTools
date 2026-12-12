# Vendor kit, step 1: Intel Gaudi and AWS Trainium health profiles in gpu-health

Date: 2026-12-12 · Status: proposed (draft PR) · Area: gpu-health, vendor kit

## Problem

gpu-health reads NVIDIA, AMD, SambaNova and Cloud TPU telemetry in one fleet, with a coverage table that says what each
vendor can't report. Two of the accelerators that enterprises and neoclouds most often put beside NVIDIA are missing:
Intel Gaudi (Gaudi 2 and 3, sold in Dell, Supermicro and IBM Cloud servers) and AWS Trainium and Inferentia (Neuron
devices, the cheapest inference capacity on AWS). A fleet with either today gets no health checks, no quarantine and
no repair ladder for those devices, and the coverage table doesn't even list them.

## Goal it serves and the competitive gap

AIInfraTools' goal is to be the vendor-neutral intelligence platform for mixed-hardware inference fleets. The roadmap's
Month 1 "vendor kit" asks for Gaudi 3 and Trainium health profiles first.

- Each vendor's own tooling sees only its own chips: Intel's Gaudi Prometheus metric exporter
  (https://docs.habana.ai/en/latest/Orchestration/Prometheus_Metric_Exporter.html) and the Gaudi base operator, AWS's
  neuron-monitor and its EKS container
  (https://aws.amazon.com/blogs/machine-learning/scale-and-simplify-ml-workload-monitoring-on-amazon-eks-with-aws-neuron-monitor-container),
  NVIDIA's DCGM and Fleet Intelligence.
- Commercial SaaS covers both (Datadog's AWS Neuron integration, https://docs.datadoghq.com/integrations/aws_neuron/), but
  sends telemetry off site, which sovereign and regulated buyers can't do.
- Backend.AI's open all-smi collector reads Gaudi and others for scheduling, not for fault classes, quarantine and
  approved repair.

gpu-health's edge is the decision after the metric: which device to take out, what to try first, what the platform
allows, with approvals. This PR extends that edge to two more vendors, on-prem and air-gapped.

## Goals

- `gaudi` and `neuron` vendor profiles: detection from exporter text, a metric mapping to the normalized sample fields,
  fault codes with classes and severities, repair ladders and the actions each platform can't do.
- Honest coverage: the report's coverage table lists both, with their blind spots documented.
- Two small, generic ingest features the profiles need, usable by any vendor in the config file:
  `metric{label=value}` mapping keys and folding a per-core label into a device id.

## Non-goals

- Running hl-smi, neuron-ls or any vendor command: repairs on Gaudi and Neuron are notes for a person (webhooks), never
  guessed ssh commands. The executors can be replaced in the config like every other vendor's.
- Sizer entries for Gaudi 3 and Trainium (the sibling vendor-kit PR) and Intel Gaudi in fleetops' power model.
- A Neuron or Gaudi collector of our own: both vendors ship exporters.

## Design

### Profiles (`gpu-health/src/vendors.mjs`)

| | `gaudi` | `neuron` |
|---|---|---|
| kind (noun in messages) | `hpu` (Gaudi device) | `neuron` (Neuron device) |
| detect | `^habanalabs_` | `^(neuroncore_utilization_ratio\|neuron_runtime_memory_used_bytes\|neuron_hardware_info)\b` |
| utilization | `habanalabs_utilization` % → `sm`, and `tensor` via `tensorFrom` | `neuroncore_utilization_ratio` per core, averaged per device |
| memory | used/total bytes → GiB | runtime memory used → GiB |
| ECC | pending HBM rows (single / double bit) → `eccSbeTotal` / `eccDbeTotal`; `pending_rows_state` → `remapPending` | `hardware_ecc_events_total{event_type}`: mem + SRAM corrected → `eccSbeTotal`, uncorrected → `eccDbeTotal` |
| platform fault counter | – | `execution_errors_total{error_type="hardware"}` → `faultCountTotal` (per instance) |
| thermals, power, clocks, PCIe | on-chip temperature, power (mW → W), SoC clocks, link width | none exported |
| repairs | device reset by a person with hl-smi; no `repartition` | instance stop/start, then replace and a support case; no device-level actions |

Fault codes for events that arrive as results (driver log, hl-smi, EC2 events) follow the TPU and SambaNova pattern;
`ec2_scheduled_event` is `ignore`, like `tpu_maintenance`, because planned maintenance is not a device fault.

### Ingest (`gpu-health/src/ingest.mjs`)

- **Label-value keys.** A mapping key `metric{label=value}` matches only series with that label value. Several keys
  that map to one field add up (HBM and SRAM ECC events), whereas a plain key keeps last-write semantics as before.
- **Fold.** `mapping.fold = { label, per }`: when the device id comes from `label` and `per` is set, the id becomes
  `floor(core / per)`. Off by default (`per: null`) because the cores per device depend on the instance type
  (Trainium2: 8, Trainium1: 2); a non-numeric id is kept as it is.

```mermaid
flowchart LR
  G[Gaudi exporter :41611<br/>habanalabs_*] --> D{detectVendor}
  N[neuron-monitor-prometheus<br/>neuroncore_* / hardware_ecc_*] --> D
  D -->|gaudi / neuron profile| M[mapping: plain keys,<br/>label-value keys, fold]
  M --> S[normalized samples<br/>vendor, kind, fields]
  S --> H[assessHealth: ECC, fault counter,<br/>missing telemetry]
  S --> C[coverage table:<br/>checks and blind spots]
  H --> L[ladderFor / executorFor:<br/>vendor ladder minus unsupported, platform first]
```

Nothing after ingest changes: health, risk, savings and the approval queue already work on normalized samples and
vendor-neutral fault classes.

## Alternatives considered

- **Separate collectors writing JSONL (the TPU route).** Unneeded: both vendors ship Prometheus exporters, and `--prom`
  / `watch --scrape` keeps one path for every exporter.
- **Mapping ECC event types by a per-metric "label to field" table.** The `metric{label=value}` key does the same in the
  existing `fields` map, needs no new config shape and is overridable the same way.
- **Treating each NeuronCore as a device.** That is the behaviour without `fold.per`; it over-counts devices and
  under-reports per-chip faults, so the fold is offered and documented.

## Testing

`gpu-health/tests/vendor-kit.test.mjs` (8 tests): detection without stealing other vendors' text; Gaudi normalization
(units, pending rows, pods, absent stays absent); Neuron core folding, ECC summing across label values, hardware-only
fault counter; label-key edge cases (unknown event types, non-numeric ids, no device label); an uncorrectable HBM row
quarantining one Gaudi device with a reset first; a Neuron fault-counter rise making an instance's devices suspect;
ladders and unsupported actions per platform; and a contract check over every vendor profile (known sample fields,
scales, aggregations, known action kinds, anchored detection) with the coverage table's blind spots. The existing
92-test suite and its coverage floors pass unchanged.

## Risks and follow-ups

- **Label names.** Intel's and AWS's docs list metric names but not every label; the profiles use the labels the
  exporters are known to carry, each with fallbacks, and any can be overridden under `ingest.mappings`. First real run
  on a Gaudi 3 node and a trn2 instance should confirm them and add a fixture from each to `RESULTS.md`.
- **Gaudi units.** `habanalabs_utilization` is read as a percentage; if a version reports a ratio, the scale is one
  config line.
- Follow-ups: Gaudi NIC error counters once the exporter publishes them (today only port status); Intel Gaudi and
  Trainium in the sizer and in gpu-ledger's power and cost figures; a mixed demo fleet with all six vendors.
