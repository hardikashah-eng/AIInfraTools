# `gpu-health accept`: node acceptance for neoclouds

Date: 2026-12-21. Status: draft. Backlog: **AIT-17** (P0, about 3 days, "Feb: 0.8 enterprise-ready"); roadmap week 10,
"Node acceptance: one `aiinfra accept` run (burn-in, DCGM/ROCm diag, NCCL/RCCL, fabric) → signed certificate"
([ROADMAP-2027H1.md](../product/ROADMAP-2027H1.md), Neocloud offering, "node acceptance certificate").

## Problem

A neocloud accepts every node twice: when the OEM delivers it, and when it comes back from repair. Today that is a
runbook: run the vendor's diagnostic, a burn-in, an all-reduce sweep, look at the HCA ports, then read a dozen output
formats by eye and decide. The decision is not recorded in a form anyone can check later, pass numbers are tribal
knowledge, and AMD and NVIDIA nodes are accepted with different runbooks. The repo has `fleetops admit`, which runs a
short set of checks itself and compares a node with its admitted peers in the fleetops store, but it needs the store
and peers, judges NCCL only against peers, and keeps no record of the raw outputs a verdict came from.

## Goal

One command that says what to run on a node, and one that turns the outputs into a per-check, per-node verdict with
every threshold sourced, for NVIDIA and AMD alike, in a JSON shape stable enough to sign (AIT-18) and to drive a burn-in
job (AIT-36).

**Verification** (this PR): fixture runs for NVIDIA and AMD nodes produce pass and fail results. **Validation** (not
possible here): a neocloud ops lead reads the checklist in [ACCEPTANCE.md](../../gpu-health/docs/ACCEPTANCE.md) against
their own and says it matches.

## Goals and non-goals

Goals:

- `gpu-health accept plan --sku S`: the exact commands per vendor, as text, a bash script or JSON. A dry run.
- `gpu-health accept check DIR`: pass, warn, fail, missing or unchecked per check; a node verdict; one node or a
  directory of nodes; text and `--json`; `--fail` for CI.
- Thresholds from the vendor's published acceptance numbers, the accelerator catalog, or the config, each with its
  source. No invented defaults: no public number means `unchecked`.
- A stable result schema (`schemaVersion: 1`) with the SHA-256 of each input.

Non-goals (this PR):

- Running anything on a node, over SSH, Kubernetes or Slurm. That is AIT-36 (a ClusterProof burn-in job).
- The signed certificate, JSON or PDF. That is AIT-18.
- Multi-node all-reduce across the scale-out fabric, TransferBench, rocBLAS and BabelStream parsing, NVSwitch SXIDs,
  version golden sets (fleetops admit has them), Gaudi, Neuron, TPU and SambaNova nodes.

## Design

```mermaid
flowchart LR
  subgraph tool["gpu-health accept (read-only)"]
    P["plan --sku S<br/>VENDOR_ACCEPTANCE + catalog"] --> S["steps: cmd → file<br/>text · bash · JSON"]
    C["check DIR"] --> R["parsers<br/>DCGM JSON · RVS log · all_reduce_perf<br/>ibstat · counters · lspci · dmesg · lsmem"]
    R --> K["checks<br/>gpu-count · diag · burn-in · collective<br/>ib-ports · ib-errors · kernel-log · pcie<br/>nvlink-fabric · boot-args · host-memory"]
    T["thresholds<br/>vendor guide · catalog · config"] --> K
    K --> V["node verdict<br/>pass · warn · fail · incomplete"]
  end
  S -. "operator runs on the drained node" .-> N[("node")]
  N -. "one file per step" .-> C
  V --> J["result JSON, schemaVersion 1<br/>+ sha256 per input"]
  J -. "AIT-18" .-> CERT["signed certificate"]
  S -. "AIT-36" .-> JOB["burn-in job"]
  FAB["fabric.mjs (NVL72)"] --> K
  CAT["inference-sizer/src/accelerators.js"] --> T
```

- **Where it lives.** gpu-health already owns device health, the vendor profiles (XID severities) and the NVLink fabric
  reader, and `fabric.mjs` is reused as-is for the `nvlink-fabric` check. One new module, `gpu-health/src/accept.mjs`;
  the CLI adds `accept plan` and `accept check`. Chips come from the catalog (`inference-sizer/src/accelerators.js`), read
  the way fleetops reads it; no chip or vendor is added anywhere.
- **Plan.** Per vendor, an ordered list of steps `{ check, file, cmd, why, source, minutes? }`. Counters are collected
  before and after the runs, so `ib-errors` counts what the runs added without resetting anything on the node. The
  plan's script writes each step's output into one fixed file name, which is how `check` finds it.
- **Check.** Each output has a small parser (exported, tested on its own). Each check returns
  `{ status, reasons, measured, threshold }`; the node's verdict is `fail` if any check fails, `incomplete` if a
  required check is missing or unchecked, `warn`, or `pass`. The vendor and SKU come from the flags, else from the files
  (nvidia-smi's product name, all_reduce_perf's device lines, or the file names).
- **Thresholds.** `VENDOR_ACCEPTANCE` holds only numbers a vendor publishes as pass criteria, with the URL: today AMD's
  MI300X Customer Acceptance Guide (304 GB/s all-reduce, 8 GPUs, 32 GT/s x16, boot arguments, 1.5 TiB). The catalog
  gives the per-node GPU count for 8-GPU baseboards and the scale-up ceiling shown beside the measured busbw. Everything
  else is a config key with no default.
- **Safe by default.** Nothing is executed, so there is no `--live`; the plan says it is a dry run in its text, its
  script and its JSON (`dryRun: true`). Over MCP both are `run_command` (read-only).

## Alternatives considered

- **Extend `fleetops admit`.** It already gates nodes, but it runs its own trimmed checks, needs the fleetops store and
  peers, and its NCCL check has no absolute floor. Acceptance must work on the first node of a new cluster and keep the
  raw evidence. The two can meet later: `fleetops data import` could read an accept result as an `admission` record.
- **Run the commands from the tool (SSH or a Kubernetes Job).** Faster for an operator, but it changes infrastructure
  (loads GPUs, needs credentials) and belongs behind `--live` and the approval queue. AIT-36 builds it on this plan.
- **Ship default busbw floors for NVIDIA (for example 80% of the NVLink figure).** Easy, but no NVIDIA document gives
  one; a made-up default would read as a vendor number. The fixture config sets 360 GB/s for H100 and says it is an
  example.
- **Parse RVS's `-j` JSON instead of its log.** The JSON layout is not documented in the RVS user guide; the log line
  templates are, so the log is the safer contract today.

## Testing

`gpu-health/tests/accept.test.mjs` (18 tests): the plan for H100, MI300X and MI355X; the four synthetic fixture nodes
(H100 and MI300X, each pass and fail) with the example thresholds; no-threshold behaviour (`unchecked` → `incomplete`);
config overrides; missing outputs; unknown vendors; each check's pass and fail paths (DCGM Fail/Warn/Skip, bad JSON, the
DCGM 3 shape; RVS met FALSE, peqt false, peers:false, error and SDC-candidate lines; nccl-tests wrong results,
out-of-bounds, failures, `-c 0`, short runs, the older 12-column layout; port state, rate, mixed rates, device filters,
maxErrors, cumulative counters; PCIe downgrade and FatalErr+; XIDs; amdgpu errors; boot arguments; lsmem); determinism;
the CLI (text, script, JSON, `--fail` exit 3, usage errors exit 2). The JSON outputs have schemas
(`schemas/gpu-health.accept.plan.schema.json`, `…accept.check…`), and `mcp/catalog.mjs` classes the command.

## Risks

- **Format drift.** DCGM's JSON wrapper, RVS's MEM and IET result lines and the nccl-tests table were not confirmed
  against a vendor document; real outputs may differ. The parsers are tolerant (tree walk, both nccl-tests layouts,
  `met:`/`pass:`), and an unreadable file is `missing` or `fail`, never a pass. First real outputs go into the fixtures.
- **AMD's 304 GB/s column.** The guide does not say busbw or algbw; we read busbw (as algbw it would exceed the link).
  If AMD means something else, MI300X nodes would be judged against the wrong column.
- **Strict ports.** Without `accept.ib.devices` every port `ibstat` lists must be up, so a down management NIC fails the
  node. That is deliberate (fail closed) but will surprise; the message says how to scope it.
- **Not an operator's checklist yet.** Validation with a neocloud ops lead is open.

## Follow-ups

- AIT-18: sign the result JSON (and render a PDF); `inputs[].sha256` is already there.
- AIT-36: a burn-in Job / Slurm script that runs the plan's script on drained nodes, behind `--live` and approvals.
- TransferBench, rocBLAS and BabelStream parsing with AMD's published numbers; RVS PEBB; multi-node all-reduce.
- NVIDIA: NVSwitch SXIDs, `nvidia-smi topo -m` GPU-NIC affinity, a golden-version check shared with fleetops admit.
- Feed accept results into `fleetops admit` as admission evidence; add `accept` to the gpu-health skill's SKILL.md.
- Real outputs from a partner's H100 and MI300X nodes into the fixtures, with their source and license.
