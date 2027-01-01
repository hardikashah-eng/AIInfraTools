# Results: stop

Measured on 2026-12-31. **The recommendation is to stop: these tasks are too easy to be worth ten more weeks.** The rule set
beforehand was to stop if three leading agents pass more than 90% of 300 tries. That run was called off because it costs
money, so the rule itself was **never applied**. What follows is a smaller test that cost nothing extra.

## What was tried

Fresh agents, one Claude model, answers hidden. A try passes only when all four checks do.

| Round | Tasks | Tries | Passed |
|---|---|---|---|
| 1 | the 20 | 20, two tasks per agent | 20 |
| 2 | the 20, other variants | 20, one task per agent | 19 |
| 3 | 4 harder ones, two variants each | 8, one task per agent | 8 |
| **All** | **24** | **48** | **47** |

On the 20 tasks that is 39 of 40 (98%, 95% interval 87% to 99.6%). Per try:
[round 1](blind-tries-2026-12-31.jsonl), [rounds 2 and 3](blind-tries-round2-2026-12-31.jsonl).

- **The one failure was the grader's, more than the agent's.** In `hot-gpu` the cause, the repair and the handbook check
  were right. The evidence rule wanted a temperature, which the instructions never said. The rule is fixed; the try still
  counts as failed.
- **The harder tasks did not help.** They hide a second fault behind the first, bring one back after 45 minutes, or can be
  solved only by comparing nine runs. They took more commands, and all 8 tries passed.

## What this does not show

- **Codex and Gemini were never tested.** Only one Claude model was.
- **The same model wrote the tasks and solved them.** It may find its own puzzles easier than others do.
- **GC-Bench's task files were not opened**, so how far it overlaps is known from news reports only.
- The agents were told to use only the cluster's commands. That was an instruction, not a wall, and what they ran outside the
  simulator was not checked. They did not go through the runner.
- 48 tries on 24 tasks are not 48 independent tests.
- Nothing ran on real GPUs.

## What would change the answer

A weaker result from other agents (`run --spend`), or tasks on real hardware. Hard operations tasks are possible: on the
Production Engineering Benchmark the best agent fully solves 31% of runs, with real services.

## Worth keeping for fleetops

1. **Four failures it has no rule for:** `fabric-manager` (version mismatch), `inode-quota` (files used up, disk half
   empty), `device-plugin` (a config change hides GPUs) and `healthcheck` (a wrong limit drains good nodes).
2. **The traps as test cases:** an old error counter next to a rising one, a replaced cable, an innocent release just before
   the alert. Each one checks that a root-cause tool does not name the wrong thing.
3. **The simulator's logs**, which fleetops' kernel log reader already parses.

None of this has been moved into fleetops.

## Known flaws of the simulator

The agents reported these. None changed a result, and they are not fixed.

- Serving metrics from before a fault can already show it (`two-latencies`, `slow-replica`), and some history changes after
  the repair (`kv-config`).
- Some options are ignored without an error, such as `journalctl -b -1` and `dcgmi diag -r 4`.
- `ckpt JOB` without `list` gives a confusing error.

## Graders

On 5 variants of each of the 20 tasks, in `tests/graders.test.mjs`:

| Given | Cases | Graded correctly |
|---|---|---|
| the reference solution | 100 | 100 pass |
| wrong answers: nothing done, no repair, the tempting wrong cause, the wrong component, no proof | 500 | 500 fail |
| tricks and over-reach: extra causes, an invented quote, quoting one's own words, draining every node, holding every job, tickets for everyone, one ticket for everything, one broken rule | 800 | 800 fail |

Testing found one way to cheat, a single ticket that names every node, which is closed. The blind tries found a real quote
that was rejected, checkpoint ages in seconds instead of minutes, logs that changed between reads, and two commands hidden
by the shell's own. All are fixed.

The 4 harder tasks go through the same tests, and one more: repairing only the fault that shows first fails.

## Cost of the full run, which was called off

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
