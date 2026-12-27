# Suggestions where people already look

`aiinfra assess` answers when someone asks. This page covers the other half: raising the change worth making at the
moment it matters, in the tool where the person already is, and once rather than every run.

| Where | When it speaks | What it shows | Set up |
|---|---|---|---|
| **Claude Code** | the next session after a wasteful one; during a session (Stop hook) the first time a problem appears | how much was re-sent after cache misses and pauses, how much came from oversized tool output, the avoidable dollars; a status line with the live cache hit rate | [hooks](#claude-code) |
| **Pull requests** | a PR that changes a prompt template, or any PR you run the Action on | prompt lint (a per-call value before static text), an assessment or a dry run, in one comment kept up to date | [Action](#pull-requests) |
| **Gateway (LiteLLM)** | the request that breaks its session's prefix, live | the cause (timestamp in the system prompt, reordered tools, JSON key order…) as Prometheus counters and one log line per template and cause | [callback](#litellm-gateway) |
| **Grafana** | every `aiinfra suggest --store` run | open suggestions: change, goal, effect, risk, counted or modelled, dry-run command | [panel](#grafana) |
| **Slack, Lark/Feishu** | new suggestions only, or one that grew by half | a card per run with the dry-run command and a button to your dashboard | [webhooks](#slack-and-larkfeishu) |
| **Langfuse** | new suggestions | a comment on the sessions each suggestion is about, in the trace view engineers debug in | [comments](#langfuse) |
| **Inference Sizer, FleetScope** | always, beside the answer | Sizer: the same request re-planned one change at a time (FP8/FP4, speculative decoding, prefix caching, context) with GPUs and $/month; FleetScope: one-click what-ifs from the first bottleneck | built in |

## The engine: `aiinfra suggest`

```
aiinfra suggest traces/ [--requests gateway.jsonl] [--model deepseek-v3 --gpu H200]      # print what is new
aiinfra suggest traces/ --since 24h --watch 3600 --store /var/lib/fleetops               # hourly, rolling day
aiinfra suggest list                                                                     # everything raised, with status
aiinfra suggest accept 3f7d0f6616 --by "Hardik" · dismiss ID · snooze ID --for 2w · reopen ID
```

It runs `assess`, keeps the changes that move a goal by at least `--min-gain` (5%), adds the doctor's exact
prompt-cache breaks from request bodies, and remembers each one in `~/.aiinfra/suggestions.json` (`--state`):

- **raised once:** a suggestion is sent to the sinks when it first appears, and again only if its effect grows by half.
  It counts as raised once Slack, Lark and Langfuse (those you asked for) have delivered it: after a dry run or a
  failed send, the next run raises it again;
- **silenced by people:** `dismiss` stops it for good, `snooze` until a date, `accept` records that it was taken (the
  feedback log keeps who and when);
- **honest about where a number comes from:** `counted from your traces` when the effect on tokens and cost comes from
  the recorded calls themselves, `modelled` when it comes from the sizer, a latency fit or an assumption;
- **actionable:** every suggestion carries its dry-run command (`aiinfra advise … --apply <change>`) and the sessions
  it is about.

Slack, Lark and Langfuse are dry runs that say what they would send until you add `--live`. `--no-state` lists every
current suggestion without reading or writing the state (what the MCP tool `list_suggestions` uses).

## Claude Code

```
aiinfra claude-code-hook --print-settings
```

prints the `hooks` and `statusLine` settings for `~/.claude/settings.json`, with this machine's paths:

- **SessionEnd** analyzes the finished session's transcript (and its subagents') and keeps a one-line summary;
- **SessionStart** shows the previous session's summary once, if it found something worth changing, e.g.
  *aiinfra (last session): 88% of input came from cache; 68k tokens re-sent after 1 cache miss; 1.0M from oversized
  tool output (mostly Read). About $0.60 avoidable.*;
- **Stop** (async) warns once per session per problem as it happens: a cache miss that re-sent a large context, a
  pause that let the cache expire, a tool result over 20k tokens;
- **status line:** `cache 88% · re-sent 145k · tool output +1.0M · ~$0.60 avoidable`.

The messages are hook `systemMessage`s: shown to you, not added to Claude's context. Everything runs locally on the
session's own transcript and keeps counts only (`~/.aiinfra/claude-code/`). A failing hook prints nothing and never
blocks the session.

## Pull requests

```yaml
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  prompts:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: hardikashah-eng/AIInfraTools@v0.8.1
        with:
          command: prompt-lint
          args: prompts/ --fail
          comment: 'true'
```

`aiinfra prompt-lint` (`harness-ledger lint`) reads prompt templates (`.txt .md .prompt .j2 .jinja .hbs .mustache
.liquid`) and request bodies (`.json`) and reports, with the position and the tokens re-prefilled after it:

- a per-call variable (`{{ now }}`, `{user_name}`, `${request_id}`…) before the end of the prompt;
- any variable followed by a lot of static text (`--static-after`, 1,024 tokens);
- a literal timestamp, date, UUID or request id in the prefix;
- an Anthropic request over 1,024 tokens of prefix with no `cache_control` breakpoint.

With `comment: 'true'` the Action keeps one comment per step on the PR, found by a hidden marker and updated in place
on every push (`comment-key` separates several steps). The same works for `assess` and `advise --apply … --fail-if`.

## LiteLLM gateway

[`harness-ledger/integrations/litellm/aiinfra_prefix_lint.py`](../harness-ledger/integrations/litellm/aiinfra_prefix_lint.py),
next to the proxy's `config.yaml`:

```yaml
litellm_settings:
  callbacks: aiinfra_prefix_lint.proxy_handler_instance
```

Per session (`metadata.session_id`, `litellm_session_id` or `user`) it keeps hashes of the previous request's parts and
reports each request that breaks the prefix, with the same causes as `harness-ledger doctor` (a test checks the two
agree on the same requests): `aiinfra_prefix_breaks_total{cause,model}`, `aiinfra_prefix_broken_tokens_total`,
`aiinfra_dynamic_in_prefix_total{kind,model}`, one warning per template and cause, and JSON-lines events when
`AIINFRA_PREFIX_LINT_LOG` is set. It never changes or blocks a request and stores no prompt text.

## Grafana

`aiinfra suggest … --store DIR` writes `suggestion` records to a fleetops store. `fleetops serve` answers
`/api/suggestions?status=open` with the latest record per suggestion, and the fleetops dashboard (shipped with the Helm
chart) has an **Optimization suggestions** table reading it.

## Slack and Lark/Feishu

```
aiinfra suggest traces/ --slack "$SLACK_WEBHOOK_URL" --link https://grafana.example.com/d/fleetops-overview --live
aiinfra suggest traces/ --lark --live          # $LARK_WEBHOOK_URL: a Lark/Feishu custom bot
```

One card per run with the new suggestions (up to ten), their dry-run commands, how to dismiss each, and a button to
`--link`. Incoming webhooks can't carry interactive buttons back, so accepting and dismissing stay CLI commands.

## Langfuse

```
LANGFUSE_HOST=… LANGFUSE_PUBLIC_KEY=… LANGFUSE_SECRET_KEY=… aiinfra suggest langfuse-export.json --langfuse --live
```

Posts a comment (Langfuse's comments API) on the sessions each new suggestion is most about, up to three per
suggestion, with the effect, the risk and the dry-run command. The sessions are those the waste checks found the
suggestion's cause in, so a comment lands where the problem is.

## Data to run it on

- your own Claude Code and Codex logs (`~/.claude/projects`, `~/.codex/sessions`);
- Langfuse and OpenTelemetry exports;
- public agent trajectories with full message lists (`--format trajectory`, detected): SWE-agent and OpenHands runs
  such as nebius/SWE-agent-trajectories, nvidia/Nemotron-SWE or Open-SWE-Traces, exported to JSON lines. Tokens are
  estimated, timing is synthetic, the cache accounting is an ideal prefix cache, and their request bodies feed the
  doctor automatically;
- Mooncake-format serving traces (`--format mooncake`, detected): `aiinfra harness-ledger mooncake trace.jsonl
  --sim-replicas 8 --cache-tokens 4000000` gives the hit rate by cache size and random against prefix-aware routing;
  `assess … --sim-replicas` uses that as the engine's hit rate. `mooncake --requests gateway.jsonl` writes your own
  traffic as a Mooncake trace with no text in it, for AIPerf and other replay tools.
