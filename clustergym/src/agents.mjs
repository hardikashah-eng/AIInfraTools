// How each agent program is started in its container: one prompt, no questions, every tool allowed (the container has no
// way out except the model proxy), and the model named so that nothing falls back to another.
// The keys here are placeholders. The real key stays in the proxy.
const q = s => `'${s.replace(/'/g, "'\\''")}'`;
export const AGENTS = {
  'claude-code': {
    provider: 'anthropic', key: 'ANTHROPIC_API_KEY', model: 'claude-opus-5-6',
    env: m => ({ ANTHROPIC_BASE_URL: 'http://model:8080', ANTHROPIC_API_KEY: 'held-by-the-proxy', ANTHROPIC_MODEL: m, ANTHROPIC_SMALL_FAST_MODEL: m, ANTHROPIC_DEFAULT_HAIKU_MODEL: m, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }),
    run: m => `claude -p "$(cat /tmp/prompt.txt)" --model ${q(m)} --dangerously-skip-permissions --output-format json --no-session-persistence`,
  },
  codex: {
    provider: 'openai', key: 'OPENAI_API_KEY', model: 'gpt-6.3-astra',
    env: () => ({ OPENAI_API_KEY: 'held-by-the-proxy', CODEX_HOME: '/tmp/codex' }),
    setup: m => `mkdir -p /tmp/codex && cat > /tmp/codex/config.toml <<'EOF'\nmodel = ${JSON.stringify(m)}\nmodel_provider = "gym"\n[model_providers.gym]\nname = "gym"\nbase_url = "http://model:8080/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\nsupports_websockets = false\nEOF`,
    run: () => 'codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox - < /tmp/prompt.txt',
  },
  'gemini-cli': {
    provider: 'google', key: 'GEMINI_API_KEY', model: 'gemini-4-neon',
    env: m => ({ GOOGLE_GEMINI_BASE_URL: 'http://model:8080', GEMINI_API_KEY: 'held-by-the-proxy', GEMINI_MODEL: m, GEMINI_CLI_TRUST_WORKSPACE: 'true' }),
    setup: () => `mkdir -p ~/.gemini && echo '{"security":{"auth":{"selectedType":"gemini-api-key"}},"privacy":{"usageStatisticsEnabled":false},"general":{"disableAutoUpdate":true}}' > ~/.gemini/settings.json`,
    run: m => `gemini -m ${q(m)} --yolo --skip-trust -o json -p "$(cat /tmp/prompt.txt)"`,
  },
};
