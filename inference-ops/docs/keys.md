# keys: who can call what through the gateway

The gateway config says where each model group runs; the keys say who can call it. In LiteLLM those live in the
proxy's database, not the config: a virtual key lists models (or none, or `all-team-models`, which mean its team's list, or every model),
a budget, an expiry, a team. A residency policy that keeps EU personal data in the EU means little if a CI smoke-test
key with no team can call the EU support model, or if a growth team's experiment key can call everything. This
command audits an export of the keys and teams against the same policy file that [policy](policy.md) and
[residency](residency.md) read.

```bash
curl -s -H "Authorization: Bearer $LITELLM_MASTER_KEY" "$LITELLM_URL/key/list?return_full_object=true&size=1000" > keys.json
curl -s -H "Authorization: Bearer $LITELLM_MASTER_KEY" "$LITELLM_URL/team/list" > teams.json
aiinfra inference keys --keys keys.json --teams teams.json --policy policy.yaml --config litellm.yaml --fail
```

The export holds key hashes and aliases, never the keys themselves; the report names keys by alias.

## The policy

```yaml
classes:
  eu-personal:
    allowed: [eu-*]
    groups: [support-agent, embed-eu]
    teams: [support, eu-ops]       # the teams cleared to send this class; a class with no teams is not checked
keys:
  require_owner: true              # a team or a user
  require_budget: true             # max_budget on the key or its team
  require_expiry: true
  max_lifetime_days: 365           # expires − created_at
  stale_after_days: 90             # last_active (or created_at with no spend, when last_active is missing)
```

## Rules

| Rule | Level | What it finds |
| --- | --- | --- |
| `keys/class-access` | error | The key can reach a group that carries a class (directly, through `all-proxy-models`, an empty list or `all-team-models`, its team's list, or an alias in `--config`) and its team is not cleared for that class |
| `keys/all-models` | warning | The key can call every model on the gateway |
| `keys/no-owner` | warning | The key has no team and no user |
| `keys/no-budget` | warning | Neither the key nor its team has `max_budget` |
| `keys/team-budget-only` | note | Only the team's budget caps the key, so one client can use all of it |
| `keys/no-expiry` | warning | The key never expires |
| `keys/long-lived` | warning | The key lives longer than `max_lifetime_days` |
| `keys/stale` | warning | Not used for `stale_after_days` |
| `keys/unused` | warning | No `last_active`, created more than `stale_after_days` ago, and no spend |

Blocked and expired keys are listed but not checked. `--now` evaluates as of a fixed time, so a CI run is
reproducible. A time with no zone (`2026-12-06 01:00:00`, in `expires`, `created_at`, `last_active` or `--now`) is
read as UTC, like a date alone, so the result does not depend on the time zone of the machine that runs it. `--fail` exits 3 on an error finding; with `--strict`, on a warning too.

## Limits

It reads exports, so it is as current as the export. Model access granted through access groups, organization
settings or the proxy's `general_settings` is not resolved: a key whose models name an access group is treated as
calling that name. Tag-based routing is not seen. User-level budgets (`/user/list`) are not read.
