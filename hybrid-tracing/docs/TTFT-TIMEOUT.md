# A first-token deadline, replayed before it is turned on

LiteLLM v1.114.0-rc.1 (10 December 2026) adds `stream_ttft_timeout`: the seconds a streamed attempt may wait for its
first output before the gateway gives up on it and takes its usual retry and fallback path
([release notes](https://docs.litellm.ai/release_notes/v1.114.0rc1/v1-114-0-rc-1),
[pull request](https://github.com/BerriAI/litellm/pull/51974)). It fixes a real hybrid failure: a stalled on-prem
engine that holds the user until the client's own timeout, while a healthy fallback sits idle. Its value is the
whole question:

- **Too low**, and it cuts streams that were about to answer: a long prompt's prefill, a cold LoRA, a busy batch. Each
  cut sends the prompt again to the fallback, so its prefill runs twice and the user waits the deadline plus the
  fallback's first token.
- **Too high**, and a stalled backend still holds the user for that long.
- **On a fallback target**, a deadline below that target's own first-content time means every request that falls back
  is cut again.

The right value is a property of each deployment's first-content distribution, and the gateway's traces already hold
it. `aiinfra hybrid ttft-timeout` replays one value, or a sweep, against those recorded attempts and says, per
deployment, what each value would have cut and what it would have saved. It reads files only; it never calls a
gateway.

```bash
# attempt rows, a sweep, the configured values checked, and a patch with the recommendations
aiinfra hybrid ttft-timeout --input attempts.csv --config litellm.yaml --sites sites.json --patch-out ttft.yaml

# a LiteLLM OTel v2 export (the same one hybrid doctor reads), one value for every deployment
aiinfra hybrid ttft-timeout --input trace.json --sites sites.json --timeout 4 --json

# CI: exit 3 when a configured value is an error (below p99 and cutting more than --max-cut, or a fallback cut again)
aiinfra hybrid ttft-timeout --input attempts.csv --config litellm.yaml --fail
```

Try it on the synthetic examples: `--input examples/ttft-attempts.csv --config examples/ttft-litellm.yaml --sites
examples/ttft-sites.json`.

## Inputs

**Traffic**, either of:

- A LiteLLM OTel v2 OTLP/JSON export, read by the same importer as [`hybrid doctor`](PATH-DOCTOR.md). Each attempt
  (provider-call span) is a deployment named by its site in `--sites`. Its first content is the
  `aiinfra.first_content` event on the provider-call span; when only the engine span has one, that is used and marked
  as a lower bound (the engine starts after the gateway calls it, so false cuts are undercounted). Requests whose
  attempts overlap are left out.
- Attempt rows as CSV, JSON lines, a JSON array, or `{"attempts": [...]}`:

  | field | meaning |
  | --- | --- |
  | `request` | the gateway request the attempt belongs to; attempts are taken in file order, or by `startMs` when every attempt of the request has one |
  | `deployment` (or `site`) | the deployment, as the config names it (below) |
  | `firstContentMs` | milliseconds from the attempt's start to its first output (text or a reasoning delta); empty when there was none |
  | `elapsedMs` | how long the attempt lasted |
  | `outcome` | `succeeded`, `failed` or `unknown` |

**Config** (`--config`, optional): the LiteLLM proxy config, YAML or JSON. A traffic deployment matches the first
`model_list` entry whose `model_info.id`, `api_base` site (through `--sites`) or `model_name` equals it. Read from it:
`litellm_params.stream_ttft_timeout`, the request timeout (`stream_timeout`, then `timeout`, then
`router_settings.timeout`, then `litellm_settings.request_timeout`), `fallbacks` and `default_fallbacks`, and
`num_retries`. A `fallbacks` entry keyed `"*"` is LiteLLM's generic fallback: like `default_fallbacks` (which LiteLLM
adds as one more `"*"` entry, so it wins when both are set), it applies to a group with no entry of its own. A value of zero, a negative or non-finite number turns the deadline off; an `os.environ/` reference is
reported and not replayed (give it with `--timeout`).

**Options:** `--timeout S` (one value) or `--sweep S,S,…` (default 1, 2, 4, 8, 15, 30, 60 seconds), `--max-cut PCT`
(the most successful streams a value may cut, default 1), `--min-samples N` (timed successful streams a deployment
needs before it gets a recommendation, default 20).

## The replay

For each value T and each recorded attempt:

| The attempt | Under T | Counted as |
| --- | --- | --- |
| first content at or before T | unchanged | – |
| first content after T, and it succeeded | cut at T; the prompt is sent again | a **false cut** |
| failed with no first content (or first content after T), and lasted longer than T | cut at T: the client moves on `elapsed − T` sooner | a **stall ended sooner** |
| succeeded with no first-content timing, or no elapsed time | cannot tell | **unknown**, never fine |

Per request, the attempts are replayed in order. After a cut the request goes to its next recorded attempt, keeping
that attempt's recorded timing. When the cut attempt was the last one, the gateway would have sent the request on: to
the group's fallbacks in order (or, for a group with no entry of its own, `default_fallbacks` or the `"*"` entry), each costing that group's median first content, or its
deadline when that median is past it; to a retry in the same group when `num_retries` is above zero; nowhere when the
config has neither (the stream ends in an error). Without a config, or when the target has no timing, the request is
counted as unknown.

## Output

- **Per deployment:** attempts, timed attempts, unknown ones, observed first-content p50/p95/p99, and for each value
  tried the false cuts (count and share of successful streams), stalls ended and seconds saved. The **recommendation**
  is the smallest value tried that cuts no more than `--max-cut` of successful streams, with the reason; none when the
  deployment has fewer than `--min-samples` timed successful streams or every value cuts too many.
- **Scenarios:** every deployment at each value, every deployment at its recommendation, and the configured values.
  Each has client first content p50/p95/p99 before and after (estimated, over requests that got content both ways, so
  a request turned into an error cannot improve them), errors before and after, false cuts, stalls ended, seconds
  saved and prompts sent twice.
- **Findings** on the configured values:

  | id | level | when |
  | --- | --- | --- |
  | `below-p99` | error if it cuts more than `--max-cut`, else warning | the deadline is below the deployment's observed p99 first content |
  | `fallback-cut-too` | error | a fallback target's median first content is past its own deadline: requests that fall back are cut again |
  | `no-fallback` | warning | a deadline on a group with no fallback and `num_retries: 0`: expiry only ends the stream with an error |
  | `chain-exceeds-timeout` | warning | the deadline plus every fallback group's largest deadline is past the request timeout |
  | `no-timing` | warning | a deadline is set, but no attempt of the deployment has first-content timing |
  | `unknown-timing` | warning | attempts that did not fail and have no first-content timing |
  | `disabled`, `env-reference`, `no-traffic` | info | a value that turns the deadline off; one in an environment variable; one with no matching traffic |

- **`--patch-out FILE`** writes the recommendations as a `model_list` fragment (`model_name`,
  `litellm_params.stream_ttft_timeout`, `model_info.id` when the config has one) to merge by hand.

`--json` gives `kind: "aiinfra.hybrid.ttft-timeout"`; over MCP the tool is `hybrid_ttft_timeout`.

## Limits

- Observed: each attempt's first content, elapsed time and outcome. Estimated: everything after a cut, which assumes
  the attempts after it keep their recorded timing and a re-sent request gets its target's median first content.
- Cooldowns and `allowed_fails` are not modelled. A deadline the caller sets never cools down a deployment; whether one
  set on the deployment does is not documented in the pull request.
- The deadline applies to async streams only, and a request can set its own (which overrides the deployment's); the
  replay treats every recorded attempt as an async stream under the deployment's value.
- `stream_ttft_timeout` shipped in a release candidate; check its behaviour on the version you run before relying on
  the replay.
