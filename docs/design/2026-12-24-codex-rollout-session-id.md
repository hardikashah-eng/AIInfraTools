# Codex session ids from rollout file names keep their digit segments

Date: 2026-12-24. Tool: harness-ledger (`harness-ledger/src/importers.mjs`, `codex`).

## Problem

A Codex rollout file's session id comes from its `session_meta` line. When that line is missing (a file cut short, a
copy that starts mid-session, a tool that writes only the turns), the importer falls back to the file name, which
Codex writes as `rollout-YYYY-MM-DDThh-mm-ss-<uuid>.jsonl` (the path shape the importer and `harness-ledger formats`
already document: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).

The fallback was `/rollout-[\dT:-]+-(.+)\.jsonl$/`. The class `[\dT:-]+` is greedy and also matches the UUID's
leading segments when they hold only digits, so `rollout-2025-05-07T17-24-21-12345678-1234-4abc-…` gave the session
`4abc-…`. Codex's newer ids are UUIDv7 (time-ordered; from memory, not checked against Codex's source here), whose
first segments are hex digits of a timestamp and are often all digits, so this is not only a contrived case.

Effects, reproduced through the CLI with two such files of one call each and no `session_meta`:

- `import` wrote both calls under the truncated id, then `dedupe` (key `harness|session|id`, and a Codex token-count
  call's id is its running total) kept one of them.
- `report --json` counted 1 call and 1 session instead of 2 and 2; `--outcomes` keyed by the real id never matched.

## Change

Match the timestamp's shape exactly first: `rollout-\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}[-:]\d{2}-(.+)\.jsonl$`. `:` is
kept as a separator because the old class allowed it. If that does not match, the old pattern runs as before, so every
name that read before and does not have the full timestamp (for example `rollout-2026-x.jsonl` in the tests) reads
the same.

## Trade-offs and assumptions

- The fallback to the loose pattern keeps today's reading for odd names, including its truncation for an odd name
  that also has digit-only id segments. Dropping it would change ids for names nobody reported; keeping it is the
  smaller change.
- Files with a `session_meta` line were never affected: its `id` replaces the file-name id.
- No `--json` shape changes; only the session value in the affected case.

## Tests

`harness-ledger/tests/codex-file-session.test.mjs`: the importer keeps the whole UUID; names that read right before
still do; two files through `import` and `report --json` stay two sessions and two calls. The first and third fail on
main.
