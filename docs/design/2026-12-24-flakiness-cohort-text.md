# gpu-health flakiness: the "no cluster" line names the threshold it flagged at

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-health flakiness` flags a group (SKU, site, node, slot, vendor, firmware) when its exit rate is at least
`flakiness.cohortRatio` × the fleet's and at least `flakiness.cohortMinDevices` of its GPUs left service
(`gpu-health/src/flakiness.mjs`; defaults 2 and 3 in `gpu-health/src/config.mjs`; both can be set with `--config`, see
`gpu-health/docs/CONFIG.md`). When nothing is flagged, the Markdown report said:

> No group fails at twice the fleet rate or more: failures look like individual parts, not a shared cause.

The sentence was a fixed string. It was wrong in two ways, reproduced on main (c866c75) from the demo state
(`gpu-health demo`) and from small fixtures:

- **Ratio.** With `--config` setting `cohortRatio: 2.2`, the demo's node n2 (2.07× the fleet rate) and slot 5 (2.4×)
  are not flagged, and the report says no group fails at twice the fleet rate. Both do. With `cohortRatio: 5` the line
  still says "twice".
- **GPU floor.** Even at the default ratio, a group that fails at well over 2× on fewer than 3 GPUs is not flagged (by
  design: one bad GPU is not a cohort), and the line still says no group fails at twice the fleet rate. In the test
  fixture, one GPU with four exits puts its node at 4×.

The HTML page's lede already names both settings (`⚑ marks groups at ${cohortRatio}× or more with failures on at
least ${cohortMinDevices} GPUs`); only the Markdown line was fixed text.

## Fix

The line is built from `f.settings`:

> No group fails at 2× the fleet rate or more with failures on at least 3 GPUs: failures look like individual parts,
> not a shared cause.

Flagging, `hotCohorts`, the HTML and the `--json` digest are unchanged, so no schema moves.

## Tests

`gpu-health/tests/flakiness-cohort-text.test.mjs` (new): with `cohortRatio: 3` nothing is flagged and the line says
`3×` and never "twice"; at the defaults a lone bad GPU leaves the line naming `2×` and `at least 3 GPUs`; a flagged
group is still listed in place of the line; and the CLI with `--config` prints the configured values end to end.
Three of the four fail on main; the third guards the flagged path.

## Not changed

- `gpu-health flakiness --days 0.5` still crashes on main (`Cannot read properties of undefined (reading 'out')`), and
  `--days -3` draws a window that ends before it starts. Open PR #358 validates `--days` for `flakiness` with the
  server's `windowDays`, so this PR leaves it alone.
- The Markdown has no per-group table for unflagged groups (the HTML shows every group's rate); adding one is a
  feature, not this fix.

## Trade-offs

- A ratio from config is printed as given (`2.2×`, `1.5×`), not rounded, so the line matches the config file exactly.
- The text is longer than before; it is one line in a section that is otherwise a list.
