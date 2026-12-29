# The PR board

One view of every pull request: what is done, what is in progress or in review, each PR's plan, its lines, the
features it added and why it was made. [scripts/pr-board.mjs](../scripts/pr-board.mjs) builds it from GitHub's REST API.

## Where it shows

- **On GitHub:** an issue titled **📋 PR board**, rewritten in place by
  [.github/workflows/pr-board.yml](../.github/workflows/pr-board.yml). It updates on every push to main, so a merge
  shows at once, and every 3 hours, which catches PRs opened, marked ready or closed without merging.
- **As a dashboard:** `/board/` on the Pages site (https://hardikashah-eng.github.io/AIInfraTools/board/), rebuilt
  every 6 hours by the Pages workflow, with `board.json` beside it. It has columns for in progress, in review, done
  and declined, a chart of lines merged per week, filters by repository, source and area, and search.
- **Across several repositories, privately:** run the script with `--gh` and several `--repo` flags, and keep the
  result somewhere private (see below).

Both GitHub views cover this repository only. The repository and its Pages site are public, so pull requests from
other, possibly private, repositories never go there.

## What each PR shows

| Field | From |
|---|---|
| State | open draft = in progress; open = in review; merged = done; closed unmerged = declined |
| Source | the branch prefix: `diff/` differentiators, `roadmap/`, `daily/`, `nightly/`, `catalog-refresh-`, `claude/` Claude sessions, `forge/`, otherwise other |
| Lines | additions and deletions from the PR's files, split into hand-written and generated (`dist/`, `skills/*/scripts` and `references`, `schemas/`, lockfiles, minified files) |
| Area | the top-level folder with most of the PR's hand-written lines |
| Features | the `### New:` / `### Changed:` / `### Fixed:` headings the PR adds to CHANGELOG.md |
| Why | the PR body's first section headed Why, Industry signal, Summary, Motivation, Problem, Context or Background; else its first paragraph |
| Plan | for open PRs: `.forge/plans/<branch>.yaml` on the PR's branch, with its summary and planned size ([planning accuracy](FORGE-PLAN-ACCURACY.md)) |
| Planning accuracy | the score in the PR's planning-accuracy comment, when there is one |
| CI | for open PRs: the head commit's check runs (pass, fail, pending) |

The totals count merged PRs in the window: lines, CHANGELOG entries by kind, and mean planning accuracy, by week, by
source, by area and by repository.

## Running it

```bash
node scripts/pr-board.mjs --gh --days 7 --markdown board.md --html board/index.html
node scripts/pr-board.mjs --gh --repo owner/a --repo owner/b,owner/c --days 7 --html board/index.html --json board.json
GITHUB_TOKEN=… node scripts/pr-board.mjs --days 30 --issue      # what the workflow does
```

- `--repo` is repeatable, or comma-separated. The first one is the board's home, where `--issue` writes. A repository
  that can't be read is named on the board as not read, and the run goes on (unless it is the first).
- `--cache FILE` keeps the details of closed PRs between runs. They don't change, so a run fetches only open and newly
  closed PRs. The workflows keep the cache with `actions/cache`.
- `--gh` reads through the `gh` CLI instead of `GITHUB_TOKEN`.
- `--now ISO` sets the time for a reproducible board.
- Exit codes: 0 done, 1 API error, 2 usage.

## Limits

- **API cost:** a first run costs one call per PR in the window, plus one per open PR for CI and plans. 30 days here is
  a few hundred calls. Cached runs cost a few.
- **Hand-written vs generated is a path rule**, not a diff analysis. A generated file outside those paths counts as
  hand-written.
- **"Why" is the PR's own words**, cut to 240 characters. A PR with no body has none.
- **The issue holds 65,536 characters.** Past that, older weeks become one line each, then reasons get shorter. The
  dashboard always has every PR.
