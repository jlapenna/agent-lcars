# The single source for this image. The canonical `jlapenna/homelab` checkout
# is the only publisher (see docs/image-publish-routing.md); it pulls the
# result.
#
# There is no longer a duplicate copy in jlapenna/homelab. That copy existed
# solely as a local-build fallback for when a registry pull failed on a
# fleet worker host, and both the fallback and the copy were removed
# (jlapenna/homelab#164): rebuilding locally on a failed pull masks the
# outage and silently diverges hosts onto their own unreviewed builds. A
# failed pull is now a hard failure.
#
# Declared before any FROM so it stays usable in the second stage's FROM
# below (a build ARG used in a FROM line must be declared "globally", i.e.
# ahead of the first FROM in the whole file - a stage-scoped declaration
# only reaches instructions inside that same stage).
#
# Defaults to the upstream project's own registry, pinned by DIGEST rather
# than a floating tag, so `docker build` with no build args works from any
# network. This is the base of the image every runner in the fleet executes,
# so an unpinned `:latest` meant its contents could change with no source
# change and no review.
#
# A fleet publish overrides this with `--build-arg RUNNER_BASE=...` to build
# from a pre-pulled private-registry mirror instead (issue #1729) -- that is
# an operational choice of the publisher (avoiding an external registry
# dependency and rate limits during a fleet build), not a property of this
# image. See docs/image-publish-routing.md for the homelab example and the
# status of its mirror-update procedure.
#
# The digest is the multi-arch INDEX digest, so both linux/amd64 and
# linux/arm64 resolve from it.
ARG RUNNER_BASE=ghcr.io/actions/actions-runner@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f

# Keep the Go compiler embedded in the JIT image aligned with the module the
# Verify job tests. toolchain-health.test.sh compares this value with
# apps/runner-autoscaler/go.mod so an update cannot silently leave CI using a
# stale compiler. An exact release tag keeps the toolchain reproducible while
# still letting BuildKit cache its immutable image layers.
ARG GO_VERSION=1.27.5
# The canonical publisher can freeze these indexes across semantic build jobs.
# NODE_BUILD_BASE stays a floating tag (no @sha256:) because the publisher
# resolves and freezes the digest itself and rejects an already-digested default.
ARG NODE_BUILD_BASE=node:26-slim
# Node 25+ no longer bundles Corepack (neither the node image nor NodeSource's
# nodejs package), and every pnpm here resolves through it from packageManager.
# renovate: datasource=npm depName=corepack
ARG COREPACK_VERSION=0.37.0
ARG GO_BUILD_BASE=golang:${GO_VERSION}-bookworm

# One pin feeds the source image and both runtime-user build assertions.
ARG TERRAFORM_VERSION=1.17.3

# Builds jlapenna/agent-lcars's telemetry sidecar/finalize tool AND the
# `lcars` session-title/status CLI (apps/telemetry-watcher's `bundle` and
# `session-title-cli` targets, respectively -- agent-lcars#1289 added the
# second) from source, baked into the runner image below rather than
# published to GCS and curl-downloaded by every job (agent-lcars#30) — this
# image is the fleet's own, so there's no ephemeral-runner reason left to
# re-fetch either tool per job the way a stock GitHub-hosted runner would
# need to. Both bundles are built from the exact same checkout, so they can
# never drift to different agent-lcars revisions the way two separately
# published artifacts could. Always builds from agent-lcars's
# `main` (no version pin): a stale pin was exactly the failure mode this
# replaces (agent-lcars#29 — an earlier worker silently pointed at a frozen,
# never-republished GCS bundle for months). If this stage fails, the whole
# image build fails and the fleet keeps running the last successfully
# published image -- deploy_runner_autoscaler.yml pulls and fails loudly if
# it cannot, rather than shipping a broken tool or rebuilding locally.
# --platform=$BUILDPLATFORM pins this stage to the machine doing the
# building instead of letting it be rebuilt once per *target* platform.
# Everything it produces -- sidecar.cjs and lcars-session-title.cjs (both
# JavaScript bundles) and the sidecar-lifecycle.sh shell script -- is
# architecture-independent, so the arm64 rebuild recomputed a
# byte-identical artifact while running the whole `pnpm install` + nx
# dependency chain under QEMU emulation.
#
# That emulated pass was the dominant cost of this image: publish runs were
# landing at 16-24 minutes against a 20-minute job timeout and had started
# failing outright (2026-07-26), leaving the fleet's runner image stale.
# Building it once natively removes the emulated pass entirely.
#
# If this stage ever starts emitting a native binary, this pin becomes
# wrong -- it would bake an amd64 artifact into the arm64 image.
FROM --platform=$BUILDPLATFORM ${NODE_BUILD_BASE} AS node-build
ARG COREPACK_VERSION
RUN npm install --global "corepack@${COREPACK_VERSION}" && corepack enable

FROM node-build AS telemetry-watcher-build
# Build-time only: one bounded worker must cover the daemon and this vertex.
# ARG reaches RUN children without constraining jobs in the shipped image.
ARG NODE_OPTIONS=--max-old-space-size=1024
ARG npm_config_network_concurrency=4
ARG npm_config_child_concurrency=1
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends git git-lfs ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# CACHE_BUST (build-arg, set to the publishing commit's SHA by the CI
# workflow) forces this RUN's cache key to change on every real publish.
# Without it, `docker/build-push-action`'s cache-from/to: type=registry
# (mode=max) can restore a cached layer for this instruction from a PRIOR
# build even though the instruction text (a clone of the moving `main`
# branch) never changes -- silently pinning /repo to whatever agent-lcars
# commit happened to be current the last time this exact layer was built,
# defeating the entire "always build from fresh main, no version pin"
# point of this stage (agent-lcars#29) via the cache mechanism itself. A
# CI-triggered build always sets a real, unique CACHE_BUST; a bare local
# `docker build` with no --build-arg is the one case this still risks a
# stale cache hit, matching the accepted risk on that manual path already.
ARG AGENT_LCARS_REF=main
ARG CACHE_BUST=unset
RUN echo "cache-bust: ${CACHE_BUST}" && \
    git init . && \
    git remote add origin https://github.com/jlapenna/agent-lcars.git && \
    git fetch --depth 1 origin "${AGENT_LCARS_REF}" && \
    git checkout --detach FETCH_HEAD
# pnpm's version comes from the cloned repo's own package.json
# ("packageManager" field) via corepack, not hardcoded here, so this stays
# correct as agent-lcars bumps it.
# pnpm 11 verifies dependency status before `pnpm exec` and reinstalls when it
# judges node_modules stale, so the bundle step below launches a second
# `pnpm install` of its own. That nested install has to be guarded too: it runs
# the `prepare` lifecycle, and tools/setup-git-hooks.sh only stands down when
# CI is set. Declaring both as ENV (rather than inline on the install command,
# where they covered only that one process) is what makes every later layer --
# including the ones pnpm spawns for itself -- inherit the guard.
ENV HUSKY=0 CI=true
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
# Browser tooling follows the resolved repository dependency, not a second pin.
# The small runtime package lets recipes measure pages before installing a repo.
RUN node -e 'require("node:fs").writeFileSync("/playwright-package.json", JSON.stringify({private: true, dependencies: {playwright: require("@playwright/test/package.json").version}}))'
# Build the telemetry sidecar and the three CLI entry points from one checkout.
# session-title-cli is the full operator CLI, including session, Work and
# integration commands. hook-cli imports the shared hook handler directly so
# frequent hook calls avoid initializing those operator command dependencies.
# hook-flush-cli handles asynchronous delivery from beside either CLI bundle.
# Keep these builds in one RUN to avoid unnecessary image layers.
RUN ./tools/nx bundle @agent-lcars/telemetry-watcher && \
    ./tools/nx session-title-cli @agent-lcars/telemetry-watcher && \
    ./tools/nx hook-cli @agent-lcars/telemetry-watcher && \
    ./tools/nx hook-flush-cli @agent-lcars/telemetry-watcher && \
    ./tools/nx mcp-cli @agent-lcars/telemetry-watcher

# packages/anthropic-code-review pins Anthropic's code-review command as a pnpm
# dependency, installed above under the lockfile's integrity hash. Package the
# command, license, revision and rendered LCARS instructions; other marketplace
# files stay outside the runtime image. Replace the package directory with that
# output so the publisher's COPY-derived input inventory names
# packages/anthropic-code-review, and a dependency bump republishes the runner.
RUN bash packages/anthropic-code-review/package-review.sh /tmp/anthropic-code-review && \
    rm -rf packages/anthropic-code-review && \
    mv /tmp/anthropic-code-review packages/anthropic-code-review

# Action archives are immutable repository tarballs, never extracted or executed
# during preparation. Download them on the existing builder-platform stage;
# target-specific native dependencies remain in their original stages.
FROM telemetry-watcher-build AS action-archive-cache-build
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
COPY populate-action-archive-cache.sh /usr/local/lib/agent-lcars/populate-action-archive-cache.sh
RUN bash /usr/local/lib/agent-lcars/populate-action-archive-cache.sh /repo /out/actions-archive-cache

# Architecture-specific pnpm content store for the JIT runner, seeded with the
# union of every fleet JavaScript repository's lockfile (agent-lcars#2076).
# pnpm-seed/fleet/ is data refreshed weekly by
# .github/workflows/refresh-runner-pnpm-seed.yml: each directory holds one
# repository's pnpm-lock.yaml (without its patch map), a manifest carrying
# only its packageManager, and its supportedArchitectures. No source, script,
# patch, or build context from another repository enters this image. `pnpm fetch`
# downloads package content only; `--ignore-scripts` keeps lifecycle output
# out of the seed. The final stage copies only /pnpm-store and pnpm's metadata
# cache, so manifests,
# lockfiles, build cache, and any credentials cannot reach a job image.
#
# Corepack resolves each directory's own pnpm version. Every fleet consumer
# uses the v11 content store shared by pnpm 11 and 12. The registry-metadata
# mirror changed separately: pnpm 11.28.5 moved it from
# <cacheDir>/v11/metadata to <cacheDir>/v12/metadata (pnpm/pnpm#13512), and
# pnpm >= 11.28.5 never reads v11/metadata again. The release-age policy is each consumer's to enforce on its own
# installs; the seed only pre-fetches lockfiles those repositories already
# accepted, so a package published hours before a refresh must not fail the
# image build. Keep the copy below as a distinct final-image layer to make
# its size and churn visible.
# Fetching runs no lifecycle scripts or target binaries. Keep the Node work
# native and project `current` CPU settings onto TARGETARCH through pnpm's CLI.
# Seed proofs are image-build gates, consumed by the final image below.
# Keep real CLI CPU selection ahead of the production fetch and fixture proof.
FROM node-build AS pnpm-cpu-regression
ARG NODE_OPTIONS=--max-old-space-size=512
WORKDIR /proof
COPY fetch-pnpm-seed.mjs fetch-pnpm-seed.test.mjs ./
COPY pnpm-seed/fleet/jlapenna__agent-lcars/ ./pnpm-seed/fleet/jlapenna__agent-lcars/
# Corepack installs the wrapper. First use downloads pnpm 12's native binary.
RUN cd pnpm-seed/fleet/jlapenna__agent-lcars && pnpm --version
RUN --network=none node --test fetch-pnpm-seed.test.mjs && printf 'passed\n' > /proof/cpu-selection.ok

FROM node-build AS pnpm-store-seed
COPY --from=pnpm-cpu-regression /proof/cpu-selection.ok /proof/cpu-selection.ok
ARG TARGETARCH
# Build-time only: one bounded worker must cover the daemon and this vertex.
# ARG reaches RUN children without constraining jobs in the shipped image.
ARG NODE_OPTIONS=--max-old-space-size=1024
ARG npm_config_network_concurrency=4
ARG npm_config_child_concurrency=1
# A consumer may lock a git-hosted dependency as a `type: git` resolution
# (Sprinkles locks `@jlapenna/fleet-runtime` and `@jlapenna/repo-tools` from
# `git+https://` specifiers); pnpm clones those with the git CLI, which the
# slim base omits. Without it every publication failed with
# ERR_PNPM_GIT_FETCHER_GIT_NOT_FOUND after the #2136 refresh.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /seed
COPY pnpm-seed/fleet/ ./
COPY fetch-pnpm-seed.mjs /usr/local/lib/agent-lcars/fetch-pnpm-seed.mjs
# Each fetch also runs pnpm's supply-chain verification, which caches the
# registry metadata of every locked package (~590 MiB for Sprinkles). Jobs run
# the same verification on every install; without this cache in the image each
# job re-downloaded and re-wrote that metadata (#2082). Keep only the metadata:
# lockfile-verified.jsonl records verifications of these seed lockfiles, not a
# job's own, so it is dropped. store/v11/tmp is pnpm's scratch for git
# dependencies (hard-linked clones), not store content, so it is dropped too.
RUN set -eu; \
    for repository in */; do \
      grep -q '^packages:' "$repository/pnpm-lock.yaml" || { \
        echo "fleet seed $repository has an empty lockfile; re-run tools/sync-runner-pnpm-seed.py (#2084 rewrote them)" >&2; \
        exit 1; }; \
      (cd "$repository" && \
        node /usr/local/lib/agent-lcars/fetch-pnpm-seed.mjs "$TARGETARCH"); \
    done; \
    rm -f /root/.cache/node/corepack/v1/pnpm/*/pnpm-native; \
    rm -rf /pnpm-store/v11/tmp; \
    rm -f /pnpm-cache/lockfile-verified.jsonl
# The fetches above made Corepack download every fleet-pinned pnpm into
# /root/.cache/node/corepack. Record which ones, so the final image can ship
# that cache to the runner user and prove each pin resolves offline: a job's
# own `pnpm` (Corepack, or the setup actions' baked-toolchain detection) then
# never re-downloads its pinned release from the registry.
RUN node -e 'for (const f of process.argv.slice(1)) console.log(require(`/seed/${f}`).packageManager)' \
      */package.json | sort -u > /fleet-pnpm-pins; \
    test -s /fleet-pnpm-pins
# Each fetch mirrors registry metadata under the directory its own pnpm reads
# back: v12/metadata from pnpm >= 11.28.5, v11/metadata from earlier pnpm 11
# (#2902). Require the mirror of every fleet pin, so a seed that would make a
# job re-download its ~590 MiB of metadata fails here instead of shipping. The
# whole cache is copied below, so v11/metadata ships only while a fleet pin
# below 11.28.5 still writes it.
RUN set -eu; \
    while read -r pin; do \
      version="${pin#pnpm@}"; version="${version%%+*}"; \
      mirror=v11; \
      [ "$(printf '%s\n' 11.28.5 "$version" | sort -V | head -n 1)" = 11.28.5 ] && mirror=v12; \
      test -d "/pnpm-cache/$mirror/metadata" || { \
        echo "fleet pin $pin wrote no registry-metadata mirror at /pnpm-cache/$mirror/metadata" >&2; \
        exit 1; }; \
    done < /fleet-pnpm-pins; \
    test -d /pnpm-cache/v12/metadata

# A small fixture preserves the lower-image-layer TypeScript hit and normal
# is-number writable miss. Depend on the real production fetch as well; none
# of these phases may run in parallel or bypass a rejected fleet lockfile.
FROM node-build AS pnpm-regression-seed
ARG NODE_OPTIONS=--max-old-space-size=512
WORKDIR /seed
COPY --from=pnpm-store-seed /fleet-pnpm-pins /proof/production-pnpm-pins
COPY pnpm-seed-regression/seed/package.json package.json
COPY pnpm-seed-regression/seed/pnpm-lock.yaml pnpm-lock.yaml
RUN pnpm fetch --frozen-lockfile --ignore-scripts --store-dir /pnpm-store

FROM node-build AS pnpm-regression-base
ARG NODE_OPTIONS=--max-old-space-size=512
RUN useradd --create-home --uid 1001 runner
COPY --from=pnpm-regression-seed --chown=runner:runner /pnpm-store/ /home/runner/.local/share/pnpm/store/
COPY --chown=runner:runner pnpm-seed-regression/hit /opt/pnpm-hit
COPY --chown=runner:runner pnpm-seed-regression/miss /opt/pnpm-miss
COPY pnpm-seed-regression/prove-store.sh /usr/local/lib/pnpm-seed-proof.sh
USER runner
RUN install -d -m 0755 /home/runner/.config/pnpm && \
    printf 'storeDir: /home/runner/.local/share/pnpm/store\ncacheDir: /home/runner/.cache/pnpm\npackageImportMethod: hardlink\n' \
      > /home/runner/.config/pnpm/config.yaml
WORKDIR /opt/pnpm-hit
RUN pnpm --version

FROM pnpm-regression-base AS pnpm-store-layer-proof
RUN bash /usr/local/lib/pnpm-seed-proof.sh layer

# A separate child of the pristine base keeps the mount case independent.
# Copy only the prior success marker to serialize the phases. BuildKit tmpfs
# does not accept uid/gid options; set ownership before returning to UID1001.
FROM pnpm-regression-base AS pnpm-store-work-proof
COPY --from=pnpm-store-layer-proof /home/runner/.cache/pnpm-proof/layer.ok /proof/layer.ok
USER root
RUN --mount=type=tmpfs,target=/home/runner/_work,size=268435456 \
    chown 1001:1001 /home/runner/_work && \
    su -s /bin/bash runner -c 'exec bash /usr/local/lib/pnpm-seed-proof.sh work-mount'

FROM scratch AS pnpm-store-proof
COPY --from=pnpm-cpu-regression /proof/cpu-selection.ok /proof/cpu-selection.ok
COPY --from=pnpm-store-seed /fleet-pnpm-pins /proof/production-pnpm-pins
COPY --from=pnpm-store-layer-proof /home/runner/.cache/pnpm-proof/layer.ok /proof/layer.ok
COPY --from=pnpm-store-work-proof /home/runner/.cache/pnpm-proof/work-mount.ok /proof/work-mount.ok
COPY --from=pnpm-regression-base /home/runner/.config/pnpm/config.yaml /proof/config.yaml

# CI's Verify job runs Go race tests and validates Actions syntax with
# actionlint. On an ephemeral JIT runner actions/setup-go had to fetch and
# unpack Go for every job, then `go install` compiled actionlint from scratch.
# Build both once per runner-image revision instead. Compile actionlint on
# the builder platform for the final target so publishing arm64 does not pay
# an avoidable QEMU compiler pass. Gitleaks is compiled the same way, at the
# release runtime-releases.json pins (which setup-repo-checks also reads):
# upstream release archives embed whatever Go was current at release time
# (v8.30.1 embeds go1.24.11, CVE-2025-68121, #3693), while this stage's Go is
# the image's patched toolchain.
FROM --platform=$BUILDPLATFORM ${GO_BUILD_BASE} AS ci-tooling-build
# One compiler at a time; bound Go heap growth inside the builder cgroup.
ARG GOMAXPROCS=1
ARG GOFLAGS=-p=1
ARG GOMEMLIMIT=1GiB
ARG GO_VERSION
ARG TARGETOS
ARG TARGETARCH
# chezmoi rides along for homegit's `validate` job on the homegit-ci lane
# (jlapenna/homelab#3510), so that job fetches nothing at run time. It is
# fetched here, into the /out the final stage already copies, and not by its
# own instructions there: Homelab's publisher refuses a candidate whose
# provenance exceeds 2 MiB, every final-stage layer is listed again under
# each later step, and three added layers cost 90 KB of the 73 KB that was
# left (publish run 43562186039). This placement adds no layer.
COPY runtime-releases.json install-github-release.sh /tmp/repo-checks/
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates jq xz-utils \
    && install_release() { bash /tmp/repo-checks/install-github-release.sh "$@" /out; } \
    && install_release koalaman/shellcheck "$(bash /tmp/repo-checks/install-github-release.sh --version-of koalaman/shellcheck)" shellcheck \
    && install_release twpayne/chezmoi "$(bash /tmp/repo-checks/install-github-release.sh --version-of twpayne/chezmoi)" chezmoi \
    && chown 0:0 /out/shellcheck /out/chezmoi \
    && rm -rf /var/lib/apt/lists/*
COPY actionlint-version /tmp/actionlint-version
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eux; \
    ACTIONLINT_VERSION="$(tr -d '\r\n' < /tmp/actionlint-version)"; \
    test "$GO_VERSION" = "$(go env GOVERSION | sed -nE 's/^go([0-9]+\.[0-9]+\.[0-9]+)$/\1/p')"; \
    printf '%s\n' "$ACTIONLINT_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; \
    GOOS="$TARGETOS" GOARCH="$TARGETARCH" CGO_ENABLED=0 \
      go install "github.com/rhysd/actionlint/cmd/actionlint@v${ACTIONLINT_VERSION}"; \
    mkdir -p /out; \
    if [ -f /go/bin/actionlint ]; then \
      install -m 0755 /go/bin/actionlint /out/actionlint; \
    else \
      install -m 0755 "/go/bin/${TARGETOS}_${TARGETARCH}/actionlint" /out/actionlint; \
    fi; \
    GITLEAKS_VERSION="$(bash /tmp/repo-checks/install-github-release.sh --version-of gitleaks/gitleaks)"; \
    GOOS="$TARGETOS" GOARCH="$TARGETARCH" CGO_ENABLED=0 \
      go install -trimpath \
        -ldflags "-X github.com/zricethezav/gitleaks/v8/version.Version=${GITLEAKS_VERSION#v}" \
        "github.com/zricethezav/gitleaks/v8@${GITLEAKS_VERSION}"; \
    if [ -f /go/bin/gitleaks ]; then \
      install -m 0755 /go/bin/gitleaks /out/gitleaks; \
    else \
      install -m 0755 "/go/bin/${TARGETOS}_${TARGETARCH}/gitleaks" /out/gitleaks; \
    fi

# This stage deliberately follows the target platform. It has no RUN
# instruction, so BuildKit only pulls the matching distribution; the final
# image gets a runnable Go runtime for its own architecture without emulating
# a compiler.
FROM ${GO_BUILD_BASE} AS go-runtime

# Phase-2 JIT runner image for the autoscaler.
#
# Base: the internal mirror of Actions Runner — JIT-native (honors
# ACTIONS_RUNNER_INPUT_JITCONFIG, user `runner`, /home/runner/run.sh), so the
# scaler's container spec needs no change to use it.
#
# Adds, mirroring the existing static-runner image (github-runner/docker/):
#   - Node 24: the base image's system Node is too old for pnpm/action-setup's
#     self-installer (members#2004).
#
# The Docker client supports remote BuildKit and static Compose validation;
# the worker has no local Docker daemon or mounted host socket.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv-runtime

# Exact multi-platform Terraform artifact; only its static CLI is copied.
FROM hashicorp/terraform:${TERRAFORM_VERSION}@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f AS terraform-runtime

FROM ${RUNNER_BASE}
# BuildKit must finish every seed proof before constructing a publishable image.
COPY --from=pnpm-store-proof /proof/ /usr/local/share/agent-lcars-tooling/pnpm-store-proof/
# Build-time only: one bounded worker must cover the daemon and this vertex.
# ARG reaches RUN children without constraining jobs in the shipped image.
ARG NODE_OPTIONS=--max-old-space-size=1024
ARG npm_config_network_concurrency=4
ARG npm_config_child_concurrency=1

ARG GO_VERSION
ARG TERRAFORM_VERSION
ARG TARGETARCH
USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# The JIT worker needs Docker client + Buildx to submit remote BuildKit
# sessions, but no scale set mounts a Docker socket or needs a local engine.
# Keep that client surface and remove the bundled daemon/containerd payload,
# which otherwise carries CVE-2026-33186 through an unused gRPC server.
RUN rm -f \
    /usr/bin/containerd \
    /usr/bin/containerd-shim-runc-v2 \
    /usr/bin/ctr \
    /usr/bin/docker-init \
    /usr/bin/docker-proxy \
    /usr/bin/dockerd

# The whole Go distribution is copied from the exact-version Go image above,
# rather than relying on Ubuntu's older distribution package. Keep its bin
# first on PATH so both CI and actionlint use this compiler consistently.
COPY --from=go-runtime /usr/local/go /usr/local/go
COPY --from=ci-tooling-build /out/ /usr/local/bin/
COPY actionlint-version /usr/local/share/agent-lcars-tooling/actionlint-version
ENV PATH=/usr/local/go/bin:${PATH}

# The root-owned runtime CLIs must not come from mutable installers. Fetch the
# exact GitHub release artifact selected for TARGETARCH and verify its reviewed
# SHA-256 from runtime-releases.json before extraction. OpenCode, Codex and
# Claude come from the locked npm manifest below instead. One COPY and one RUN keep the final stage's layer count (and the
# publisher's provenance budget) down. Each version comes from the lock and is
# recorded under agent-lcars-tooling for the scripts that check it at run time.
COPY runtime-releases.json install-github-release.sh /usr/local/lib/agent-lcars/
RUN set -eux; \
    pins=/usr/local/share/agent-lcars-tooling; \
    installer=/usr/local/lib/agent-lcars/install-github-release.sh; \
    mkdir -p "$pins"; \
    install_release() { bash "$installer" --version-of "$1" > "$pins/$2-version"; TARGETARCH="$TARGETARCH" bash "$installer" "$1" "$(cat "$pins/$2-version")" "$3" /usr/local/bin; }; \
    install_release aaif-goose/goose goose goose; \
    install_release google-antigravity/antigravity-cli agy agy; \
    test "$(goose --version | awk '{$1=$1; print}')" = "$(tr -d 'v\r\n' < "$pins/goose-version")"; \
    test "$(agy --version | awk '{$1=$1; print}')" = "$(tr -d '\r\n' < "$pins/agy-version")"

# Forward-looking hook (homelab#97): lets a future registration-specific
# build add extra tooling without forking this Dockerfile. Empty by
# default; canonical homelab publication sets a real value today --
# `gcc libc6-dev`, so `go test -race` (cgo) can run for
# apps/runner-autoscaler's own test-race target (agent-lcars#410 --
# self-hosting ci.yml's `verify` job surfaced that the image had no C
# toolchain at all, and this Go app has no separate plain `test` target).
ARG EXTRA_APT_PACKAGES=""
ARG NODE_MAJOR=26
ARG COREPACK_VERSION

# Playwright's browser stack is deliberately NOT baked here (reverted per
# agent-lcars#920): E2E no longer runs on this generic JIT image -- the
# trusted path runs on the dedicated lcars-e2e pool, whose runner image IS
# the pinned Playwright sandbox, and fork PRs run on GitHub-hosted
# ubuntu-latest. The #905 bake cost ~1.1GB of image for a job class this
# image no longer serves.

# gcloud runs on the base's python3 (3.12) rather than its bundled 3.14
# interpreter, which the apt stage below deletes to keep the image small.
ENV CLOUDSDK_PYTHON=/usr/bin/python3

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg; \
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | gpg --dearmor -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    . /etc/os-release; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list; \
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
      | gpg --dearmor -o /etc/apt/keyrings/cloud.google.gpg; \
    echo "deb [signed-by=/etc/apt/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
      > /etc/apt/sources.list.d/google-cloud-sdk.list; \
    apt-get update; \
    # Pull fixed OS packages from the base's security pocket before installing.
    apt-get upgrade -y --no-install-recommends; \
    # The Firestore emulator requires Java 25+ (firebase-tools 16). Baking the JRE makes trusted
    # E2E runners ready without downloading a Temurin distribution per job. \
    # python3-yaml: GitHub-hosted ubuntu-latest ships PyYAML, and consumer
    # workflows (sprinkles deploy.py) assume it; with PEP 668 a job cannot
    # pip-install it at run time without --break-system-packages.
    # nmap: repository-owned Goose audit recipes (jclaw weekly-security-audit)
    # run bounded, unprivileged report-only scans with the standard package
    # instead of host-only tools; it is present in every lane like gh and jq. \
    # rclone: repository-owned skill-evals jobs archive every run to Homelab's
    # Garage S3 through repo-eval-history, which drives the standard rclone
    # client (repo-tools docs/evaluation-history.md); same apt package the
    # Homelab garage_client role installs on operator hosts. \
    # ripgrep: fleet AGENTS.md files route dispatched agents' source search to
    # `rg`; without it they lose calls to "rg: command not found". \
    # python-is-python3: agents and scripts call bare `python`, which Ubuntu
    # leaves unset; GitHub-hosted ubuntu-latest provides it. \
    # google-cloud-cli: repository jobs read production logs and Firestore with
    # gcloud (sprinkles verify-deployment). The tool carries no credential: a
    # job receives only a short-lived access-token file from its granted
    # credential set (docs/job-secrets.md), never a Pod identity or key. \
    apt-get install -y --no-install-recommends nodejs git-lfs gh jq nmap rclone ripgrep xz-utils python3-pip python-is-python3 python3-yaml openjdk-25-jre-headless google-cloud-cli $EXTRA_APT_PACKAGES; \
    # Trim google-cloud-cli from 826 MB to 394 MB: drop the bundled Python
    # (CLOUDSDK_PYTHON above selects the base's python3) and the bytecode
    # compiled for it, which python3 3.12 cannot load anyway. \
    rm -rf /usr/lib/google-cloud-sdk/platform/bundledpythonunix /usr/lib/google-cloud-sdk/.install/.backup; \
    find /usr/lib/google-cloud-sdk -name __pycache__ -prune -exec rm -rf {} +; \
    test "$(node -p 'process.versions.node.split(".")[0]')" = "$NODE_MAJOR"; \
    # Actions execute with their bundled Node, independently of PATH.
    cp /usr/bin/node /home/runner/externals/node24/bin/node; \
    test "$(/home/runner/externals/node24/bin/node -p 'process.versions.node.split(".")[0]')" = "$NODE_MAJOR"; \
    # Older runner bases used this external for hashFiles(); newer bases use node24.
    if [ -d /home/runner/externals/node20/bin ]; then \
      cp /usr/bin/node /home/runner/externals/node20/bin/node; \
    fi; \
    rm -rf /home/runner/externals/node20_alpine; \
    # NodeSource's nodejs package no longer ships Corepack (Node 25+), so
    # install the pinned release, then activate its pnpm/yarn shims -- that
    # needs an explicit `enable`, same as the node-build stage above does.
    # This stage once skipped the `enable` for the image jobs actually run in, so
    # every consuming workflow's bare `pnpm ...` silently depended on each
    # job re-deriving that gap around (sprinkles#4003/#4006 hit it live:
    # "pnpm: command not found" the moment a step tried to call pnpm before
    # the agent's own worktree setup happened to paper over it). The
    # `RUN pnpm --version` after the manifest copy below smoke-checks it for
    # the same reason as docker/buildx here: failing the build is
    # recoverable, shipping a runner image that silently can't run pnpm is
    # not.
    npm install --global "corepack@${COREPACK_VERSION}"; \
    corepack enable; \
    # docker + buildx come from the upstream base, not from apt. They are
    # smoke-checked here because the PUBLISH job runs on this very image and
    # drives `docker buildx inspect --bootstrap`: if a future RUNNER_BASE
    # refresh drops either, the build would still succeed, roll out, and
    # then no subsequent run could publish a corrected image through the
    # normal path. Failing the build is recoverable; shipping that is not.
    docker --version; \
    docker buildx version; \
    git-lfs --version; \
    gh --version; \
    gcloud --version; \
    jq --version; \
    rclone version; \
    xz --version; \
    python3 -m pip --version; \
    test "$(go env GOVERSION)" = "go${GO_VERSION}"; \
    actionlint -version; \
    java --version; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*

# Keep Corepack's selected pnpm version tied to this repo's one
# packageManager declaration instead of introducing a Dockerfile pin that can
# drift. The build stage already checked out the exact publishing revision,
# so use its manifest for both the root smoke below and the runner-user cache
# warm-up near the end of the image. The manifest changes with every
# dependency bump, so it is copied after the apt layer above: copied before
# it, each bump re-ran that layer, about 25 minutes under the emulated arm64
# publish (Homelab docs/buildkit-builder.md).
COPY --from=telemetry-watcher-build /repo/package.json \
    /usr/local/share/agent-lcars-corepack/package.json
WORKDIR /usr/local/share/agent-lcars-corepack
RUN pnpm --version

# Add entrypoint wrapper
# Repository worktree initializers require Python hook tooling. Keep the
# binaries image-owned and the Python packages isolated from Ubuntu's
# externally managed Python; the runner writes only its own hook caches.
COPY --from=uv-runtime /uv /uvx /usr/local/bin/
COPY --from=terraform-runtime /bin/terraform /usr/local/bin/terraform
ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
ENV TF_PLUGIN_CACHE_DIR=/opt/terraform-plugin-cache
COPY --from=telemetry-watcher-build /repo/infra/terraform/.terraform.lock.hcl /tmp/ci-providers/terraform.lock.hcl
COPY cache-terraform-providers.py /usr/local/lib/agent-lcars/cache-terraform-providers.py
# uv's archive extractor fails under the QEMU emulation that builds this
# image's linux/arm64 variant (Homelab has no native arm64 builder,
# docs/buildkit-builder.md): "failed to inspect python/lib/libpython3.14.so:
# Invalid argument (os error 22)" for every CPython release and uv setting
# tried, which is why the 3.14.7 pin (#2522) did not help. On arm64, unpack
# the same python-build-standalone archive with GNU tar into uv's managed
# layout instead; `uv python find --managed-python 3.14` (asserted below)
# resolves it exactly as if uv had installed it. The checksum is the
# release's published SHA256SUMS entry. amd64 builds natively and keeps uv.
# uv installs packages into this interpreter, never pip, so its bundled pip is
# removed: it only ships pip's vendored certifi/urllib3/msgpack CVEs.
# Deliberately refreshed alongside uv's managed CPython 3.14 build rather than
# by Renovate: python-build-standalone tags are date-stamped (YYYYMMDD) and
# each release bundles multiple CPython patch versions.
ARG UV_PYTHON_ARM64_VERSION=3.14.7
ARG UV_PYTHON_ARM64_RELEASE=20260929
ARG UV_PYTHON_ARM64_SHA256=9b8bd45d06fc3fcdc56f2713a62535fe1c019816461ae87c170dd56184dd3f4d
RUN test "$(terraform version -json | jq -r .terraform_version)" = "$TERRAFORM_VERSION" && \
    if [ "$TARGETARCH" = arm64 ]; then \
      archive="$(mktemp)" && unpacked="$(mktemp -d)" && \
      curl -fsSL --retry 3 -o "$archive" \
        "https://releases.astral.sh/github/python-build-standalone/releases/download/${UV_PYTHON_ARM64_RELEASE}/cpython-${UV_PYTHON_ARM64_VERSION}%2B${UV_PYTHON_ARM64_RELEASE}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz" && \
      echo "$UV_PYTHON_ARM64_SHA256  $archive" | sha256sum -c - && \
      tar -xzf "$archive" -C "$unpacked" && \
      mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-${UV_PYTHON_ARM64_VERSION}-linux-aarch64-gnu" && \
      cp -a "$unpacked/python/." "$UV_PYTHON_INSTALL_DIR/cpython-${UV_PYTHON_ARM64_VERSION}-linux-aarch64-gnu/" && \
      rm -rf "$archive" "$unpacked" && \
      "$UV_PYTHON_INSTALL_DIR/cpython-${UV_PYTHON_ARM64_VERSION}-linux-aarch64-gnu/bin/python3" --version; \
    else \
      uv python install 3.14; \
    fi && \
    managed_python="$(uv python find --managed-python 3.14)" && test -x "$managed_python" && \
    managed_site="$("$managed_python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')" && \
    test -d "$managed_site" && \
    rm -rf "$managed_site"/pip "$managed_site"/pip-*.dist-info "$(dirname "$managed_python")"/pip* && \
    ! "$managed_python" -c 'import pip' 2>/dev/null && \
    python3 /usr/local/lib/agent-lcars/cache-terraform-providers.py /tmp/ci-providers/*.lock.hcl && \
    chown -R runner:runner /opt/terraform-plugin-cache /opt/uv-python && \
    rm -rf /tmp/ci-providers

COPY repo-checks.env /usr/local/share/agent-lcars-tooling/repo-checks.env
# Repository performance jobs use the ordinary runner. Supply Chromium and its
# OS libraries here: an unprivileged job cannot repair missing apt packages.
# Keep only the headless shell and let other repository Playwright versions
# install their matching browser into the same writable, budgeted cache.
COPY --from=telemetry-watcher-build /playwright-package.json /opt/playwright/package.json
RUN npm install --prefix /opt/playwright --ignore-scripts --no-audit --no-fund \
    && /opt/playwright/node_modules/.bin/playwright install-deps chromium \
    && rm -rf /var/lib/apt/lists/*
COPY browser-smoke.mjs /usr/local/lib/agent-lcars/browser-smoke.mjs

COPY requirements-precommit.txt /usr/local/share/agent-lcars-tooling/requirements-precommit.txt
RUN source /usr/local/share/agent-lcars-tooling/repo-checks.env && \
    uv venv --python /usr/bin/python3 /opt/runner-python-tools && \
    uv pip install --python /opt/runner-python-tools/bin/python --no-cache \
      -r /usr/local/share/agent-lcars-tooling/requirements-precommit.txt "pyflakes==$PYFLAKES_VERSION" && \
    ln -s /opt/runner-python-tools/bin/pre-commit /usr/local/bin/pre-commit && \
    ln -s /opt/runner-python-tools/bin/pyflakes /usr/local/bin/pyflakes
COPY python-hooks.test.sh /usr/local/lib/agent-lcars/python-hooks.test.sh

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Actions runtime health-check functions consumed by entrypoint.sh.
# agent-lcars#1330: pre-populate the runner's action-archive cache so job
# setup survives codeload.github.com outages on the trusted path. The list
# derives from the fresh-main checkout in the telemetry stage (SHA pins
# cached directly; tag refs resolved at build time), so it tracks main with
# no hand-kept pin list. ~90MB. entrypoint.sh exports
# ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE at this path; a cache miss falls back
# to the normal codeload download. Owned by runner: the variable requires a
# writable directory, and job-time downloads then warm it for the container's
# lifetime.
COPY populate-action-archive-cache.sh /usr/local/lib/agent-lcars/populate-action-archive-cache.sh
COPY --from=action-archive-cache-build --chown=runner:runner /out/actions-archive-cache/ /opt/actions-archive-cache/

COPY externals-health.sh /usr/local/lib/agent-lcars/externals-health.sh
RUN chmod +r /usr/local/lib/agent-lcars/externals-health.sh

# Toolchain predicates (#468) plus the build-time gate that runs them once,
# as the job user, at the end of this Dockerfile (#2033). Kept as separate
# files so the predicates can be exercised without building the image.
COPY toolchain-health.sh /usr/local/lib/agent-lcars/toolchain-health.sh
COPY verify-image-invariants.sh /usr/local/lib/agent-lcars/verify-image-invariants.sh
COPY repo-tools-bins.mjs /usr/local/lib/agent-lcars/repo-tools-bins.mjs
COPY repo-tools-bins.test.mjs /usr/local/lib/agent-lcars/repo-tools-bins.test.mjs
RUN chmod +r /usr/local/lib/agent-lcars/toolchain-health.sh \
    /usr/local/lib/agent-lcars/verify-image-invariants.sh

# agent-lcars#30: baked-in telemetry finalize/resume tool (built above).
# Consumed via /usr/local/lib/agent-lcars/sidecar-lifecycle.sh finalize — a
# thin telemetry-specific wrapper (credential/RUN_ID guards, sidecar.cjs
# argument assembly) baked in alongside the binary itself, so QueueExecutor
# invokes the telemetry lifecycle directly instead of duplicating that bash
# inline. That duplication is exactly how members drifted out of sync with
# agent-lcars for an unknown stretch of time (it was missing the finalize
# half entirely) — see apps/telemetry-watcher's own runner-config.ts for the
# underlying CLI's flags, and apps/telemetry-watcher/bin/sidecar-lifecycle.sh
# for the wrapper's own source. direct-runner.sh also calls sidecar.cjs's
# `runner resume` directly. Live mid-run telemetry comes from provider hooks
# (lcars-session-title.cjs + lcars-hook-flush.cjs below); the polling
# `runner sidecar` mode and its job-daemon.sh wrapper are retired
# (docs/hooks-telemetry-design.md, phase 3).
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/dist/apps/telemetry-watcher/sidecar.cjs \
    /usr/local/lib/agent-lcars/sidecar.cjs
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/apps/telemetry-watcher/bin/sidecar-lifecycle.sh \
    /usr/local/lib/agent-lcars/sidecar-lifecycle.sh
RUN chmod +x /usr/local/lib/agent-lcars/sidecar-lifecycle.sh

# QueueExecutor's native runtime helpers are baked beside direct-runner.sh.
# Same fresh-`main`-checkout stage as sidecar.cjs/sidecar-lifecycle.sh above.
# The separate action-archive stage copies only its tarball cache into the
# final image; native helpers still come from this exact source checkout.
#
# The helpers resolve the trusted shared protocol relative to this exact
# native location. direct-runner.test.sh mirrors it, proving the image
# cannot accidentally rely on a source checkout or GitHub Actions layout.
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/apps/runner-autoscaler/runner-image/runtime \
    /usr/local/lib/agent-lcars/runtime
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/shared/skills \
    /usr/local/lib/agent-lcars/agents/shared/skills
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/packages/anthropic-code-review \
    /usr/local/lib/agent-lcars/agents/shared/skills/agent-protocol/reference/anthropic-code-review
RUN chmod +x /usr/local/lib/agent-lcars/runtime/*.sh
COPY direct-runner.sh /usr/local/lib/agent-lcars/direct-runner.sh
RUN chmod +x /usr/local/lib/agent-lcars/direct-runner.sh

# agent-lcars#1289: the `lcars` CLI (`lcars session title "..."`/`lcars
# session status "..."`), built above as a second, independent bundle
# (session-title-cli target). This closes the gap #1289 exists for: the
# `agents/shared/skills/lcars-session-updates` layer-1 skill surface has been
# installed into every dispatched agent's $HOME/.claude/skills since #1269,
# and that skill already teaches `lcars session status "..."` -- but until
# now this image shipped no `lcars` binary at all, so every dispatched
# agent's attempt silently no-op'd (the skill degrades via `command -v
# lcars` on purpose, so nothing broke, but nothing worked either; see
# #1282's live verification of that degrade path).
#
# Installed the same way as sidecar.cjs just above: copied to
# /usr/local/lib/agent-lcars/, owned by runner:runner. The bundle itself
# needs no execute bit -- like sidecar.cjs, it is only ever invoked as
# `node <path>`, never executed directly -- but the launcher below does,
# since that's what a dispatched agent actually types.
#
# The full operator CLI serves interactive commands and integration setup.
# The launcher routes hook calls to the dedicated bundle below, preserving
# the same handler while avoiding the operator CLI's broader startup work.
# Keep the flusher beside both entry points for sibling-path resolution.
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/dist/apps/telemetry-watcher-session-title-cli/lcars-session-title.cjs \
    /usr/local/lib/agent-lcars/lcars-session-title.cjs
# Hook calls avoid initializing the operator CLI; the flusher stays adjacent.
COPY --from=telemetry-watcher-build \
    /repo/dist/apps/telemetry-watcher-hook/lcars-hook.cjs \
    /usr/local/lib/agent-lcars/lcars-hook.cjs
# The hook flusher bundle: `lcars hook` spawns it from beside the CLI bundle
# so hook invocations never load the Firestore client.
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/dist/apps/telemetry-watcher-hook-flush/lcars-hook-flush.cjs \
    /usr/local/lib/agent-lcars/lcars-hook-flush.cjs
# The stdio MCP server a harness starts through `lcars mcp <runtime>`.
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/dist/apps/telemetry-watcher-mcp/lcars-mcp.cjs \
    /usr/local/lib/agent-lcars/lcars-mcp.cjs

# Agent-runtime commands are single-sourced from packages/fleet-tools and
# installed globally from the same fresh-`main` checkout the telemetry stage
# already builds from. General repository-management commands are installed
# separately from the public repo-tools artifact: they are not an agent-tools
# dependency and can evolve on their own cadence.
COPY --from=telemetry-watcher-build /repo/packages/fleet-tools /opt/agent-tools
# npm's global installer resolves a local package and a Git package through
# one shared staging tree. repo-tools carries Nx as a runtime dependency, and
# that combined transaction can race the pnpm-linked tree while npm packs it.
# Keep the two independent tool systems independently installed as well.
RUN npm install -g /opt/agent-tools
# repo-tools has three consumers in this image: its public CLI commands plus
# the Codex and Claude plugin managers. Keep one shallow checkout as their
# shared source of truth. The plugin managers retain their required,
# provider-specific installed snapshots, but neither performs another Git
# fetch; CLI entrypoints link to this checkout's declared package binaries.
# Installing only its dependencies does not create its own node_modules/.bin
# shims. Resolve package.json's bin map, then exercise the installed worktree
# guard as the job user in the final build-time invariant gate.
# REPO_TOOLS_REF (build-arg, set to repo-tools' current main SHA by the
# publishing script) forces this RUN's cache key to change whenever
# repo-tools/main advances -- the same registry cache-from/to: type=registry
# (mode=max) hazard the telemetry-watcher-build stage's AGENT_LCARS_REF /
# CACHE_BUST pair guards against above, applied to this independent clone.
# Without it, a rebuild of an *unchanged* agent-lcars commit could restore a
# cached layer for this instruction from a PRIOR build even though repo-tools
# has since released new content, silently pinning /opt/repo-tools to a stale
# checkout. A publish always sets a real, unique REPO_TOOLS_REF; a bare local
# `docker build` with no --build-arg risks a stale cache hit here too,
# matching the accepted risk on that manual path already.
ARG REPO_TOOLS_REF=main
# Homelab's publish plan compares this label with repo-tools main and rebuilds
# the image when repo-tools moved, even when no Agent LCARS input changed.
LABEL io.github.jlapenna.repo-tools.revision="${REPO_TOOLS_REF}"
# Installed from INSIDE /opt/repo-tools, not via `pnpm --dir`: corepack picks
# the pnpm version from the current directory's package.json, so `--dir` from
# this checkout ran Agent LCARS's pnpm against repo-tools' own
# "packageManager" declaration, and pnpm 11 refuses that mismatch outright
# ("configured to use 11.24.0 ... current pnpm is v11.25.0"). It surfaced the
# first time the two repos' pins drifted (#1838 bumped ours), and broke every
# runner-image publish -- and with it merge-to-live's whole cycle -- until
# fixed. Each repo's pnpm now follows its own declaration, which is the
# contract the pnpm-store comment above already states.
RUN node --test /usr/local/lib/agent-lcars/repo-tools-bins.test.mjs && \
    echo "repo-tools ref: ${REPO_TOOLS_REF}" && \
    git init /opt/repo-tools && \
    git -C /opt/repo-tools remote add origin https://github.com/jlapenna/repo-tools.git && \
    git -C /opt/repo-tools fetch --depth 1 origin "${REPO_TOOLS_REF}" && \
    git -C /opt/repo-tools checkout --detach FETCH_HEAD && \
    (cd /opt/repo-tools && pnpm install --prod --frozen-lockfile --ignore-scripts) && \
    node /usr/local/lib/agent-lcars/repo-tools-bins.mjs install /opt/repo-tools /usr/local/bin
# The launcher itself lives on PATH at /usr/local/bin (standard on this
# Debian-derived base for every user, root or `runner` -- no ENV PATH
# change needed), named literally `lcars` rather than
# /usr/local/lib/agent-lcars/lcars -- see lcars.sh's own header for why the
# name is load-bearing and the "lib" scripts above are not: those are only
# ever invoked by their full path from workflow YAML/other scripts, this
# one is meant to be typed.
COPY lcars.sh /usr/local/bin/lcars
RUN chmod +x /usr/local/bin/lcars

# The public repository-tools skill is a Codex plugin. Install the Codex CLI
# before switching to the unprivileged runner user, then install the plugin
# into that user's state below. Renovate owns the image-only npm manifest and
# lockfile, so external releases change a declared input and invalidate this
# layer rather than waiting for an unrelated rebuild to rerun npm install.
# That manifest is OpenCode's only version pin. Its lock carries every
# platform binary's integrity hash; install the one for TARGETARCH (the x64
# baseline build runs on hosts without AVX2) instead of running the package's
# postinstall, which probes the build host and may install unlocked packages.
# The telemetry watcher trusts only a root-owned regular file at
# /usr/local/bin/opencode, never a symlink. npm also unpacks the unused musl
# and AVX2 variants (about 800 MB on amd64), so the OpenCode packages and
# npm's download cache leave the layer once the version is recorded.
ENV FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true
COPY pi-models.json /usr/local/lib/agent-lcars/pi-models.json
COPY runtime-clis/package.json runtime-clis/package-lock.json /opt/runner-clis/
RUN npm ci --prefix /opt/runner-clis --omit=dev --ignore-scripts --cache /tmp/runner-clis-npm-cache && \
    node /opt/runner-clis/node_modules/@anthropic-ai/claude-code/install.cjs && \
    ln -s /opt/runner-clis/node_modules/.bin/pi /usr/local/bin/pi && pi --version && \
    ln -s /opt/runner-clis/node_modules/.bin/codex /usr/bin/codex && \
    ln -s /opt/runner-clis/node_modules/.bin/claude /usr/bin/claude && \
    case "$TARGETARCH" in \
      amd64) opencode_package=cli-linux-x64-baseline ;; \
      arm64) opencode_package=cli-linux-arm64 ;; \
      *) echo "no OpenCode binary for $TARGETARCH" >&2; exit 1 ;; \
    esac && \
    install -o root -g root -m 0755 \
      "/opt/runner-clis/node_modules/@opencode/$opencode_package/bin/opencode" /usr/local/bin/opencode && \
    printf 'v%s\n' "$(jq -r .version /opt/runner-clis/node_modules/@opencode/cli/package.json)" \
      > /usr/local/share/agent-lcars-tooling/opencode-version && \
    rm -rf /opt/runner-clis/node_modules/@opencode /tmp/runner-clis-npm-cache && \
    test -f /usr/local/bin/opencode && test ! -L /usr/local/bin/opencode && \
    codex --version && claude --version
# Native Codex protocol and read-only eval tooling are publication contracts.
RUN --network=none REPO_EVAL_NATIVE_CODEX=1 node --test /opt/repo-tools/bin/skill-evals-codex.test.mjs

# The Hindsight coding-agent client comes from the same Renovate-managed
# manifest, so a new release reaches the image through a Renovate PR. Its
# installer copies the runtime to ~/.hindsight below, where
# hindsight-deepen.patch applies; a release the patch no longer fits fails
# that PR's image build, not main.
RUN ln -s /opt/runner-clis/node_modules/.bin/hindsight-coding-agents /usr/bin/hindsight-coding-agents && \
    test -x /usr/bin/hindsight-coding-agents

# The retained Actions Node runtime carries npm independently of NodeSource.
# Repair both node-tar copies after the image's global npm installs so CVE-2026-59873
# cannot survive in a job-visible npm tree.
COPY repair-node-tar.sh /usr/local/lib/agent-lcars/repair-node-tar.sh
RUN bash /usr/local/lib/agent-lcars/repair-node-tar.sh && \
    rm /usr/local/lib/agent-lcars/repair-node-tar.sh

# OpenCode reads this runner user's global configuration before any optional
# project-level config. Keep the fleet-wide provider, safe defaults, and
# standing instructions here rather than copying them into every Actions
# workspace via OPENCODE_CONFIG. A repository can still add its own project
# opencode.json when it has an actual local requirement; OpenCode loads that
# later in its documented precedence order.
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/opencode.json \
    /home/runner/.config/opencode/opencode.json
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/review-overlay-v2.json \
    /home/runner/.config/opencode/
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/instructions.md \
    /home/runner/.config/opencode/
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/lcars-telemetry \
    /home/runner/.config/opencode/lcars-telemetry
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/context-lifecycle \
    /home/runner/.config/opencode/context-lifecycle
COPY --from=telemetry-watcher-build --chown=runner:runner \
    /repo/agents/opencode/hindsight \
    /home/runner/.config/opencode/hindsight
COPY --from=telemetry-watcher-build \
    /repo/apps/runner-autoscaler/runner-image/opencode-litellm-proxy.mjs \
    /usr/local/lib/agent-lcars/opencode-litellm-proxy.mjs
COPY --from=telemetry-watcher-build \
    /repo/apps/runner-autoscaler/runner-image/opencode-litellm-proxy.test.mjs \
    /usr/local/lib/agent-lcars/opencode-litellm-proxy.test.mjs
RUN node --test /usr/local/lib/agent-lcars/opencode-litellm-proxy.test.mjs && \
    rm /usr/local/lib/agent-lcars/opencode-litellm-proxy.test.mjs
COPY prepare-opencode-store.sh check-opencode-store.sh check-opencode-concurrent-readers.sh \
    /usr/local/lib/agent-lcars/
COPY --from=telemetry-watcher-build \
    /repo/apps/runner-autoscaler/runner-image/drain-hook-test-clients.py \
    /repo/apps/runner-autoscaler/runner-image/drain-hook-test-clients.test.py \
    /repo/apps/runner-autoscaler/runner-image/hook-telemetry.test.sh \
    /repo/apps/runner-autoscaler/runner-image/hook-telemetry-assertions.sh \
    /repo/apps/runner-autoscaler/runner-image/pace-hook-events.sh \
    /repo/apps/runner-autoscaler/runner-image/opencode-continuation.test.sh \
    /repo/apps/runner-autoscaler/runner-image/opencode-continuation.test.py \
    /repo/apps/runner-autoscaler/runner-image/provider-drive.image-test.mjs \
    /usr/local/lib/agent-lcars/

USER runner

# Use HOME's standard cache: Goose preserves HOME but deliberately sanitizes
# arbitrary image environment variables. Runtime recipes need no override.
RUN /opt/playwright/node_modules/.bin/playwright install chromium --only-shell
# A real offline render/interaction gates publication on both architectures.
# This catches missing libraries, cache permissions and browser/package drift.
# A cross-platform build runs the target under qemu-user, which cannot start the
# GPU process Chromium forks from its zygote; only that case launches without it.
ARG BUILDPLATFORM
ARG TARGETPLATFORM
RUN --network=none timeout 120s env -i HOME="$HOME" PATH="$PATH" TMPDIR=/tmp \
    LCARS_BROWSER_SMOKE_EMULATED="$([ "$BUILDPLATFORM" = "$TARGETPLATFORM" ] || echo 1)" \
    node /usr/local/lib/agent-lcars/browser-smoke.mjs

# Even --version creates /tmp/opencode. Execute the CLI only as the job user
# so image construction does not leave a root-owned, unwritable scratch path.
RUN /usr/local/bin/opencode --version && \
    test "$(id -u)" -ne 0 && \
    probe="$(mktemp /tmp/opencode/runner-write.XXXXXX)" && rm -- "$probe"

# Prove the installed binaries and real hook enforcement as the job user.
RUN uv --version && \
    "$(uv python find --managed-python 3.14)" --version && \
    probe="$(mktemp -d "$UV_PYTHON_INSTALL_DIR/runner-write.XXXXXX")" && rmdir "$probe" && \
    terraform version -json | jq -e --arg expected "$TERRAFORM_VERSION" '.terraform_version == $expected'
RUN bash /usr/local/lib/agent-lcars/python-hooks.test.sh

# The store is image-owned, version-bound, and contains no sessions. Keep this
# in its own layer so the next command exercises copy-up from the baked layer.
RUN --network=none bash /usr/local/lib/agent-lcars/prepare-opencode-store.sh
# A cold OpenCode reader, then concurrent readers beside a held connection.
# The script documents why bare concurrent startups are a lock race (#2071).
RUN --network=none bash /usr/local/lib/agent-lcars/check-opencode-concurrent-readers.sh

# The hook fixture runs the real Claude, Codex, Antigravity and Pi clients, then
# one real OpenCode run that proves both telemetry and automatic
# compaction/continuation with the global instructions/plugins. Every assertion gates publication; no registry
# connection may hide an unprepared dependency during this proof.
# The arm64 variant is built under QEMU, where the full contract takes ~520s
# against ~20s natively and flakes at its deadline (#3070). The amd64 build and
# CI's hook-telemetry-runtime-smoke run the identical contract, so arm64 only
# proves that its binaries and hook clients execute at all.
RUN --network=none python3 /usr/local/lib/agent-lcars/drain-hook-test-clients.test.py && \
    case "$(uname -m)" in \
      aarch64 | arm64) claude --version && codex --version && agy --version && pi --version && opencode --version ;; \
      *) bash /usr/local/lib/agent-lcars/hook-telemetry.test.sh ;; \
    esac
# The pinned harness CLIs take a message mid-turn and stop on an interrupt.
# Its timing assertions need native speed, so arm64 is left to the amd64 build.
RUN --network=none case "$(uname -m)" in \
      aarch64 | arm64) ;; \
      *) node /usr/local/lib/agent-lcars/provider-drive.image-test.mjs ;; \
    esac

# Register the shared source checkout in each provider's own runner-user
# plugin state. Both providers require their own installed plugin snapshot;
# using the local marketplace avoids fetching repo-tools again.
RUN codex plugin marketplace add /opt/repo-tools && \
    codex plugin add repo-tools@repo-tools
RUN claude plugin marketplace add /opt/repo-tools && \
    claude plugin install repo-tools@repo-tools
# Third-party web, Go guidance, and EGM plugins follow their upstream default
# branches directly, with no vendoring or review step. This layer sits after
# the repo-tools layer, so each repo-tools-driven rebuild refreshes them.
# Codex dispatches link the installed plugin trees; OpenCode (agents/opencode/opencode.json)
# reads the skills from the Claude marketplace checkouts checked below,
# Antigravity installs EGM natively via `agy plugin install` and copies the
# standalone skills, and Goose reads ~/.config/agents/skills (which Codex and
# OpenCode ignore, so they see no duplicates). Pi loads the EGM skills from
# the Claude checkout through `--skill` in direct-runner.sh.
RUN codex plugin marketplace add GoogleChrome/modern-web-guidance && \
    codex plugin marketplace add JetBrains/go-modern-guidelines && \
    codex plugin marketplace add google/elephant-goldfish-model && \
    codex plugin add modern-web-guidance@googlechrome && \
    codex plugin add modern-go-guidelines@goland-codex-marketplace && \
    codex plugin add egm@egm
RUN claude plugin marketplace add GoogleChrome/modern-web-guidance && \
    claude plugin marketplace add JetBrains/go-modern-guidelines && \
    claude plugin marketplace add google/elephant-goldfish-model && \
    claude plugin install modern-web-guidance@googlechrome && \
    claude plugin install modern-go-guidelines@goland-claude-marketplace && \
    claude plugin install egm@egm && \
    test -f /home/runner/.claude/plugins/marketplaces/googlechrome/skills/modern-web-guidance/SKILL.md && \
    test -f /home/runner/.claude/plugins/marketplaces/goland-claude-marketplace/plugin/skills/use-modern-go/SKILL.md && \
    test -f /home/runner/.claude/plugins/marketplaces/egm/skills/egm/SKILL.md && \
    agy plugin install /home/runner/.claude/plugins/marketplaces/egm && \
    test -f /home/runner/.gemini/config/plugins/egm/skills/egm/SKILL.md && \
    mkdir -p /home/runner/.gemini/antigravity-cli/skills /home/runner/.config/agents/skills && \
    for skill in googlechrome/skills/modern-web-guidance googlechrome/skills/chrome-extensions \
      goland-claude-marketplace/plugin/skills/use-modern-go; do \
      src="/home/runner/.claude/plugins/marketplaces/$skill"; \
      test -f "$src/SKILL.md" && cp -R "$src" /home/runner/.gemini/antigravity-cli/skills/ && \
        cp -R "$src" /home/runner/.config/agents/skills/ || exit 1; \
    done && \
    for skill in /home/runner/.claude/plugins/marketplaces/egm/skills/*; do \
      test -f "$skill/SKILL.md" || continue; \
      name="$(basename "$skill")"; \
      ln -sfn "$skill" "/home/runner/.config/agents/skills/$name"; \
    done

# Stage the Hindsight coding-agent runtime and register hooks/MCP/skills for
# Claude Code, Codex and Antigravity; OpenCode loads ~/.hindsight/coding-agents
# through /home/runner/.config/opencode/hindsight/. Leave coding-agent.json
# disabled without a token in the published image; runtime/hindsight-bootstrap.sh
# enables per-repo agent-lcars::<repo> memory when HINDSIGHT_API_TOKEN is mounted.
# Patch the pinned engine to deduplicate full Git log submissions, expose
# bank/page setup without ingestion, and accept the repository name its
# pages are scoped to (--page-project). Applying the patch also checks the
# installed engine path and the affected vendor code at build time.
RUN --mount=type=bind,source=hindsight-deepen.patch,target=/tmp/hindsight-deepen.patch \
    hindsight-coding-agents install claude-code codex antigravity-cli \
      --server self-hosted --api-url https://memory.lan.jlapenna.net </dev/null && \
    git -C /home/runner/.hindsight/coding-agents/dist apply /tmp/hindsight-deepen.patch && \
    mkdir -p /home/runner/.gemini/antigravity-cli/skills && \
    cp -R /home/runner/.gemini/config/skills/hindsight-coding-agent \
      /home/runner/.gemini/antigravity-cli/skills/hindsight-coding-agent && \
    install -d -m 0700 /home/runner/.hindsight && \
    (umask 077; printf '{"disabled":true}\n' > /home/runner/.hindsight/coding-agent.json)

# Corepack's downloaded package-manager cache is per-user. The root-side
# `pnpm --version` smoke above proves installation but warms only /root;
# jobs execute as `runner`, so without this build-time invocation their first
# pnpm command still depends on registry.npmjs.org (#467). Running from the
# copied manifest resolves the exact repo-pinned version, and deliberately
# leaves the cache under /home/runner for offline job startup.
#
# Share the Corepack wrappers, but never ship the builder's pnpm-native
# binary to a different target CPU. Warm each native pin outside the project
# so its version can differ from this repository's global default.
COPY --from=pnpm-store-seed --chown=runner:runner \
    /root/.cache/node/corepack/v1/pnpm/ /home/runner/.cache/node/corepack/v1/pnpm/
COPY --from=pnpm-store-seed /fleet-pnpm-pins \
    /usr/local/share/agent-lcars-corepack/fleet-pnpm-pins
ENV COREPACK_DEFAULT_TO_LATEST=0
RUN set -eu; cd /tmp; \
    while read -r pin; do \
      case "$pin" in pnpm@12.*) corepack "$pin" --version ;; esac; \
    done < /usr/local/share/agent-lcars-corepack/fleet-pnpm-pins
RUN corepack install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm --version

# Layer-1 skills (#1269) are image content: install them into the job user's
# own skills directory once, failing the build if the list names a skill the
# image does not carry, instead of copying them on every dispatch (#2033).
RUN bash /usr/local/lib/agent-lcars/runtime/install-skills.sh \
    /usr/local/lib/agent-lcars/agents/shared/skills /home/runner/.claude/skills && \
    bash /usr/local/lib/agent-lcars/runtime/install-skills.sh \
    /usr/local/lib/agent-lcars/agents/shared/skills /home/runner/.gemini/antigravity-cli/skills

# The single gate for every image-owned invariant (#2033). It replaces the
# per-boot entrypoint preflight and the per-dispatch OpenCode probes: an image
# that fails here is never published, so no container ever starts from it.
RUN bash /usr/local/lib/agent-lcars/verify-image-invariants.sh

# Keep each curated seed in a dedicated final-image layer. The runner owns its
# normal pnpm store, so overlayfs shares these immutable lower-layer files on
# a host while a job can add a cache miss only to that runner container's
# private writable layer. No host mount or shared mutable cache is involved.
# The regression test exercises a pnpm 11 lower-layer content hit followed by
# a writable miss, including the no-whole-store-copy property.
#
# Pin the destination's ancestor mtimes first. BuildKit writes every ancestor
# directory into a layer's tar with its current mtime, and the steps above
# rebuild on every Agent LCARS commit (CACHE_BUST), so without this the ~2 GiB
# of unchanged seed got a new digest on every publish and was re-stored in
# full although only ancestor directory headers differed (homelab registry churn,
# 2026-10-15). With the ancestors fixed, an unchanged seed reproduces the
# same blobs. touch only changes times, so /home/runner keeps its mode.
# The copies then land in existing directories and take the source
# directories' times, so their own parents stay pinned too.
RUN mkdir -p /home/runner/.local/share/pnpm/store /home/runner/.cache/pnpm && \
    touch -d @0 /home/runner /home/runner/.local /home/runner/.local/share \
      /home/runner/.local/share/pnpm /home/runner/.cache
COPY --from=pnpm-store-seed --chown=runner:runner \
    /pnpm-store/ /home/runner/.local/share/pnpm/store/
# pnpm's registry-metadata cache from the same fetch, so a job's supply-chain
# verification reads it from this lower layer instead of rewriting it.
COPY --from=pnpm-store-seed --chown=runner:runner \
    /pnpm-cache/ /home/runner/.cache/pnpm/

# Pin pnpm's content-addressable store and metadata cache to the exact paths
# seeded above, in pnpm's own global config file (XDG:
# ~/.config/pnpm/config.yaml), rather than leaving pnpm to pick its default
# per job. pnpm's default store-dir is chosen on the SAME FILESYSTEM as the
# project being installed, for hardlinking -- a property the k3s runner pods
# (homelab#1623) broke: /home/runner/_work is its own mount there (hostPath
# before, emptyDir now), so a job installing from under _work silently
# created and populated a fresh, empty store there instead, re-downloading
# every package on every run and discarding this seed entirely (#2077,
# #2083; measured live as "Content-addressable store is at:
# /home/runner/_work/.pnpm-store/v11" with "reused 0, downloaded 1743").
# Neither `PNPM_STORE_DIR` nor `npm_config_store_dir` changes pnpm 11's
# resolved store-dir (verified empirically -- this file is the mechanism it
# actually honors), and this global config wins over a project's own
# `.npmrc` `store-dir` (also verified empirically), so no fleet repository's
# own config can accidentally un-pin it. With the store on a different
# filesystem than the project, pnpm falls back from hardlinking to copying
# package content (`package-import-method=copy`) -- more I/O per file than a
# hardlink, but the content is still `reused`, never re-downloaded, which is
# the whole point of the seed. the mandatory separate-mount proof above
# proves both the `reused`/`downloaded` accounting and the resolved path.
# `packageImportMethod: hardlink`: pnpm's default (`auto`) tries clone first,
# and on the runners' ext4 a "clone" silently falls back to a full copy, so
# it never hard-links even with _work beside the store. Measured on homelab
# k3s: 2,512 MiB written per Sprinkles install with `auto`, 529 MiB with
# `hardlink` (homelab#849). Across filesystems `hardlink` still copies.
# Check the populated final-image paths as runner. The fixture proof above
# exercises a separate store, and mkdir alone would pass with a missing COPY.
RUN set -eu; \
    for dir in /home/runner/.local/share/pnpm/store/v11/files /home/runner/.cache/pnpm/v12/metadata; do \
      test -n "$(find "$dir" -type f -readable -size +0c -print -quit)" || { \
        echo "Final runner image is missing seeded pnpm data at $dir" >&2; \
        exit 1; }; \
    done; \
    install -d -m 0755 /home/runner/.config/pnpm
# Ship the exact configuration exercised by both pristine proof branches.
COPY --from=pnpm-store-proof --chown=runner:runner /proof/config.yaml /home/runner/.config/pnpm/config.yaml

WORKDIR /home/runner

ENTRYPOINT ["/entrypoint.sh"]
