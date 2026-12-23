# Exact response cache per caller, replayed before the upgrade

LiteLLM v1.114.0 changes who can read an exact-match response cache entry
([release notes](https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0)). Before, two virtual keys that sent the same
request shared one cached response. Now each key reads and writes its own entries, and the notes say to expect fewer
cache hits and more provider calls. `exact_cache_scope: team` under `cache_params` shares entries among the keys of one
team. Semantic caches do not change.

The [caching controls docs](https://docs.litellm.ai/docs/proxy/caching_controls) add three things that make this
easy to miss:

- the partitioning is **backported to v1.108.32, v1.112.8 and v1.113.6**, so a patch upgrade inside a minor you already
  run brings it too;
- the default is `exact_cache_scope: "key"`; with `"team"`, **a request with no team falls back to per-key entries**;
- **callers with no key or user identity do not share a global partition.**

Whether any of that costs money is a property of the traffic, and the gateway already logs it: every exact-cache hit
that was served from an entry a different key wrote becomes a provider call. `aiinfra hybrid cache-scope` replays
recorded requests in time order under the per-key and the per-team scope and says, per model group and per caller,
which hits survive, how many provider calls and how much spend the lost ones add, and whether team scope keeps them.
It reads files only; it never calls a gateway.

```bash
# logs from a LiteLLM logging callback (StandardLoggingPayload, one JSON object per line) and the proxy config
aiinfra hybrid cache-scope --input payloads.jsonl --config litellm.yaml

# CI: exit 3 when more than 2% of the recorded requests would become provider calls
aiinfra hybrid cache-scope --input spend-logs.json --max-lost 2 --fail --json
```

Try it on the synthetic example: `--input examples/cache-scope-logs.jsonl --config examples/cache-scope-litellm.yaml`.
Two keys in the `search` team share prompts with each other and with a `support` key and a key that has no team. Per
key, 15 of 23 hits become provider calls; team scope keeps the five that `search` keys served each other, and cannot
help the key with no team.

```
scope key    hits kept 8/23        lost 15 (65.2%)     +15 provider calls (53.6% of requests), $0.1224
scope team   hits kept 13/23       lost 10 (43.5%)     +10 provider calls (35.7% of requests), $0.0816
recommended: exact_cache_scope team (team scope keeps 5 of 15 hits per-key scope loses, if keys of a team may share cached responses)
```

## Inputs

**Requests** (`--input`), as JSON lines, a JSON array, `{"data"|"logs"|"requests": [...]}`, or CSV:

| field | meaning |
| --- | --- |
| `startTime`, `start`, `t`, `timestamp` | when the request reached the gateway: epoch seconds (StandardLoggingPayload's float), milliseconds, or an ISO date (spend logs write UTC without a zone) |
| `cache_hit`, `cacheHit` | whether the response came from the cache: a boolean (StandardLoggingPayload), or `True`/`False` text |
| `cache_key`, `cacheKey` (or `hidden_params.cache_key`) | the exact-match cache key the request read or wrote |
| `metadata.user_api_key_hash`, `api_key`, `key` | the caller: the hashed virtual key |
| `metadata.user_api_key_team_id`, `team_id`, `team` | the key's team |
| `saved_cache_cost` | what LiteLLM logged a hit as saving |
| `response_cost`, `spend`, `cost` | what the request cost |
| `model_group`, `model` | the model group, for the per-group table |

The field names are [StandardLoggingPayload's](https://docs.litellm.ai/docs/proxy/logging_spec) (what logging
callbacks such as S3, GCS or a generic logger write) and those of spend-log rows. Rows without a readable start time,
and rows without a cache key, are counted and not replayed; a hit without a cache key is reported.

**Config** (`--config`, optional): the LiteLLM proxy config, YAML or JSON. Read: `litellm_settings.cache`,
`litellm_settings.cache_params.type` (`redis`, `s3`, `gcs` and `local` are exact-match; `*-semantic` types are
semantic), `cache_params.exact_cache_scope`, `cache_params.mode`, and `litellm_params.cache` on models.

**Options:** `--scope key|team` (the scope to judge, over the config; default the configured scope, else `key`),
`--max-lost PCT` (the share of the replayed requests that may become provider calls before it is an error, default 5),
`--top N` (callers listed, default 10).

## The replay

Requests in start order. Each scope keeps the set of entries written, by partition and cache key: per key, the
partition is the caller; per team, the caller's team, else the caller. A recorded miss writes its entry. A recorded hit
**survives** when its partition already holds the key; otherwise it is **lost**: it becomes a provider call, which
writes the partition's entry, so the caller's next hit on that key survives. A request with no caller identity reads
and writes nothing.

A lost hit is priced at its `saved_cache_cost` when LiteLLM logged one, else at the cost of the request that first
wrote that cache key in the logs; with neither it is counted as unpriced.

Reported: per scope, hits kept and lost, the extra provider calls and spend, and the share of hits and of requests; per
model group and per caller (the callers that lose most first), the hits lost under each scope; and a recommendation.

## Findings

| id | severity | when |
| --- | --- | --- |
| `lost-hits` | error, else warning | the judged scope loses hits: error when more than `--max-lost` percent of the replayed requests become provider calls |
| `team-keeps` | info | team scope keeps some of the hits per-key scope loses; advice that it lets the keys of a team read each other's cached responses |
| `no-team` | warning | lost hits from keys with no team, which team scope cannot keep |
| `no-identity` | warning | hits with no caller identity, counted as lost under both scopes |
| `no-cache-key`, `no-time` | warning | rows that could not be replayed, with counts |
| `unpriced` | info | lost hits with no price in the logs |
| `semantic-cache` | info | the config's cache is semantic: the change does not apply, no error is raised |
| `cache-off`, `opt-in-cache`, `no-hits` | info | the config does not turn the cache on, `mode: default_off`, or no recorded hit |

`--fail` exits 3 on an error finding. `--json` prints the report (`kind: aiinfra.hybrid.cache-scope`). Over MCP:
`run_command` with `hybrid cache-scope`.

## Limits

- **A replay of what was recorded, not the cache.** TTLs, evictions, `s-maxage`, `no-cache`/`no-store` and
  per-request `namespace` controls are as recorded: a lost hit's own entry is assumed to live as long as the shared one
  did (it is younger, so it does unless the cache evicted it).
- **The cache key in the logs is the shared key.** Logs written before the upgrade carry the key every caller shared;
  the replay partitions it. Logs written after the upgrade already show the partitioned behaviour.
- **Callers with no identity.** The docs say they do not share a global partition; this counts every hit of theirs as
  lost, which may overstate the loss if your version caches them some other way.
- **Exact versus semantic hits** are not told apart in the logs: with a semantic cache configured, the replay is shown
  but not judged. A proxy that runs both kinds is not modelled.
- **Prices** come from the logs, not a price list: a writer that was itself discounted prices its lost hits the same.
- **Team membership** is the team logged with the request, not the team a key has today.
