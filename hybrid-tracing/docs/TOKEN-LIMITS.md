# Input and output token limits, replayed before they are turned on

LiteLLM v1.113.0 (8 December 2026) adds separate input and output tokens-per-minute limits to its v3 rate limiter
([release notes](https://docs.litellm.ai/release_notes/v1.113.0/v1-113-0)). On a deployment they are `itpm` and `otpm`
in `litellm_params` ([docs](https://docs.litellm.ai/docs/proxy/io_token_rate_limits)):

```yaml
model_list:
  - model_name: chat
    litellm_params:
      model: hosted_vllm/llama-3.3-70b
      api_base: http://vllm-a.onprem.internal:8000/v1
      itpm: 200000
      otpm: 20000
router_settings:
  optional_pre_call_checks:
    - enforce_model_rate_limits
```

They are enforced by reservation. Before the call LiteLLM reserves the request's input estimate against `itpm` and an
output reservation against `otpm`: the request's `max_tokens` (or `max_completion_tokens`, `max_output_tokens`); else
the deployment's `litellm_params.max_tokens` when it is below the default; else the default, the smaller of the
model's max output (4096 for an unmapped model) and a quarter of `otpm` (`NO_MAX_TOKENS_TPM_RESERVATION_FRACTION`).
After a successful call the reservations become real usage (input minus cached tokens, completion tokens); a failed
attempt is refunded. A counter that is full answers 429 before the backend is called.

So the limit that bites is not what the backend produces in a minute: it is what the reservations add up to. Clients
that send a large `max_tokens`, or none, reserve several times the output they use and get 429s while the backend is
far from its real output rate. A deployment's limits are a property of its traffic, and the gateway's spend logs
already hold that traffic. `aiinfra hybrid token-limits` replays them through the reservation model and says, per
deployment, what a value would reject, how many of those rejections are reservations only, and the smallest values
that keep rejections under a bound. It reads files only; it never calls a gateway.

```bash
# spend logs (or request rows), the configured limits checked, and a patch with the recommendations
aiinfra hybrid token-limits --input spend-logs.json --config litellm.yaml --patch-out limits.yaml

# one value for every deployment, before any limit is configured
aiinfra hybrid token-limits --input requests.csv --itpm 200000 --otpm 20000 --json

# CI: exit 3 when a configured limit would reject more than --max-reject percent of the recorded requests
aiinfra hybrid token-limits --input requests.csv --config litellm.yaml --fail
```

Try it on the synthetic example: `--input examples/token-limits-requests.csv --config examples/token-limits-litellm.yaml`.
The on-prem deployment's real output never reaches its `otpm`, yet one request in seven would get a 429: most
callers send no `max_tokens`, so each reserves 4096 output tokens and uses about 300. The neocloud deployment is
over its `itpm` for real, and sets `tpm` too, which the ITPM/OTPM path ignores.

## Inputs

**Requests** (`--input`), as CSV, JSON lines, a JSON array, or `{"data"|"logs"|"requests": [...]}`:

| field | meaning |
| --- | --- |
| `t`, `start`, `startTime` (or `startMs`) | when the request reached the gateway: epoch seconds or milliseconds, or an ISO date (spend logs write UTC without a zone); `startMs`/`endMs` are milliseconds as given, so they may be relative |
| `endTime`, `end` (or `endMs`, or `elapsedMs`) | when it finished: its reservation becomes real usage then; without one, at once |
| `deployment`, `model_id` (or `metadata.model_id`, `metadata.model_info.id`) | the deployment, as `model_info.id` names it |
| `model_group`, `model` | the model group (`model_name`), with `api_base` when a group has several deployments |
| `input`, `prompt_tokens` (or `metadata.usage_object.prompt_tokens`) | input tokens |
| `cached`, `cached_tokens`, `cache_read_input_tokens` (or `metadata.usage_object.prompt_tokens_details.cached_tokens`) | cached input tokens, which do not count after the call |
| `output`, `completion_tokens` | output tokens |
| `maxTokens`, `max_tokens`, `max_completion_tokens`, `max_output_tokens` (or the same in `proxy_server_request`) | what the request asked for; spend logs hold it only when the request body is stored |
| `status`, `outcome` | `success` or `failure`; empty is unknown and counted as a success |

LiteLLM's spend logs (`/spend/logs`) have these fields. Rows without a start time or an input count are counted and
not replayed. With a config, a row belongs to the deployment whose `model_info.id` it names, else the deployment of its
group with its `api_base`, else the only deployment of its group; a row that matches none is listed as unattributed
(with the reason), never dropped silently. Without a config, each deployment id (or model group) is its own deployment.

**Config** (`--config`, optional): the LiteLLM proxy config, YAML or JSON. Read: `litellm_params.itpm`, `otpm`, `tpm`,
`rpm`, `max_tokens` (or `max_completion_tokens`, `max_output_tokens`), `api_base`, `model_info.id`, and
`router_settings.optional_pre_call_checks`. An `os.environ/` reference is reported and not replayed (give it with
`--itpm`/`--otpm`).

**Options:** `--itpm N` and `--otpm N` (one value for every deployment, over the config), `--max-output N` (the model's
max output, default 4096), `--reserve-fraction F` (`NO_MAX_TOKENS_TPM_RESERVATION_FRACTION`, 0.01–1, default 0.25),
`--window S` (`LITELLM_RATE_LIMIT_WINDOW_SIZE`, default 60), `--max-reject PCT` (default 0.5), `--headroom PCT`
(default 20), `--min-samples N` (requests a deployment needs before it gets a recommendation, default 20).

## The replay

Per deployment, requests in start order, in fixed windows of `--window` seconds:

| Step | What is modelled |
| --- | --- |
| before the request | every admitted request that has ended by now is settled: its reservation in the window it was made in is replaced by real usage (input − cached, output), or refunded when it failed |
| the check | a 429 when the window's tokens plus this request's reservation exceed the limit: input (its recorded prompt tokens) against `itpm`, the output reservation against `otpm` |
| a 429 | counted once, on ITPM, OTPM or both; it is a **reservation-only** rejection when real usage alone (everyone's, its own included) would have fit |
| admitted | its reservations are added to the window |

Reported per deployment: requests, failures, windows with traffic, the busiest window's real input and output, where
the output reservations came from (request, deployment, default) and the **reservation ratio** (reserved output over
the output successful requests used), and for the configured (or flagged) limits the 429s, the reservation-only share
and the windows hit.

**Recommendation.** For each side, the smallest limit (to one token) whose replay rejects at most `--max-reject` percent
of the deployment's requests, found by bisection on the replay with the other side off, then raised by `--headroom`
and rounded up. `needed.otpmIfExact` is the same search with reservations equal to real output: the gap to
`needed.otpm` is what over-reservation costs. `after` replays the recommended pair.

## Findings

| id | severity | when |
| --- | --- | --- |
| `rejects-traffic` | error | the configured (or flagged) limits reject more than `--max-reject` percent of the requests; the advice raises only the side that rejects, never lowers a configured value |
| `reservation-only` | warning | at least half the 429s are reservations only: advice to send a realistic `max_tokens`, set the deployment's `max_tokens`, or lower the reserve fraction, with the otpm exact reservations would need |
| `combined-ignored` | warning | a deployment sets `tpm` and `itpm`/`otpm`: the docs say the ITPM/OTPM path wins and combined TPM tracking is ignored |
| `env-reference` | warning | `itpm`/`otpm` is an `os.environ/` reference: not replayed |
| `unattributed`, `no-time`, `no-tokens` | warning | rows that could not be replayed, with counts |
| `over-reservation` | info | no 429s, but reservations push the otpm this traffic needs more than 1.5× (and 1000 tokens) above real output |
| `pre-call-check` | info | limits are set and `router_settings.optional_pre_call_checks` does not list `enforce_model_rate_limits`, which the docs' example enables |

`--patch-out FILE` writes a `model_list` fragment with the recommended `itpm`/`otpm` per deployment (with `api_base`
and `model_info.id` to find the entry), keeping a configured value that is above the recommendation, and the pre-call
check. Merge it by hand. `--fail` exits 3 on an error finding. `--json` prints the report (`kind:
aiinfra.hybrid.token-limits`). Over MCP: `hybrid_token_limits`.

## Limits

- **A model of the limiter, not the limiter.** The check, fixed windows aligned to the clock, and a reservation that
  stays in the window it was made in are how this models LiteLLM's documented behaviour; check the version you run.
  Proxy replicas are assumed to share counters (Redis).
- **The input estimate** is the recorded prompt tokens; LiteLLM estimates from the messages before the call, which can
  differ a little.
- **`max_tokens` is often missing from spend logs**: LiteLLM stores the request body only when configured to. A row
  without it reserves the default, which is what LiteLLM does when the request has none; if your callers do send it,
  record it, or the replay overstates the reservations.
- **Retries and fallbacks** after a 429 are not replayed: a rejected request is counted once and drops out.
- **Scope**: deployment limits in `model_list`. The release notes also announce per-key and per-team ITPM/OTPM; the
  docs document project limits (`model_itpm_limit`, `model_otpm_limit`, stored in the proxy database) and combined
  `tpm_limit`/`model_tpm_limit` on keys, users and teams. Those are not replayed.
