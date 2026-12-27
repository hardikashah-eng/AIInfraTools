# retire: which gateway model groups survive their models' retirement?

Providers retire models on a date: Anthropic, OpenAI, xAI, Databricks, the clouds' managed services, and your own
platform team when it decommissions an on-prem model. LiteLLM's model cost map carries a `deprecation_date` per
model, and since v1.110 the proxy raises [model deprecation alerts](https://docs.litellm.ai/docs/proxy/alerts/model-deprecations)
([announcement](https://docs.litellm.ai/blog/model-deprecation-alerts), November 2026): configured models that have
retired or retire within 30 days and still have traffic, in the dashboard and by email. It is explicit that "LiteLLM
does not switch models for you".

What the alert does not say is what the retirement does to the model groups callers use. A group (`model_name`) is
served by several deployments and by the groups its fallbacks lead to, so one retirement can:

- cost a group part of its capacity while other deployments keep serving it;
- leave a group answering only through a fallback, after a failed attempt, with another model's latency and price;
- stop a group entirely;
- silently remove the failover of every group that falls back to it, while their primaries look healthy.

This command answers that question from files, so it runs offline and in CI on every change to a gateway config, on
several gateways (sites) at once, before the dates arrive. It reads the gateway config the same way
[residency](residency.md) does (aliases, `fallbacks`, `context_window_fallbacks`, `content_policy_fallbacks`,
`default_fallbacks`, wildcards).

```bash
aiinfra inference retire --config litellm.yaml --catalog model_prices_and_context_window.json            # the report
aiinfra inference retire --config dc1=dc1/litellm.yaml --config cloud=cloud/litellm.yaml \
  --catalog model_prices_and_context_window.json --retire notices.csv --usage usage.csv --fail            # CI gate
```

The example ([examples/retire-litellm.yaml](../examples/retire-litellm.yaml), run by
[examples/retire.sh](../examples/retire.sh) on 2026-12-10, 45 days ahead) has one group whose only model retired
three weeks ago (requests fail today), a batch group whose model retires tomorrow and that will answer only through
its fallback, a coding group that loses 40% of its rpm when Claude Opus 4.5 retires, and a context-window fallback
whose on-prem model is being decommissioned, so the summarizer's long-prompt failover dies with it.

## Inputs

| flag | what is read |
|---|---|
| `--config [SITE=]FILE` (repeatable) | a LiteLLM proxy config, YAML or JSON: `model_list` (`model_name`, `litellm_params.model`, `rpm`, `tpm`, `model_info.id`, `model_info.deprecation_date`), `router_settings` or `litellm_settings` fallbacks, `model_group_alias`. `SITE=` names the gateway; the default is the file name |
| `--catalog FILE` | LiteLLM's model cost map (`model_prices_and_context_window.json`, the live one or the copy your gateway uses): `deprecation_date` in `YYYY-MM-DD` per model key ([format](https://docs.litellm.ai/docs/provider_registration/add_model_pricing)). `sample_spec` is skipped |
| `--retire FILE` (repeatable) | CSV, JSON or JSON lines with `model,date[,source,replacement]`: notices the cost map does not carry, such as a cloud's model lifecycle page for Bedrock, Vertex AI or Azure AI Foundry deployments, or a self-hosted model your platform plans to drop. `model` is matched against `litellm_params.model` exactly, or as a glob (`bedrock/anthropic.claude-3-*`) |
| `--usage FILE` (repeatable) | rows with `model_group` (or `model_name`, `model`), `requests` (or `count`, `request_count`) and optionally `spend` and `site`, from LiteLLM's spend logs (counted per model group: a log has a row per call and no count) or your metrics. Affected groups are ranked by traffic, and a group nobody calls is marked low priority. Every row needs a request count, 0 included, because a row without one would mark its group as one nobody calls; a blank `spend` is unknown. A count or spend must be a plain number, 0 or more: `$12`, `1,200` and `-5` stop the run (exit 2) naming the file, row, group and column, since a comma is a thousands separator in some locales and the decimal mark in others |
| `--date YYYY-MM-DD` | the day to judge from (default: today, UTC) |
| `--days N` | how far ahead a retirement counts (default 30, LiteLLM's own window) |

Without `--catalog`, give `--retire` notices; one of them is needed.

## A deployment's retirement date

First found wins:

1. `model_info.deprecation_date` on the deployment, LiteLLM's own override;
2. a `--retire` notice for its `litellm_params.model` (an exact match first, then a glob);
3. the cost map entry for `litellm_params.model`, then for the same key without its first provider segment
   (`anthropic/claude-opus-4-5` → `claude-opus-4-5`), the way LiteLLM looks models up.

A deployment with no date is **unknown**: it is listed and counted, never taken as safe. A wildcard deployment
(`openai/*`) is **unchecked**: it can serve any model of the provider, so no one date applies.

Each deployment is then *retired* (the date is on or before `--date`), *retiring* (within `--days`), or still
serving (later, or unknown).

## Statuses

For each group on each gateway, counting its own deployments (an alias resolves to the group it names):

| status | when | severity |
|---|---|---|
| `ok` | no deployment retires in the window | |
| `degraded` | some deployments retire, others keep serving. The group loses that share of its deployments and, when every deployment states `rpm` or `tpm`, that share of its rpm or tpm. A deployment that has already retired is named: the router keeps sending it requests that fail until it cools down, so remove it now | warning |
| `fallback-only` | every deployment retires, and a fallback (any kind, transitively, `default_fallbacks` included) still reaches a deployment that serves. The path is given | warning |
| `dead` | every deployment retires in the window and no fallback reaches one that serves | error |
| `retired-now` | every deployment has already retired and no fallback serves: requests fail today | error |

And across the config:

| finding | when | severity |
|---|---|---|
| `dead-fallback` | a fallback target (from `fallbacks`, `context_window_fallbacks`, `content_policy_fallbacks` or `default_fallbacks`) whose deployments all retire. The groups that point at it lose their failover while their primaries look fine | error |
| `cross-site` | with several `--config`, a group that keeps serving on one gateway but is `fallback-only`, `dead` or `retired-now` on another | warning |
| `replacement` | a notice's `replacement`, or a cost map entry with a key containing `replacement`, names the model to move to; says whether a group on this gateway already serves it | info |

A fallback to a group with no deployment at all is not a retirement; [residency](residency.md) reports it as
*missing*.

## Output

A table of the affected groups, worst status first, then by traffic with `--usage` (else by the number of deployments
retiring): group, site, status, the date that matters (the first retirement for `degraded`, the last for the others),
days left (negative once past), deployments retiring out of the total, and with `--usage` requests and priority. Then
each finding with one action, the deployments with no known date, and the wildcard deployments not checked.

`--json` prints one object: `asOf`, `days`, `horizon`, `sites`, `groups` (affected first; each with its deployments,
their states, dates and where each date came from), `findings`, `counts`, `unknown`, `unchecked`, `ranking`, `failing`
and `scope`. `--fail` exits 3 when a group is `dead` or `retired-now`, or a fallback target retires.

## Limits

- Dates are only as good as their sources: a model missing from the cost map, a self-hosted engine (`hosted_vllm/…`)
  or a cloud deployment the map does not list is *unknown* until a notice or `model_info.deprecation_date` gives it a
  date.
- It reads the config, not the proxy database: models, tag routing, per-key model access and team settings added
  through the admin UI are not seen. Export them into the config, or run it against each gateway's config file.
- A fallback that answers is not checked for quality, context length or price; `fallback-only` says only that requests
  still get an answer.
- The replacement is taken from the notice or cost map as written; whether it is a good replacement for your
  workload is for your evaluations to say.
