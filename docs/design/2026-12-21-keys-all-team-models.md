# `aiinfra inference keys`: `all-team-models` means the team's list

Date: 2026-12-21. Status: draft PR.

## Problem

LiteLLM keys can list the special value `all-team-models` instead of model names. LiteLLM's key auth treats it like an
empty list: "Both an empty key `models` list and `all-team-models` let the team check determine access when a team is
attached" ([LiteLLM key auth](https://docs.litellm.ai/docs/proxy/key_auth_arch)). The audit only knew the empty list
and `all-proxy-models`/`*`, so it read `["all-team-models"]` as one model named `all-team-models`. That name matches no
data-class group, so the key's class access was never checked: a key on an uncleared team that could reach a
restricted group passed `--fail`, while the same key with `models: []` was an error.

## Change

`effectiveModels` treats a key whose own list holds `all-team-models` as having no key-level list: the team's list
applies, and with no team (or a team with no list), every model, as for an empty list. The rest of the audit is
unchanged.

## Trade-offs

- A list that mixes `all-team-models` with names (`["all-team-models", "x"]`) is read as the team's list alone, since
  LiteLLM says `all-team-models` "removes the key's own model restriction". If LiteLLM ever also admitted the extra
  names, the audit would under-report those names; the docs give no such case.
- With no team, LiteLLM still applies the owner's user-level model limits; the audit doesn't read `/user/list` (already
  in the doc's limits), so it reports every model, as it does for an empty list.
- `all-proxy-models` on a key is left as every model. The same LiteLLM page says it imposes "no model restriction at
  that layer, like an empty list" with the team check still applying, so the audit may over-report such a key on a
  team with a list. That errs toward a finding and is left for a separate change.
