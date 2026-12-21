# gpu-health: PCIe downtraining on exporters with no max link width (Intel Gaudi)

Date: 2026-12-21 · Area: gpu-health (vendor kit) · Status: draft PR

## Problem

gpu-health flags a device whose PCIe link trains down under load: `pcieWidth < pcieWidthMax` (or the same for the
generation) in most busy samples. That needs the max width. NVIDIA's dcgm-exporter has it
(`DCGM_FI_DEV_PCIE_MAX_LINK_WIDTH`). Intel's Gaudi Prometheus metric exporter does not: its
[metric list (1.24.3)](https://docs.habana.ai/en/latest/Orchestration/Prometheus_Metric_Exporter.html) has
`habanalabs_pci_link_width` and `habanalabs_pci_link_speed`, and nothing for the max.

So on Gaudi:

1. **The check never fired.** A Gaudi 3 at x8 among x16 node-mates looked healthy.
2. **The coverage table said it ran.** `coverage()` counts a check as running when any one of its fields is present,
   and `pcieWidth` was. The report listed `pcie` under "Checks running" for Gaudi, which is the one thing a
   fail-closed tool must not do: a blind check has to say it is blind.
3. **The evidence string was broken**: `x16/xundefined genundefined/undefined`.

The same holds for any exporter, or custom mapping, that sends a width without a max.

## Goal

The PCIe check runs on Gaudi, and the coverage table says when it can't.

## Goals and non-goals

Goals:

- Compare a device without a max width with what its same-SKU peers train to.
- Coverage: `pcie` runs only when a width has a max, or peers to compare with, or a generation has a max.
- No change for exporters that give the max (NVIDIA, AMD's generation pair).

Non-goals:

- Mapping `habanalabs_pci_link_speed` to a generation. Its unit isn't documented on the metric page; a wrong guess
  would raise false alarms.
- A per-SKU spec table of expected widths. It would need a number per form factor (OAM, PCIe card) per chip; peers
  need none.
- PCIe replay counts (`habanalabs_pcie_replay_count`) as a link-error signal. A follow-up.

## Design

```mermaid
flowchart LR
  S[samples] --> P["peerPcieWidths: per vendor+SKU, each device's widest width under load (sm > 0.2)"]
  P --> R{"two or more devices?"}
  R -- yes --> W["SKU width = 2nd widest device"]
  R -- no --> B["no width: pcie blind"]
  W --> H["windowMetrics: max = exporter max ?? SKU width"]
  H --> SIG["pcie signal: x8 where same-SKU peers train to x16"]
  W --> C["coverage: pcie runs"]
```

- `peerPcieWidths(samples, min = 2)` in `src/vendors.mjs`: only samples with a width, no max, and utilization over
  20% (the PCIe check's own definition of busy). Each device keeps its widest width; the SKU's width is the
  `min`-th widest across devices, so one device can't set the bar alone.
- `health.mjs` computes it once per evidence pass over all samples and passes it to every window. A sample's max is
  the exporter's when present, else the SKU's peer width. Persistence (N of K windows) and the "more than half the
  busy samples" rule are unchanged, so a peer-based signal is as slow to fire as an exporter-based one.
- `coverage()` gains a per-check rule for `pcie` (a pair, or a width with a peer width); other checks keep "any one
  field".

## Alternatives

| Option | Why not |
|---|---|
| Spec-sheet max width per SKU in the registry | Needs a sourced number per chip and form factor; `inference-sizer/src/accelerators.js` is edited by open PRs |
| Fleet mode instead of the 2nd widest | A rack that trained down together would set the bar low; the 2nd widest needs only two good links |
| Mark Gaudi `pcie` blind and stop | Honest, but leaves a trained-down Gaudi link unseen when peers are right there |
| Map `habanalabs_pci_link_speed` to `pcieGen` | Unit undocumented on the metric page |

## Testing

- `tests/vendor-kit.test.mjs`: exporter-shaped Gaudi text, four devices over four hours, one at x8 under load: that
  device is suspect with `x8 where same-SKU peers train to x16`, the others serving, coverage lists `pcie` as running.
  Two devices (one at x8): no flag. A lone device: `pcie` blind. Links seen only at idle: no width. Samples with an
  exporter max are left alone.
- `tests/vendors.test.mjs`: an NVIDIA sample with a width and no max is now blind for `pcie` (it was counted as
  covered); with the max it is covered as before.
- Not validated on a real Gaudi node or a real downtrained link: the fixtures follow the metric names on Intel's page;
  the label names are the ones gpu-health already reads (the page shows none).

## Risks

- A SKU label that groups different form factors (an OAM and a PCIe card under one name) would compare unlike links.
  Gaudi's `defaultSku` is `Gaudi` when no label carries a model, so Gaudi 2 and Gaudi 3 share it; treating them as one
  group is an assumption. Use a model label, or set `defaultSku` under `ingest.mappings.gaudi` in the config, to split them.
- A fleet where every device of a SKU trained down looks normal. Diags (`run-diag`) and bandwidth probes still catch
  it.
- The evidence string for the generation-only case no longer prints `undefined`; a script that parsed the old broken
  string would see a different value. The field and schema are unchanged.

## Trade-offs and assumptions

- **Default `min = 2` devices** at the width before it counts. Safer: a single wide reading can't make a whole SKU
  suspect. Cost: a two-device fleet with one bad link isn't flagged. Reversible: one argument.
- **Busy means `sm > 0.2`**, the PCIe check's existing rule, so links that save power at idle don't set or lower the
  width.
- **Peer widths come from the whole sample set** passed to the evidence pass (history included), not each window, so a
  short window still has a reference.
- Peer-based findings stay soft (`suspect`), as all windowed signals are; nothing is quarantined from a comparison.

## Follow-ups

- `habanalabs_pcie_replay_count` as a PCIe error rate, once its reset behaviour is checked.
- The same peer rule for the generation, if `habanalabs_pci_link_speed`'s unit is documented.
- Validate on a Gaudi node with a link forced to x8.
