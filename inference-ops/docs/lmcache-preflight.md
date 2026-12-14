# LMCache upgrade preflight

LMCache's multiprocess (MP) mode runs the KV cache as its own server, often with a coordinator, and the engines
connect to it: vLLM through `LMCacheMPConnector` and `kv_connector_extra_config`, SGLang through its extra config. Two
releases in the last month change what that split needs, and most of the changes fail between two pods rather than
inside one:

- [v0.5.7.post1](https://blog.lmcache.ai/en/2026/11/18/lmcache-v0-5-7-post1-release/) (released November 12, 2026):
  the official images run as the non-root user `lmcache` (UID 1000), and the Hugging Face cache inside the container
  moves from `/root/.cache/huggingface` to `/home/lmcache/.cache/huggingface`.
- [v0.5.9](https://blog.lmcache.ai/en/2026/12/11/lmcache-v0-5-9-release/) (released December 2, 2026): the server's
  MP transport default moves from ZMQ to gRPC. Clients that dial `tcp://` select ZMQ and cannot reach an upgraded
  server, 0.5.7 clients wait `lmcache.mp.mq_timeout` (300 s by default) and then report that the server is not
  running, and 0.5.8 clients fail at the first request. Every `lmcache.mp.server_urls` entry needs a scheme.
  `--rocm-host-event-wait` is removed, chunk-size negotiation is gone, the coordinator's `/metrics` needs the API key
  when keys are on, L2 entries that an fp8 KV cache wrote must be invalidated, and the deprecated Kubernetes operator
  starts a server its own engines cannot reach.

A fleet sees all of these at once: a server on one image, engines on the stock vLLM image with LMCache pip-installed,
a coordinator with a ServiceMonitor, and an operator resource left from an earlier install. This command reads what
the fleet already has and reports the changes each server, coordinator and engine will hit, without starting or
contacting anything.

```bash
aiinfra inference lmcache-preflight --profile <(kubectl get deploy,sts,ds,svc,servicemonitors,podmonitors -n inference -o yaml) --target 0.5.9
aiinfra inference lmcache-preflight --profile server.sh --profile engines.yaml --target 0.5.9 --from 0.5.8 --fail
```

The example ([examples/lmcache-fleet.yaml](../examples/lmcache-fleet.yaml), run by
[examples/lmcache-preflight.sh](../examples/lmcache-preflight.sh)) is a 0.5.8 server and coordinator with two vLLM
deployments of one model: one on `lmcache/vllm-openai:v0.5.7` dialing `tcp://`, one on the stock vLLM image with a
URL without a scheme, a different chunk size and an fp8 KV cache. Going to 0.5.9 it is blocked seven times and has
one warning.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is YAML (several documents), JSON, a `kubectl` List, or
a command line:

- **Workloads** of any kind (Deployment, StatefulSet, DaemonSet, Pod, LeaderWorkerSet…). Every container and init
  container (a sidecar server) is read:
  - a **server** runs `lmcache server` (or `python -m lmcache… server`): `--transport`, `--chunk-size`;
  - a **coordinator** runs `lmcache coordinator`: `--api-key-file`, `LMCACHE_API_KEY` or `LMCACHE_API_KEY_FILE`,
    `--public-endpoint`, `--no-public-endpoints`, its probes, its pod labels and `prometheus.io/scrape`;
  - an **engine** carries `lmcache.mp.*` keys in a JSON argument (vLLM `--kv-transfer-config`, either form; SGLang's
    extra config) or an LMCache `kv_connector`: `lmcache.mp.server_urls`, `lmcache.mp.chunk_size`, the model, the
    world size (`--tensor-parallel-size` × `--pipeline-parallel-size`, short forms too) and `--kv-cache-dtype`;
  - any other container on an `lmcache/*` image is checked for the non-root change only.
- **Services, ServiceMonitors and PodMonitors**: which engine reaches which server (a URL host that is a Service
  whose selector picks a server pod, or a server workload's name), and which scrape reaches a coordinator (a
  ServiceMonitor through a Service whose selector picks the coordinator pod, or a PodMonitor that selects it).
- **LMCache operator resources**: any document whose `apiVersion` names lmcache (`spec.image.tag`, `spec.extraArgs`).
- **A command line**: `lmcache server --chunk-size 256 …` or `vllm serve … --kv-transfer-config '{…}'`. Leading
  `NAME=value` words (and `env`) are the environment.

**Version today**, per container: `--from` for all; else the tag of an `lmcache/*` image
(`lmcache/vllm-openai:v0.5.8`, `lmcache/standalone:v0.5.9-lightweight`); else unknown. A change applies when the
target reaches its release and the container runs an older or unknown version. An engine on another image (the stock
vLLM image) has an unknown LMCache client version.

## Checks

| id | release | severity | when |
|---|---|---|---|
| `nonroot-root-paths` | 0.5.7.post1 changed | error | an `lmcache/*` container that mounts a volume under `/root` or points `HF_HOME` (or `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, `TRANSFORMERS_CACHE`) there, without `runAsUser: 0`: the image no longer looks there and UID 1000 cannot write it |
| `nonroot-volume-owner` | 0.5.7.post1 changed | warning | an `lmcache/*` workload with volume mounts and no `fsGroup` or `runAsUser`: writable paths must be UID 1000-accessible |
| `transport-default` | 0.5.9 changed | error, warning or info | a server without `--transport`: **error** when an engine that reaches it dials `tcp://` or runs an LMCache client older than 0.5.9 (with the 0.5.7 and 0.5.8 failure modes); **warning** when an engine's client version is unknown; **info** when every engine is already on 0.5.9 and gRPC |
| `transport-mismatch` | 0.5.9 changed | error | a server with `--transport zmq` reached by `grpc://` or scheme-less URLs, or with `--transport grpc` reached by `tcp://` |
| `server-url-scheme` | 0.5.9 changed | error | a `lmcache.mp.server_urls` entry without a scheme: it is read as `grpc://` |
| `ipc-inproc-urls` | 0.5.9 deprecated | warning | `ipc://` or `inproc://` server URLs: deprecated, with no gRPC equivalent |
| `rocm-host-event-wait` | 0.5.9 removed | error (warning for the variable) | `--rocm-host-event-wait` stops startup with "unrecognized arguments"; `LMCACHE_ROCM_HOST_EVENT_WAIT` is ignored |
| `chunk-size-agreement` | 0.5.9 changed | error | engines of one model and world size on one server whose effective chunk sizes differ (the larger of the server's `--chunk-size`, 256 by default, and the client's `lmcache.mp.chunk_size`) |
| `fp8-l2-serde` | 0.5.9 changed | warning | engines with an fp8 `--kv-cache-dtype` while a server crosses 0.5.9: invalidate L2 or use a new, empty L2 location, and don't share it across versions |
| `coordinator-metrics-auth` | 0.5.9 changed | error (warning with no monitor given) | a coordinator with API keys on whose `/metrics` is probed or scraped without credentials (a ServiceMonitor or PodMonitor endpoint without `authorization`, `bearerTokenSecret`, `bearerTokenFile` or `basicAuth`, or `prometheus.io/scrape: "true"`); unless `/metrics` is listed with `--public-endpoint` |
| `coordinator-public-endpoints` | 0.5.9 changed | error | with keys on, a probe without credentials on a path that is no longer public: `--public-endpoint` replaces the default list (`/healthz`), and `--no-public-endpoints` makes every route need the key |
| `operator-deprecated` | 0.5.9 deprecated | warning | an LMCache operator resource: the operator is deprecated and unmaintained |
| `operator-transport` | 0.5.9 changed | error | an operator resource with `spec.image.tag` unset, `latest` or 0.5.9 and later, without `--transport zmq` in `spec.extraArgs`: operator-v0.5.5 points vLLM at `tcp://` |

Each finding's source is the release post for its version.

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities`; `blocking` counts errors.
`checksThrough` is the last release checked at or below the target. `components[]` lists each container's role
(`server`, `coordinator`, `engine`, `image`), image, `version: {current, source}`, server URLs, model, world size and
chunk size, and `documents[]` the Services, monitors and operator resources read. Each finding has `id`, `component`,
`severity`, `setting`, `message`, `advice`, `source`, `since` and `kind`. `--json` kind is
`aiinfra.inference.lmcache-preflight`. `--fail` exits 3 when anything blocks. Wrong arguments and inputs exit 2, and
an unreadable file exits 1.

## Limits

- Only the changes above, from the two release posts: the ones a manifest, flag, URL or variable shows. The new
  `lmcache-client` package, the coordinator's prefetch and delete API, the GCU backend, `nixl_store` file handling,
  pickle-free tensor transfer and the PyTorch build are not checked.
- Which engine reaches which server is read from URL hosts, Services and workload names. When no host names
  anything in the input, every engine is assumed to reach every server, and the finding says so.
- An engine's LMCache client version is known only from an `lmcache/*` image tag or `--from`. Engines on other images
  are reported as unknown (a warning for the transport default), never as compatible.
- The effective chunk size is taken as the larger of the server's and the client's minimums, as the release post
  describes them. Models are compared by the name passed to the engine.
- L2 stores are not read: the fp8 finding is raised for every fp8 engine while a server crosses 0.5.9, whether or not
  its server uses L2.
- A ServiceMonitor is matched through a Service only when both are given. Prometheus scrape jobs outside the
  Operator (a static `scrape_configs` entry) are not read.
