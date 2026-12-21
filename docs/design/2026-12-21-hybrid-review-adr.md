# ADR: the review file is a public input, keyed like the tools it feeds

Date: 2026-12-21. Status: proposed (draft PR). Context: `aiinfra review` (AIT-25),
[design](2026-12-21-hybrid-review.md).

## Context

Design partners will write review files by hand and keep them in their own repositories. Once they do, renaming a
key breaks their files, so the shape is hard to change later. The JSON output is pinned by
`schemas/aiinfra.review.schema.json` the same way as every other `--json` command.

## Decision

- Sites and workloads are lists of maps with snake_case keys that match the inputs they feed:
  `price_per_gpu_hour`, `in_per_mtok`, `out_per_mtok`, `rps`, `isl`, `osl` as in `aiinfra inference spill`'s
  options; `gpu` and `model` are Inference Sizer ids; `policy` is `aiinfra inference residency`'s policy file
  unchanged, and `gateway` is the config that command reads.
- Anything the sizer takes goes through one `sizer:` map, so new sizer inputs need no new review keys.
- Unknown keys are ignored (not refused), so a file written for a later version still runs.

## Consequences

- One policy file serves the CI gate (`inference residency --fail`) and the review: they can't disagree.
- Renaming a key needs a deprecation (read both names for a minor version, note it in the CHANGELOG).
- Ignoring unknown keys means a typo (`price_per_gpu_hr`) falls back to the placeholder price silently, except that
  the Sources section then names the placeholder. A strict mode can be added later without breaking files.

## Alternatives

- camelCase like the sizer's inputs: the review file sits next to inference-ops' YAML files, which use snake_case.
- Reuse a FleetScope graph as the input: richer, but a partner would have to draw a graph to get a cost table.
