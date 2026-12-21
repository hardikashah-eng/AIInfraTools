# harness-ledger: a call read twice stays the same call

Date: 2026-12-21. Status: draft PR.

## Problem

`dedupe` (`harness-ledger/src/record.mjs`) folds records with the same harness, session and id into one. It runs in
every importer and again in the CLI's `load`, over every file the inputs name. Two of its merge rules changed a
record when it was read a second time:

- **Time.** The merged time was `Math.min(prev.t, c.t)`. `Math.min(null, null)` is `0`, so a call without a
  timestamp (a Langfuse generation without `startTime`, an OTel span without times, a calls file with `"t": null`)
  became 1970-01-01. `load` keeps calls with no time under `--since` on purpose (`c.t == null || c.t >= from`), but a
  call at 0 is older than any `--since` window and was dropped. A record without the `t` key gave `NaN`, which also
  failed the filter and made the sort order inconsistent.
- **Tool calls without an id.** The merge appended each tool call of the later copy unless one already there had the
  same id: `tools.some(x => x.id && x.id === tc.id)`. A call without an id never matches, so every id-less tool call
  was appended again on every read. Langfuse `output.toolCalls` entries without `id` come in without one, as does
  any Codex tool item with neither `call_id` nor `id`.

When it happens: a folder and a file inside it named together (`walk` lists the file twice), the same file named twice,
or an `import --out` export read beside its source or a second time.

Reproduction on `main`: a Langfuse export with one generation without `startTime` (one id-less tool call) and one with
(two identical id-less tool calls), imported to `calls.jsonl` and then read as `import calls.jsonl calls.jsonl`:
the first call comes back with `t: 0` and two tool calls, the second with four; with `--since 7d` the first call is
gone.

## Change

- The merged time is the earlier of the two times that exist, and stays `null` when neither copy has one.
- Tool calls with an id merge by id, as before. Tool calls without one are matched by `name` and `argHash` as a
  multiset: a call in the later copy that matches an unmatched call already there is the same call seen again; one
  that doesn't is added. Two identical calls in one response stay two however often the record is read, and a later
  line of the same response that adds a call still adds it.
- The final sort treats a missing time as 0, as `null` already sorted, so `undefined` no longer gives `NaN`.

## Trade-offs and assumptions

- Matching id-less calls by name and argument hash assumes a harness that writes one response over several lines
  (Claude Code's line per content block) gives tool calls ids, which Claude Code does. If a harness wrote two
  identical id-less calls of one response on separate lines, they would now count once. No importer here does.
- A matched call keeps the first copy's fields (result tokens, error), as calls with an id already did.
- No `--json` shape changes; only counts and times of records that were read twice.

## Checked

- `harness-ledger/tests/dedupe.test.mjs`: unit tests for both rules and a CLI test (Langfuse export, `import` to a
  calls file, read twice with `--since 7d`). All three fail on `main` and pass here.
- harness-ledger's suite; the skill bundle regenerates and checks clean (not committed); root `npm test`.
