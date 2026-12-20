# Pinned environment for deterministic Playwright browser execution.
#
# Keeping the browser build and system dependencies aligned with CI makes
# browser/runtime failures reproducible locally without treating rendered
# pixels as a versioned pass/fail contract.
#
# The base tag MUST match the @playwright/test version resolved in
# pnpm-lock.yaml, or the bundled browser build won't match. The image tag used
# by tools/e2e-docker.sh and CI is derived from this file's content hash, so
# editing this file automatically invalidates stale images everywhere.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node-runtime
FROM mcr.microsoft.com/playwright:v1.66.0-noble
# renovate: datasource=npm depName=corepack
ARG COREPACK_VERSION=0.37.0

# The Firebase emulators (auth/firestore/eventarc) used by the e2e target
# require a JRE, which the base Playwright image does not include. jq is part
# of the fleet-wide runner contract, including lightweight report parsing in
# E2E workflows.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends openjdk-25-jre-headless jq \
  && jq --version \
  && rm -rf /var/lib/apt/lists/*

# After the upgrade: the base image's apt nodejs package would otherwise
# reinstall its own /usr/bin/node over the pinned runtime.
COPY --from=node-runtime /usr/local/bin/node /usr/bin/node
RUN test "$(node -p 'process.versions.node.split(".")[0]')" = 26

# This image has no repo checkout at build time (tools/e2e-docker.sh bind-
# mounts one at run time instead), so there's no packageManager field to pre-
# fetch a pinned pnpm version from here. Node 25+ no longer bundles Corepack,
# so install the reviewed release explicitly before enabling its shims.
# Corepack resolves and fetches the right version on first `pnpm` invocation
# against whichever repo ends up mounted, so this never goes stale the way a
# hardcoded `corepack prepare pnpm@X --activate` here would.
# Playwright v1.66.0 owns /usr/local/bin/yarn{,pkg} (moved from /usr/bin),
# which collides with the yarn/yarnpkg shims npm creates for corepack under
# the same --prefix. Drop the base image's symlinks first so corepack owns
# the package-manager shims, as intended above.
RUN rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && npm install --global --prefix /usr/local "corepack@${COREPACK_VERSION}" \
    && test "$(corepack --version)" = "$COREPACK_VERSION" \
    && corepack enable

# Trigger multi-platform rebuild to support arm64 runners natively
ENV CI=1
