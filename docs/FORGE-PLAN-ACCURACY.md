# Planning accuracy: the plan before the code, against the PR after

[Forge](https://github.com/hardikashah-eng/Forge) scores what a pull request did. This adds what it was expected to
do: a plan, written before any code, that names the areas the change will touch, its size and the Forge scores it
expects. When the PR is done, [scripts/plan-accuracy.mjs](../scripts/plan-accuracy.mjs) compares the two and reports
one number from 0 to 100. A plan far off is itself a finding: the change was not understood before it started, and a
reviewer should read it with that in mind.

## Writing a plan

1. Copy [.forge/plans/TEMPLATE.yaml](../.forge/plans/TEMPLATE.yaml) to `.forge/plans/<branch>.yaml`, with `/` in the
   branch name replaced by `-` (`diff/2026-12-29-foo` → `.forge/plans/diff-2026-12-29-foo.yaml`).
2. Fill it in:
   - `areas`: every path or glob the change will touch;
   - `size`: changed files, and lines added plus deleted;
   - `scores`: the Forge dimensions you expect, with `n/a` where Forge will not measure them.
3. Commit it as the branch's first commit, before any code.

Don't edit it after coding starts. If the plan was wrong, the score should say so. Later edits are listed in the report
and the score keeps the version from before. A plan refined in more commits before the first code commit is fine: the
last of those is the estimate.

The plan files stay in the repository after merging, so the history of estimates against outcomes accumulates.

## How it is scored

| Part | Weight | Compared | Score |
|---|---|---|---|
| Areas | 50% | the plan's areas against the changed files (the plan file itself excluded) | F1 of precision (share of planned areas the PR touched) and recall (share of changed files inside some planned area) |
| Size | 25% | `size.files` and `size.lines` against the diff's files and lines added plus deleted | 100 × (1 − mean relative error), relative error = \|actual − estimate\| / max(actual, estimate) |
| Forge scores | 25% | each planned dimension against Forge's scorecard, where both have a number | 100 − mean absolute difference, at least 0 |

A part with nothing to compare drops out and the others are renormalised: no `size` in the plan, no dimension Forge
measured. Grades: 80 and up **close**, 60 to 79 **fair**, under 60 **off**.

The diff runs from the merge base with the PR's base branch to its head, so merging main into the branch adds nothing.
Commits are read from git objects, never from the working tree.

Two flags qualify the number:

- **late**: the plan was added after the first code commit. It is still scored, but `trusted` is false and the comment
  says so. An estimate written after the code is not an estimate.
- **revisions**: commits that edited the plan after coding started.

## Where it runs

On every pull request, the Forge workflow ([.github/workflows/forge-shadow.yml](../.github/workflows/forge-shadow.yml))
scores the PR with Forge, then runs this script against the scorecard. If the PR adds a plan, the result is posted as
its own comment, updated on every push. A PR without a plan gets nothing.

The job can write to the PR, so the script, the YAML parser it imports and the comment helper are taken from the base
branch with `git archive`, never from the PR. The PR supplies only the plan it is graded on, and a PR that changes the
script is graded by the old one. Like the scorecard, it never blocks.

Locally:

```bash
node scripts/plan-accuracy.mjs                       # against origin/main
node scripts/plan-accuracy.mjs --base main --scorecard out/scorecard.md --markdown
node scripts/plan-accuracy.mjs --json                # every count: outside files, untouched areas, per-dimension errors
node scripts/plan-accuracy.mjs --fail-below 60       # exit 1 under 60, for when this should gate
```

`--plan PATH` picks a plan when a PR adds several; by default the first by name is scored and the others are listed.
`--scorecard` reads Forge's Markdown table (`| Dimension | Score |`) or its `--json` output. Exit codes: 0 reported
(also with no plan), 1 under `--fail-below`, 2 usage.

## Limits

- **Forge doesn't measure `.mjs` code yet**, which is most of this repository (see
  [FORGE-RISK-CHECK.md](FORGE-RISK-CHECK.md)). Most dimensions read `n/a` and drop out of the score-part comparison.
  That is also why Forge's Compliance row says REVIEW: "changed code in a language Forge does not score". Until Forge
  reads `.mjs`, the areas and size parts carry the number.
- **Forge's JSON format is not documented here.** The script reads the Markdown table it posts, which is stable in the
  comments seen so far, and accepts JSON that names a dimension next to a `score`.
- **Areas match by path, not by intent.** A broad glob (`tool/**`) is easy to stay inside and costs nothing on
  precision when touched once. Precision only rewards naming fewer, tighter areas that were all used. Prefer files and
  narrow directories.
- **A plan is only as honest as when it was committed.** Git commit order is what the script can check. A plan
  written after the code and committed first passes as on time.
