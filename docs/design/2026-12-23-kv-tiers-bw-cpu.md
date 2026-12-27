# kv-tiers: `--bw-cpu` per GPU, like its default

## Problem

`costs()` in `inference-ops/src/kv-tiers.mjs` set host-DRAM load bandwidth to `25e9 * tp` by default but took a
given `bw.cpu` as the whole replica's. The usage shows `[--bw-cpu 25]` and says the default is "25 per GPU over PCIe",
and `inference-ops/docs/kv-tiers.md` says the same, so a user who passes the shown value at `--tp 4` gets a quarter of
the default bandwidth. On `examples/kv-tiers-trace.jsonl` (Llama 3.3 70B, 4 × H100, `--cpu-gb 64 --gpu-kv-gb 1`):

| flags | DRAM load per token | mean TTFT saved |
|---|---|---|
| none | 3.3 µs | 601 ms |
| `--bw-cpu 25` (before) | 13.1 µs | 477 ms |
| `--bw-cpu 25` (after) | 3.3 µs | 601 ms |

## Decision

Read `--bw-cpu` (and `costs({ bw: { cpu } })`) per GPU and multiply by `tp`, as the default already did. Reasons:
the usage, the command docs and the MCP tool's description in the open MCP inputs change all call the default
"25 per GPU"; host-to-device copies run over each GPU's own PCIe link, so a per-GPU figure is what a user reads off a
spec sheet or a `nvbandwidth` run; and it keeps the flag's meaning the same at every `--tp`.

`--bw-nvme` and `--bw-shared` stay per replica: their defaults (12 GB/s, 12.5 GB/s) are per replica and a given value
was already read the same way, so there was no inconsistency to fix.

## Alternatives

- Keep the flag per replica and change the usage and docs to "25 × tp". Rejected: the shown `[--bw-cpu 25]` would
  still be wrong at `--tp > 1`, and the command file and docs hunk are in an open pull request.

## Compatibility

Only runs that pass `--bw-cpu` at `--tp > 1` change: their DRAM bandwidth is now `tp` times what it was. Anyone who
passed a replica total (e.g. `--bw-cpu 100` at `--tp 4`) should divide it by `tp`. `--json` keeps its shape;
`bw.cpu` in `costs()`'s return is still the replica's total in bytes/s.

## Sources

The 25 GB/s per GPU default is the repo's existing figure (unchanged here). The per-GPU PCIe link is from memory of
NVIDIA HGX/DGX topologies (one PCIe switch port per GPU), not re-checked in this change.
