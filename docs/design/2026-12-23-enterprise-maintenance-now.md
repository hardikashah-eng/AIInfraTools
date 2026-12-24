# aiinfra enterprise maintenance: a `--now` that isn't plain epoch seconds is an error, not a 1970 report

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`aiinfra enterprise maintenance` screens GPU telemetry over the `hours` (default 24) before `--now`
(`gpu-health/src/maintenance.mjs`: `from = floor(now / 3600) * 3600 - hours * 3600`). `bin/enterprise.mjs` checked
only that `--now` was non-empty, then passed `Number(o.now)` to the library, which checks `Number.isFinite`.

`Number()` follows ECMA-262 StringToNumber (https://tc39.es/ecma262/#sec-stringtonumber): a string of only white
space is 0, and `0x`, `0b`, `0o`, exponent and signed forms are numbers too. So, on main:

- `--now ' '` (or a tab) passed the non-empty check, became 0 and printed a report with `"from": -86400, "to": 0`,
  every sample outside the window and every GPU without data. Exit 0.
- `--now 0x10` gave a report for 1970 the same way; `--now 1e9` one for 2001-09-09.

The report is JSON for other tools, so a 1970 window with no devices reads as "nothing to maintain".

## Change

`bin/enterprise.mjs` reads `--now` once with `epochSeconds()`: it must match `^\d+(\.\d+)?$` (digits, with an
optional fraction), else it throws `--now takes epoch seconds as plain digits, such as 1700086400; got "…"`, which the
CLI's existing handler prints with exit 1, before any samples are read. The same parsed value goes to `maintenance()`
and, with `--state`, to the lifecycle digest. `enterprise finops` is unchanged.

## Trade-offs and assumptions

- Exit 1, not 2: every error in `bin/enterprise.mjs`, including the existing "explicit --now required", exits 1.
  Changing that would touch the command's other errors too.
- Exponent forms (`1.7e9`) and a leading `+` are now refused even though they name a real time. The help and the docs
  (`docs/ENTERPRISE-ECONOMICS.md`) show plain digits, and `date +%s` prints plain digits.
- `--now 0` is still accepted: it is an explicit choice, not a parse accident.
- Not covered: epoch milliseconds (`--now 1700086400000`) still give a report thousands of years ahead with no
  samples in it. Telling milliseconds from seconds needs a cut-off year with a source; left for a separate change.
- No `--json` output changes; `aiinfra.maintenance.v1` is the same for valid input.

## Tests

`tests/enterprise-now.test.mjs` runs the CLI: nine bad values (blank, tab, hex, binary, exponent, signed, `=`,
trailing space, letters) exit 1 with the message and no stdout (all nine failed on main); plain and fractional
seconds give the same window as before; a missing `--now` keeps its message.
