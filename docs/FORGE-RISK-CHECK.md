# Is each Forge risk number justified?

[Forge](https://github.com/hardikashah-eng/Forge) scores pull requests here in shadow mode
([.github/workflows/forge-shadow.yml](../.github/workflows/forge-shadow.yml)). Its Risk score comes from a risk profile:
a score per path. `forge propose-profile` drafted one from this repository's history,
[.forge/risk-profile.proposed.yaml](../.forge/risk-profile.proposed.yaml). Nothing uses it until a person saves it as
`.forge/risk-profile.yaml`, and the file asks that person to "check every rule".

`scripts/check-risk-profile.mjs` does the checking that git alone can do. For each rule it asks two things:

1. **Is the reason true?** Each rule's `reason` gives the evidence: code files, bug-fix and total commits in the
   window, commits in the last 90 days. The script recounts them at the commit the profile was proposed from, counted
   the way Forge counts, and names every count that comes out different.
2. **Does the history back the score?** It compares the rules with each other and with the code no rule covers, on
   all the code, and counts where the bug fixes landed after the proposal.

```bash
git fetch --unshallow                      # a shallow clone is refused: its history is cut short
node scripts/check-risk-profile.mjs        # .forge/risk-profile.yaml if there is one, else the proposal
node scripts/check-risk-profile.mjs --json # every count, per rule and per uncovered directory
node scripts/check-risk-profile.mjs --markdown --fail   # a summary for CI; exit 1 on an error or warning
npm run check:risk-profile
```

`--profile F` checks another file, `--at REV` checks against another commit, `--repo DIR` another clone. It is
read-only: it reads git objects and never the working tree. Exit codes: 0 done, 1 with `--fail` and an error or
warning, 2 usage (no profile, a shallow clone, an unknown revision).

On pull requests, the Forge workflow runs it in its own job (`contents: read` only, nothing posted) and adds the
summary to the run's page. It never blocks.

## How Forge counted

Forge's counting rules are not written down in this repository, so the script reproduces them from the proposal
itself. At the proposal's commit (`aec719a66f2a`), these rules give every one of the 42 rules the file count, bug-fix
count, total commits and 90-day commits its reason states:

| What | How Forge counts it |
|---|---|
| Code | `.js`, `.py`, `.ts`, `.tsx`. **Not `.mjs`**, which is most of this repository's code. Tests (`tests/`, `*.test.*`, `test_*.py`) are left out. |
| A directory rule `a/b/**` | The code files whose directory starts with `a/b`. A one-segment rule such as `video/**` holds only the files directly in `video/`, because `video/src/**` and `video/scripts/**` are groups of their own. |
| A file rule | That file. It is also counted in its directory's rule. |
| Commits | Non-merge commits in the window, counted per file and summed: one commit that touches 3 files counts 3. |
| A bug fix | A commit whose subject has the word fix, fixes, fixed or fixing anywhere. "Validate every tool; fix what real data broke" counts, and so does "Tighten disposable VM guards and **fixed**-length benchmark metrics", which is not a fix. |

Two counts in the reasons were not reproduced: "used by N other files" and "N of M files not named by any test". Every
generated copy of `inference-sizer/src/model.js` is "used by 96", the same as its source, so Forge seems to count
references by file name across the repository. The script does not compare these two; it measures its own (direct
imports and files a test names or imports) and uses them only to compare rules with each other.

## Checks

| Finding | Severity | When |
|---|---|---|
| `no-files` | error | The rule matches no file: its score applies to nothing. |
| `bad-score` | error | A rule with no path, or a score that is not a number from 0 to 1. |
| `generated` | warning | Every file the rule holds is a generated skill copy (a skill folder's `SKILL.md` aside). CONTRIBUTING says not to commit these in a pull request; the Skills sync regenerates them on `main`, so no pull request meets the rule. Where the copy's source exists, the finding names it. |
| `unseen-code` | warning | Most of the rule's code history is in files Forge does not read: more than twice as many file-commits as the part it read. The score rests on the smaller part. |
| `not-reproduced` | warning | A count in the reason differs from the recount at the proposal commit. |
| `inversion` | warning | The rule scores above another rule of the same kind (file with file, directory with directory) whose history is at least as risky on every count: bug fixes, commits, the most-imported file's importers, and the share of files no test names. |
| `under-scored` | warning | A directory no rule covers gets the default score, yet its history is at least as risky on every count as a directory rule scored above the default. Or a file no file rule names is at least as risky as a file rule scored above the default; the 10 riskiest are named, and `--json` lists them all. |
| `confidence` | info | The rule claims more confidence than a rule of the same kind with more file-commits. |
| `drifted` | info | Its counts, Forge's way, have moved since the proposal. |

"At least as risky on every count" is a dominance test, not a formula: the script never says what a score should be,
only that two scores are in the wrong order or that one rule's evidence is no better than another's. Forge's "sensitive
name" counts as evidence the other rule lacks, so a sensitive rule is never out-ranked on counts alone.

The summary also says how much of the code Forge reads, and where the bug fixes made after the proposal landed: in code
a rule scores above the default, at or below it, or no rule covers (generated copies left out).

## What it says about the current proposal

At `d612e606` (2026-12-25), with the proposal from `aec719a66f2a` (2026-12-17):

- **Every reason reproduces**, counted Forge's way. The numbers in the proposal are what Forge measured.
- **Forge measured 13% of the code.** It reads 50 of the 397 code files. 3 of the window's 49 bug-fix commits touch
  one of them.
- **None of the 38 bug-fix commits since the proposal touched code it scores above the default.** 35 touched code no
  rule covers: `inference-ops/src` 13, `harness-ledger/src` 6, `fleetops/src` 4, `gpu-health/src` and
  `gpu-ledger/src` 3 each. Not one of those directories has a file Forge reads, so the default 0.2 applies to them.
- **25 of the 42 rules score generated skill copies**, including 12 of the 15 file rules scored 0.4 or 0.5.
- `gpu-health/src/config.mjs` (no rule, 0.2) has at least as risky a history as `inference-sizer/src/model.js`
  (0.5).

So the proposal is internally honest but measures the wrong code. Before saving it as `.forge/risk-profile.yaml`, Forge
would have to read `.mjs` and the profile would have to be proposed again, without the generated copies. Until then,
adopting it would score highest the code that drew none of the bug fixes since, and leave the code that drew
35 of the 38 at the default.

## Assumptions and limits

- **Forge's counting is inferred.** It is found by reproducing one proposal; a later Forge version may count
  differently. The test `this repository: every reason in the proposed profile reproduces at its commit` fails when
  that happens.
- **A bug fix is a word in a subject**, as Forge counts it: it misses fixes not called fixes and counts "fixed-length".
  `--json` lists the subjects behind each rule's count (`bugFixSubjects`).
- **Dominance is conservative.** Two rules that each lead on some counts are never compared, so an empty result does
  not prove a score right.
- **Only history.** Sensitivity, blast radius and who reviews a path are not in git; a person still has to judge them.
- **Shallow clones are refused.** The test of this repository's profile is skipped in a shallow checkout. The Forge
  workflow checks out the full history, so the check runs there.
