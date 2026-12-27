# harness-ledger scan: a named --claude / --codex folder that is not there is an error

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`harness-ledger scan` reads `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`, or `--claude DIR`) and
`~/.codex/sessions` (or `$CODEX_HOME/sessions`, or `--codex DIR`). The `scan` branch of `main()` in
`harness-ledger/tools/harness-ledger.mjs` builds that list of two folders and keeps only the ones that exist. That
filter is right for the defaults, which a machine with only one of the two harnesses lacks, but it also dropped a
folder the user named. Reproduced on main with `HOME` pointed at a temp dir holding only the demo's Codex rollout
under `.codex/sessions`:

- `harness-ledger scan --claude $HOME/nope --since 2000-01-01 --json` printed `scanned 1 files in $HOME/.codex/sessions`,
  exit 0, and a report whose `totals.harnesses` is `["codex"]`. Nothing said the Claude Code folder was never read.
- `harness-ledger scan --claude $HOME/a --codex $HOME/b` (both missing) ended on "no ~/.claude/projects or
  ~/.codex/sessions here; pass --claude DIR or --codex DIR", exit 1: advice to do what was just done.
- `harness-ledger scan --claude` (no folder after it) parsed as `o.claude = true`, which `fs.existsSync` reads as not
  there, so it fell into the same silent drop.

## Fix

In the `scan` branch, after the folder list is built and before it is used: for each of `--claude` and `--codex`
that was given, if its value is not a string (no folder after the flag) or names nothing that exists, write
`harness-ledger scan: --claude DIR does not exist` (or `--claude needs a folder`) and how to fix it to stderr, and
return 2. Nothing goes to stdout. Exit 2 is what `main()` already returns for an input path that does not exist on
`report`, `import`, `assess` and the rest. The defaults keep their filter. The skill copy under
`skills/harness-ledger/scripts/` is rebuilt with `node scripts/build-skills.mjs`.

The check sits after the line that builds the list, not before it, so its hunk stays clear of the open PR that adds a
check for positional paths at the top of the `scan` branch.

## Trade-offs and assumptions

- **Exit 2, not 1.** `scan` with no folders at all is exit 1 ("nothing to read here"), but a named folder that is not
  there is a usage error, like `report PATH` with a missing path. Scripts that passed a missing folder and relied on
  exit 0 now fail; that exit 0 was reporting on other data.
- **Only the flags, not the environment.** A `CLAUDE_CONFIG_DIR` or `CODEX_HOME` that points nowhere is still
  filtered out silently. Those are often set for the harness itself, not for this command, so treating them as
  defaults keeps `scan` working on machines that use only one harness.
- **`--claude ''` is an error** (`needs a folder`); before, the empty string fell back to the default folder.
- **Existence only.** A named path that is a file is passed on to `load()` as before, which reads files too.

## Test

`harness-ledger/tests/scan-named-dirs.test.mjs`: a missing `--claude DIR` with `~/.codex/sessions` present is exit 2,
names the folder and prints no report (fails on main: exit 0, Codex-only report); both named folders missing is exit
2 naming both (fails on main: exit 1 and the "pass --claude DIR" advice); `--claude` with no value is exit 2 (fails on
main: exit 0); `scan` with no flags and with an existing `--codex DIR` still reports (passes on main and after).
