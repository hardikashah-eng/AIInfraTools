# gpu-health: a `--now`, `--days`, `--interval` or `--port` it cannot read is a usage error

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`gpu-health/tools/gpu-health.mjs` read its number flags with `+value` and no check. `args()` in the same file hands every value over as a
string, and `+'abc'` is NaN. Reproduced on main (Node.js
22.24.0) with the demo fleet (`gpu-health demo`, 32 GPUs with 5 suspect and 1 quarantined planted):

| command | main |
| --- | --- |
| `analyze --now abc` | exit 0; the analysis ran at `now = NaN`, so every sample fell outside the window: `states: serving 32`, no GPU not serving, `generatedAt: null`, and `health.json` and the action queue were rewritten from it |
| `analyze --days abc` | exit 0; `window.from` null, `effectiveUtil` null, weekly savings $0 |
| `analyze --days 0` / `--days -5` | exit 0; a window that is empty or ends before it starts |
| `flakiness --days 0.5` | exit 1, `Cannot read properties of undefined (reading 'out')` (the per-day array has length 0) |
| `flakiness --days abc` | exit 0 with the 60-day default, without a word |
| `watch --interval abc` | `setInterval(tick, NaN)`: Node.js runs a timer whose delay is NaN, below 1 ms or above 2,147,483,647 ms after 1 ms ([nodejs.org/api/timers.html](https://nodejs.org/api/timers.html), "When delay is larger than 2147483647 or less than 1 or NaN, the delay will be set to 1"), so against a local exporter it scraped 542 times in 3 s, appending to `samples.jsonl` and rewriting the analysis each time. `--interval 0` and `--interval 3000000` fall under the same rule (not timed separately) |
| `serve --port abc` | exit 1 with Node.js's `options.port should be >= 0 and < 65536. Received type number (NaN)`, which doesn't name the flag |
| `actions approve ID --now abc` | exit 0; the approval was stored with `updatedAt: null` |

`GET /api/flakiness?days=` on the approval server already had this check (`windowDays()` in
`gpu-health/src/server.mjs`); the CLI did not use it. The same class of bug as open PR #344 (`fleetops pull k8s
--every`).

## Fix

`numberFlagError(o, cmd)` in `gpu-health/tools/gpu-health.mjs` runs in `main()` straight after the unknown-flag check,
before any command reads a file or writes state, and the CLI throws its message as a `UsageError` (exit 2, the
convention `metrics-lint`, `collectors`, `fabric` and `accept` already use; with `--json` the message is the `error`
field as before). It checks every command, so a typo is caught even where the flag is not read.

| flag | takes |
| --- | --- |
| `--now` | epoch seconds as plain digits (`/^\d+(\.\d+)?$/`), the wording open PRs #349 and #350 use for `aiinfra enterprise` and `fleetops calibrate` |
| `--days` on `flakiness` | whole days from 1 to 3650, through the server's own `windowDays()`, so the CLI and `/api/flakiness` agree |
| `--days` on `analyze` and `watch` | plain decimal days, more than 0 and at most 3650 (`MAX_WINDOW_DAYS`, sourced in `server.mjs`); a fraction such as `0.5` still works there, as it did |
| `--interval` | plain decimal seconds from 1 to 2,147,483 (`floor((2^31 - 1) / 1000)`, the longest whole-second delay a Node.js timer keeps) |
| `--port` | a whole number from 1 to 65535 (the TCP port field is 16 bits, RFC 793; from memory) |

## Not changed

- The help text (`--days 7`, `--interval 60`, `--port 8787`) already shows the forms that are taken; the errors say
  the range.
- No `--json` output changed; the error object is the one every other refusal prints.
- `demo --now` is checked too; on main `demo --now abc` already stopped with "no samples", now it says why.

## Trade-offs

- **`--interval` under 1 s is refused**, though a value such as `0.5` used to give a 500 ms loop. The 1 s floor is
  this tool's own choice, not an upstream number: a scrape-and-analyse loop faster than a second re-reads the same
  exporter values and rewrites the analysis each time.
- **`--port 0` is refused.** Node.js would bind a random free port, but `serve` prints `http://HOST:0/`, an address
  nobody can open.
- **`--days` differs by command**: whole days for `flakiness` (its per-day chart needs them, and the server takes them
  that way), decimals for `analyze` and `watch` (a 12-hour window is a fair request there).
- **`--now` takes no ISO dates**, unlike `audit export --from/--to`; it matches the other tools' `--now`.

## Tests

`gpu-health/tests/number-flags.test.mjs` (new): the checker on each flag; `analyze` with each unreadable `--now` and
`--days` exits 2 and writes no state, while usable values still see the planted problems; `flakiness --days 0.5` exits
2; `serve --port abc|0|65536` exits 2 before listening; `watch --interval abc|0|3000000` exits 2 with no scrape
against a local exporter (on main the loop runs until the test kills it). Five of the seven fail on main.
