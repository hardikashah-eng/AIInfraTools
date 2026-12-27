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
   all the code, and counts where the bug fixes landed after the proposal. Here a bug fix is decided by a sturdier
   rule than Forge's keyword (see [Which commits are bug fixes](#which-commits-are-bug-fixes)), with an optional
   second opinion from a Kev decision model.

```bash
git fetch --unshallow                      # a shallow clone is refused: its history is cut short
node scripts/check-risk-profile.mjs        # .forge/risk-profile.yaml if there is one, else the proposal
node scripts/check-risk-profile.mjs --json # every count, per rule and per uncovered directory
node scripts/check-risk-profile.mjs --markdown --fail   # a summary for CI; exit 1 on an error or warning
npm run check:risk-profile
```

`--profile F` checks another file, `--at REV` checks against another commit, `--repo DIR` another clone.
`--bug-rule forge` counts bug fixes with Forge's keyword everywhere, to compare. It is read-only: it reads git objects
and never the working tree, and without `--kev` it makes no network call. Exit codes: 0 done, 1 with `--fail` and an
error or warning, 2 usage (no profile, a shallow clone, an unknown revision, a Kev server that answered nothing).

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

## Which commits are bug fixes

Forge's keyword misses most of this repository's fixes. Fix pull requests here are titled by what they change ("a
time with no zone is UTC", "a --top it can't read is exit 2, not wrong rows stored") and record a `### Fixed:` entry in
CHANGELOG.md, without the word fix in the subject. And the keyword counts commits that are not fixes. So outside
Forge's own counts, which it must reproduce, the script decides with
[scripts/commit-kind.mjs](../scripts/commit-kind.mjs). Each commit gets every signal that applies, as evidence with its
strength:

| Strength | Says fix | Says not a fix |
|---|---|---|
| high | conventional type `fix:`, `revert:`, `hotfix:`; a subject that starts with Fix, Fixes, Fixed, Revert, Hotfix, Bugfix; a `Fixed` heading added to CHANGELOG.md by a commit that also changes code or config (a heading only moved, removed and re-added, does not count) | conventional type `feat:`, `docs:`, `test:`, `ci:`, `chore:`, `refactor:`, `perf:`, `style:`, `build:`; a release commit (`Release …`, a bare version); a commit that changes only Markdown |
| medium | the word fix elsewhere in the subject | |
| low | bug words (bug, regression, crash, hang, broken, off-by-one); a pull request titled as a fix, or a `fix/` branch; a `Fixed` entry from a docs-only commit | the word fix only in a compound or name: fixed-length, fixed-size, fixed point, prefix, the `fix-skew` tool |

A commit is a fix when its strongest "fix" signal is medium or high and no high signal says otherwise. Pull requests are
read from GitHub's merge commits ("Merge pull request #N from owner/branch", the title in the body); a commit belongs to
the oldest merge that brings it in. Low signals never decide alone: a roadmap or CI commit that arrives in a pull request
titled "Fix …" is not itself a fix.

On this repository's window the rules count 194 bug fixes; Forge's keyword counts 49. The keyword's 3 that the rules do
not count are a docs move, a release and "fixed-length benchmark metrics". The rules add 148, nearly all through
CHANGELOG `Fixed` entries. A read of every fifth of them (30 commits) found 28 plain bug fixes and 2 borderline: a
PCIe check on Intel Gaudi and a LiteLLM fallback change, each recorded under `Fixed`.

The `bug-fix-rule` note in the report lists where the two disagree, and `--json` gives every commit's evidence
(`classification.onlyForgeKeyword`, `classification.onlyThisScript`).

### Kev, optional

[Kev](https://github.com/jaredpalmer/kev) is a family of small open decision models (Apache-2.0, on Qwen3.5/3.8) that
answer a question about a text with probabilities. With a Kev server, the script asks it one multiple-choice question
per commit: is this change a fix, feature, refactor, docs, test, build or chore change? It shows Kev the commit's subject,
message, file names and pull request title, never file contents.

```bash
# label the window once, keeping the answers (one JSON line per commit, with the model that gave it)
KEV_API_KEY=… node scripts/check-risk-profile.mjs --kev http://kev.internal:8009 --labels .forge/kev-labels.jsonl
# then offline, from the saved answers: no server, same result every run
node scripts/check-risk-profile.mjs --labels .forge/kev-labels.jsonl
```

Without `--kev` and `--labels` nothing changes and nothing leaves the machine. A commit the file already holds for that
model is not asked again; `--kev-model` picks another model (default `kev-latest`) and asks again. The key, if the
server needs one, comes only from `KEV_API_KEY`, never from a flag.

How Kev's answer is used: a high rule signal (the author's own label: a conventional type, a leading Fix or Revert, a
CHANGELOG `Fixed` entry with code) still decides. Otherwise Kev decides, at a probability of 0.5 or more that the
commit is a fix. Where Kev and the rules disagree, the `kev` note counts it and `--json` lists each commit
(`classification.kev.disagreesWithRules`).

Saving the answers is what keeps this reproducible. A score that called a model on every run would change when the
model or its hardware did. A labels file is a versioned input like the profile itself. Forge could read the same file
the same way; that change belongs in the Forge repository.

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
| `bug-fix-rule` | info | The rules and Forge's keyword disagree about some commits in the window; the note names a few of each. |
| `kev` | info | With Kev labels: how many commits Kev and the rules disagree on, and how many Kev decided. |

"At least as risky on every count" is a dominance test, not a formula: the script never says what a score should be,
only that two scores are in the wrong order or that one rule's evidence is no better than another's. Forge's "sensitive
name" counts as evidence the other rule lacks, so a sensitive rule is never out-ranked on counts alone.

The summary also says how much of the code Forge reads, and where the bug fixes made after the proposal landed: in code
a rule scores above the default, at or below it, or no rule covers (generated copies left out).

## What it says about the current proposal

At `d612e606` (2026-12-25), with the proposal from `aec719a66f2a` (2026-12-17):

- **Every reason reproduces**, counted Forge's way. The numbers in the proposal are what Forge measured.
- **Forge measured 13% of the code, and a quarter of the bug fixes.** It reads 50 of the 397 code files, and its
  keyword finds 49 of the window's 194 bug-fix commits. 9 of the 194 touch a file it reads.
- **3 of the 182 bug-fix commits since the proposal touched code it scores above the default**
  (`fleetscope/src/engine.js` twice, `inference-sizer/src/model.js` once). 155 touched code no rule covers:
  `fleetops/src` 40, `inference-ops/src` 35, `harness-ledger/src` 20, `gpu-health/src` 15, `gpu-ledger/src` 12.
  Not one of those directories has a file Forge reads, so the default 0.2 applies to them.
- **25 of the 42 rules score generated skill copies**, including 12 of the 15 file rules scored 0.4 or 0.5.

So the proposal is internally honest but measures the wrong code with the wrong bug count. Before saving it as
`.forge/risk-profile.yaml`, Forge would have to read `.mjs`, count fixes better than by keyword, and propose the
profile again without the generated copies. Until then, adopting it would score highest the code that drew 3 of the
182 bug fixes since, and leave the code that drew 155 at the default.

## Assumptions and limits

- **Forge's counting is inferred.** It is found by reproducing one proposal; a later Forge version may count
  differently. The test `this repository: every reason in the proposed profile reproduces at its commit` fails when
  that happens.
- **The bug-fix rules are tuned on this repository's conventions**: a `Fixed` CHANGELOG entry and GitHub merge
  commits. A repository without them falls back on subjects, where the rules are stricter than Forge's keyword but
  still words. A sample of 30 is evidence, not a measured precision; `--json` lists every commit's evidence so a
  reviewer can check (`bugFixSubjects` per rule, `classification` overall).
- **Kev's answers are only as good as Kev on commit messages.** Its published evaluations are general text tasks,
  not commits. Run it in shadow first and read the `kev` disagreements before trusting it. Its README notes that
  `pip install kev` installs an unrelated package; install it from its repository at a pinned commit.
- **Kev's request format is read from its README.** The `choice` question with `criteria`, and `probabilities` in the
  answer, are as documented there. The shape of `probabilities` is not, so an object keyed by option and two list
  forms are accepted.
- **Dominance is conservative.** Two rules that each lead on some counts are never compared, so an empty result does
  not prove a score right.
- **Only history.** Sensitivity, blast radius and who reviews a path are not in git; a person still has to judge them.
- **Shallow clones are refused.** The test of this repository's profile is skipped in a shallow checkout. The Forge
  workflow checks out the full history, so the check runs there.
