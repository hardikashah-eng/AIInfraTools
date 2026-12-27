# NVSentinel coverage: a paused node's GPUs counted as 0

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops nvsentinel-coverage` reports, per GPU node, whether NVSentinel's GPU health monitor watches it, and the
number and share of the fleet's GPUs that are blind. Its main case is a node left at
`nvidia.com/gpu.deploy.client=paused-for-driver-upgrade` (`fleetops/docs/NVSENTINEL-COVERAGE.md`).

`gpuNode` took a node's GPU count from `status.capacity["nvidia.com/gpu"]` and fell back to GPU Feature Discovery's
`nvidia.com/gpu.count` label only when the capacity was missing (`??`). A capacity of `"0"` is not missing, so the
label was never read. Two common nodes carry `nvidia.com/gpu: "0"` (from memory, not checked against a live cluster):

- a node whose device plugin is paused. The GPU Operator's driver upgrade pauses its operands' `gpu.deploy.*` labels
  together, the device plugin's among them, and the kubelet keeps an extended resource whose plugin went away in
  `status.capacity` at 0 (kubelet `nodestatus` setters). That is the paused node this command exists to find;
- a node whose GPUs are all MIG-partitioned under the mixed strategy, which advertises `nvidia.com/mig-*` resources.

Reproduction on main, an 8-GPU node paused for a driver upgrade (capacity `"0"`, `nvidia.com/gpu.count=8`) and an
8-GPU node serving: exit 0 with `2 GPU node(s), 8 GPU(s) …: blind 1 (0 GPU(s), 0%)`, the node row `blind 0 GPU`, and
the critical finding "Its 0 GPU(s) have no NVSentinel fault detection". `--json` had `blindGpus: 0, blindShare: 0`.

## Fix

`gpuCount(capacity, labels)` in `fleetops/src/nvsentinel-coverage.mjs`: the capacity when it is a positive count, else
the label when it is a positive count, else whatever was there (0, or null). The same node now reads
`blind 1 (8 GPU(s), 50%)` and "Its 8 GPU(s)".

## Trade-offs and assumptions

- A positive capacity still wins over the label, as before, so no existing report changes unless its capacity is 0
  or missing. Under GPU time-slicing the capacity counts replicas, not GPUs, and would still overstate the count;
  preferring the label everywhere would fix that too but changes every node's source, so it is left as a separate
  question.
- The label is GFD's count of physical GPUs (NVML). Under MIG's single strategy GFD rewrites it to the number of MIG
  devices, which then agrees with the capacity; nothing here changes that case.
- A node with neither a positive capacity nor a positive label still counts 0 GPUs and is still listed when it has
  `nvidia.com/gpu.present=true`.
- No `--json` shape change: `gpus`, `blindGpus` and `blindShare` keep their fields and change value only for these
  nodes.

Regression tests: `fleetops/tests/nvsentinel-gpu-count.test.mjs` (three of its four tests fail on main).
