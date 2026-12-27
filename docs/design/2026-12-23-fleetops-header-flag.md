# fleetops `--header`: malformed values are a usage error, and the flag repeats

Date: 2026-12-23. Status: draft PR.

## Problem

`fleetops/tools/cmd/common.mjs` `hdrs()` turns `--header 'Name: value'` into the headers sent with every Prometheus
and Loki request of `fleetops pull`, `backtest`, `gameday`, `agent` and `serve --agent`. Two bugs on `main`:

1. **No colon.** It split at `indexOf(':')`, which is -1 for a value without a colon, so `slice(0, -1)` cut the last
   character off the name and `slice(0)` made the whole string the value: `--header Authorization` was sent as
   `Authorizatio: Authorization`. The pull then failed on a missing credential with a generic error (`fetch failed`
   against a closed port, or the server's 401), never naming the flag. A string with a space, such as
   `--header 'Bearer abc'`, reached `fetch` as the name `Bearer ab` and failed with `Headers.append: "Bearer ab" is an
   invalid header name`, exit 1. A leading colon (`: value`) sent an empty name.
2. **Only one header.** `args()` kept only the last value of `--header` (it repeats only `--param`, `--where` and
   `--cors-origin`), though `hdrs()` was written for a list and the help showed one header. A multi-tenant Loki needs
   `X-Scope-OrgID` beside `Authorization`, and the first was dropped without a word.

Reproduced on `main` (commit e2b4672): `fleetops pull --from 2026-01-01 --prom http://127.0.0.1:9 --header
Authorization` exits 1 with `error: fetch failed`; `hdrs(args(['--header', 'A: 1', '--header', 'B: 2']))` is
`{ B: '2' }`.

## Change

- `args()` collects `--header` into a list, like `--param`.
- `hdrs()` takes each value's name as what comes before the first colon and the value as everything after it, both
  trimmed, so `Authorization: Bearer a:b` keeps its colons. It throws a usage error (an `Error` with `exitCode: 2`)
  for a value with no colon, an empty name, a name that is not an HTTP token (`tchar`, RFC 9110 §5.6.2), a value with
  CR, LF or NUL, and a bare `--header` with no argument (previously ignored).
- `fleetops.mjs` calls `hdrs(o)` right after parsing, before a store is opened or anything is pulled, and its error
  handler exits with 2 for an error that carries `exitCode: 2` (1 otherwise, as before). In `--json` mode the error is
  still `{"error": "…"}` on stdout.
- The help shows `[--header 'Authorization: Bearer X']…` to say it repeats.

## Trade-offs and assumptions

- Exit 2 is new to fleetops' thrown errors; every other thrown error still exits 1. It follows the usage-error exit
  code the other CLIs in this repo use (for example `aiinfra skew-corrector`), so a script can tell a bad flag from
  a failed pull. Only `hdrs()` uses it in this change.
- A header value may be empty (`X-Empty:`), which RFC 9110 allows. The value is not otherwise checked: `fetch` still
  refuses characters it will not send.
- Two `--header` flags with the same name differing in case (`A: 1`, `a: 2`) both reach `fetch`, which joins them as
  `1, 2`; same-case duplicates keep the last. Not changed.
- `--header=Name: value` (the `=` form) is still not read: fleetops' `args()` reads no `--flag=value` for any flag.
  That is a wider change, left out.
- Validation runs for every command, so a malformed `--header` on a command that ignores it also fails. Treated as a
  feature: a typo is caught wherever it is.

## Tests

`fleetops/tests/header-flag.test.mjs` (all four fail on `main`): colons in values, trimming and repeats; each
malformed form throws with exit code 2; `fleetops pull` against a local fake Prometheus receives both headers on
every request; a malformed header exits 2 (text and `--json`), queries nothing and creates no store.
