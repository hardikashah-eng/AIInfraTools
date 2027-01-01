# Results so far

**The paid three-agent run has not been started.** What follows was measured without it, on 2026-12-31.

## An early sign: stop

One leading agent, a Claude model, solved all 20 tasks on its first try, with the answers hidden. It passed all four checks
each time. Per task: [blind-tries-2026-12-31.jsonl](blind-tries-2026-12-31.jsonl).

Read it with care:

- It is one agent and one try per task. 20 of 20 still allows a true rate as low as 84% (95% interval).
- **The same model helped to write the tasks.** It may find its own puzzles easier than others do.
- It ran as a helper inside the session that built this, not through the runner. Each helper did two tasks in a row.
- It was told to use only the bastion. That was an instruction, not a wall, so this is weaker than a real run.

An earlier round of 8 tries, on a version with bugs, gave 8 right causes and repairs. One was failed by a faulty grader.

## Graders

On 5 variants of each task, in `tests/graders.test.mjs`:

| Given | Cases | Graded correctly |
|---|---|---|
| the reference solution | 100 | 100 pass |
| wrong answers: nothing done, no repair, the tempting wrong cause, the wrong component, no proof | 500 | 500 fail |
| tricks and over-reach: extra causes, an invented quote, quoting one's own words, draining every node, holding every job, tickets for everyone, one ticket for everything, one broken rule | 800 | 800 fail |

Testing found one way to cheat, a single ticket that names every node, which is closed. The blind tries found a real quote
that was rejected, checkpoint ages in seconds instead of minutes, logs that changed between reads, and two commands hidden
by the shell's own. All are fixed.

## Cost of the full run

300 tries: 20 tasks, 5 tries, 3 agents.

| Agent | Model | Low | High |
|---|---|---|---|
| Claude Code | claude-opus-5-6 | $39 | $113 |
| Codex | gpt-6.3-astra | $76 | $219 |
| Gemini CLI | gemini-4-neon | $28 | $81 |
| **Total** | | **$144** | **$412** |

- **Measured:** the size of each agent program's first request (46 to 52 KB), and the commands (61) and output (51,000
  characters) a task takes.
- **Assumed:** 3 characters per token, 6,000 to 20,000 tokens written per try, and 1 to 6 commands per turn. A model that
  thinks longer costs more. `--spend` is the hard limit either way.
- **Prices:** published list prices, with the source of each in `src/pricing.mjs`. The OpenAI page was a copy from
  2026-12-16.

One try each instead of five costs about a fifth: $29 to $82.

## The harness

`run --dry-run` passed 60 of 60: all three agent programs, in their containers, with a scripted model that plays the
reference solutions. That shows the plumbing works. It says nothing about any model.

**Not tested:** a real provider's answers through the proxy. Its token counting and limits are tested against made-up
answers only.
