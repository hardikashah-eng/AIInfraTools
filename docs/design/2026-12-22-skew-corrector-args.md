# skew-corrector: read the command line with Node's parser, and refuse bad numbers

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`aiinfra skew-corrector` (`hybrid-tracing/tools/skew-corrector.mjs`, the OTLP pass-through that corrects clock skew
on the way to the trace store) read its arguments with a hand-written loop: an argument starting with `--` became a
key and the next argument always became its value. On main:

- `--port=4399` became the key `port=4399`, which nothing reads. The service listened on 4318, the default, and said
  so (`skew-corrector on :4318`); with 4318 taken it failed with `EADDRINUSE`. The same for `--downstream=…`,
  `--ref-site=…`, `--header=…` and the rest.
- An unknown or misspelt flag was kept and ignored, and took the next argument with it: `--prot 4399` and
  `--bogus --port 4399` both listened on 4318. `--help` did the same and started the server.
- A stray argument was skipped.
- Numbers were `+value` with no check, from a flag or its `SKEW_*` variable. `listen(NaN)` throws on a bad port.
  A bad `--resolve-ms` reached `setInterval` as `NaN`, and Node sets a delay that is `NaN`, below 1 or above
  2,147,483,647 ms to 1 ms (Node.js docs, `timers`, `setTimeout`/`setInterval`), so the corrector re-solved every
  millisecond instead of every 30 s.

The Kubernetes manifest (`deploy/skew-corrector.yaml`) sets only `SKEW_DOWNSTREAM` and `SKEW_REF_SITE`, so the shipped
deployment was not affected; anyone running it by hand with `--x=v` was.

## Fix

`node:util` `parseArgs` with `strict: true`, as `aiinfra hybrid` (`tools/hybrid.mjs`) and the `fix-skew` fix in #285
do. Options: `--port`, `--downstream`, `--ref-site`, `--site-key`, `--resolve-ms`, `--sample-ttl-ms`, `--known`
(strings), `--header` (string, repeatable), `--help`/`-h` (boolean). No positionals.

- `--x=v` and `--x v` both work; an unknown flag, a stray argument or a missing value exits 2 with the parser's message
  and the usage. `--help` prints the usage and exits 0.
- A flag still wins over its `SKEW_*` variable, and the variable over the default, as before.
- `--port` (or `SKEW_PORT`) must be an integer 0 to 65535; `--resolve-ms` 1 to 2,147,483,647 (the `setInterval`
  ceiling above); `--sample-ttl-ms` 1 or more. Anything else, an empty variable included, exits 2 before the server
  starts.
- The startup line prints `server.address().port`, the port actually bound, so `--port 0` shows the OS's choice.

## Tests

`hybrid-tracing/tests/skew-corrector-cli.test.mjs` runs the tool as a child process: `--port=0` and `--port 0` and
`SKEW_PORT=0` listen where asked and answer `/healthz`; `--header=…` and a repeated `--header` both reach the
downstream; an unknown flag, a stray argument, a missing value and eight bad numbers exit 2 without starting;
`--help` exits 0. All seven tests fail on main.

## Trade-offs and assumptions

- **Stricter is a breaking change for a mistyped command line.** One that used to start (ignoring the mistake) now
  exits 2. That is the point: a service that silently listens on the wrong port or forwards without the tenant header
  is worse than one that does not start.
- **An empty `SKEW_*` number variable is now an error**, where before `+''` was 0 (port 0, or a 1 ms re-solve). The
  manifest sets none of them.
- **No upper bound on `--sample-ttl-ms`.** It is only compared with elapsed time, so a large value keeps samples longer
  and costs memory; that is a sizing choice, not a bug.
- **`--known` and `--header` are not validated further** than before: a bad JSON file still throws at start, and a
  header without `:` is still skipped.
