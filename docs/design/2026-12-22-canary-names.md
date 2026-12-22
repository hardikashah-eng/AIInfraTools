# llm-d canary: check every name before the first write

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`fleetops shadow canary start` (`fleetops/src/shadow-canary.mjs`, `start`) checked only `--group` against KServe's
naming rule. `--namespace`, `--baseline` and `--candidate` went into the `kubectl patch` commands and the judge's
PromQL selectors as they came.

With `--live`, `apply` runs the baseline's patch and then the candidate's. When the candidate's name is one Kubernetes
can never have (an easy slip: the model's name, `Qwen/Qwen2.5-7B-Instruct`, which is `spec.model.name` in
`fleetops/deploy/shadow-gate/llmd-canary-example.yaml`, in place of the LLMInferenceService's name `chat-v2`):

- the baseline's patch is written: its `route.group` and a weight of 990,000;
- the candidate's patch fails, the command exits with kubectl's error, and no canary is saved, so there is nothing to
  roll back from, and the audit log has no entry for the write that did happen.

A namespace with a capital letter fails on the first patch instead, with kubectl's error rather than one that names
the flag. And since the names go into `namespace="…"` and `llm_isvc_name="…"`, a `"` in one changes the query that
`advance` sends to Prometheus or to the judge.

Reproduction on main (a kubectl stub that, like the API server, patches only objects that exist):
`start --namespace llm --group chat --baseline chat-v1 --candidate Qwen/Qwen2.5-7B-Instruct --live` writes chat-v1's
patch, then fails.

## Fix

`start` checks, before it returns a state (and so before `apply` can run):

- the namespace is an RFC 1123 label: lowercase letters, digits and `-`, starting and ending with a letter or digit,
  at most 63 characters;
- the baseline and candidate are RFC 1123 subdomains: labels as above joined by `.`, at most 253 characters.

Source for both rules: Kubernetes' "Object Names and IDs" page
(kubernetes.io/docs/concepts/overview/working-with-objects/names/), which says most resource types' names are DNS
subdomains and namespaces' are DNS labels, with the 63- and 253-character limits (cited from memory of that page,
not fetched for this change). The group check is unchanged and now uses the same label pattern.

## Trade-offs and assumptions

- The subdomain rule is the loosest the API server applies to a custom resource's name by default. If KServe's webhook
  is stricter for LLMInferenceService (for example DNS-1035: no leading digit, no dot), a name that passes here can
  still be refused by kubectl. Chosen so that no name that can exist is refused here; not checked against KServe's
  webhook code.
- A name that is well formed but does not exist (a typo such as `chat-v3`) still writes the baseline's patch before
  the candidate's fails. Fixing that needs a `kubectl get` of both members before the first patch, which is a second
  cluster call per start; left for a separate change.
- The canary's `--name` is not checked: it names only the local state file, which already replaces other characters.
- `advance` reads saved state as it is. A canary saved before this change with a bad name would have failed its first
  live start, so none is expected.
