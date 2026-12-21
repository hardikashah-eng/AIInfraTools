# LiteLLM's generic `"*"` fallbacks in the policy gate and the TTFT replay

Date: 2026-12-21. Status: draft PR. Follows the residency fix for the same rule (PR #238).

## Problem

LiteLLM has two ways to write a fallback that applies to every model group: `default_fallbacks`, and a `fallbacks`
entry keyed `"*"`. The Router turns the first into the second: it appends `{"*": default_fallbacks}` to `fallbacks`
([router.py, v1.60.0](https://raw.githubusercontent.com/BerriAI/litellm/v1.60.0/litellm/router.py), lines 420–425).
When a group fails, `get_fallback_model_group`
([fallback_event_handlers.py, v1.60.0](https://raw.githubusercontent.com/BerriAI/litellm/v1.60.0/litellm/router_utils/fallback_event_handlers.py))
takes the group's own entry first (the first exact key wins, even an empty list) and only then the last `"*"` entry.
The docs say the same: "A model-specific fallbacks … overrides default fallback"
([Proxy reliability](https://docs.litellm.ai/docs/proxy/reliability), "Default Fallbacks"; read from its v1.60.0
source, `docs/my-website/docs/proxy/reliability.md`).

Two tools read `fallbacks` without that rule:

- `inference-ops/src/policy.mjs`: `require_fallback` reported `gateway/no-fallback` for a group covered only by a `"*"`
  entry, `forbid_default_fallbacks` let a `"*"` entry through, and `default_fallbacks` counted as a fallback for a
  group whose own empty entry overrides it.
- `hybrid-tracing/src/ttft-timeout.mjs`: stored `"*"` as a group named `*` (`fallbacks.get('*')`), so a cut stream on
  a group covered only by `"*"` was replayed as an error instead of a fallback, and `no-fallback` warned wrongly.

## Change

- Policy: a `"*"` entry in `fallbacks` (router or litellm settings) is generic. `require_fallback` passes when the
  group's first own entry is non-empty, or, with no own entry, when `"*"` or `default_fallbacks` has a target.
  `forbid_default_fallbacks` adds a `gateway/default-fallbacks` finding for a non-empty `"*"` entry, pointing at its
  line, beside the existing one for `default_fallbacks`.
- TTFT replay: `"*"` is taken out of the per-group map and becomes `defaultFallbacks` when `default_fallbacks` is not
  set (the Router's appended entry is the last `"*"`, so `default_fallbacks` wins when both are set). `defaultFrom`
  names the source, so `fallback-cut-too` says `("*")` or `(default_fallbacks)`.

`residency.mjs` (PR #238) is not touched; `fallbackEdges` is unchanged.

## Trade-offs and assumptions

- Only the `fallbacks` kind is generic. In v1.60.0 `context_window_fallbacks` and `content_policy_fallbacks` are looked
  up by exact key only (`_get_fallback_model_group_from_fallbacks`), so a `"*"` there is not treated as generic here.
- The policy gate unions `"*"` and `default_fallbacks` for `require_fallback` (either one counts); the replay follows
  LiteLLM's last-`"*"`-wins order, since it estimates timing. An explicit `default_fallbacks: []` (which LiteLLM turns
  into `{"*": None}` and so disables a written `"*"`) is read as unset by both.
- LiteLLM's "stripped" and provider-prefixed key matches (`_check_stripped_model_group`) are not modelled.
