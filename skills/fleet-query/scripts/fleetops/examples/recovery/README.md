# Recovery example

Synthetic `kubectl get leaderworkersets,pods,events -A -o json` and
`kubectl get dynamographdeployments,dynamocomponentdeployments -A -o json` output, written from the fields and
reasons the [LeaderWorkerSet v1.0.0](https://github.com/kubernetes-sigs/lws/releases/tag/v1.0.0) and
[NVIDIA Dynamo v1.8.0](https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0) release notes name. Run:

```bash
node fleetops/tools/fleetops.mjs recovery fleetops/examples/recovery/lws.json fleetops/examples/recovery/dynamo.json
```

- `llm-d/deepseek-decode`: group 2 used up `maxGroupRestarts: 3` (Degraded, `ReplicaRestartBudgetExceeded`); its
  leader `deepseek-decode-2` is retained in `Failed`, and the output gives the `recover=true` command for it.
- `llm-d/qwen-prefill`: one group cannot schedule its 2 × 8 AMD GPUs (Progressing, `GroupUnschedulable`, and the
  warning event).
- `serving/llama-70b`: healthy, with a restart budget and a backoff.
- `dynamo/kimi-disagg`: the graph is `failed` with `component_crash_looping`; its decode component is
  `Available=False` with `ContainerCrashLooping` (counted once, with the graph).
- `dynamo/llama-agg`: healthy.
