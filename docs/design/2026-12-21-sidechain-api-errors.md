# harness-ledger: a subagent's API errors in the subagent's session

Date: 2026-12-21. Status: draft PR.

## Problem

The Claude Code importer (`harness-ledger/src/importers.mjs`, `claudeCode`) puts a subagent's model calls
(`isSidechain: true`) in a session of their own, `<sessionId>:<agentId>`, with `parent` set to the session, as
`harness-ledger/docs/FORMATS.md` says. Its API error branch (`isApiErrorMessage`) did not: it used `o.sessionId`
alone, so a subagent's failed call was filed under the parent session (with the subagent's name as `agent`), and it
had no `parent`. It also skipped the file-name fallback the call branch uses, so a transcript whose lines carry no
`sessionId` put its calls in the file's session and its errors in a separate `unknown` session.

Effect in `summarize`: the parent session's row counted a call its own agent never made (and could show the
subagent as the session's `agent` when that error came first), the subagent's row missed its failure, and a
transcript without `sessionId` reported one session too many.

## Change

Work out the session (`sid`, with the file fallback) and the sidechain (`side`) once per line, before the branches,
and use the same `session`, `parent` and `agent` in both the call branch and the API error branch.

## Checked

- New test in `harness-ledger/tests/harness.test.mjs`: a subagent's error lands in `s1:agent-a` with `parent: 's1'`;
  the main agent's stays in `s1`; a transcript with no `sessionId` keeps calls and errors in one session named for
  the file. It fails on `main` and passes with the change.
- `skills/harness-ledger` regenerated with `node scripts/build-skills.mjs` (only the vendored `importers.mjs` changed).

## Trade-offs and assumptions

- Assumes Claude Code writes `isSidechain` and `agentId` on a subagent's API error lines as on its other lines; the
  branch already read both for `agent`, so the record only moves session.
- Ids are unchanged (`uuid`), so dedupe keys change only in their session part; no record is merged or split.
- No `--json` schema change: `session` and `parent` were already fields of every call.
