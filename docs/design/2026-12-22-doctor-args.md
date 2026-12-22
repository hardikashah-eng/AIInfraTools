# aiinfra doctor: `--flag=value`, unknown flags, missing values and bare arguments

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`bin/doctor.mjs` found each option with `argv.indexOf('--url')`, `argv.indexOf('--token')` and
`argv.indexOf('--namespace')`, taking the next argument when it didn't start with `--`, and the switches with
`argv.includes`. Anything else on the line was never looked at. On main:

- `aiinfra doctor --url=https://hub.example --token=fo_… --json` printed `"url": "http://127.0.0.1:9400"` and judged
  whatever answered there (or nothing), with the token from the local tokens file or `FLEETOPS_TOKEN` instead of the
  one given. Where a single-machine install runs on the same host, that is a full, plausible verdict on the wrong
  fleetops.
- `aiinfra doctor --k8s --namespace=prod` read the token Secret, and port-forwarded to the Service, in namespace
  `aiinfratools`: a verdict on another release, or a port-forward error that names the wrong namespace.
- A misspelt flag (`--tokne T`, `--name-space NS`) and a bare argument (`aiinfra doctor https://hub`) were dropped
  with no message, with the same wrong-target result.
- `--url`, `--token` or `--namespace` at the end of the line, or followed by another flag, read as not given.
- A flag given twice kept the first value without a word.

## Fix

A small parser in `bin/doctor.mjs`, the same shape as the ones in the `aiinfra report` (#289) and `aiinfra airgap`
(#290) fixes, with the flags read from the code and every caller: the usage text, `bin/up.mjs`'s next step,
`bin/scan.mjs`'s `then` commands, `site/deploy/options.mjs` (`DOCTOR_FLAGS`, and the commands the deploy page
writes), `docs/DEPLOY.md`, `README.md`, `tests/up-doctor.test.mjs` and `tests/deploy-wizard.test.mjs`. The MCP server
has no doctor tool, and no workflow or skill runs it. Three switches (`json`, `k8s`, `help`, plus `-h`) and three value
flags (`url`, `token`, `namespace`). For each argument:

- `--k=v` splits at the first `=`.
- A flag in neither set is an error naming it; so is a bare argument.
- A value flag with no value (end of line, next argument a flag, or `--k=`) is an error.
- `--json=…`, `--k8s=…` or `--help=…` is an error; switches never take the next argument.
- A value flag given twice is an error.

Errors are collected while parsing and reported at the start of `run()`, after the `--help` check, on doctor's own
error line: `aiinfra doctor: …` and the usage on stderr, exit 2. `run()` gains an `err` writer next to `log`, so
callers that import it can capture both.

## Trade-offs and assumptions

- Usage errors exit 2, not 1. Doctor already uses 1 for "something is broken", and a script that waits for a green
  doctor after `aiinfra up` should be able to tell a broken install from a mistyped command. 2 is what `aiinfra
  airgap` uses for the same case.
- A flag given twice is refused rather than first-one-wins (main's behaviour). Two `--url`s are two different servers;
  picking one silently is how the wrong-target verdict happened in the first place.
- A bare argument is refused rather than read as `--url`. The usage never offered it, and guessing the target is the
  bug being fixed.
- A value flag still never takes a next argument that starts with `--`. fleetops tokens start with `fo_`
  (`fleetops/src/security.mjs` `newToken`), so a generated token is never mistaken for a flag; a hand-made token that
  starts with `--` can be given as `--token=--…`.
- `--namespace` without `--k8s` is still accepted: it only fills `NS` in the fix text, as before.
- `--help` (or `-h`) still wins over a bad flag on the same line.
- A script that passed a flag doctor never read now fails instead of running. Assumed: such a flag was a mistake its
  author would want to hear about.

## Not changed

Commands spelt with `--flag value` read as before, and so do the commands `aiinfra up`, `aiinfra scan` and the deploy
page write. `judge()`, the token fallbacks (`--token`, then `FLEETOPS_TOKEN`, then the tokens file or the Secret) and
the port-forward are unchanged. The usage still names the same five flags, so `tests/deploy-wizard.test.mjs`'s check
against `DOCTOR_FLAGS` holds. No `--json` output changes. `bin/doctor.mjs` is not bundled into any dist page or skill.
The regression tests are in `tests/doctor-args.test.mjs`; four of its five fail on main (the `--help` test passes on
both).
