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

## v1.116: what a request is billed at changes, with no error

The [v1.116.0-rc.1](https://docs.litellm.ai/release_notes/v1.116.0rc1/v1-116-0-rc-1) release candidate (23 December
2026; v1.115.1 is the latest stable) changes how a deployment's spend is worked out. Nothing fails, and the proxy starts
as before, but the numbers behind budgets, alerts and showback move:

- a deployment with a custom price now bills **the total cost the provider returns**, when it returns one, unless
  `litellm_settings.custom_pricing_overrides_provider_returned_cost: true` (PR 59332);
- a deployment with a **partial** custom price bills the token rates left unset **at cost-map rates instead of $0**; set a
  rate to `0` to keep it free (PR 59503);
- `base_model` deployments bill the provider's usage block total by default, including on streams (PR 59528).

It also removes `mode: evaluation` for decision models (PR 59037), the `public_mcp_hub_strict_whitelist` hub mode
(PR 58719) and the `supabase` logging integration (PR 59218). It honours a fractional `LANGSMITH_SAMPLING_RATE`, which
was ignored, so every request was traced (PR 59739). And it fixes the help text of `litellm_overhead_latency_metric`,
which said milliseconds while the values are seconds (PR 59340). An alert written against the old help text compares a
latency in seconds with a number meant in milliseconds, and almost never fires.

```bash
aiinfra inference litellm-preflight --profile examples/litellm-116-pricing.yaml --target 1.116
```

The example ([litellm-116-pricing.yaml](../examples/litellm-116-pricing.yaml)) is a proxy on `v1.115.1` with five
deployments, Prometheus and Supabase callbacks, `LANGSMITH_SAMPLING_RATE=0.1`, and a PrometheusRule. It gets seven
warnings and three notes, all marked release candidate:

- two custom-priced deployments with no override;
- one that sets only the input rate;
- prices nested in `litellm_params.model_info`, where they are ignored;
- a `base_model` deployment, `mode: evaluation` and Supabase logging;
- an alert at `> 50` on the overhead latency (the `> 0.05` alert and a `_count` request-rate rule pass);
- LangSmith tracing dropping to about 10 %, cache rates left unset, and the `/metrics` fixes.

Findings from 1.116 carry `since: "1.116.0"` and `candidate: true`, and the text output adds "release candidate". They
apply only when the upgrade crosses 1.116: a proxy already on `v1.116.0-rc.1` has nothing to check, and `--target 1.114`
gives no 1.116 findings.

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
- **Alert and recording rules** (from 1.116): a `PrometheusRule` or a Prometheus rule file (`groups:`). Only rules on
  `litellm_overhead_latency_metric` are read.
- **Admin exports**: JSON from `/key/list` (with the full objects), `/team/list`, `/user/list` or `/customer/list`, or
  one object with `keys`, `teams`, `users` and `customers` (or `end_users`) arrays. A record without a wrapper is classed
  by its fields: `token` or `key_alias` is a key, `team_alias` a team, `user_role` or `user_email` a user, and a bare
  `user_id` a customer.

`--target` is 1.114 or later. The v1.114.0 notes are checked; from 1.116, the v1.116.0-rc.1 notes too. The 1.115 stable line has partial coverage, with the checked prompt-cache opt-in and uncovered changes listed in releaseCoverage; a target past 1.116 says changes
after 1.116 are not checked. `--from` sets the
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

From 1.116 (`--target 1.116`, all marked release candidate):

| id | severity | where | what changes in 1.116 (PR) |
| --- | --- | --- | --- |
| `custom-price-provider-cost` | warning | config | deployments with a custom price (`input_cost_per_token`, `output_cost_per_token`, `cache_read_input_token_cost` or `cache_creation_input_token_cost` in `litellm_params` or `model_info`) and no `litellm_settings.custom_pricing_overrides_provider_returned_cost: true` bill the provider's returned total cost (59332) |
| `partial-custom-price` | warning, or info when only the cache rates are unset | config | custom-priced deployments with rates left unset (missing or `null`; `0` is set): those rates bill at cost-map rates instead of $0 (59503) |
| `model-info-nested` | warning when it holds prices or `base_model`, else info | config | `model_info` under `litellm_params` is ignored; 1.116 logs a warning for it (59295) |
| `base-model-usage-total` | warning | config | `base_model` (in `model_info` or `litellm_params`) deployments bill the provider's usage block total, streams included (59528) |
| `mode-evaluation-removed` | warning | config | `model_info.mode: evaluation`; only `mode: decisions` is accepted by the dashboard and Terraform (59037) |
| `supabase-logging-removed` | warning | config | `supabase` in `litellm_settings.callbacks`, `success_callback` or `failure_callback` (59218) |
| `mcp-hub-strict-whitelist-removed` | warning | config | `public_mcp_hub_strict_whitelist` anywhere in the config; the public hub follows only the publish list (58719) |
| `overhead-latency-units` | warning | alert and recording rules | a comparison with 1 or more on `litellm_overhead_latency_metric` (not `_count` alone, not a query that multiplies by 1000): the metric is in seconds (59340). A heuristic |
| `langsmith-sampling` | info | workloads | `LANGSMITH_SAMPLING_RATE` between 0 and 1 is now honoured; it was ignored and every request traced (59739) |
| `prometheus-fixes` | info | config | the `prometheus` callback: `/metrics` no longer answers 307, and the overhead metric's unit (58660, 59340) |

`drop_params` counts per deployment (`litellm_params.drop_params`) or for all (`litellm_settings.drop_params`).
`use_spend_logs_ledger` is read from `general_settings` or `litellm_settings`.

## Output

`--json` gives `kind: aiinfra.inference.litellm-preflight`, `target`, `from`, `checksThrough` and a `verdict`
(`blocked`, `warnings`, `no_known_incompatibilities`). It also gives `blocking`, `counts`, `components` (each workload
with its image, replicas, config and version; each config with its model count and the workload that mounts it; each
install file with its requirements; each export with its rows by kind) and `findings`. Each finding has `id`,
`component`, `severity`, `setting`, `message`, `advice`, `source` (the release notes and the PR), `since`, `kind`
(`changed`, `removed` or `fixed`) and `candidate` (true for a release-candidate change). The report has `candidate`
too, true when the target reaches a release candidate. Alert rule files are listed in `components` with `kind: rules`.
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
- **Release coverage is partial.** The v1.115.0 prompt-cache alert opt-in is checked; other v1.115 changes and the v1.115.1 PgBouncer change remain uncovered. The 1.116
  findings come from v1.116.0-rc.1 and may change before the stable release. The exact-cache change has its own finding
  here; what it costs a given traffic mix is a replay, not a preflight.
- **Price key names.** The 1.116 notes do not name the price keys. A custom price is any of `input_cost_per_token`,
  `output_cost_per_token`, `cache_read_input_token_cost` and `cache_creation_input_token_cost`: the names LiteLLM's cost
  map uses (the same names `scripts/refresh-prices.mjs` reads). Prices set under other names (the notes mention flex
  and priority prices) are not counted. A partial price is judged against these four only.
- **Cost-map rates are not looked up.** "Partial" means a rate is left unset; whether the cost map has a rate for that
  model, so whether the bill actually moves, is not checked. A self-hosted model the cost map does not list may see no
  change.
- **Provider-returned cost depends on the provider.** The notes say "when it returns one"; which providers return a
  total cost is not listed, so every custom-priced deployment is flagged.
- **`mode: evaluation`.** The notes say the dashboard and Terraform accept only `mode: decisions`; whether the proxy still
  reads it from `config.yaml` is not stated, so it is a warning, not a blocker.
- **The overhead-latency check is a heuristic.** It reads thresholds of 1 or more as milliseconds. An alert that really
  means "a second or more" is flagged too; one that converts units another way (`/ 0.001`, a recording rule in
  between) is not recognised.
- **Not checked from 1.116:** `POST /model/update` now follows `PATCH /model/{model_id}/update` (a `null` no longer removes
  a key), the Terraform `litellm_team` limits that stay on the proxy, the removed Assistants API, `LITELLM_SALT_KEY`
  rotation, and the guardrail startup option. They live in API calls, Terraform state or traffic, not in the files
  read here.
