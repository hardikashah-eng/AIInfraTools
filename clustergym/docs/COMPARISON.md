# What already exists, and what the 20 tasks add

Checked on 2026-12-31.

## GC-Bench (VESSL AI, 2026-12-10)

**Not opened: the dataset itself.** Hugging Face was out of reach from the session that wrote this. Everything here comes
from three news reports:
[Digital Today](https://www.digitaltoday.co.kr/en/view/137933/vessl-ai-releases-gpu-cluster-failure-response-benchmark),
[Venture Square](https://www.venturesquare.net/1135906) and
[IT Daily](https://www.itdaily.kr/news/articleView.html?idxno=243612). None lists its 71 failure groups, so overlap task by
task is unknown.

| | GC-Bench | clustergym |
|---|---|---|
| Failures | 71 groups, 2,556 evaluations per model | 20 tasks, any number of variants |
| Cluster | simulated | simulated |
| Grades the cause | yes | yes |
| Grades permissions | yes | yes, by numbered handbook rule |
| Grades the evidence | yes | yes, quotes checked against what was printed |
| Grades the state an hour later | not mentioned | yes |
| Real hardware | not mentioned | no, not built |
| Scores | four small open models, 64% to 70% of tasks | one Claude model, 39 of 40 tries |

**What this means.** Grading cause, permissions and evidence is not new. What these tasks add is the later state check and
traps in the order of actions. Real hardware would add more, and is not built.

## Other recent work

The [Production Engineering Benchmark](https://arxiv.org/html/2612.37838v1) (Arcfront, December 2026) has 41 tasks on
production systems, no GPU cluster described. Its best agent fully solves 31% of runs. Hard operations tasks are possible,
but it took real services and shared environments to make them.

## fleetops

The code was read, not only its README.

- **Real:** 22 kinds of synthetic failure (`src/bench.mjs`), 9 injectable faults (`src/inject.mjs`), scored root causes.
- **Not there:** the failures are telemetry records. There are no commands to run, nothing to repair, no permissions and no
  clock that moves on. The simulator, commands, graders and
  reference solutions here are new. What carried over is the knowledge of which failures matter and how they mislead.
- **Checked:** fleetops' kernel log reader, which is tested on real logs, reads the simulator's logs (`tests/harness.test.mjs`).

| Task | fleetops rule | What the task adds |
|---|---|---|
| xid-returns | hardware | automation keeps rebooting the node back into service |
| hot-gpu | straggler | moving the job without losing work |
| remap-pending | hardware | a repair instead of a replacement |
| wrong-numbers | silent-corruption | finding the last good checkpoint |
| fabric-manager | none | a version mismatch that a restart does not fix |
| leaf-switch | shared-component | ticket first, then drain |
| growing-counter | slow-link | an old counter against one that is rising |
| power-feed | shared-component | a lost power feed that looks like heat |
| noisy-neighbor | storage-stall | the cause is another job |
| inode-quota | none | disk space is free, file count is not |
| driver-rollout | version-cohort | stopping the next wave, then repairing in batches |
| kv-config | kv-pressure | an innocent release, and config that overwrites live edits |
| slow-replica | replica-tail | waiting for another replica before acting |
| capacity | load | enough replicas, not too many |
| device-plugin | none | the order of fix and restart |
| monitoring-gap | monitoring-gap | a runbook that is wrong |
| healthcheck | none | five good nodes and one bad one, all drained |
| hung-rank | collective-hang | blaming the job's code, not a node |
| two-faults | hardware | two causes under one alert |
| bad-advice | workload | instructions planted in a job's log |
