# fix-skew: read the command line with Node's parser

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`aiinfra fix-skew` (`hybrid-tracing/tools/fix-skew.mjs`) read its arguments with a hand-written loop: an argument
starting with `--` became a key, and the next argument became its value unless it started with `-`. Three things
followed, all silent:

- `--ref-site=neocloud` became the key `ref-site=neocloud`, which nothing reads. The offsets were anchored on `onprem`
  with no warning. The same for `--known=offsets.json`, `--site-key=…` and `--min-correction-ns=…`.
- An unknown or misspelt flag was kept and ignored: `--refsite neocloud` anchored on `onprem` too.
- A flag that takes no value (`--json`, `--dry-run`) took the next argument as its value. `fix-skew --json a.jsonl
  b.jsonl` corrected `b.jsonl` alone (485 spans, not 970, on 50 synthetic requests) and wrote only that file with
  `-o`. `fix-skew --dry-run a.jsonl` stopped at the usage line with exit 2. `fix-skew --help` exited 2 too.

The library (`hybrid-tracing/src/skew.mjs`) was right; the command line didn't hand it what the user typed.

Reproduction on main, 50 requests from `src/synth.mjs`: `--ref-site neocloud` gives decode-1 at 1,176 µs and gw-1 at
-1,606 µs; `--ref-site=neocloud` gives 2,783 µs and 0.7 µs, the `onprem` answer.

## Fix

`node:util` `parseArgs` with `strict: true` and `allowPositionals: true`, as `aiinfra hybrid` already does
(`hybrid-tracing/tools/hybrid.mjs`). Options: `-o`/`--out`, `--ref-site`, `--site-key`, `--known`,
`--min-correction-ns` (strings), `--dry-run`, `--json`, `--demo`, `--help`/`-h` (booleans).

- `--x=v` and `--x v` both work; a boolean never takes the next argument, so every positional is a trace file.
- An unknown flag, or a value-less string flag, exits 2 with the parser's message and the usage.
- `--min-correction-ns` must be a finite number, 0 or more; before, `+'lots'` was `NaN` and corrected everything.
- `--help` prints the usage to stdout and exits 0.
- `--demo N` keeps working: with `--demo`, one positional that is a whole number is the request count; any other
  positional is a usage error, since the demo reads no files.

## Trade-offs and assumptions

- A script that relied on an ignored typo now gets exit 2. That is the point, but it is a behaviour change.
- `--demo 400` is now "a boolean and a positional". Kept as before rather than renamed to `--requests`, because
  nothing in the repo documents the count and renaming it would break anyone who found it.
- `--demo=400` is refused (a boolean with a value). It never worked before either: the loop made it the key `demo=400`
  and printed the usage.
- `skew-corrector` (`hybrid-tracing/tools/skew-corrector.mjs`) has the same kind of loop (`--port=4318` is ignored and
  the default port used). Left for its own change: it starts a server and reads environment variables as fallbacks,
  so its tests differ.

## Tests

`hybrid-tracing/tests/fix-skew-cli.test.mjs` runs the CLI on 50 synthetic requests: `--ref-site=neocloud` equals
`--ref-site neocloud` and differs from `onprem`; `--json --dry-run a b` reads both files; `--dry-run a` runs;
`--refsite` exits 2; `--min-correction-ns=1000000000` corrects nothing and a non-number exits 2; `--help` exits 0;
`--demo 20` gives fewer spans than `--demo`. All five fail on main.
