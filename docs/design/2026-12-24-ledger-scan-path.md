# harness-ledger scan: refuse a path instead of dropping it

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`harness-ledger scan` reads two folders: `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`, or `--claude DIR`)
and `~/.codex/sessions` (or `$CODEX_HOME/sessions`, or `--codex DIR`). Its help line is
`scan [--since 7d] [--claude DIR] [--codex DIR]`, and its error when neither folder exists says to use
`report PATH` for other logs. It never promised a path argument.

But `main()` splits every command line into `cmd` and `paths`, and the `scan` branch never looked at `paths`. On main,
with `HOME` pointed at a temp dir holding one Claude Code session and a separate `logs/` folder holding the demo's
three files (Claude Code, Codex, OTel):

- `harness-ledger scan $HOME/logs --since 2000-01-01 --json` printed `scanned 1 files in $HOME/.claude/projects`,
  exit 0, and a report of 36 calls: the home folder's one session.
- `harness-ledger report $HOME/logs --json` on the same folder: 77 calls.

So a person who typed a folder got a report, with exit 0, on different data from the data they named, and an agent
reading `--json` had no sign of it beyond one stderr line. Where the home folder has no logs, the same command ended
on "no ~/.claude/projects" (exit 1), which reads as if the folder given had been looked at.

## Fix

In the `scan` branch of `harness-ledger/tools/harness-ledger.mjs`, before the folders are picked: if any path follows
`scan`, write `harness-ledger scan: takes no paths (got …)`, what it reads, and the two ways to read other logs
(`report PATH…`, `scan --claude DIR` / `--codex DIR`) to stderr, and exit 2, the code the CLI uses for usage errors
(`import` with no paths, `--format nope`, an unknown command). Nothing goes to stdout. The skill copy under
`skills/harness-ledger/scripts/` is rebuilt with `node scripts/build-skills.mjs`.

This matches what `aiinfra scan` does with a bare argument since `docs/design/2026-12-22-scan-args.md`: refuse it,
exit 2.

## Trade-offs and assumptions

- **Refuse, not read the path.** Reading the path would make `scan PATH` the same as `report PATH --since 30d`, a new
  meaning for a command whose help never had one; `report` already does that. Refusing is the smaller change and
  can be loosened later without breaking anyone.
- **Every path is refused, even `~/.claude/projects` itself.** Someone who typed the default folder now gets exit 2
  instead of the report they would have had. The message tells them to drop it or use `--claude DIR`.
- **Only positional arguments.** Unknown or misspelt flags (`--sinse 7d`) are still not checked by this CLI, for any
  command; that is a wider change than this fix.
- Callers checked: the README and skill run `scan --since 7d` with no path; `tests/edges.test.mjs` runs `scan` with
  `--claude`/`--codex` and bare `scan`; `mcp/catalog.mjs` reaches it only through `run_command`. None passes a path.

## Test

`harness-ledger/tests/scan-paths.test.mjs`: `scan PATH` exits 2 with nothing on stdout and the path named (fails on
main: exit 0 and a report of the home folder's session); `scan` with no path still reads `~/.claude/projects`, and
`report PATH` on the same folder reads more calls than that.
