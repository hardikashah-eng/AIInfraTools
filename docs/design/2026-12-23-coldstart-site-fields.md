# inference coldstart: a site field it cannot read is a usage error

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`aiinfra inference coldstart --sites sites.yaml` (`inference-ops/src/commands/coldstart.mjs`) camelCases each site's
keys and hands the list to `plan()` in `inference-ops/src/coldstart.mjs`, which does `Object.assign({}, SITE_DEFAULTS,
site)` and adds and divides the fields. Nothing checked them. The YAML reader (`parseYaml` in
`inference-ops/src/cli.mjs`) turns only bare numbers and `true`/`false` into numbers and booleans; a quoted value, or
a YAML 1.1 word like `no`, stays a string, and a key with no value is `null`. Reproduced on main, all exit 0:

| site field | what the plan did |
| --- | --- |
| `node_ready_s: "240"` | `0 + "240"` in the stage sum is string concatenation: the cold row reads "ready in –", never meets the target |
| `image_cached: no` / `"false"` / `off` | a non-empty string is truthy: the image pull is dropped from the cold and peer rows |
| `kind: on-prem` | `s.kind === 'onprem'` is false: planned as a cloud site (node 3 min + image) while the header says "(on-prem)" |
| `node_ready_s:` (blank) | `null` overrides the default 180 and counts 0 |
| `gpus: 0`, `registry_gbps: 0` | division by 0: a stage of Infinity, shown as "–" |
| `gpus: four`, `gpu_hour: $2.49` | NaN through every row |

## Fix

`readSite(site, fail)` in `coldstart.mjs` checks every documented field (inference-ops/docs/coldstart.md, "Site
fields and defaults") and returns a typed copy; the command calls it for each site and turns a failure into a
`UsageError`, so the CLI exits 2 with `error: --sites: site NAME: FIELD …` and the usage, and prints no plan.

- A key that is absent, `null` or blank is removed, so the default applies, as `cell()` (`inference-ops/src/cells.mjs`)
  does for CSV cells.
- Numbers: a JSON/YAML number, or a string that is a plain decimal number, read as that number. Bandwidths that are
  divided by (`registry_gbps`, `object_store_gbps`, `nvme_gbps`, `pcie_gbps`) must be above 0; `peer_gbps` may be 0,
  which the docs define as "no peer path"; times, sizes and prices must be 0 or more; `gpus` (GPUs per replica)
  must be a whole number of 1 or more.
- Booleans (`image_cached`, `streaming`): `true`/`false`, or `true yes on false no off` in any case, the YAML 1.1
  boolean words (yaml.org/type/bool.html, from memory).
- `kind`: exactly `onprem` or `cloud`, the two values the docs and `stages()` know.
- Other keys (notes, region) are kept and ignored, as before.

`plan()`, `stages()` and `standingCost()` are unchanged; their unit tests pass typed objects directly.

## Trade-offs

- `kind: on-prem` is refused rather than read as `onprem`. Accepting aliases would be friendlier; refusing keeps one
  spelling and the error names the two accepted values.
- Unknown keys are still not flagged, so a misspelt `gpu_hours` still takes the default 0 (and makes standby look
  free). Refusing unknown keys could break site files that carry extra metadata; left for a follow-up.
- `--json` output for valid input is unchanged; there is no schema change.
