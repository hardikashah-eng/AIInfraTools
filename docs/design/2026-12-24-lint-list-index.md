# Prompt lint: `file#i` is the entry's index in the JSON list (harness-ledger)

Date: 2026-12-24. Status: draft PR.

## Problem

`lintFile()` in `harness-ledger/src/lint.mjs` reads a `.json` file as one request body or a list of them. For a list
it unwraps `{ request }` entries, drops entries that are not requests (no `messages`, `system` or `tools`: a
response, a log line, a number, `null`), and lints the rest, naming each `file#i`. The `i` came from the `.map()`
after the `.filter()`, so it counted only the entries left after the drop.

A list with a skipped entry before a request therefore named every later request one place too early. Reproduction
on `main` (the new test's first case, through the CLI): `[response, clean request, request with a timestamp in its
system prompt]` printed

```
reqs.json#1 (81 tokens)
  dynamic-value        timestamp in the system prompt at   0%, …
```

Entry 1 is the clean request; the timestamp is in entry 2. `harness-ledger lint --json`, `--md` and the GitHub
Action's prompt-lint summary carry the same label, so someone opening the file to fix the issue was sent to the wrong
request. Which entries were linted and what was found were right; only the label was wrong.

## Change

`lintFile()` keeps each entry's position in the file's list before filtering, and the label uses it. The bare file
name for a single object or a one-entry list is unchanged, and so is `#i` on a list whose entries are all requests.

## Trade-offs and assumptions

- The index stays 0-based, as before, so a list whose entries are all requests keeps its `reqs.json#0`, `#1`, …
  labels exactly.
- A list holding one request among other entries now reads `file#N` rather than the bare name, as it did before
  (`reqs.length > 1` is unchanged); naming the entry is the point.
- No `--json` shape changes: `results[].file` is still a string. Tools that parsed the old label to find the entry
  got the wrong entry before; they get the right one now.

## Checked

- New `harness-ledger/tests/lint-list-index.test.mjs`: 4 tests, all fail on `main`, all pass with the change.
- `harness-ledger` suite, `node scripts/test-skills.mjs`, `node scripts/schemas.mjs`, root `npm test`.
- `skills/harness-ledger` rebuilt with `node scripts/build-skills.mjs` (only its copy of `lint.mjs` changes).
