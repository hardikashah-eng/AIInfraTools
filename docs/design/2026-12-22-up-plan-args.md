# aiinfra up: `--plan=FILE`, `--from-plan=FILE`, and the options it hands to up.sh

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`bin/up.mjs` found its own flags with `args.includes` and `args.indexOf` (`--plan`, `--from-plan`, `--detect`, `-h`,
`--help`) and handed everything else to `deploy/cloud/up.sh`, which reads only `--option VALUE`. On main:

- `aiinfra up k8s --plan=review.json` did not write a plan. `--plan=review.json` went to up.sh, which stopped with
  `error: unknown option --plan=review.json`, exit 1. The review step the person asked for never happened.
- `aiinfra up --from-plan=review.json` did not check the plan. It detected a target (`aiinfra up: k8s (kubectl reaches
  cluster …)`) and handed `--from-plan=review.json` to up.sh, which refused it the same way. Only up.sh's own refusal
  stood between this and an install the plan was never checked against; `fromPlan()` and `Plan.verify()` never ran.
- Any up.sh option written `--site=edge-1` was refused by up.sh the same way, after detection.
- A misspelt option, an option with no value, or a stray word reached up.sh too, so the error came from up.sh (exit 1)
  after `aiinfra up` had already probed kubectl and Docker and printed the target it picked.

Reproduced through `bin/aiinfra.mjs` with a stand-in `kubectl` and `helm` on `PATH`; no cluster was touched.

## Fix

`parseArgs()` in `bin/up.mjs`, the same shape as airgap's (#290), doctor's (#291) and scan's (#292). The flags come from
the code and every caller: the usage text, `docs/DEPLOY.md`, the deploy page (`site/deploy/options.mjs` writes
`npx aiinfra-tools up TARGET …` from `FLAGS` and `UP_ONLY`), `tests/up-doctor.test.mjs` and `tests/plan.test.mjs`.
`bin/aiinfra.mjs` passes the rest of the line through, and the MCP catalog marks `up` as a command a person runs, so
the server never runs it. That gives:

- up's own: `-h`/`--help` and `--detect` (no value), `--plan [FILE]` (optional value; a target right after it is the
  target, as before; default `aiinfra-plan.json`), `--from-plan FILE`.
- up.sh's: `Plan.OPTIONS`, which `tests/plan.test.mjs` already checks against up.sh's argument loop, with each
  option's kind (flag, value, file, secret).

For each argument: `--k=v` splits at the first `=`; a value is the next word unless it starts with `--`; up.sh's
options are handed on as `--k v`, the only form up.sh reads. One target may stand anywhere on the line. Errors, all
collected, then reported after the `--help` check as `aiinfra up: …` and the usage on stderr, exit 2, before the
machine is probed or anything runs:

- an unknown option; a bare word that is not a target; a second target;
- a value option with no value (end of line, next word a flag, `--k=`); a flag given `=value`;
- an option given twice, except `--values`, which up.sh takes more than once;
- `--from-plan` with anything else on the line (the existing message, now also for the `=` form);
- `--detect` with `--plan`.

`fromPlan()` and `Plan.main()` are unchanged; `main()` calls them with the parsed values.

## Trade-offs and assumptions

- An up.sh option given twice is refused rather than last-one-wins (up.sh's behaviour). Which namespace, site or
  exposure an install uses is not something to settle silently. `--values` stays repeatable.
- Unknown options are now refused by `aiinfra up` instead of by up.sh. The list is `Plan.OPTIONS`, which a test keeps
  equal to up.sh's; a new up.sh option has to be added there anyway for `aiinfra plan` to accept it.
- A value that starts with `-` but not `--` (say `--site -x`) is taken as the value, as `Plan.parseArgs` does.
- An unknown option's value also shows as a stray word (`unknown option --namespce; unexpected argument ai`), as in
  #292.
- A target after the options (`aiinfra up --dry-run vm`) is now the target. On main up.sh refused it after detecting
  another one; that was never useful.
- `--help` still wins over a bad flag on the same line. `--detect --plan` is refused: each stops before installing, and
  on main the pair went to `aiinfra plan` as an unknown option `--detect`.

## Not changed

Commands spelt `--flag value` run as before, with the same arguments to up.sh (`tests/up-doctor.test.mjs` and
`tests/plan.test.mjs` pass unchanged). `deploy/cloud/up.sh`, `bin/plan.mjs` and the plan file format are unchanged, and
no `--json` output changes. `bin/up.mjs` is not bundled into any dist page or skill. The regression tests are in
`tests/up-args.test.mjs`, with an injected runner that records what would go to up.sh and a probe that fails the test
if it is called where nothing should be probed. All four fail on main.
