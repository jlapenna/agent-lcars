# The artifact viewer: static files built from this workspace, and the server
# that sends them. Build from the repository root:
#   docker build -f apps/artifact-viewer/Dockerfile .
FROM --platform=$BUILDPLATFORM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
# renovate: datasource=npm depName=corepack
ARG COREPACK_VERSION=0.37.0
# Build-time only: keeps the install and build inside the publisher's job.
ARG NODE_OPTIONS=--max-old-space-size=1024
ARG npm_config_network_concurrency=4
RUN npm install --global "corepack@${COREPACK_VERSION}" && corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/artifact-viewer/package.json apps/artifact-viewer/
# No dependency of this build needs an install script.
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.base.json ./
COPY design/assets/fonts design/assets/fonts
COPY apps/artifact-viewer apps/artifact-viewer
RUN cd apps/artifact-viewer && node ../../node_modules/vite/bin/vite.js build --config vite.build.mts

FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# The binary's bind-low-ports capability would stop it from starting where
# the container runs with no capabilities. This server uses a high port.
RUN setcap -r /usr/bin/caddy
COPY apps/artifact-viewer/Caddyfile /etc/caddy/Caddyfile
COPY apps/artifact-viewer/sandbox /srv/sandbox
COPY --from=build /repo/apps/artifact-viewer/dist /srv/viewer
ARG SOURCE_REVISION=unknown
ENV SOURCE_REVISION=$SOURCE_REVISION
USER 65532:65532
EXPOSE 8080
