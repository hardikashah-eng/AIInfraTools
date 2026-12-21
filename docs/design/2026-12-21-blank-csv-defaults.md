# A blank CSV cell takes the default (inference lora, mig, retire)

Date: 2026-12-21. Status: proposed.

## Problem

`inference-ops/src/cli.mjs`'s CSV reader keeps a blank cell as `""` (a number only when the cell holds one). Rows read
from JSON leave an absent value out or set it to `null`. Three readers took their defaults with `??`, which lets `""`
through, so the same input gave different answers as CSV and as JSON:

| command | blank cell | before | JSON `null` or column left out |
| --- | --- | --- | --- |
| `inference lora` | `rank` | `Number("")` = 0: the adapter is filtered out with no message | rank 16 |
| `inference lora` | `rps`, with `requests_per_day` filled | 0 req/s | `requests_per_day / 86400` |
| `inference mig` | `gpu_share` or `replicas` | error: "gpu_share must be positive and replicas a whole number" | 0.1 and 1 |
| `inference retire --usage` | `model_group`, with `model` filled | error: "needs model_group" | `model` |
| `inference retire --usage` | `requests`, with `count` filled | 0 requests | `count` |

Spreadsheet exports write blank cells for values nobody filled in, and a file with several alias columns (LiteLLM's
spend logs carry both `model_group` and `model`) has blanks in the ones a row doesn't use.

## Change

`inference-ops/src/cells.mjs` exports `cell(row, names, default)`: the first named column whose value is not
`undefined`, `null` or a blank (whitespace-only) string, else the default. The three readers use it for every column
that had a `??` default. `0` stays a value. Defaults are unchanged (rank 16, gpu_share 0.1, replicas 1, requests 0).

Open PR #254 fixes the same pattern in `shift.mjs` with a local helper of the same meaning; that file is left alone
here so the two merge cleanly. Once both are in, shift can import `cells.mjs`.

## Trade-offs

- A blank cell can no longer mean 0 in these columns. None of them had a reason to: rank 0 and gpu_share 0 were
  rejected anyway, and a blank request count was already 0 by default.
- A shared helper file is one more module in the package (about 0.5 KB); three copies of a local helper would be
  smaller in sum only by its comment.
- Not changed: `inference spill`'s demand reader, where a blank `rps` reads as 0 demand for that hour. There is no
  default to fall back to, and dropping the row would shift the hours after it (the series is read at a fixed step),
  so the right answer (drop, interpolate, or refuse) is a separate decision; open PR #245 also edits that file.
