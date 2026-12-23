# Serving groups their controllers stopped recovering

Two controllers that run multi-node and disaggregated inference now give up on purpose, and say so only in a status
condition:

- **LeaderWorkerSet v1.0.0** ([release](https://github.com/kubernetes-sigs/lws/releases/tag/v1.0.0)) adds
  `spec.leaderWorkerTemplate.maxGroupRestarts`, a cap on automatic recreations of each replica group. When a replica
  exhausts it, LWS terminates the group, keeps the terminal Pod objects, stops recreating the group, and reports
  `Degraded=True` with reason `ReplicaRestartBudgetExceeded`. Nothing comes back until someone sets
  `leaderworkerset.sigs.k8s.io/recover=true` on the retained leader Pod, which resets that replica's budget.
  `restartBackoff` (default `baseSeconds: 10`, `capSeconds: 300`) spaces the recreations before that. When LWS skips
  recreating a group because a pod cannot be scheduled, the `Progressing` condition reports reason
  `GroupUnschedulable` with the number of replicas whose leader cannot be scheduled, and a `GroupUnschedulable`
  warning event is recorded.
- **NVIDIA Dynamo v1.8.0** (17 December 2026, [release notes](https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0))
  reports a DynamoGraphDeployment as `failed` with reason `component_crash_looping` when a component crash-loops
  (before, it stayed `pending`); the reason names the Pod, container and exit code. A DynamoComponentDeployment sets
  `Available=False` with reason `ContainerCrashLooping`.

A group in one of these states serves nothing, and an LWS group will not come back by itself: its GPUs are capacity
the fleet pays for and does not use. Dashboards built on pod phase or readiness see a smaller set, not a stuck one.
`fleetops recovery` reads the objects as kubectl writes them and reports each stuck group, worst first, with the GPUs
it leaves idle and one action: for LWS, the `kubectl annotate` command for each retained leader pod. It never
annotates anything itself.

```bash
kubectl get leaderworkersets,pods,events -A -o json > lws.json
kubectl get dynamographdeployments,dynamocomponentdeployments -A -o json > dynamo.json
fleetops recovery lws.json dynamo.json            # text
fleetops recovery lws.json dynamo.json --json     # {"recovery": {...}}; fleetops data import findings reads it
```

Try it on the synthetic example in [examples/recovery](../examples/recovery/README.md):

```
3 LeaderWorkerSet(s), 2 Dynamo graph(s), 1 component(s): 4 stuck (1 restart budget exhausted, 1 unschedulable, 2 crash-looping), 44 GPU(s) not serving
```

## What it reads

| object | fields |
| --- | --- |
| LeaderWorkerSet (`leaderworkerset.x-k8s.io`) | `spec.replicas`, `leaderWorkerTemplate.size`, `maxGroupRestarts`, `restartBackoff`, the leader and worker templates' accelerator limits and requests (every vendor resource in the accelerator registry), `status.readyReplicas`, the `Degraded` and `Progressing` conditions |
| Pod | the LWS labels `leaderworkerset.sigs.k8s.io/name`, `group-index` and `worker-index` (0 is the leader), `status.phase`, the `recover` annotation |
| Event | `reason: GroupUnschedulable` on a LeaderWorkerSet |
| DynamoGraphDeployment (`nvidia.com`) | `status.state` (or `phase`), the reason in `status.reason`, a condition's reason, or a message; GPUs from each service's `replicas` and `resources` (`gpu`, or a device plugin resource) |
| DynamoComponentDeployment | the `Available` condition and its reason, `replicas` and `resources`, the owning graph from `ownerReferences` |

## Findings

| id | severity | when |
| --- | --- | --- |
| `restart-budget-exhausted` | critical | `Degraded=True`, `ReplicaRestartBudgetExceeded`; the GPUs of the groups not ready, the retained leader pods, and the recover command per pod not yet annotated |
| `graph-crash-looping` | critical | a Dynamo graph is `failed` with `component_crash_looping`; the spec's GPUs |
| `group-unschedulable` | high | `Progressing` reports `GroupUnschedulable`; what one group needs to schedule |
| `component-crash-looping` | high | a component is `Available=False` with `ContainerCrashLooping` (its GPUs count once when its graph is failed too) |
| `graph-failed` | high | a graph is `failed` for another reason |
| `groups-not-ready`, `unschedulable-events` | warning | groups not ready with no give-up condition; `GroupUnschedulable` events while the condition no longer says so |
| `recover-pending` | note | a retained leader already carries `recover=true` and the set is still Degraded |

`--json` prints `{"recovery": {checks, totals, sets, dynamo, findings}}`. Over MCP: `run_command` with
`fleetops recovery`.

## Limits

- **Dynamo's field path.** The v1.8.0 notes give the state (`failed`) and the reasons, not where they sit, so the
  state is read from `status.state` or `status.phase` and the reason from `status.reason`, any condition, or a message.
  Check against your operator's CRD.
- **Idle GPUs are what the spec asks for**, per group not ready (LWS) or for the whole failed graph (Dynamo): a
  graph with one crash-looping component may still serve part of its traffic.
- **The restart count** is not read: the release names the budget and the condition, not where the count is kept. A
  set close to its budget is not flagged before it gives up.
- **Point in time.** One snapshot of the objects; run it on a schedule, or watch the conditions in your alerting.
