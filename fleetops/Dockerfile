# fleetops service (ingest + read API) with the Parquet backend.
#   docker build -f fleetops/Dockerfile -t <registry>/fleetops:0.1 .      (from the repository root: fleetops reads
#   gpu-health, fleetscope and inference-sizer sources, and inference-ops' YAML and engine-argument readers)
FROM node:22-slim
WORKDIR /app
COPY gpu-health/src ./gpu-health/src
COPY fleetscope/src ./fleetscope/src
COPY inference-sizer/src ./inference-sizer/src
COPY inference-ops/src/cli.mjs inference-ops/src/drift.mjs ./inference-ops/src/
COPY fleetops/package.json ./fleetops/
COPY fleetops/src ./fleetops/src
COPY fleetops/tools ./fleetops/tools
# the AIInfraTools side menu on the query page (/query): links to the browser tools on the Pages site
COPY site/tools-menu.js ./site/
# Intelligence Studio and Infrascry, served at /studio/ and /infrascry/ (the pages hold no data; sign-in: docs/OIDC.md)
COPY fleetops/dist/studio/index.html ./fleetops/dist/studio/
COPY fleetops/dist/infrascry/index.html ./fleetops/dist/infrascry/
WORKDIR /app/fleetops
RUN npm install --no-save --no-package-lock --no-audit --no-fund @duckdb/node-api@2.0.1-r.1 && npm cache clean --force
# ethtool: NIC counters for the node agent (tools/node-agent.sh, the chart's node-agent DaemonSet)
RUN apt-get update && apt-get install -y --no-install-recommends ethtool && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /data && chown node:node /data   # a named volume mounted here starts owned by the service user
USER node
EXPOSE 9400
ENTRYPOINT ["node", "tools/fleetops.mjs"]
CMD ["serve", "--agent", "--host", "0.0.0.0", "--port", "9400", "--store", "/data", "--backend", "parquet", "--tokens", "/etc/fleetops/tokens.jsonl"]
