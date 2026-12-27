# CUDA preflight

An engine image is built against one CUDA version, and it only starts on nodes whose driver and GPU that version
supports. In December 2026 three of the images a serving fleet runs moved at once: vLLM v0.35.0 moved its default
CUDA build from 13.0 to 13.2.1, SGLang 1.0 ships for CUDA 13 only, and llm-d and NVIDIA Dynamo images already sit on
CUDA 13.0 and 13.1. A fleet has node pools bought in different years, on drivers upgraded at different times, so the
same Deployment can start on two pools, run degraded on a third and crash-loop on a fourth. Nothing in Kubernetes
says so before the rollout: the scheduler places the pod by `nvidia.com/gpu`, and the failure is a CUDA error in the
container log.

This command reads the engine manifests and the nodes a fleet already has, and for each engine reports which nodes it
can be scheduled to and whether it starts there, without starting anything.

```bash
aiinfra inference cuda-preflight --profile deploy/ --profile lws.yaml --nodes <(kubectl get nodes -o json)
aiinfra inference cuda-preflight --profile <(kubectl get deploy,sts,lws,disaggregatedset -A -o yaml) \
  --nodes <(kubectl get nodes,resourceslices -o json) --fail
```

The example ([examples/cuda-engines.yaml](../examples/cuda-engines.yaml) against
[examples/cuda-nodes.json](../examples/cuda-nodes.json), run by [examples/cuda-preflight.sh](../examples/cuda-preflight.sh))
is a mixed fleet the week vLLM 0.35 shipped: the vLLM Deployment starts on 4 of its 6 nodes, runs under minor-version
compatibility on two of them, and fails on an A100 pool still on a 570 driver and on a V100; SGLang 1.0 is pinned to
that A100 pool and cannot start at all; the llm-d decode set starts everywhere it may go.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once):

- **Kubernetes manifests**: Deployment, StatefulSet, Pod, LeaderWorkerSet (leader and worker templates told apart),
  llm-d's DisaggregatedSet (each role by name), several in one file, or a `kubectl get -o yaml|json` List. Every
  container that requests `nvidia.com/gpu` or `amd.com/gpu`, whose pod claims DRA devices (`resourceClaims`), or that
  runs an inference engine image, with its image, `env`, and its pod's `nodeSelector` and required node affinity.
- a **profile**: `{name?, image, env?, nodeSelector?, vendor?}`, or a list of them, in JSON or YAML.

`--nodes FILE`, repeatable; a node that appears in several files is merged:

- **`kubectl get nodes -o json|yaml`** with the labels NVIDIA GPU Feature Discovery (and the GPU Operator) sets:
  `nvidia.com/cuda.driver-version.full` (or `.major`/`.minor`/`.revision`, or the older `nvidia.com/cuda.driver.major`/
  `minor`/`rev`), `nvidia.com/cuda.runtime-version.*`, `nvidia.com/gpu.product`, `nvidia.com/gpu.compute.major`/`minor`
  and `nvidia.com/gpu.family`. A node with `amd.com/gpu` allocatable or `amd.com/gpu*` labels is AMD. A node with no
  GPU is not counted.
- **DRA ResourceSlices** from the NVIDIA DRA driver (`gpu.nvidia.com`): the device attributes `driverVersion`,
  `cudaDriverVersion`, `cudaComputeCapability`, `productName` and `architecture`. Slices carry no node labels, so give
  the Node objects too when engines select nodes by label; a node known only from slices matches every selector, and
  the engine says so.
- a **CSV** with the columns `node,pool,vendor,driver,gpu,computeCapability`, and optionally `labels` as `k=v;k=v`.

The node pool is the first of `karpenter.sh/nodepool`, `cloud.google.com/gke-nodepool`, `eks.amazonaws.com/nodegroup`,
`kubernetes.azure.com/agentpool`, `agentpool` and `node.kubernetes.io/instance-type`. **Compute capability** comes
from the labels or DRA attributes; else, as a lower bound, from the GPU family; else from the product name for common
data-center GPUs (V100 7.0, P100 6.0, T4 7.5, A100/A30 8.0, A10/A10G/A40 8.6, L4/L40/L40S 8.9, H100/H200/GH200 9.0,
B200/GB200 10.0, B300/GB300 10.3); else unknown.

## The image's CUDA version

In order, the first that answers:

1. `--cuda IMAGE=VERSION`: the exact image reference, then its repository (so `my/engine=13.0.2` covers every tag).
   `=rocm` marks an AMD image.
2. The container's `CUDA_VERSION`, then `NVIDIA_REQUIRE_CUDA` (`cuda>=12.9 …`), which NVIDIA's CUDA base images set.
3. The tag: `cu130`, `cu128`, `cu12.8`, `cuda13.0.2`, `cuda-13.2`, `-cuda13`, and the major alone, as in
   `lmsysorg/sglang:dev-cu13` ([SGLang install guide](https://sgl-project.github.io/_sources/get_started/install.md):
   "On B300/GB300 (SM103) or CUDA 13 environment, we recommend using the nightly image at
   `lmsysorg/sglang:dev-cu13`"). Two digits from `cu10` up are a major; below it they stay major.minor (`cu92` is 9.2).
   An image with `rocm` in its name is AMD.
4. A short table of images whose tag does not say, each from the project's own notes:

| image | CUDA | source |
|---|---|---|
| `vllm/vllm-openai` v0.35.0 and later | 13.2.1 | vLLM v0.35.0 release notes ([summary](https://daily.rclabs.in/i/vllm-v0-35-0-63cc90)) |
| `lmsysorg/sglang` v1.0.x | 13 (major) | [SGLang v1.0](https://www.lmsys.org/blog/2026-12-04-sglang-v1/) |
| `ghcr.io/llm-d/llm-d-cuda` v0.7, v0.8 | 13.0.2 | [llm-d releases](https://github.com/llm-d/llm-d/releases) |
| `ai-dynamo/vllm-runtime`, `ai-dynamo/sglang-runtime` 1.7.x | 13.0 | [Dynamo compatibility](https://docs.nvidia.com/dynamo/latest/reference/compatibility) |
| `ai-dynamo/tensorrtllm-runtime` 1.7.x | 13.1 | [Dynamo compatibility](https://docs.nvidia.com/dynamo/latest/reference/compatibility) |

Anything else, including vLLM before 0.35 and an image pinned by digest only, is `unknown` until `--cuda` names it.

## Which nodes an engine can be scheduled to

The GPU nodes that match the pod's `nodeSelector` and any one of its required `nodeSelectorTerms` (the expressions of
a term all hold). `In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt` and `Lt` are evaluated. `Gt` and `Lt` compare as the
scheduler does: the node's label value and the one requirement value are each parsed as a base-10 64-bit integer
(`strconv.ParseInt(s, 10, 64)` in `k8s.io/apimachinery`'s `labels.Requirement.Matches`), and a missing label, a value
that does not parse (`580.95`) or other than one requirement value is no match ([Kubernetes API reference,
NodeSelectorRequirement](https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/):
"If the operator is Gt or Lt, the values array must have a single element, which will be interpreted as an
integer"). So the `driver-below-floor` advice, `nvidia.com/cuda.driver.major Gt 579`, takes the old-driver nodes out of
the count once it is applied. A term's `matchFields` are evaluated too, as the scheduler reads them: the node's name
(`metadata.name`) with `In` or `NotIn` and one value; anything else there matches nothing. A term with neither
`matchExpressions` nor `matchFields` matches no node ([Kubernetes API reference,
NodeSelectorTerm](https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity): "A null or empty node
selector term matches no objects"), so an engine whose only terms are empty is scheduled nowhere, and it says so. Any
other expression operator cannot be evaluated: every GPU node is then counted, and the engine says so. A container that requests
`nvidia.com/gpu` or `amd.com/gpu` is limited to nodes of that vendor. Taints, tolerations and preferred affinity are
not read.

## Checks on each node group

Nodes are grouped by vendor, driver, GPU and compute capability. For each group:

| id | status | when |
|---|---|---|
| `driver-below-floor` | blocker | the driver is below the minor-version-compatibility floor of the image's CUDA major: 13.x needs ≥ 580, 12.x ≥ 525, 11.x ≥ 450 (CUDA 13.0 release notes, table 2). The CUDA runtime does not initialize. The action names the toolkit driver to upgrade to, the CUDA forward-compatibility package (`cuda-compat`, data-center GPUs only) as the documented alternative, and the node affinity that keeps the engine off (`nvidia.com/cuda.driver.major Gt 579`). With only the driver's CUDA version known (DRA `cudaDriverVersion`, `nvidia.com/cuda.runtime-version`), a lower major is the same blocker |
| `arch-removed` | blocker | the GPU's compute capability is below what the image's CUDA major supports: CUDA 13.0 removed Maxwell, Pascal and Volta and "supports all NVIDIA architectures from Turing through Grace Blackwell" (7.5 and up); CUDA 12 needs 5.0, CUDA 11 3.5. Driver warnings are left out on such a group: the image cannot run there whatever the driver |
| `vendor-mismatch` | blocker | a ROCm image on an NVIDIA node, or a CUDA image on an AMD node |
| `minor-version-compat` | warning | the driver passes the floor but is below the driver the image's toolkit release shipped with (table 3, Linux: 13.0 580.65.06, 13.0 Update 2 580.95.05, 13.1 590.44.01, 13.2 595.45.04, 13.2 Update 1 595.58.03, and the 12.x rows). The image runs under minor-version compatibility, where PTX built by the newer toolkit cannot be JIT-compiled: kernels an engine compiles at runtime (FlashInfer's JIT, Triton) fail with `CUDA_ERROR_UNSUPPORTED_PTX_VERSION`. A version between rows takes the newest row at or below it |
| `toolkit-driver-unknown` | unknown | the driver passes the floor, but there is no toolkit row for the image's CUDA version (a major-only version such as SGLang 1.0's 13, or a release newer than the table), and the driver is below the newest row of that major |
| `cc-unknown`, `driver-unknown`, `image-cuda-unknown`, `cuda-major-unknown` | unknown | the evidence is missing: never counted as a pass |
| `rocm-not-checked` | unknown | a ROCm image on an AMD node: ROCm driver and gfx-target compatibility are not checked |

Driver versions compare numerically per component, so the DRA driver's `580.95.5` equals the labels' `580.95.05`.

## The report

Engines come worst first, each with the nodes it can be scheduled to and how many of them it starts on (ok or
warning), fails on (blocker) and cannot tell (unknown), and its node groups with each finding and one action. Then,
across the fleet:

- **Rollouts that would half-fail**: an engine that starts on some of its nodes and fails on others. The scheduler
  will spread replicas across both, so the rollout looks partly healthy. Pin the engine to the nodes it starts on, or
  upgrade those drivers first.
- **Driver upgrade**: the driver that clears every driver blocker (the x.0 toolkit driver of the highest CUDA major
  blocked), and the one that clears every driver finding (the highest toolkit driver any engine needs), each with the
  NVIDIA nodes below it.

The verdict is `blocked`, `warnings`, `unknown` or `ok`. `--fail` exits 3 when any engine is blocked on a node it can
be scheduled to. `--json` returns the whole report; `--out FILE` writes it too.

Sources: [CUDA 13.0 release notes](https://docs.nvidia.com/cuda/archive/13.0.0/cuda-toolkit-release-notes/index.html)
(tables 2 and 3, supported and removed architectures), [CUDA 13.2 Update 1 release notes](https://docs.nvidia.com/cuda/archive/13.2.1/cuda-toolkit-release-notes/index.html)
(the 13.1 and 13.2 driver rows), and the image sources in the table above.

## Limits

- It checks what the release notes say about drivers and architectures, not kernels, libraries or models. A node
  group reported ok can still fail on a missing kernel for its GPU; run a staged startup on each node group.
- ROCm compatibility is not checked; AMD node groups running ROCm images are reported `unknown`.
- Taints, tolerations, preferred affinity, resource fit and DRA device selectors are not evaluated: the node set is
  where the pod may go by label, not where it will.
- Windows drivers, and the forward-compatibility package's own supported-driver ranges, are not modelled.
- The known-image table is short and dated; anything not in it is `unknown` until `--cuda` names it.
