# syntax=docker/dockerfile:1
# Grafana with the Infinity data source plugin baked in, so nothing is downloaded from grafana.com when it starts.
#   docker build -t aiinfratools-grafana deploy/grafana
# Published as ghcr.io/hardikashah-eng/aiinfratools-grafana:<grafana>-<infinity> (images.yml). The tag names both
# versions, not the AIInfraTools release. The compose file, install-docker.sh, the chart and images.yml use the same
# pair; tests/deploy.test.mjs checks that they agree, and that this plugin supports this Grafana.
# The plugin is the publisher's own signed release from GitHub, pinned by checksum; Grafana checks its signature again.
ARG GRAFANA=11.6.16
ARG INFINITY=4.1.8

FROM scratch AS plugin-amd64
ARG INFINITY
ADD --checksum=sha256:e637e1d8e4a5245e4d0ae6a9f5ff26e3aeedb9a0fad994ea43fe24bfb3f3ffcb https://github.com/grafana/grafana-infinity-datasource/releases/download/v${INFINITY}/yesoreyeram-infinity-datasource-${INFINITY}.linux_amd64.zip /plugin.zip
FROM scratch AS plugin-arm64
ARG INFINITY
ADD --checksum=sha256:0b366b0051264a2558da5173123acb53775884ea8a81c45e2db92eb149fc3655 https://github.com/grafana/grafana-infinity-datasource/releases/download/v${INFINITY}/yesoreyeram-infinity-datasource-${INFINITY}.linux_arm64.zip /plugin.zip
ARG TARGETARCH
FROM plugin-${TARGETARCH} AS plugin

FROM --platform=$BUILDPLATFORM grafana/grafana:${GRAFANA} AS unpacked
USER root
RUN --mount=type=bind,from=plugin,source=/plugin.zip,target=/tmp/plugin.zip mkdir -p /out && unzip -q /tmp/plugin.zip -d /out && chmod -R a+rX /out

FROM grafana/grafana:${GRAFANA}
# not under /var/lib/grafana: compose and the chart mount a volume there, which would hide it
COPY --from=unpacked /out /opt/grafana-plugins
# nothing else phones home either: no preinstalled apps fetched in the background, update checks, news or usage reports
ENV GF_PATHS_PLUGINS=/opt/grafana-plugins \
    GF_PLUGINS_PREINSTALL_DISABLED=true \
    GF_ANALYTICS_REPORTING_ENABLED=false \
    GF_ANALYTICS_CHECK_FOR_UPDATES=false \
    GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false \
    GF_NEWS_NEWS_FEED_ENABLED=false
