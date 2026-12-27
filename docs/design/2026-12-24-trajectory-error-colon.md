# harness-ledger trajectories: a tool result that opens "error: …" or "Error: …" is a failed tool call

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

Agent trajectories (SWE-agent, OpenHands and the datasets built from them) carry no error flag on a tool result, so
`harness-ledger/src/trajectory.mjs` decides from the result's first 2,000 characters:

```js
/\b(Traceback|Error:|error:|command not found|No such file)\b/
```

The closing `\b` applies to every alternative. After `Error:` or `error:` the next character is almost always a space,
and a word boundary needs a word character on one side, which neither `:` nor a space is. So those two markers only
matched in `error:foo` with no space. On main:

| tool result | read as an error |
|---|---|
| `error: pathspec 'fix-0' did not match any file(s) known to git` | no |
| `Error: File /repo/fix-0.py not found` | no |
| `Traceback (most recent call last):` | yes |
| `bash: foo: command not found` | yes |

What a missed error changes in the waste checks (`harness-ledger/src/waste.mjs`):

- **error-loop** ("Retrying a failing tool") needs three or more calls in a row whose tool calls all failed: a run of
  `error:` results never formed one.
- **repeated-tool-call** skips a prior call that failed (a retry is not a repeat): a retry after an `error:` result was
  counted as a repeated call instead.

End to end on main, one unresolved run with four `git checkout` calls in a row, each answered
`error: pathspec … did not match …`, then `finish` (`harness-ledger report traj.jsonl --format trajectory`): no
error-loop finding, 0.5% of cost avoidable. With the fix: 2 error-loop findings (the third and fourth calls; the first
retry is fine) and 44% avoidable. The dollar amounts depend on the list prices in `harness-ledger/src/prices.json`.

## Fix

`TOOL_ERROR = /\b(?:Traceback\b|Error:|error:|command not found\b|No such file\b)/`: the closing boundary stays on the
markers that end in a letter and is dropped after the two that end in a colon. The leading `\b` is unchanged, so
`SyntaxError: …` on its own is still not matched, as before.

## Checked

- `harness-ledger/tests/trajectory-error-colon.test.mjs`: the two `error:` forms are errors, the old markers still are,
  `Switched to branch …` and `Found 0 errors in 3 files` are not; and the CLI report has 2 error-loop findings. Both
  tests fail on main.
- `harness-ledger` suite, root `npm test`, skill copy rebuilt and `scripts/test-skills.mjs`.
- The shipped fixtures (`harness-ledger/tests/sources/*.jsonl`) hold no `error: ` or `Error: ` results, so no existing
  assertion moves.

## Trade-offs and assumptions

- Text matching stays a heuristic: a result that quotes `error: ` (a grep over logs, a compiler warning list that
  mentions it) now counts as a failure. That was the intent of the original pattern; only its boundary was wrong.
- Not widened to other exception names (`ValueError:`, `fatal:`, non-zero exit codes): that would change which results
  count beyond the bug, and wants its own check against real trajectories.
- Other inputs (Claude Code, Codex, OpenTelemetry, Langfuse) take errors from their own fields and are unchanged.
