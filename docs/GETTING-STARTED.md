# Getting started

Ten minutes from nothing to the first change worth making on your own agent logs. All you need is Node.js 22 or later
(`node --version`). Nothing to install: `npx` fetches the tools the first time.

Pick the path that fits what you came for:

- **I run agents** (Claude Code, Codex, an agent in production): steps 1–4.
- **I size or run GPU fleets:** step 5.
- **I want an agent to use the tools:** step 6.

## 1. See it work (1 minute)

```
npx aiinfra-tools suggest --demo --no-state
```

On a synthetic mix of five agent workloads, this prints the changes worth making. Each comes with:

- what it moves (cost, TTFT) and by how much;
- its risk;
- whether the number is **counted from your traces** or **modelled**;
- the command that dry-runs it.

`npx aiinfra-tools assess --demo` gives the full report behind it:

- the workload classes and their input:output token ratios;
- why the prompt cache misses;
- every change that moves TTFT or cost.

## 2. Run it on your own logs (3 minutes)

Claude Code keeps each session on your machine. `--since 7d` reads the last week:

| Shell | Command |
|---|---|
| macOS, Linux | `npx aiinfra-tools suggest ~/.claude/projects --since 7d` |
| Windows, Command Prompt | `npx aiinfra-tools suggest "%USERPROFILE%\.claude\projects" --since 7d` |
| Windows, PowerShell | `npx aiinfra-tools suggest "$env:USERPROFILE\.claude\projects" --since 7d` |

The tools expand `~` themselves, so `~/.claude/projects` also works on Windows. Other sources work the same way:

- **Codex:** `~/.codex/sessions`.
- **Langfuse:** a JSON export.
- **OpenTelemetry:** GenAI or OpenInference spans.
- **Public agent runs:** SWE-agent or OpenHands trajectories in JSON lines.

What you'll see, on one session of a Claude Code transcript:

```
• [3f7d0f6616] Cap tool results at ~1,500 tokens (summarize or paginate the rest)
    cost per month -24% on your recorded calls; saves about $20 a month  · harness · risk quality · counted from your traces
    dry run: aiinfra advise ~/.claude/projects --goal cost --apply tool-output-cap   ·   aiinfra suggest accept|dismiss|snooze 3f7d0f6616
• [fa7067c77c] Keep the prompt prefix byte-identical within a session (static first, dynamic last)
    cost per month -15% on your recorded calls; saves about $12 a month  · prompt · risk none · counted from your traces
    most affected: claude-code/demo-cc-1
```

Reading it:

- **"counted from your traces"** means the effect is arithmetic on your recorded calls: fewer tokens re-sent, priced at
  list prices.
- **"risk quality"** means the change can alter answers. Check it with the quality gate (`aiinfra quality`) before
  rollout.
- **Each suggestion is raised once.** A second run shows only what is new. `aiinfra suggest list` shows everything,
  and `accept`, `dismiss` or `snooze ID --for 2w` records what you decided.

Only token counts, tool names and hashes are read, never your prompts or code, and nothing leaves your machine.

## 3. Dry-run a change (1 minute)

Copy the `dry run:` command from a suggestion. You can combine changes:

```
npx aiinfra-tools advise ~/.claude/projects --goal cost --apply prompt-layout,tool-output-cap
```

```
Dry run of prompt-layout + tool-output-cap:
  cost              $81.94 → $56.84     -31%
  cacheHit             88% → 91%        +3.9%
  How to make each change:
    prompt-layout: harness: move timestamps, ids and per-call values to the end of the latest message; send tools in a fixed order …
```

`--goal` can be `ttft`, `tpot`, `e2e`, `cost`, `gpus` or `throughput`. Leave out `--apply` to see every change that
moves the goal and the best combinations. Self-hosted, add `--model deepseek-v3 --gpu H200 --gpus 64`: serving,
precision, speculative decoding, routing, GPU and scheduling changes join the menu.

## 4. Keep it on (5 minutes)

Pick the places your team already looks:

- **Claude Code.** Install the tools once, so the hook's path stays put (npx's cache can be cleared), then print the
  settings and paste them into `~/.claude/settings.json`:
  ```
  npm install -g aiinfra-tools
  aiinfra claude-code-hook --print-settings
  ```
  - Each new session tells you what the last one wasted.
  - Within a session, it warns once when a cache miss re-sends a large context.
  - A status line shows `cache 88% · re-sent 145k · ~$0.60 avoidable`.
- **Pull requests.** Add the Action to catch prompt templates that will miss the cache before they merge:
  ```yaml
  # .github/workflows/prompts.yml
  on: pull_request
  permissions: { contents: read, pull-requests: write }
  jobs:
    prompts:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v5
        - uses: hardikashah-eng/AIInfraTools@v0.5.0
          with: { command: prompt-lint, args: prompts/ --fail, comment: 'true' }
  ```
- **A weekly digest:**
  ```
  aiinfra suggest traces/ --since 7d --slack "$SLACK_WEBHOOK_URL" --live
  ```
  Use `--lark` for Lark/Feishu, `--langfuse` to comment on sessions, or `--store` for the Grafana panel.

[SUGGEST.md](SUGGEST.md) covers every place suggestions can show up, including the LiteLLM gateway.

## 5. Size and simulate GPU fleets

```
npx aiinfra-tools sizer --model llama33-70b --gpu H100
npx aiinfra-tools sizer --model deepseek-v3 --compare B200,H200,MI355X
npx aiinfra-tools demo
```

- **The first two** give the GPU count, layout, TTFT/TPOT and cost for a model at your targets. `sizer --list` shows
  every model and GPU id.
- **`demo`** runs the whole loop on a real week of a GPU cluster: observe, diagnose, simulate, a person approves,
  optimize, verify. It takes a few seconds.

Both run in the browser too:

- the [Inference Sizer](https://hardikashah-eng.github.io/AIInfraTools/sizer/) shows "What would change this" beside its answer;
- [FleetScope](https://hardikashah-eng.github.io/AIInfraTools/fleetscope/) replays traffic on a hybrid fleet and offers one-click what-ifs from its first bottleneck.

## 6. Let an agent use them

```
claude mcp add aiinfra -- npx -y aiinfra-tools mcp
```

This gives Claude (or any MCP client) 23 tools, including `workload_assess`, `optimize_metric` and
`list_suggestions`. None of them can change infrastructure, approve anything or send live traffic: those stay
commands a person runs.

## When something looks off

| You see | Why | Do |
|---|---|---|
| `ENOENT … ~\.claude\projects` (Windows) | A version before 0.5.0, where the tools didn't expand `~` themselves | Use `%USERPROFILE%` or `$env:USERPROFILE` as above, or upgrade |
| `note: no example price for <model>` | A model newer than the price list (it's refreshed weekly) | Costs show in relative units; the shares are still right. Add `--prices prices.json` for dollars |
| `no suggestions … nothing moves a goal by 5%` | Your workload is already in good shape, or the effects are small | `--min-gain 0.02` shows smaller wins; `aiinfra assess` shows everything |
| `these calls carry no timings` | Claude Code transcripts don't record time to first token | Cost advice still applies. For TTFT, use OpenTelemetry or Langfuse traces, which record it |
| `harness-ledger: no model calls found` | The folder has no logs in a format the tools read, or none in the `--since` window | Check the path; drop `--since`; `aiinfra harness-ledger import FILE` prints the calls it reads from one file |

## Next

- [OPTIMIZE.md](OPTIMIZE.md): the cross-layer optimizer, dry runs and CI gates.
- [SUGGEST.md](SUGGEST.md): suggestions in Claude Code, PRs, the gateway, Grafana, chat and Langfuse.
- [DEPLOY.md](DEPLOY.md): run the service stack on GKE, EKS, AKS, a neocloud or on-prem.
- [harness-ledger](../harness-ledger/README.md), [Inference Sizer](../inference-sizer/README.md),
  [FleetScope](../fleetscope/README.md) and [fleetops](../fleetops/README.md): each tool in depth.
