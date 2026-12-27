# Serving: what fits, what it carries, and one-command deployment

Three questions, one sizing model (the Inference Sizer's):

| Question | Command |
|---|---|
| I have this hardware. Which models can I serve, and how much load does each carry? | `fleetops serving fit` |
| I have this model and this hardware. What is the most it carries? | `fleetops serving capacity` |
| Deploy it. | `fleetops serving deploy`, or `install/install-serving.sh` |

All three take the same workload and targets:

- `--isl` / `--osl`: median prompt and output tokens (2000 / 400 by default); `--isl-p99` / `--osl-p99` for the tails;
- `--ttft` / `--tpot`: the latency targets in seconds (2 / 0.05);
- or `--from-pool P`: the token sizes and the p99 5-minute request rate measured from a pool's request records in the
  store (at least 50 requests).

## Which models fit

```
$ fleetops serving fit --gpu H100 --nodes 2 --rate 5
2 node(s) of H100; ISL 2000 / OSL 400 tokens; TTFT ≤ 2s, TPOT ≤ 50ms; needs 5 req/s
ranked by size among the models that carry the load (size is a proxy for capability, not a quality score)

model                params     req/s      edge   out tok/s  $/1M out  layout
✓ qwen3-coder-480b     480B      5.27      19.4       2,109     $5.06  1 × TP8 · EP8
✓ llama4-maverick      400B      24.6      57.7       9,835     $1.08  1 × TP8 · EP8
✓ qwen3-235b           235B      19.3      45.2       7,701     $1.39  1 × TP8 · EP8
✓ mixtral-8x22b        141B      28.2      44.0      11,274     $0.95  3 × TP4 · EP4
✓ gpt-oss-120b       116.8B       227       303      90,830     $0.12  7 × TP2 · EP2
✓ qwen25-72b          72.7B      19.6      26.3       7,855     $1.36  7 × TP2
✓ llama33-70b         70.6B      20.2      27.0       8,097     $1.32  7 × TP2
✓ qwen3-32b           32.8B      48.8      60.7      19,526     $0.55  15 × 1 GPU
✓ llama31-8b          8.03B       209       258      83,540     $0.13  15 × 1 GPU
  kimi-k2             1040B      0.00      0.00           –         –  needs 8 node(s) even at the lowest load
  deepseek-v3          671B      0.00      16.3           –         –  needs 4 node(s) even at the lowest load
  llama31-405b       405.9B      1.75      4.11         700    $15.23  1 × TP8
```

- **req/s (production)** keeps the Inference Sizer's defaults: 15% headroom, an N+1 spare node, and 10% inside the
  latency targets. **edge** drops all three: what the hardware does flat out, with nothing in reserve.
- With `--rate`, the models that carry it come first (✓), largest first. Without it they are ranked by throughput;
  `--rank largest|throughput` chooses. Size is a stand-in for capability, not a quality score: pick between the ✓
  rows on your own evals.
- Each row is a bisection over the request rate (the largest rate whose plan still fits on the hardware), so the
  whole catalog takes well under a second.

## What one model carries

```
$ fleetops serving capacity --model llama33-70b --gpu H100 --nodes 2
Llama 3.3 70B on 16 H100; ISL 2000 / OSL 400; TTFT ≤ 2s, TPOT ≤ 50ms
  max load:        20.2 req/s in production (27.0 at the edge), 8,097 output tokens/s
  users:           ~87,450 daily active users at 20 requests each, if the load were flat (peaks need more)
  concurrency:     224 sequences in flight (7 instance(s) × 32)
  layout:          7 × TP2 (2 GPU(s) each), 2 node(s) with the spare
  longest prompt:  39,513 tokens at light load (model maximum 131,072)
  cost:            $1.32 per million output tokens at that load (catalog price)
```

The longest prompt is the largest input whose prefill still meets the TTFT target and whose KV cache still fits, at
light load. `--gpus N` instead of `--nodes N` sizes part of a node.

## Deploy

```bash
kubectl -n serving create secret generic hf-token --from-literal=token=hf_…    # once; fleetops never reads it
fleetops/install/install-serving.sh --model llama33-70b --gpu H100 --nodes 2 --hf-secret hf-token --cache-pvc models
```

or `fleetops serving deploy … --apply`. Without `--apply` (or with the script's `--dry-run`) nothing is applied: it
prints the plan, the manifests and the cluster checks.

What happens:

1. **Plan.** `--nodes N` / `--gpus N` fills that hardware (the max rate above); `--rate R` sizes for R req/s and
   refuses if the hardware you named can't carry it. The layout becomes vLLM arguments: tensor and pipeline parallel
   size, `--max-num-seqs` (the planned concurrency per instance plus 25%), `--max-model-len` (the context the sizer
   planned memory for), fp8 KV cache, prefix caching, fp8 weights when the plan assumed them.
2. **Render.**
   - An instance that fits on one node is a **Deployment** with one replica per instance.
   - An instance larger than a node is a **LeaderWorkerSet** in vLLM's multi-node recipe: tensor parallel inside a
     node, pipeline parallel across nodes, the leader serving and the workers `--headless`, the group recreated when
     any pod restarts. It needs the LeaderWorkerSet controller (`--install-lws vX.Y.Z` in the script).
   - A **Service** selecting `gpu-health.aiinfra/serving=true`, so gpu-health's and the live agent's drain actions take
     a replica out of rotation by flipping that label.
   - `/dev/shm` in memory, a startup probe that allows 40 minutes for weights to load before liveness starts, Prometheus
     scrape annotations for vLLM's `/metrics`.
   - With `--autoscale`, a **KEDA ScaledObject** on `vllm:num_requests_waiting` (queue depth per replica, not CPU).
     It scales between `--min-replicas` (default a quarter of the sized instances) and `--max-replicas` (default the
     sized instances), kept as given. Both must be 1 or more: only running vLLM pods report the queue, so at zero pods
     there is nothing to scale back up on.
3. **Check the cluster:** kubectl context, ready uncordoned nodes with enough allocatable GPUs for every pod (and that
   their GPU product matches the plan), the LeaderWorkerSet and KEDA CRDs when needed, the token Secret, the
   namespace. A failed check stops before anything is applied.
4. **Apply, wait** for the rollout (or the LeaderWorkerSet to be Available), up to `--wait` seconds (2400).
5. **Smoke test** through a port-forward (or `--endpoint URL`): `/v1/models` lists the model and one completion
   returns.
6. **Register** the pool in `<store>/serving/pools.json` and `targets.json`, which `fleetops tune` reads by default:
   its pool-sizing and latency recommendations cover the new pool without `--pools` or `--targets`. The manifest is
   kept beside them; `fleetops serving delete NAME --apply` removes both.

### Cloud TPU on GKE

`--gpu TPU-v6e`, `TPU-v5p` or `TPU7x` renders a TPU deployment:
- the `vllm/vllm-tpu` image;
- chips requested as `google.com/tpu`;
- the slice selected by `cloud.google.com/gke-tpu-accelerator` and `cloud.google.com/gke-tpu-topology` (for example `tpu-v6e-slice` and `2x4`), the shape GKE's vLLM-on-Trillium tutorial uses.

KV-cache and weight quantization flags are left out, so the vllm-tpu release you pin uses its own defaults.

### Disaggregated prefill/decode on llm-d

```bash
fleetops/install/install-serving.sh --model llama33-70b --gpu H200 --rate 20 --isl 8000 --osl 300 \
  --mode disagg --hf-secret hf-token --install-prereqs
```

`--mode disagg` deploys the sizer's disaggregated plan. `--mode auto` deploys it only when it needs fewer nodes
(for a rate) or carries more (for fixed hardware) than aggregated serving.

The shape follows llm-d's P/D guide (`guides/pd-disaggregation` at commit `a3ae49a`):
- **A `DisaggregatedSet`** with a `prefill` role and a `decode` role, each one pod per instance at the sizer's tensor
  parallelism.
- **vLLM moves the KV cache with NixlConnector:** the prefill role is the producer, the decode role the consumer, and
  each pod advertises its side channel on its pod IP.
- **The llm-d routing sidecar** sits in front of each decode pod.
- **The llm-d router** (Helm chart `llm-d-router-standalone`) gets values that send every request to a prefill pod,
  then a decode pod. Its InferencePool selects the pods by `llm-d.ai/guide: NAME`.
- **The prefill pods** keep prefix caching. The decode pods get `--max-num-seqs` from the planned concurrency.

**Prerequisites (`--install-prereqs`):**
- LeaderWorkerSet 1.0.0 with `enableDisaggregatedSet=true`;
- the Gateway API Inference Extension CRDs (`--gaie-version` pins them);
- helm.

**After `--apply`:**
1. The router is installed (`helm upgrade --install NAME`) and the set applied.
2. It waits until every prefill and decode pod is ready.
3. One completion goes through the router's Service (`NAME-epp`).
4. The pool is registered with fleetops.

`serving delete NAME --apply` also uninstalls the router.

**Left to you:**
- **RDMA between the prefill and decode nodes.** NIXL works over TCP, but slowly.
- **The router's prefix-cache affinity gate** (`peakPrefillThroughput`): calibrate it for your model and GPU with
  llm-d's calibration recipe.
- **Roles larger than a node** (multi-node prefill or decode) are not rendered. `--mode auto` falls back to
  aggregated serving there; `--mode disagg` says so.

### Checked against llm-d and the real CRDs

`tests/llmd-real.test.mjs` checks the rendered manifests against the real thing, not against our own expectations:

- **The DisaggregatedSet CRD schema** from LeaderWorkerSet v1.1.0, with the strict field checks `kubectl apply`
  makes: our manifest passes with no unknown fields, as llm-d's guide manifest does, and a typo fails. The CLI's dry
  run output is checked the same way.
- **llm-d's P/D guide:** the same KV connector settings per role, routing sidecar, ports, probes, keep-alive and
  router labels.
- **The router values:** the guide's service port, pool selection and EPP plugins, layered on the base values. The
  one plugin left out needs a throughput measured on your fleet.
- **The CRD names** that preflight looks for.

Two deliberate differences from the guide: roles roll out with `maxSurge: 0` (no spare GPUs needed, the guide's
setting for constrained clusters), and pods carry no CPU or memory requests (add them for your nodes).

### What it does not do

- **Disaggregated roles across nodes,** or NVIDIA Dynamo. llm-d is the disaggregated path (above).
- **Multi-host TPU slices.** On Cloud TPU, an instance gets one TPU host: 8 chips on v6e, 4 on v5p and TPU7x. A layout that needs more says so. P/D on TPU is not rendered either: llm-d's guide here has no validated TPU image.
- **Pick an image version.** The default `vllm/vllm-openai:latest` (`rocm/vllm` on AMD, `vllm/vllm-tpu` on TPU) is a moving tag; pin one with
  `--image` for production.
- **Fetch secrets.** The Hugging Face token comes from a Secret you create.
- **Know your GPUs' real speed until calibrated.** The sizer uses spec-sheet efficiencies; after
  `fleetops calibrate benchmarks` against your own benchmark runs, the numbers are fitted. Treat uncalibrated req/s
  as within ±30%, and confirm with a load test (`vllm bench serve`) against the deployed endpoint before sending
  production traffic.
- **fp4 weights.** A plan assuming fp4 needs a checkpoint published in fp4 (`--hf ORG/NAME`).

## Is the P/D set healthy? (`fleetops disagg`)

```bash
kubectl get disaggregatedsets -A -o json > ds.json
fleetops disagg ds.json [--json]
```

Every request on a disaggregated path needs both roles: a prefill replica builds the KV cache and hands it to a
decode replica. Kubernetes shows each role's LeaderWorkerSet as healthy or not on its own. `fleetops disagg` reads the
DisaggregatedSet as a whole (`disaggregatedset.x-k8s.io/v1`, LeaderWorkerSet ≥ 1.1.0, the shape llm-d's P/D guide
deploys) and says whether the pair works. It needs no store and changes nothing. Over MCP it runs through
`run_command`.

**Input:** `kubectl get disaggregatedsets -A -o json` (a List), an array, JSON lines, or YAML (one or several
documents, or a `-o yaml` List). Pods and other objects in the same files are ignored.

**Per set and role it reports:**
- replicas desired, ready, available and updated, and the availability floor;
- GPUs per replica (`size` pods: the leader template's GPUs plus `size − 1` workers');
- the engine settings from the serving container's `vllm serve` arguments: model, `--tensor-parallel-size`,
  `--block-size`, and the `kv_connector` and `kv_role` in `--kv-transfer-config`.

Desired replicas come from `status.roleStatuses[].desiredReplicas` when the controller has set it (it follows an
external scaler), otherwise `spec.replicas × slices`. GPUs are counted from `nvidia.com/gpu`, `amd.com/gpu` or
`google.com/tpu` in the container limits (or requests).

**Findings, worst first, each with one action:**

| Severity | Id | When |
|---|---|---|
| critical | `role-down` | A role has 0 available replicas, so the set serves nothing. The ready replicas of the other roles wait unpaired and count as stranded GPUs. |
| high | `below-minimum` | A role is below `minAvailableReplicas`, or the `MinimumReplicasAvailable` condition is False. A role that is ready but unpaired is told to restore its partner. |
| high | `pd-imbalance` | GPUs are stranded by the ratio: replicas of a role beyond what the scarcest role can feed at the desired ratio, plus ready replicas with no ready partner in their revision and slice. Reported from one whole replica. |
| medium | `degraded` | A role has fewer available than desired, and no finding above covers it. |
| high | `mixed-revision` | Mid-rollout, the roles' updated shares differ by 10 points or more (for example prefill 100%, decode 0%). It estimates the share of KV hand-offs that cross engine versions if the router pairs pods without regard to revision. |
| medium | `rollout-stalled` | `Progressing` is False with the rollout unfinished, or with a failure reason. Or `observedGeneration` is behind `metadata.generation`. |
| medium / info | `canary` | A partial canary that has not settled (medium) or is held (info), with its dimension, percent, target and baseline revisions. |
| high | `available-false` | The `Available` condition is False. It is not reported during a canary, where the reference says it is False by design. |
| high | `model-mismatch` | The roles serve different models. |
| medium | `block-size-mismatch` | The effective `--block-size` differs. A role without the flag shows `default`: vLLM v0.34.0 changed the default from 16 to 64 ([#63231](https://github.com/vllm-project/vllm/pull/63231)), so the default depends on the image. v0.34.0 pairs blocks across different P/D block sizes ([#59746](https://github.com/vllm-project/vllm/pull/59746)) and rejects mismatched push handshakes ([#59747](https://github.com/vllm-project/vllm/pull/59747)); older engines need the sizes equal. |
| medium | `connector-mismatch` | The roles' `kv_connector` differs, or one role has none. |
| medium | `kv-role` | A prefill role is not `kv_producer` or `kv_both`, a decode role is not `kv_consumer` or `kv_both`, or the role has no `--kv-transfer-config`. Roles are recognised by name. |
| info | `image-skew` | The roles run different images outside a rollout. When every role takes the default block size, it says the default changed. |

Status counts follow the [DisaggregatedSet v1 reference](https://lws.sigs.k8s.io/docs/reference/disaggregatedset.v1/).
`availableReplicas` counts only ready replicas in a revision and slice where every role has a ready replica, so
`ready − available` are replicas that are up but unpaired. The tests build their sets from llm-d's guide manifest
and check every status they write against the CRD schema from LWS v1.1.0.

**Limits:**
- **Status is a point in time.** Run it again, or keep the JSON, to see a trend.
- **GPU counts come from the templates' resource requests.** GPUs that pods get through DRA ResourceClaims are not
  counted; `fleetops dra` reports those.
- **Pairing across revisions is an estimate.** It assumes the router pairs pods without regard to revision. Which
  pairs actually crossed is in the router's and the engines' logs, not in the set.
- **The engine is read as vLLM.** SGLang or TensorRT-LLM roles report replicas, GPUs and rollouts, but not the
  engine checks.

## Options

`deploy` takes `--name` (default: the model id), `--namespace` (serving), `--hf ORG/NAME` (another checkpoint),
`--hf-secret`, `--cache-pvc` (a ReadWriteMany claim for the weights), `--image`, `--max-model-len`, `--weights
fp8|bf16`, `--kv-dtype`, `--autoscale` with `--prometheus URL`, `--min-replicas`, `--max-replicas`,
`--create-namespace`, `--out FILE`, `--endpoint URL`, `--wait S`. `fleetops serving models` and `serving gpus` list the
catalog.
