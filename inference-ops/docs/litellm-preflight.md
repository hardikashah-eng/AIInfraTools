# LiteLLM upgrade preflight

LiteLLM [v1.114.0](https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0) opens its release notes with 23 breaking
changes, and adds more after the rc.1 cut. A few stop the proxy outright. The proxy extra now installs `meteorjson`
instead of `orjson`, so an image built from a plain `pip install litellm==1.114.0` stops at startup with
`ModuleNotFoundError`. A proxy whose Rust database pool cannot connect now refuses to start instead of answering 503 on
key requests.

Most of the others change who may call what, or what a request costs, and nothing in the logs says so:

- `/fal_ai` pass-through needs `allowed_passthrough_routes` on the key or team.
- `/audit` is for the proxy admin and proxy admin viewer roles.
- Pass-through endpoints with `auth: "true"` or `auth: 1` now require a key, and so do stdio MCP servers with
  `true_passthrough` auth.
- Custom auth keys get their model allowlists enforced.
- Provider `-latest` aliases resolve to the versioned model before auth, spend and limits, so access, budgets and limits
  set on an alias stop matching.
- `gpt-sol-latest` and `gpt-astra-latest` now bill as GPT-6.2.
- Claude Code's adaptive thinking defaults to high effort, and `reasoning_effort: none` no longer stops thinking on
  Claude 5 models that think by default.
- Exact cache entries are per caller.
- Spend goes back to the spend queues.
- A destructive migration locks `LiteLLM_DailyTeamSpend` an hour after every pod is on the new version.

A gateway team sees these spread across four places: the proxy's `config.yaml`, the Deployment that runs it, the
Dockerfile or requirements that build an in-house image, and the keys, teams and users in the admin database. This
command reads all four, offline, and reports the release-note entries each will hit.

```bash
aiinfra inference litellm-preflight --profile <(kubectl get deploy,cm -n gateway -o yaml) --target 1.114
aiinfra inference litellm-preflight --profile config.yaml --profile Dockerfile --profile keys.json --target 1.114 --from 1.113.2
```

The example ([examples/litellm-preflight.sh](../examples/litellm-preflight.sh)) has a proxy on
`litellm-database:main-v1.113.2` with three replicas and its `config.yaml` in a ConfigMap
([litellm-gateway.yaml](../examples/litellm-gateway.yaml)), an in-house image built from `litellm==1.113.2`
([litellm-Dockerfile](../examples/litellm-Dockerfile)), and a key, team and user export
([litellm-keys.json](../examples/litellm-keys.json)). Going to 1.114 it is blocked twice:

- the in-house image's plain requirement, which stops the proxy at startup;
- a key that may call every model, while the config serves a `fal_ai/` model, with no `allowed_passthrough_routes` on it
  or its team.

It also gives ten warnings and four notes. Keys limited to other models, and keys whose team has the routes, pass.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once):

- **The proxy config** (`model_list`, `litellm_settings`, `general_settings`, `router_settings`, `mcp_servers`), as a
  YAML or JSON file, or as a `.yaml`/`.json` key of a ConfigMap or Secret.
- **Kubernetes workloads** (Deployment, StatefulSet, Pod, or a `kubectl` List): every container on a LiteLLM image
  (`ghcr.io/berriai/litellm…`, `docker.litellm.ai/berriai/litellm…`) or whose command runs `litellm`, even through
  `sh -c`. The tool reads the image tag, `replicas`, `--config`, and whether `DATABASE_URL` and `LITELLM_LICENSE` are set
  (a `valueFrom` counts as set). A config named by `--config` is checked at that workload's version. A config the
  workload names but which was not given is listed in the scope as not checked.
- **Install files**: a Dockerfile, a requirements file or an install script. The tool reads every `litellm` requirement
  (`litellm==X`, `litellm[proxy]>=X`, on its own line or after `pip install`, `uv pip install`, `uv add` or
  `poetry add`), and whether the file runs the proxy (`litellm --config …`, `CMD ["litellm", "--port", …]`,
  `python -m litellm.proxy…`). A bare command line that runs the proxy is read the same way.
- **Admin exports**: JSON from `/key/list` (with the full objects), `/team/list`, `/user/list` or `/customer/list`, or
  one object with `keys`, `teams`, `users` and `customers` (or `end_users`) arrays. A record without a wrapper is classed
  by its fields: `token` or `key_alias` is a key, `team_alias` a team, `user_role` or `user_email` a user, and a bare
  `user_id` a customer.

`--target` is 1.114 or later; the v1.114.0 notes are checked, and a later target says so in the scope. `--from` sets the
version for every component. Otherwise each workload is taken from its image tag (`v1.113.2`, `main-v1.113.2`,
`v1.113.2-stable`) and each install file from its `litellm==X` pin. Unknown (`main-latest`, an unpinned requirement) is
checked. Configs and exports are checked at `--from`, unless a workload mounts the config. `--fail` exits 3 when there
is a blocking finding.

## What it checks

| id | severity | where | what changes in 1.114 (PR) |
| --- | --- | --- | --- |
| `proxy-extra` | error, or warning when nothing given runs the proxy | install files | the proxy extra installs `meteorjson`; a plain `litellm` requirement stops the proxy at startup (57948) |
| `fal-passthrough-routes` | error | exports, with a config that serves `fal_ai/` models or a `/fal_ai` pass-through | keys and teams that can reach fal (every model, a fal model, or a declared route) without `allowed_passthrough_routes` on themselves or their team (56050) |
| `alias-repriced` | warning | config | `gpt-sol-latest` and `gpt-astra-latest` resolve to GPT-6.2 and bill at its rates (56158) |
| `latest-alias-limits` | warning | exports | `models`, `model_max_budget`, `model_rpm_limit` or `model_tpm_limit` naming a `-latest` alias; checks now run on the versioned model (55226, 55762) |
| `claude-code-effort` | warning | config | Claude deployments: adaptive thinking with no effort now uses high, which bills more output (55707) |
| `reasoning-none-thinks` | warning | config | Opus 5.5, Fable and Mythos deployments without `drop_params`: `reasoning_effort: none` no longer turns thinking off (55848) |
| `exact-cache-per-caller` | warning | config | an exact (not semantic) cache with no `exact_cache_scope`: entries are now per caller (57168) |
| `custom-auth-key-models` | warning | config | `custom_auth` with `custom_auth_run_common_checks` and no `custom_auth_enforce_key_models: false` (57144) |
| `passthrough-auth-value` | warning | config | a pass-through endpoint with `auth: "true"` or `auth: 1` now requires a key (58928) |
| `stdio-mcp-key` | warning | config | stdio MCP servers with `true_passthrough` auth require a key, unless `mcp_stdio_true_passthrough_key_sign_in: false` (58928) |
| `model-max-budget-license` | warning | exports | users or customers with `model_max_budget`, and no `LITELLM_LICENSE` on a workload given: setting it now needs an enterprise license (56058) |
| `audit-admin-only` | warning | exports | keys or users whose `allowed_routes` reach `/audit` without the `proxy_admin` or `proxy_admin_viewer` role (57202) |
| `latest-alias-resolves` | info | config | deployments of a provider `-latest` alias: allowed, limited and charged as the versioned model (55226, 55762) |
| `azure-reasoning-objects` | info | config | Azure deployments without `drop_params` refuse reasoning mode objects they do not support (56418) |
| `spend-queues` / `spend-ledger-leader` | info | config | spend back on the spend queues unless `use_spend_logs_ledger: true`; with it, the ledger drains from one leader pod (`LITELLM_ACCOUNTING_DELIVERY_ENABLED` opts out) (58604, 58244) |
| `db-pool-fail-fast` | info | workloads with `DATABASE_URL` | startup fails when the Rust database pool cannot connect (56427) |
| `daily-team-spend-migration` | info | all workloads with a database | the destructive migration waits an hour after every pod is on the new version, then locks `LiteLLM_DailyTeamSpend` (57621, 57678) |

`drop_params` counts per deployment (`litellm_params.drop_params`) or for all (`litellm_settings.drop_params`).
`use_spend_logs_ledger` is read from `general_settings` or `litellm_settings`.

## Output

`--json` gives `kind: aiinfra.inference.litellm-preflight`, `target`, `from`, `checksThrough` and a `verdict`
(`blocked`, `warnings`, `no_known_incompatibilities`). It also gives `blocking`, `counts`, `components` (each workload
with its image, replicas, config and version; each config with its model count and the workload that mounts it; each
install file with its requirements; each export with its rows by kind) and `findings`. Each finding has `id`,
`component`, `severity`, `setting`, `message`, `advice`, `source` (the release notes and the PR), `since` and `kind`.
The `scope` says what was not checked.

## Trade-offs, assumptions, caveats

- **Only what the files show.** Traffic is not read: whether anyone calls `/fal_ai` or `/audit`, sends
  `reasoning_effort: none`, or relies on another team's cache entries. The findings say where it is possible, so a
  warning can be a non-event.
- **Guardrails registered through the API are not checked.** Team-submitted guardrails now run only on their team's
  requests, `os.environ/` references in them stay literal, and a private `api_base` is refused. These live in the
  guardrail registry, not in the config or the exports read here.
- **Export shapes are read leniently.** Fields are read where the admin API returns them (`models`, `allowed_routes`,
  `allowed_passthrough_routes`, `model_max_budget`, `user_role`). A wrapper-less record is classed by its fields, and a
  record the tool cannot class is skipped.
- **The license is inferred** from `LITELLM_LICENSE` on a workload given. With no workload, a per-user budget is always
  flagged.
- **Claude Code effort** is flagged for every Claude deployment, because the notes name no config key that sets the
  default effort.
- **1.114 only.** The v1.115 release candidate is not checked yet. The exact-cache change has its own finding here; what
  it costs a given traffic mix is a replay, not a preflight.
