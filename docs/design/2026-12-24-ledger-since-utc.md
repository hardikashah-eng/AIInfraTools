# harness-ledger: a time with no zone is UTC, in `--since` and in imported timestamps

Date: 2026-12-24. Status: draft PR.

## Problem

`toSec()` in `harness-ledger/src/record.mjs` turns every string time the importers read into epoch seconds with
`Date.parse`. So does `since()` in `harness-ledger/tools/harness-ledger.mjs` for an ISO `--since`. `Date.parse` reads
a date alone (`2026-12-20`) as UTC but a date and time with no offset (`2026-12-20T10:00`, `2026-12-20 10:00:00`) as
the machine's local time (ECMA-262, "Date Time String Format"; the space form is V8's fallback parser, also local).
The rest of the tool works in UTC: the HTML report prints `toISOString()` times (`src/html.mjs`), and the importers'
own formats (Claude Code, Codex, OTLP) write `Z` times.

Reproduced on `main` with two Claude Code calls at 08:00 and 12:00 UTC:

| command | `TZ=UTC` | `TZ=America/Los_Angeles` |
| --- | --- | --- |
| `harness-ledger report session.jsonl --since 2026-12-20T10:00 --json` | 1 call | "no model calls found", exit 1 |
| `harness-ledger import trace.jsonl` (TraceLab event `2026-12-20 08:00:00`) | `t` = 08:00 UTC | `t` = 16:00 UTC |

The same flag, or the same file, gave a different answer depending on where it ran, and `--since 2026-12-20` (UTC)
and `--since 2026-12-20T00:00` (local) disagreed with each other on one machine.

## Change

- `record.mjs`: a `parseTime()` helper. A string that is exactly `YYYY-MM-DD[T ]HH:MM(:SS(.f)?)?` is parsed with a `Z`
  added; anything else goes to `Date.parse` as before. `toSec()` uses it, so every importer and the doctor's request
  rows read zone-less times as UTC.
- `tools/harness-ledger.mjs`: `since()` uses the same helper.
- Skill copies regenerated with `node scripts/build-skills.mjs` (only the two changed files).

## Trade-offs and assumptions

- **Assumption: a zone-less time in a trace or on the command line means UTC.** Logs and exports that omit the zone
  are usually written in UTC, and the report prints UTC; someone who meant local time now has to write the offset.
  The alternative (local everywhere) would make the report's printed times disagree with the input.
- Only the exact shape above is rewritten. Other forms `Date.parse` accepts (`Dec 20 2026 10:00`, RFC 2822) are left
  as they were, local or not, rather than guessed at.
- `--since` with an hour past 23 or another impossible value still fails with "can't read".
- The same rule is being applied to gpu-ledger and inference-ops in separate pull requests; harness-ledger keeps its
  own helper because each tool ships on its own (CONTRIBUTING.md, "No copies of shared helpers inside a tool" applies
  within a tool, and tools don't share code).

## Not changed

- Times with `Z` or an offset, dates alone, relative `--since` (`7d`, `24h`) and epoch numbers.
- No `--json` shape change.
