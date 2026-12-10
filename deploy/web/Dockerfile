# The static pages (landing page, FleetScope at /fleetscope/, Inference Sizer at /sizer/, Hybrid Path Doctor at
# /pathdoctor/, Infrascry at /infrascry/), as on GitHub Pages, served
# by unprivileged nginx on 8080.   docker build -f deploy/web/Dockerfile -t aiinfratools-web .   (from the repo root)
FROM node:22-slim AS site
WORKDIR /src
COPY scripts/build-site.mjs scripts/
COPY site site
COPY inference-sizer/dist inference-sizer/dist
COPY inference-sizer/docs/img inference-sizer/docs/img
COPY fleetscope/dist fleetscope/dist
COPY fleetscope/docs/img fleetscope/docs/img
COPY hybrid-tracing/dist hybrid-tracing/dist
COPY hybrid-tracing/docs/img hybrid-tracing/docs/img
COPY fleetops/dist fleetops/dist
COPY fleetops/docs/img/infrascry.png fleetops/docs/img/
RUN node scripts/build-site.mjs /out && rm -f /out/.nojekyll

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY deploy/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=site /out /usr/share/nginx/html
EXPOSE 8080
