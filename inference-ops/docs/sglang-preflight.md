# SGLang upgrade preflight

SGLang [v1.0.0](https://github.com/sgl-project/sglang/releases/tag/v1.0.0) (released December 4, 2026,
[LMSYS announcement](https://www.lmsys.org/blog/2026-12-04-sglang-v1/)) turns warnings into startup failures: removed
flags and choice values, the legacy `SGL_` environment prefix and the old names of renamed variables stop the server,
and several speculative-decoding, pipeline and EPLB combinations are rejected. Two changes fail later and quietly:

- **Admin routes need their own key.** Weight updates, memory release and resume, pause and continue, LoRA load,
  profiling, `/set_internal_state`, `/configure_logging`, `/pd_role_switch` and the expert distribution record routes
  answer HTTP 403 unless the server is started with `--admin-api-key` (or `SGLANG_ADMIN_API_KEY`) and the caller sends
  `Authorization: Bearer <admin key>`. `--api-key` alone no longer unlocks them
  ([RL guide](https://docs.sglang.io/docs/advanced_features/sglang_for_rl.md),
  [native API](https://docs.sglang.io/docs/basic_usage/native_api.md)). An RL trainer that pushed weights with the
  inference key keeps serving stale weights, and a preStop hook that pauses generation does nothing.
- **sgl-model-gateway is gone.** sgl-router v0.1.0 replaces it (PyPI `sgl-router`, image `lmsysorg/sgl-router`, shipped
  in the SGLang images), and some gateway features, TLS termination and rate limiting among them, are not in it yet.

## One profile

Check a local JSON/YAML profile without starting a server or GPU job:

```sh
printf '%s\n' '{"args":["--disable-cuda-graph"],"config":{"attention_backend":"nsa"}}' |
  aiinfra inference sglang-preflight --profile - --target 1.0 --fail --json
```

Give the flattened launch arguments as an array and any already-resolved YAML server settings under `config`.
The tool reports known removed flags and choice values as advisories for 0.5 and blockers for 1.0.

## A fleet's manifests

```sh
aiinfra inference sglang-preflight --manifest <(kubectl get deploy,sts,jobs,cronjobs,lws,cm -n rl -o yaml) --target 1.0
aiinfra inference sglang-preflight --manifest examples/sglang-fleet.yaml --target 1.0 --fail --json
```

`--manifest FILE` is repeatable (`-` reads stdin once): YAML with several documents, JSON, or a `kubectl` List. An
SGLang server is any container that runs `sglang.launch_server` or `sglang serve`, or uses an `lmsysorg/sglang` image
(a container running the router in that image is not a server). For each server:

| id | severity (1.0) | what |
|---|---|---|
| `removed-flag` | error | the profile table on its arguments, plus 1.0's PD multiplexing flags (`--enable-pdmux`, `--pdmux-config-path`, `--sm-group-num`) and `--moe-runner-backend triton_kernel` |
| `sgl-env-prefix` | error | an `SGL_`-prefixed environment variable: 1.0 stops at startup |
| `renamed-env` | error | `SGLANG_Q35MF_*`, renamed to `SGLANG_OPT_*` |
| `speculative-num-steps` | error | `--speculative-num-steps` other than 1 with DFLASH or DSpark |
| `pp-recv-interval` | error | `--pp-size` above 1 with `--scheduler-recv-interval` above 1 |
| `eplb-recorder-mode` | error | `--enable-eplb` with the `per_pass` or `per_token` recorder mode |
| `admin-route-no-key` | error | something in the manifests calls an admin route and the server has no admin key |
| `admin-route-key-unknown` | warning | the same, but the server imports environment with `envFrom`, so the key cannot be read here |
| `api-key-no-admin-key` | warning | `--api-key` and no admin key, with no caller found (one outside the manifests would get 403) |
| `admin-key-literal` | warning | the admin key is written in the manifest or read from a ConfigMap, not a Secret |
| `admin-key-same-as-api-key` | warning | the admin key and the API key come from the same Secret key |
| `hook-admin-route` | error | a probe or lifecycle hook on the server calls an admin route without an `Authorization` header |
| `flush-cache-auth` | info | a probe or hook calls `/flush_cache` without one (see below) |

Across the inputs: a container that runs `sgl-model-gateway` (`sgl-model-gateway-removed`, error), any
`data_parallel_rank` (`data-parallel-rank`, warning: send `routed_dp_rank`), and, when there is a server, a note that the
1.0 PyPI package needs a CUDA 13 driver and toolkit 13.0 or newer (`cuda13-driver`, info: run
[cuda-preflight](cuda-preflight.md) for which nodes can start the image).

**Who calls the admin routes.** Every string in every document is read: a trainer Job's command, a CronJob, a script in
a ConfigMap, another container's hook. A caller is matched to the servers in its namespace; a caller in a namespace
with no server among the inputs may call any of them. The admin key is found as `--admin-api-key VALUE`,
`--admin-api-key $(VAR)` (resolved through the container's `env`) or the `SGLANG_ADMIN_API_KEY` variable; Secret
references are compared by Secret name and key.

**`/flush_cache`.** The release notes say `/flush_cache` is unchanged, while the native API docs say that once an admin
key is set, `/flush_cache` needs it too. Callers are reported as info until the two agree; check against your build.

**The session radix cache (`--enable-session-radix-cache`, SGLang 0.5.17+, opt-in).** Requests carry a stable
`session_id`, and the server keeps the session's cache references until `/close_session` releases them
([v0.5.17 notes](https://github.com/sgl-project/sglang/releases/tag/v0.5.17), #29173). Two notes, both info, on any
target:

| id | when | why |
|---|---|---|
| `session-cache-close` | nothing in the server's namespace calls `/close_session` | the notes name no timeout, so sessions never closed may keep their prefixes pinned |
| `session-cache-replicas` | the workload runs more than one replica and no `sgl-router` runs in its namespace | the cache is per server; without session-affine routing a session's later turns land on replicas that hold none of it |

Both read only the manifests: a client that closes sessions from application code, or a gateway that already routes
by `session_id`, is not seen here, so treat them as questions to check rather than faults. Neither says how much
memory a session holds, which depends on the workload.

With `--target 0.5` every finding is advisory (warning). `--profile` and `--manifest` can be given together; the
profile's findings carry the component `profile`. The output has `kind: aiinfra.inference.sglang-preflight`, the
servers (admin key `set`, `absent` or `unknown`, where it came from, and its callers) and the findings, each with an
id, component, setting, message, advice and source.

## Exit codes and scope

With `--fail`, a blocker exits 3. Input problems exit 2. Values that don't match a curated check are not reported as
compatible. This is not validation of the entire profile, environment, request API, or hardware, and a caller outside
the manifests (a notebook, a trainer on another cluster) is not seen; run a staged startup check before rollout.

Sources: [SGLang 1.0 release notes](https://github.com/sgl-project/sglang/releases/tag/v1.0.0),
[LMSYS announcement](https://www.lmsys.org/blog/2026-12-04-sglang-v1/),
[SGLang for RL](https://docs.sglang.io/docs/advanced_features/sglang_for_rl.md),
[native API](https://docs.sglang.io/docs/basic_usage/native_api.md)
and [upstream removals](https://github.com/sgl-project/sglang/pull/51074).
