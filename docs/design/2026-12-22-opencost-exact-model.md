# harness-ledger `--opencost-model`: the exact model, not every model with the same last name part

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`harness-ledger economics --opencost FILE|URL` reads OpenCost's `/inferenceCost/total` answer, whose rows are keyed
`"<model_name>:<namespace>"` (header of `harness-ledger/src/opencost.mjs`), and `--opencost-model NAME` picks the
deployment whose measured cost per token becomes the self-hosting price.

`pick()` matched a row when its model equalled `NAME` **or** when the two names' last path parts were equal, and then
token-weighted every matching row into one price (the branch commented "several namespaces of one model"). So with
`meta-llama/Llama-3.1-8B-Instruct` and `acme/Llama-3.1-8B-Instruct` (an org's own copy or fine-tune, a different
deployment) both in OpenCost, asking for the full name `meta-llama/Llama-3.1-8B-Instruct` returned the average of the
two. Reproduction on main (the new test's first case, made-up prices, equal tokens): rows at $0.10 / $0.40 and
$0.90 / $3.60 (input / output per million tokens) came back as $0.50 / $2.00, keyed
`meta-llama/...:prod+acme/...:prod`, with no warning.

## Fix

- The exact model name wins: when any row (in `--opencost-namespace`, if given) has it, only those rows are used.
- Only when none has it does the last path part match, which keeps the short-name convenience
  (`--opencost-model Llama-3.1-8B-Instruct`).
- If that loose match fits more than one distinct model name, the run stops and names them all, instead of averaging
  them.
- Several namespaces of one model are still token-weighted, as before.

## Trade-offs and assumptions

- A short name that fits two models now errors where it used to return a blended number. That breaks a run that
  "worked", deliberately: the blend was not the cost of either deployment.
- The ambiguity check counts models with a row in OpenCost even if their cost is zero. Stricter than counting only
  priced rows, so a zero-cost twin also asks for the full name.
- An exact-name row with no cost is reported as before ("has … but no cost"), not filled in from a same-named model.

## Not changed

- `--opencost-prom` filters with `model_name="NAME"` in PromQL, so it matches exactly and a short name finds nothing
  there; the two sources still differ on short names.
- The REST URL puts `--opencost-window` into the query string without URL-encoding it.
