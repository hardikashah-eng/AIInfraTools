# Ray upgrade preflight

Ray Serve fleets run on Ray clusters that KubeRay starts (RayCluster, RayService, RayJob) or that a workload starts by
hand with `ray start`. Two recent Ray releases change what those clusters, their Serve applications and the
dashboards that watch them need:

- [Ray 2.59.0](https://newreleases.io/project/github/ray-project/ray/release/ray-2.59.0): Ray Serve removes
  `deploy_mode` / `ServeDeployMode`, `use_new_handle_api` on `DeploymentHandle.options` and the `RAY_AGENT_ADDRESS`
  deprecation path, and a `#` in a deployment name becomes a hard `ValueError`, because `#` is the replica ID delimiter
  (PR #65215). A per-deployment `BackpressureConfig` can answer 429, optionally with `Retry-After`, instead of 503 when
  a request exceeds `max_queued_requests`; the defaults are unchanged (PR #65193). Ray Serve LLM is GA, on vLLM 0.27.0.
- [Ray 2.61.0](https://newreleases.io/project/github/ray-project/ray/release/ray-2.61.0): every cluster runs with
  token authentication unless `RAY_AUTH_MODE=disabled` is set, and `ray start --head` no longer starts without a token.
  `RAY_AUTH_MODE` accepts only `token` and `disabled`. The metrics endpoints need the token unless
  `RAY_AUTH_SKIP_METRICS=1`. Serve rejects `target_ongoing_requests=None` in `AutoscalingConfig` (PR #67675) and moves
  the HAProxy stats page to port 9101 (PR #67418). Ray LLM moves to vLLM 0.34.0.

The metrics change is the one nobody sees coming: nothing fails at deploy time, the cluster serves, and then every
Ray and Ray Serve panel goes blank because Prometheus is refused. This command reads what the fleet already has and
reports which cluster, Serve config, application and scrape will hit which change, without starting or contacting
anything.

```bash
aiinfra inference ray-preflight --profile <(kubectl get rayclusters,rayservices,rayjobs,deploy,svc,servicemonitors,podmonitors -A -o yaml) --target 2.61
aiinfra inference ray-preflight --profile serve_config.yaml --profile app/main.py --profile prometheus.yml --target 2.61 --from 2.58.0 --fail
```

The example ([examples/ray-fleet.yaml](../examples/ray-fleet.yaml), run by
[examples/ray-preflight.sh](../examples/ray-preflight.sh)) is a RayService on 2.58.0 serving a Ray Serve LLM app
with a `#` in a deployment name and `target_ongoing_requests: null`, a worker that still sets `RAY_AGENT_ADDRESS`, a
PodMonitor without credentials, and a hand-run head in a Deployment scraped by a ServiceMonitor and an annotation.
Going to 2.61 it is blocked five times, with two warnings and two notes.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is YAML (several documents), JSON, a `kubectl` List, a
Python file, or a command line:

- **KubeRay resources** (`ray.io/*` RayCluster, RayService, RayJob): `rayVersion`, the head group's and each worker
  group's containers (image, `env`, named ports), pod template labels and annotations, and a RayService's
  `serveConfigV2`. KubeRay's own pod labels, `ray.io/cluster` and `ray.io/node-type`, are added to the pod labels, so a
  monitor that selects on them matches.
- **Workloads** of any kind whose containers run `ray start` (also inside `bash -c "…"`) or use a `rayproject/ray*` or
  `anyscale/ray*` image. A container that runs `ray start --head` is a head started by hand.
- **Serve config files**: a document with `applications:` (each application's `import_path` and `deployments[]`:
  `name`, `max_queued_requests`, `autoscaling_config`), as a file or in a ConfigMap.
- **Python Serve applications** (`.py`): scanned as text, line by line, comments skipped. Never imported or run.
- **Services, ServiceMonitors and PodMonitors**: which scrape reaches which cluster (a PodMonitor whose `matchLabels`
  pick a Ray pod, a ServiceMonitor through a Service whose selector picks one), and whether each endpoint carries
  `authorization`, `bearerTokenSecret`, `bearerTokenFile`, `basicAuth` or `oauth2`.
- **A Prometheus config** (`scrape_configs`), as a file or in a ConfigMap: jobs whose name is `ray` or starts or ends
  with `ray-`/`_ray` are taken to scrape every Ray cluster; `authorization`, `bearer_token`, `bearer_token_file`,
  `basic_auth` or `oauth2` count as credentials.
- **A command line**: `ray start --head …`. Leading `NAME=value` words (and `env`) are the environment.

**Version today**, per cluster: `--from` for all; else `spec.rayVersion`; else a `rayproject/ray*` image tag
(`rayproject/ray-llm:2.58.0-py311-cu128`); else unknown. Serve configs inside a RayService take their cluster's
version; standalone Serve configs and Python files are unknown unless `--from` is given. A change applies when the
target reaches its release and the component runs an older or unknown version.

## Checks

| id | release | severity | when |
|---|---|---|---|
| `serve-name-hash` | 2.59 changed | error | a Serve deployment name with `#`, in a Serve config or in `@serve.deployment(name=…)` / `.options(name=…)` |
| `serve-deploy-mode` | 2.59 removed | error in Python, warning in a config | `ServeDeployMode` or `deploy_mode=` in Python; a top-level `deploy_mode` in a Serve config |
| `serve-handle-api` | 2.59 removed | error | `use_new_handle_api` in Python |
| `ray-agent-address` | 2.59 removed | warning | `RAY_AGENT_ADDRESS` in a container's env or in Python: no longer read |
| `serve-backpressure` | 2.59 added | info | a deployment with `max_queued_requests` 0 or more: it still answers 503 when full; `BackpressureConfig` can answer 429 with `Retry-After` |
| `serve-llm-vllm` | 2.59 / 2.61 changed | info | an application whose `import_path` is `ray.serve.llm…` or `ray.llm…`, or Python that imports it: the engine moves to vLLM 0.27.0 (2.59) and 0.34.0 (2.61); check it with `vllm-preflight` |
| `serve-target-ongoing-null` | 2.61 changed | error | `autoscaling_config.target_ongoing_requests` set to null (`null`, `~` or empty) in a Serve config, or `target_ongoing_requests=None` in Python |
| `auth-mode-value` | 2.61 changed | error | `RAY_AUTH_MODE` set to anything but `token` or `disabled` |
| `auth-disabled` | 2.61 changed | info | `RAY_AUTH_MODE=disabled`: the cluster opts out of token authentication |
| `token-auth-default` | 2.61 changed | error for a head started by hand, warning for KubeRay | a head with `RAY_AUTH_MODE` unset: a hand-run `ray start --head` no longer starts without a token; for KubeRay, whether the operator provisions the token depends on its version, and every client now needs it |
| `metrics-auth` | 2.61 changed | error (warning with no scrape given) | a cluster on token auth without `RAY_AUTH_SKIP_METRICS=1` whose pods a PodMonitor, ServiceMonitor, Ray scrape job or `prometheus.io/scrape: "true"` annotation reaches without credentials |
| `haproxy-stats-port` | 2.61 changed | warning | a container port named like `haproxy` on a port other than 9101, or a Ray monitor endpoint on such a port |

The environment is read from the head first, then any node; one setting on the head counts for the cluster. Each
finding's source is the release notes for its version.

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities`; `blocking` counts errors.
`checksThrough` is the last release checked at or below the target. `components[]` lists each cluster (`kind`,
`version: {current, source}`, head and worker containers, Serve configs), standalone Serve config and Python
application; `documents[]` the Services, monitors and scrape jobs read. Each finding has `id`, `component`,
`severity`, `setting`, `message`, `advice`, `source`, `since` and `kind`. `releaseCoverage[]` says what was not read
(the 2.60.0 notes). `--json` kind is `aiinfra.inference.ray-preflight`. `--fail` exits 3 when anything blocks. Wrong
arguments and inputs exit 2, and an unreadable file exits 1.

## Limits

- Only the changes above, from the 2.59.0 and 2.61.0 release notes as mirrored on newreleases.io: the ones a
  manifest, config, variable or line of Python shows. Ray Data, Ray Train and core changes are not checked, nor the
  2.60.0 notes (not read; 2.60.1 is security fixes only).
- The notes do not name `BackpressureConfig`'s fields, the variable that holds the token, the HAProxy stats port it
  moves from, or the variable that gates HAProxy's layer-4 mark-down, so none of these is checked by name: the
  backpressure note is advice, and the HAProxy check reads only ports and endpoints named like `haproxy`.
- KubeRay: whether a KubeRay release provisions the 2.61 token for you is outside the Ray notes (they point to
  kuberay#5496), so a KubeRay head with `RAY_AUTH_MODE` unset is a warning, not an error. Settings KubeRay injects
  itself (from `rayStartParams` or the operator's defaults) are not seen.
- Python is scanned as text: a name built at run time, a setting read from a file, or an import under another name
  is missed, and a match in a string is reported.
- A ServiceMonitor is matched through a Service only when both are given; `matchExpressions` are not read. A
  Prometheus job is recognized by its name only.
