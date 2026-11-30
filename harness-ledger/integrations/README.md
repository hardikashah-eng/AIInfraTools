# Integrations

Where harness-ledger's findings show up without anyone running a report. See [docs/SUGGEST.md](../../docs/SUGGEST.md).

| Folder | What | Set up |
|---|---|---|
| [claude-code/](claude-code/) | Hooks that show cache misses and tool-output waste in Claude Code (last session at start, live warnings after a response), and a status line with the live cache hit rate | `aiinfra claude-code-hook --print-settings` → `~/.claude/settings.json` |
| [litellm/](litellm/) | A LiteLLM proxy callback that reports each request that breaks its session's prompt prefix, and why (Prometheus counters, one log line per template and cause) | `callbacks: aiinfra_prefix_lint.proxy_handler_instance` in the proxy's `litellm_settings` |

Both read only what passes through them, keep counts and hashes (no prompt text), and never block or change a session
or a request.
