# ngc-preflight: what an NGC container ships, and what its next release changes

NVIDIA's NGC framework containers for vLLM and SGLang are tagged by month: `nvcr.io/nvidia/vllm:26.12-py3`,
`nvcr.io/nvidia/sglang:26.12-py3`. The tag names the container release, not the engine inside it, so a fleet on NGC
images cannot tell from its own manifests which vLLM or SGLang it runs. The upstream upgrade checks
([vllm-preflight](vllm-preflight.md), [sglang-preflight](sglang-preflight.md)) and advisory matching
([bom](bom.md)) then see an unknown version. NGC releases also carry changes and known issues that no upstream
changelog lists: the 26.12 containers move to Ubuntu 26.04 and Python 3.14, and the vLLM notes list workarounds for
DGX Spark, Jetson and NVFP4 MoE models on B200/B300.

`aiinfra inference ngc-preflight` reads the manifests a fleet already has. For each NGC vLLM or SGLang container, it
names the engine version NVIDIA's release notes list for that release and gives the upstream preflight to run next,
with its `--from` and `--target`. It then checks the target release's documented known issues against the
container's arguments, environment, volume mounts, init containers and node targeting. It never starts or contacts
anything.

```bash
aiinfra inference ngc-preflight --manifest <(kubectl get deploy,sts,lws,jobs -A -o yaml) --target 26.12
aiinfra inference ngc-preflight --image nvcr.io/nvidia/vllm:26.10-py3 --json
```

Moving a vLLM container from 26.10 to 26.12 moves the engine from 0.31.0 to 0.35.0, not to 0.36 (the upstream release
of 25 December 2026). The follow-up is therefore
`aiinfra inference vllm-preflight --profile FILE --from 0.31 --target 0.35`.

The example ([examples/ngc-fleet.yaml](../examples/ngc-fleet.yaml), run by
[examples/ngc-preflight.sh](../examples/ngc-preflight.sh)) is synthetic. It has an NVFP4 model on B200 nodes that
installs a CPython 3.12 wheel at start, a Nemotron Nano V3 NVFP4 model on DGX Spark (GB10) with a python3.12
`PYTHONPATH`, SGLang with MTP on Nemotron 3 Super, and an unpinned `latest` tag. It reports three errors and four
warnings.

## Releases recorded

Only releases whose notes were read are in the table. Any other release is reported as unknown; look it up in NGC's
[support matrix](https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html).

| Container | Release | Engine | CUDA | Python | Source |
|---|---|---|---|---|---|
| vLLM | 26.09 | 0.29.0 | 13.4.1 | 3.12 (inferred from the install path) | [rel-26-09](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-09.html) |
| vLLM | 26.10 | 0.31.0 | 13.4.3 | 3.12 (inferred from the install path) | [rel-26-10](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-10.html) |
| vLLM | 26.12 | 0.35.0 (0.35.0+5f81e324) | 13.5.1 | 3.14, Ubuntu 26.04 | [rel-26-12](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-12.html) |
| SGLang | 26.12 | 1.0.0 | 13.5.1 | 3.14, Ubuntu 26.04 | [rel-26-12](https://docs.nvidia.com/deeplearning/frameworks/sglang-release-notes/rel-26-12.html) |

## Inputs

- `--manifest FILE`, repeatable (`-` reads stdin once): Kubernetes YAML (several documents) or JSON, a single object
  or a `kubectl` List. A container is checked when its image is `nvidia/vllm` or `nvidia/sglang` on `nvcr.io`, or a
  mirror that keeps NGC's `YY.MM-py3` tag. Pod templates of any kind are read (Deployment, StatefulSet, Job,
  LeaderWorkerSet leader and worker templates). Other images are ignored. A file with no NGC container is not an
  error: the command says there is nothing to check and exits 0.
- `--image IMAGE`, repeatable: an image reference alone. Only the release and engine are reported; there are no
  arguments or node targeting to check.
- `--target`: the NGC release to move to: 26.09, 26.10 or 26.12 (default 26.12). SGLang notes are recorded for 26.12
  only.

Each container gets a status: `older` (its release is before the target), `at-target`, `newer` (nothing is checked)
or `unknown`. The known issues apply to containers that will run the target release, including those already on it.
Changes between releases (Python 3.14, FlashInfer autotune) apply only to containers that cross into the target.

## Findings

| Rule | Severity | When |
|---|---|---|
| `python-314` | error | Moving into 26.12 (Ubuntu 26.04, Python 3.14), the container names a CPython 3.12 wheel (`cp312`), or points env values or volume mounts at `python3.12` paths |
| `python-314` | warning | The same move, with a `pip install` at start (in the command or an init container on an NGC image): extensions with native code need a Python 3.14 build |
| `sglang-mtp-nemotron-3-super` | error | SGLang 26.12 with `--speculative-algorithm` set on a Nemotron 3 Super model: "MTP is not supported for NVIDIA-Nemotron-3-Super models" |
| `unified-memory-gpu-util` | warning | vLLM with `--gpu-memory-utilization` unset on a pod that targets DGX Spark or Jetson (node selector or required affinity naming GB10, Spark, Jetson or Thor): the notes list aggressive default allocation, about 1.0, on shared or unified memory, with `--gpu-memory-utilization 0.7` as the workaround |
| `unified-memory-gpu-util` | info | Once per run: how many vLLM containers leave it unset with no such node in their targeting |
| `spark-nemotron-max-num-seqs` | warning | A Nemotron Nano V3 or Super V3 NVFP4 model on DGX Spark with `--max-num-seqs` unset or above 4 |
| `nvfp4-moe-backend` | warning | An NVFP4 model (`NVFP4`/`FP4` in its name, or `--quantization modelopt_fp4`) on a pod that targets B200 or B300 (x86, not GB200/GB300 or `kubernetes.io/arch=arm64`) with no `--moe-backend`: the notes say to force `--moe-backend flashinfer_cutlass` for NVFP4 MoE models |
| `unpinned-ngc-tag` | warning | The tag is not an NGC `YY.MM` release (`latest`): the engine can change under the same name |
| `release-unknown` | warning | The image is pinned by digest only, so its release cannot be read |
| `engine-version-unknown` | info | The release is not in the table above |
| `target-not-recorded` | info | No notes are recorded for this engine at the target (SGLang before 26.12) |
| `flashinfer-autotune` | info | Once per run, when a vLLM container crosses from before 26.09: FlashInfer autotune is on by default from 26.09, so check startup probe budgets with [probes](probes.md) |

## Output

`kind` is `aiinfra.inference.ngc-preflight`. `verdict` is `blocked`, `warnings`, `no_known_issues` or
`nothing_to_check`; `blocking` counts errors. `containers[]` has `file`, `workload`, `container`, `image`, `engine`,
`release`, `engineVersion`, `python`, `status`, `targetEngineVersion` and `followUp` (the upstream preflight command,
or null when none covers the target engine, as for vLLM before 0.34). Each finding has `rule`, `severity`,
`container`, `workload`, `file`, `setting`, `message`, `fix` and `source`; fleet-wide findings have no container.
`--fail` exits 3 on an error. Wrong arguments and unreadable YAML or JSON exit 2; a missing file exits 1.

## Limits

- Only the releases in the table are resolved. The vLLM 26.11 notes could not be read when this was written, so 26.11
  is unknown, as is every release before 26.09.
- The 26.12 notes state Ubuntu 26.04 and Python 3.14, while their Contents section still shows a
  `/usr/local/lib/python3.12/dist-packages` path. The statement is taken as the fact. Python 3.12 for 26.09 and 26.10
  is inferred from that install path and marked so.
- Whether a model is a mixture of experts, or is NVFP4, is read from its name and `--quantization`, and DGX Spark,
  Jetson and B200/B300 nodes from node selector and required affinity values. A model or node named otherwise is
  missed, so `nvfp4-moe-backend` is a warning, not an error.
- Values from Secrets, ConfigMaps or `envFrom` are not read.
- It checks NGC's own notes, not the engines' upstream changes: run the follow-up preflight for those.
- Validated on fixtures written from NVIDIA's public release notes, not on a live cluster.
