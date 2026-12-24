# Engine probes

A Kubernetes probe that is wrong for an inference engine fails quietly. The pod is never Ready because the probe
checks port 8000 and SGLang listens on 30000. The kubelet restarts a vLLM pod every 90 seconds because its liveness
probe starts failing long before a 140 GB model has loaded. A LeaderWorkerSet worker never becomes Ready because it
carries the leader's HTTP readiness probe, and the worker serves no HTTP. A busy replica is restarted because its
liveness probe runs a generation that waits behind the queue. Kubernetes linters (kube-score, Polaris) check that
probes exist; they do not know what each engine serves, on which port, or how long it takes to load.

December 2026 made these easier to get wrong: vLLM 0.35 added `/health_generate`, a readiness endpoint that runs a
generation; SGLang 1.0 tightened its startup checks and admin routes; KServe 0.18's agent mirrors the user's
`httpGet` readiness path; llm-d 1.0 manages prefill and decode as one unit with rolling updates, which depend on
readiness and drain being right.

This command reads the manifests a fleet already has and checks every vLLM and SGLang container's startup, readiness
and liveness probes and its termination settings against the engine's serving port, the paths it is known to serve,
and the time it takes to load. It reads files only.

```bash
aiinfra inference probes --profile deploy/ --profile lws.yaml
aiinfra inference probes --profile <(kubectl get deploy,sts,lws,disaggregatedset -A -o yaml) --load-seconds 900 --fail
```

The example ([examples/probes-engines.yaml](../examples/probes-engines.yaml), run by
[examples/probes.sh](../examples/probes.sh)) is a mixed fleet: a vLLM Deployment shaped like vLLM's own Kubernetes
example, whose liveness probe gives up after 90 s with no startup probe; a multi-node LeaderWorkerSet whose worker
carries an HTTP readiness probe; an SGLang Deployment whose readiness probe checks port 8000 and whose liveness probe
runs `/health_generate`; and a decode role from llm-d's P/D guide, whose `--shutdown-timeout=45` outlasts the default
30 s grace period. Three errors, four warnings, one note.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once): Kubernetes manifests in YAML (several documents with `---`) or
JSON: Deployment, StatefulSet, Pod, LeaderWorkerSet, llm-d's DisaggregatedSet (each role by name), KServe pod specs,
or a `kubectl get -o yaml|json` List.

An **engine** is a container that runs `vllm serve`, the `vllm.entrypoints` API server module, `sglang serve` or
`sglang.launch_server` (also inside `sh -c "…"`), or whose image is a vLLM or SGLang image. Sidecars and other
containers are left out; a file with no engine is a usage error (exit 2).

For each engine:

- **serving port**: `--port` in the engine's arguments, else the engine's default: vLLM 8000, SGLang 30000.
- **probes**: `httpGet` (path and port), `tcpSocket`, `grpc`, and `exec` (a `curl`/`wget` URL in the command is read as
  that HTTP check; other exec commands are not judged). A named port resolves through the container's `ports`.
  Missing timings take Kubernetes' defaults (initialDelaySeconds 0, periodSeconds 10, timeoutSeconds 1,
  failureThreshold 3), and the report marks which were defaulted.
- **worker**: a LeaderWorkerSet `workerTemplate` next to a `leaderTemplate` (an LWS of size 1 has only a worker
  template, and that is the serving pod), vLLM `--headless`, `--node-rank` 1 or more, or a container that starts a
  Ray worker or a multi-node `… .sh worker` script without an engine server.
- **load time**: how long the engine takes to load its model and serve. The pod annotation `aiinfra.io/load-seconds`,
  else `--load-seconds`, else 600 s; the report says when it assumed the default.
- **termination**: the pod's `terminationGracePeriodSeconds` (default 30), a `preStop` hook, and vLLM's
  `--shutdown-timeout`.
- **version**: from the tag of a vLLM image (`vllm/vllm-openai:v0.35.0`); other images (llm-d, Dynamo) carry their
  own release numbers and give no vLLM version. NVIDIA's NGC vLLM container (`nvcr.io/nvidia/vllm:25.09-py3`) is
  tagged by its monthly release, `YY.MM`, not by the vLLM inside it, so it gives no version either (known from the
  `nvcr.io` registry, a `tritonserver` name or NGC's `-py3` suffix, the same rule as `inference bom`); the
  `version-unknown` note says so. A `YY.MM` tag with none of those marks (`myco/vllm:24.05`) is still read as written.

## Checks

A probe's budget is `initialDelaySeconds + periodSeconds × failureThreshold`: about how long it can fail before the
kubelet acts.

| id | severity | when |
|---|---|---|
| `liveness-before-load` | error | a liveness probe and no startup probe, whose budget is below the load time: the kubelet restarts the container while the weights load, a restart loop. The advice gives a startup probe that covers the load |
| `startup-budget` | warning | a startup probe whose budget is below the load time |
| `port-mismatch` | error | an HTTP, TCP or exec-URL probe on a port that is not the engine's serving port: never Ready, or restarted |
| `port-unknown` | info | a named probe port that no containerPort defines: unknown, never counted as a pass |
| `worker-probe` | error | a worker with an HTTP probe, or a TCP probe on the engine port: the worker serves no HTTP, so it is never Ready or is restarted |
| `unknown-path` | warning | an HTTP path not in the engine's known list (below), or `/health_generate` on a vLLM image before 0.35 |
| `liveness-on-generation` | warning | a liveness probe on a path that runs a generation (`/health_generate`, `/v1/completions`, `/v1/chat/completions`, `/generate`): under load it times out and a busy, healthy replica is restarted |
| `generation-timeout` | warning | any probe on a generation path with timeoutSeconds below 5 |
| `readiness-missing` | warning | no readiness probe: the pod takes traffic while the model loads |
| `version-unknown` | info | a vLLM image tagged with an NGC container release (`25.09-py3`): the vLLM version is unknown, so `/health_generate` (0.35 and later) is not judged either way. The advice points to NGC's support matrix, which lists the vLLM each release ships |
| `health-generate-available` | info | a vLLM 0.35+ image whose readiness probe is `/health`: `/health_generate` now checks that the engine can generate |
| `grace-period` | warning | vLLM's `--shutdown-timeout` is longer than terminationGracePeriodSeconds (the kubelet kills the engine mid-drain); or, with no shutdown timeout and no preStop hook, a grace period under 60 s |

Workers are judged only by `worker-probe`: their probes do not reach an engine server.

Known paths: vLLM `/health`, `/health_generate` (0.35 and later), `/ping`, `/v1/models`, `/metrics`, `/version`,
`/load`, `/v1/completions`, `/v1/chat/completions`. SGLang `/health`, `/health_generate`, `/get_model_info`,
`/v1/models`, `/metrics`, `/model_info`, `/server_info`, `/generate`, `/v1/completions`, `/v1/chat/completions`. A
path outside the list is "not in the known list", not "missing": a custom build or a wrapper may serve it.

Sources: [Kubernetes probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
(defaults and behaviour), [NGC frameworks support matrix](https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html)
(NGC container releases and what they ship), [pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination),
[vLLM 0.35](https://ai-tldr.dev/releases/vllm-v0-35-0/) (`/health_generate`),
[vLLM's OpenAI-compatible server](https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html),
[SGLang 1.0](https://www.lmsys.org/blog/2026-12-04-sglang-v1), the
[LeaderWorkerSet vLLM example](https://github.com/kubernetes-sigs/lws/tree/main/docs/examples/vllm) (leader and worker
roles), and [llm-d releases](https://github.com/llm-d/llm-d/releases) (shutdown-drained requests map to 503). The
llm-d P/D guide's DisaggregatedSet, vendored in `fleetops/tests/fixtures/real/llm-d/`, is in the tests.

## The report

A table of engines: name (`resource/role/part/container`), engine and vLLM version, serving port, readiness and
liveness (`path:port`, or `worker`), the startup budget against the load time, and the grace period. Then the
findings, worst first, each with its probe, message, advice and source.

The verdict is `failing` (any error), `warnings` or `ok`. `--fail` exits 3 on any error. `--json` returns the whole
report (`kind: aiinfra.inference.probes`); `--out FILE` writes it too.

## Limits

- It reads manifests, not the cluster: it does not run the probes or measure load time. Set `--load-seconds` or the
  annotation from a real start (`aiinfra inference coldstart` estimates one per site).
- Paths are checked against a list of what the engines are known to serve; versions only from vLLM image tags.
- Exec probes without a URL, gRPC probe ports, and probes on sidecars are not judged.
- Readiness gates, PodDisruptionBudgets and the gateway's own health checks (LiteLLM, the Inference Gateway's endpoint
  picker) are not read.
