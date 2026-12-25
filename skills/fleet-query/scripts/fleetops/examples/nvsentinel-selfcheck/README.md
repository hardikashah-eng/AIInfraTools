# NVSentinel self-check example

Synthetic `/metrics` scrapes of seven NVSentinel components, one file per pod, taken an hour apart (`before/` at
2026-12-24T11:00:00Z, `after/` at 12:00:00Z). Metric names, types and labels follow NVSentinel's
[metrics reference](https://docs.nvidia.com/nvsentinel/observability/metrics-reference); the values are invented to
show one problem per stage:

- the GPU health monitor on `gpu-b07` cannot reach its platform connector, and DCGM hung twice there;
- the platform connector dropped two writes for unhealthy events at its deadline;
- fault-quarantine's change stream used up its reopen budget, and node-drainer is 25 minutes behind;
- a fault recommended an action fault-remediation does not support, and a drain is waiting for its timeout;
- a NIC port flapped inside the hold-down, so the flap never became a health event.

```bash
node tools/fleetops.mjs nvsentinel-selfcheck examples/nvsentinel-selfcheck/after/*.prom \
  --before "$(ls examples/nvsentinel-selfcheck/before/*.prom | paste -sd, -)" --at 2026-12-24T12:00:00Z
```
