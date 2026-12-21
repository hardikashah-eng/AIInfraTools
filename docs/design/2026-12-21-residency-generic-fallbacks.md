# Residency: LiteLLM's generic fallbacks, walked the way the Router takes them

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra inference residency` walks every path a request for a model group can take through a LiteLLM gateway,
fallbacks included, and fails CI when one leaves the group's allowed regions (`inference-ops/src/residency.mjs`,
`reach`). It read LiteLLM's fallback lists as plain `{group: [targets]}` edges, which is wrong in two ways:

1. **A `"*"` key was never followed.** LiteLLM's `get_fallback_model_group`
   (`litellm/router_utils/fallback_event_handlers.py`) checks a failed group's exact key, then a provider-stripped
   key, then a generic `"*"` entry. The audit took `"*"` for a group literally named `*`, which no request reaches.
   A config whose only fallback is `fallbacks: [{"*": [global-us]}]` passed `--fail` with exit 0, while every EU
   group without its own entry fails over to `us-east-1`. A false negative in a residency gate.
2. **`default_fallbacks` was added to every group.** LiteLLM's Router appends `default_fallbacks` as one more
   `{"*": …}` entry (`Router.__init__`, v1.60.0), and an exact match breaks the lookup before it, so a group's own
   entry overrides the default. The docs say so: "A model-specific fallbacks … overrides default fallback"
   (docs.litellm.ai/docs/proxy/reliability). The audit reported default-fallback paths for groups that never take
   them, so teams had to remove a `default_fallbacks` entry that was not leaking.

## Fix

`reach` collects the generic targets per kind: `"*"` entries of `fallbacks`, `context_window_fallbacks` and
`content_policy_fallbacks`, plus `default_fallbacks` under `fallbacks`. At each group on the walk, a kind's generic
targets are added only when the group has no entry of its own of that kind; an own entry with an empty list still
overrides, as an exact match does in LiteLLM (the lookup returns `[]`, not `None`). The walk stays transitive: a
failed fallback target is looked up the same way (`run_async_fallback` calls back into the fallback handler, up to
`max_fallbacks`). Paths name the hop: `"*" fallback → global`, `default_fallbacks → global`.

`fallbackEdges` is unchanged, so `policy` and `hybrid-tracing`'s TTFT replay read the config as before. `retire`
calls `reach` for its fallback-only check, so it now walks the same paths.

## Trade-offs and assumptions

- **Both generic lists are walked when both are set.** LiteLLM v1.60 keeps the last `"*"` entry it meets, which is
  `default_fallbacks` (appended last), so it would not take an explicit `"*"` entry then. Walking both can report a
  path LiteLLM does not take. For a gate that is the safe side; it is documented in `docs/residency.md`.
- **`"*"` in `context_window_fallbacks` and `content_policy_fallbacks` is walked the same way.** Whether LiteLLM's
  lookup for those two kinds honours `"*"` was not confirmed from source (main moved routing into a Rust core whose
  source was not read). Walking it errs towards reporting.
- **Not modelled:** the provider-stripped key match (a `"openai/gpt-4o"` key matching group `gpt-4o`), dict-valued
  fallback targets (`{"model": …}`), `max_fallbacks` depth, and whether an alias's own name or its target is the key
  LiteLLM looks fallbacks up by.
- Checked against LiteLLM v1.60.0 source and the current reliability docs; not run against a live LiteLLM proxy.
