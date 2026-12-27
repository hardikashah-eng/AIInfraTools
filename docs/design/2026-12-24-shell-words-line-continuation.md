# GitHub Action: `\` line continuations in `args` join lines instead of passing a newline argument

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

The GitHub Action (`action.yml`) splits its `args` input into words with `scripts/shell-words.mjs`, which follows a
shell's quoting rules without expanding anything, and passes them to `bin/aiinfra.mjs` through `mapfile -d ''`.

A long command is naturally written as a YAML literal block, often copied from a terminal with `\` continuations:

```yaml
- uses: hardikashah-eng/AIInfraTools@v0.8.1
  with:
    command: prompt-lint
    args: |
      prompts/ \
        --fail
```

The input arrives as `prompts/ \⏎  --fail⏎`. A shell drops a backslash-newline pair entirely (outside quotes and inside
double quotes; [bash manual, "Escape Character" and "Double Quotes"](https://www.gnu.org/software/bash/manual/bash.html#Escape-Character),
from memory of the manual's wording, and checked against the local bash in the new test). `shellWords` treated it like
any other escape: it kept the newline as a character. So on main:

- `prompts/ \⏎  --fail` split into `prompts/`, `"\n"`, `--fail`. `prompt-lint` read `"\n"` as a second path and exited
  1 with `harness-ledger: ENOENT: no such file or directory, stat '\n'`. The step wrote an empty job summary, set
  `exit-code=1`, and the gate step failed with "aiinfra exited 1" instead of the lint report and its gate (exit 3).
- `--goals ttft\⏎,cost` gave the word `"ttft\n,cost"` instead of `ttft,cost`.
- `"a\⏎b"` kept both the backslash and the newline (`"a\\\nb"`); bash gives `ab`.

Tools that ignore an extra positional (`assess --demo`, `sizer`) were unaffected, which is why the action tests, which
pass args on one line, did not see it.

## Fix

One line in `shellWords`, after the single-quote branch: a backslash followed by `\n` consumes both characters and
does not start a word. Inside single quotes nothing changes (bash keeps both there). An escaped backslash before a line
break (`a\\⏎b`) is still a backslash followed by a word break, because the pair is consumed first.

## Tests

`tests/action-line-continuation.test.mjs` (new; all three fail on main):

- unit cases for the outside-quotes, joined-word, trailing, double-quote, single-quote and escaped-backslash forms;
- the same strings split by bash (`for w in …; do printf '%s\0' "$w"; done`) and compared word for word;
- the action's run step, as the runner runs it, with `command: prompt-lint` and a continuation line in `args`:
  exit-code 3 and the lint report in the job summary, no ENOENT.

## Trade-offs and assumptions

- Only `\n` is treated as a line break. YAML normalizes line breaks in a block scalar to `\n`, so `\r\n` does not reach
  the script from a workflow file; a raw `\r` stays a literal character as before.
- A folded block (`args: >`) turns `\⏎` into `\ ` (an escaped space). That is what bash would also do with the folded
  text, so it is left alone; the literal block (`|`) is the form that broke.
- No `--json` output, schema or skill copy changes (`shell-words.mjs` is not copied into `skills/`).
