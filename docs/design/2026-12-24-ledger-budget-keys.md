# gpu-ledger: a budget key reads its field the way `--by` does

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`budgets(L, b)` in `gpu-ledger/src/ledger.mjs` takes `{ "org:research": 50000, … }` (a monthly budget per key) and
reports each key's spend in the window and its run rate a month. It read a key as `const [field, value] = k.split(':')`
and matched `String(x.r[field]) === value`. Three kinds of key therefore matched no row and reported $0 spent, exit 0:

- **`label:NAME:VALUE`.** `groupBy` (and so `report --by label:app`) reads a label as `label:NAME`, but the split gave
  field `label`, value `NAME`, and no record has a field `label`.
- **A value that holds a colon** (`project:ns:prod`, a Slurm comment label): the split kept only the part up to the
  second colon.
- **`model:NAME`.** `groupBy` reads the model from `serving.model` (where the k8s adapter writes it), while the budget
  read `r.model`, which no adapter writes.

A key with no colon at all (`research`) also matched nothing (`String(x.r.research)` is `"undefined"`, never equal to
`undefined`), so a typo in the config read as a budget with no spend.

Reproduced on main with the CLI (`gpu-ledger demo --out D`, then `gpu-ledger report --usage D/usage.jsonl --config C
--now 1794787200`, with C the demo's `ledger.json` and `budgets` set to
`{ "org:research": 150000, "model:llama33-70b": 1000, "research": 1000 }`, exit 0):

| budget | main | fixed |
| --- | --- | --- |
| `org:research` | $62,763 a month of $150,000 | same |
| `model:llama33-70b` | $0.0 of $1,000 (0%) | $17,384 of $1,000 (OVER, 1738%) |
| `research` | $0.0 of $1,000 (0%) | exit 1: `budget "research": write FIELD:VALUE or label:NAME:VALUE …` |

`--by model` on the same files shows llama33-70b at $4,056 for the 7-day window; 4,056 × 30 / 7 = 17,384, the run
rate (`monthS = 30 days`, as `budgets()` defines it).

## Fix

- `fieldOf(k)` is the accessor `groupBy` already used inline (model → `serving.model`, `label:NAME` → `labels[NAME]`,
  anything else → the record's own field, `–` when absent), now a named export that both call, so a budget names what a
  group shows.
- `budgetKey(k)` splits at the first colon, or at the second for `label:`, and keeps the rest as the value. A key with
  no field, no value or (for `label:`) no label name throws an error naming the key; the CLI prints it and exits 1, as
  it already does for a date it can't read.

## Trade-offs and assumptions

- **Refuse vs skip a bad key.** `budgets()` runs for every reporting command (`report`, `insights`, `showback`, `focus`),
  so a malformed key in `ledger.json` now stops those commands too, not only the budgets section. Chosen because a
  budget that silently reads $0 looks like an under-spend, which is the wrong signal for a budget; the same rule the
  ledger already follows for dates (`epochS`). A config with such a key has to be fixed before it runs again.
- **Field names don't hold colons.** A field is everything before the first colon (before the second for `label:`).
  Kubernetes label names may hold `/` and `.` but not `:` (Kubernetes "Labels and Selectors" syntax, from memory), so
  `label:app.kubernetes.io/name:chat` reads as intended. A record field whose own name holds a colon can't be budgeted;
  none of the adapters writes one.
- **Absent values.** A record without the field now reads `–`, as in `--by`, instead of `"undefined"`/`"null"`. A key
  such as `team:undefined` matched such records before and doesn't now; `org`, `team`, `user` and `project` are always
  filled (`(unattributed)`), so this matters only for other fields.
- **`model:` no longer reads a top-level `r.model`.** No adapter in `gpu-ledger/src/` writes one (checked by grep); a
  hand-written usage file that did would need `serving.model`, as `--by model` already requires.
- An unknown field (`orgs:research`, a typo of the field name) still reads $0: record fields are open-ended, so the
  ledger can't tell a typo from a field no record in this window has. Not changed here.

## Not changed

- No `--json` shape changes: the `budgets` entries keep `key, budget, spend, perMonth, share, over`.
- A budget amount that isn't a positive number (`0`, `"abc"`) still gives an `Infinity`/`NaN` share; noted, not fixed.
