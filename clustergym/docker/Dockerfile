# One file, two images. `sim` holds the tasks and the graders; `agent` holds only the command client and the agent CLIs.
# Built by tools/clustergym.mjs; the build context is the clustergym folder.
ARG SIM_BASE=node:22-bookworm-slim
# the full image: it already has git, curl and ps, which agents expect
ARG AGENT_BASE=node:22-bookworm
FROM ${SIM_BASE} AS sim
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY tools ./tools
USER node
ENTRYPOINT ["node"]

FROM ${AGENT_BASE} AS agent
ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_VERSION=0.180.0
ARG GEMINI_CLI_VERSION=0.74.1
RUN npm install -g --no-fund --no-audit @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION} @google/gemini-cli@${GEMINI_CLI_VERSION}
COPY src/client.mjs /usr/local/lib/clustergym-client.mjs
ARG SHIMS
RUN chmod 755 /usr/local/lib/clustergym-client.mjs && for c in $SHIMS; do ln -sf /usr/local/lib/clustergym-client.mjs /usr/local/bin/$c; done
USER node
WORKDIR /home/node/work
