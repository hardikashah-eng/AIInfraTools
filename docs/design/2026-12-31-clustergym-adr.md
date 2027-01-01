# ADR: clustergym simulates the cluster and grades without a model

Date: 2026-12-31. Status: proposed (draft PR). Context: a test of whether leading agents
already handle common GPU cluster failures. Code: [clustergym](../../clustergym/README.md).

## Decision

1. **A simulator with state and a clock**, not replayed telemetry or a small real cluster. An agent's actions must have
   consequences, and a fault must be able to come back.
2. **Four deterministic checks, all required.** No model judges a report. Causes come from a public list, and evidence is a
   quote that must match printed output.
3. **The state is checked an hour of cluster time after the report**, so hiding a symptom does not pass.
4. **Its own small runner**, with the key, the model and the spending limit held by a proxy outside the agent's container.
5. **Its own folder**, with nothing shared with the other tools except one test that borrows fleetops' log reader.

## Consequences

- A run is repeatable and cheap, and needs no GPU.
- The simulator is only as real as its author's knowledge. Nothing here shows how an agent does on real hardware.
- A report that is right in words but not in the listed code or component fails. Second true names are accepted where the
  blind tries showed a real ambiguity.
- Task names, seeds and causes are public in this repository. Scores on them stop meaning much once models train on them. A
  lasting benchmark would need private tasks.
- If the answer is stop, the folder can be deleted without touching anything else.

## Alternatives

- **Replay fleetops' synthetic incidents.** Cheapest, but there is nothing to act on, so it tests diagnosis only.
- **kind plus a Slurm container.** More real for Kubernetes and Slurm, still fake for GPUs, fabric and power, and minutes
  slower per try.
- **Harbor**, which Forge uses. It would fit a larger version. It was not installed here because it needs approval as a new
  dependency. Moving the tasks to its format is mostly packaging.
- **A model as judge.** Handles free text, but can be talked round and is not repeatable.

## Outcome (2026-12-31)

Stop. One Claude model passed 47 of 48 free tries, 8 of them on harder tasks. The paid run with three agents was called off.
Numbers and limits: `clustergym/docs/RESULTS.md`.
