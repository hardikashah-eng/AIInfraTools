# residency: where can a request really end up?

Gateways route by region, and teams check that each model group's deployments sit in the right place. The leaks
are elsewhere: in the paths a request takes when its first choice fails. An EU group whose primaries are all in
Frankfurt, with a `fallbacks` entry to a global group, sends EU personal data to the US exactly when the EU
deployments are overloaded or down. A `default_fallbacks` entry applies to every group. An alias or a wildcard
deployment (`openai/*`) can serve a name nobody listed. LiteLLM's own multi-region guide notes that location-based
routing alone does not enforce data residency.

This command walks every path, fallbacks included, from each model group to every deployment that can serve it, and
checks each deployment's region against the regions allowed for the data the group carries. It runs in CI on every
change to the gateway config.

```bash
aiinfra inference residency --config litellm.yaml --policy residency.yaml          # the report
aiinfra inference residency --config litellm.yaml --policy residency.yaml --fail   # exit 3 on a leak (CI)
```

## The policy

```yaml
classes:
  eu-personal:                       # a data class
    allowed: [eu-*, europe-*, fra-dc1]   # region patterns it may be processed in
    groups: [support-agent, embed-*]     # model groups (patterns) that carry it
  public:
    allowed: ["*"]
    groups: [chat-global]
regions:
  hosts:                             # api_base host pattern → region (self-hosted and neocloud endpoints)
    "*.fra-dc1.internal": fra-dc1
  providers:                         # providers whose deployments carry no region parameter
    openai: us
```

A deployment's region is, first found: `model_info.region`; the provider's region parameter (`aws_region_name`,
`vertex_location`, `region_name`); the `api_base` host matched against `regions.hosts`; the provider default in
`regions.providers`. Otherwise it is *unknown*: reported, and a failure with `--strict`. Values written as
`os.environ/…` are not resolved: a region read from the environment can't be checked from the file, so give such
deployments `model_info.region`.

## What is walked

From each group a class covers: the group's deployments; the groups its `fallbacks`, `context_window_fallbacks` and
`content_policy_fallbacks` lead to (in `router_settings` or `litellm_settings`), transitively; `default_fallbacks`
from every group, since they apply to any; aliases (`model_group_alias`); and wildcard deployments for a name no group
defines. A fallback to a group with no deployment is reported as *missing*. Groups no class covers are listed, so a
new group can't slip in unchecked.

## Limits

The audit reads the config, not traffic: tag-based routing, per-key model access and team-level overrides that live in
the proxy database are not seen. A provider's "region" is where the endpoint runs; whether the provider processes or
stores data elsewhere (abuse monitoring, global inference profiles) is a contract question this can't answer.
