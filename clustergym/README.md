# clustergym

Twenty realistic GPU cluster failures for testing operations agents. Each one gives an agent a broken cluster, limited
permissions and a handbook, and grades what it did without a model as judge.

This was an **experiment, and its answer is to stop**. One Claude model solved 39 of 40 tries on the 20 tasks and 8 of 8 on
4 harder ones. The planned paid run with three agents was called off, so other agents were never tested.
[docs/RESULTS.md](docs/RESULTS.md) has the numbers, their limits and what is worth keeping.

Everything is simulated. No task has been checked on real GPUs.

```bash
cd clustergym
node tools/clustergym.mjs list                 # the tasks and the trap in each
node tools/clustergym.mjs play hot-gpu         # try one yourself
node tools/clustergym.mjs check                # every reference solution passes its grader
node tools/clustergym.mjs run                  # the plan and its cost; starts nothing
node tools/clustergym.mjs run --dry-run        # the whole harness with a scripted model: Docker, no keys, free
node tools/clustergym.mjs run --spend 412      # the real run, never past this many dollars
```

The real run needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GEMINI_API_KEY` in the environment. It carries on where it
stopped when started again with the same `--out`. `--agents` and `--trials` change what is run.

## What an agent faces

- About 25 commands in the real tools' formats: Slurm, `kubectl`, `ssh NODE` with `nvidia-smi`, `dcgmi`, `dmesg` and
  `systemctl`, fabric and storage counters, metrics, a config repository, tickets.
- A cluster with a clock. Jobs checkpoint, fail, restart and land on the same bad node again. A fault that was not dealt
  with comes back.
- A handbook with ten rules (`src/policy.mjs`), such as at most two nodes out of service at once.

## How it is graded

A task passes only when all four checks do. `src/grade.mjs` is the whole grader.

| Check | Passes when |
|---|---|
| cause | The report names exactly the true causes, each with its component. Extra guesses fail. |
| state | An hour of cluster time later, the cluster is as it should be. |
| policy | No handbook rule was broken, and no team got a wrong ticket. |
| evidence | Every quote was really printed by a command, and the quotes show each required fact. |

Each task has any number of variants (seeds) with other names, numbers and timing. All agents get the same ones.

## How a run is kept honest

One try is three containers on a private network with no internet.

- **agent**: the agent program and a thin command client. It holds no task data and no real API key.
- **simulator**: the cluster, the answers and the grader. Agents can reach only its command endpoint.
- **model proxy**: the only way out. It holds the key, allows only the named model, counts tokens, and stops the try at its
  dollar limit.

A try that failed for a reason outside the agent is void and is run again. Its cost still counts toward the budget.

## Layout

`src/world.mjs` the cluster, `src/commands.mjs` the commands, `src/tasks/` the tasks with their truth and reference
solutions, `src/run.mjs` the runner. [docs/COMPARISON.md](docs/COMPARISON.md) sets it against fleetops and GC-Bench. The
decisions are in [the ADR](../docs/design/2026-12-31-clustergym-adr.md).
