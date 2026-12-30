# Canonical image publishing

Agent LCARS owns the source and the Dockerfiles for its fleet images. The
canonical `jlapenna/homelab` checkout is the only publisher: it resolves a
reviewed Agent LCARS revision, sends builds to the mTLS remote BuildKit
builder, stages immutable commit-SHA tags, scans every target platform, and
only then promotes the fleet tag. GitHub Actions and repository runners do
not publish images or receive registry-write credentials.

From the canonical homelab checkout:

```bash
./bin/publish-agent-lcars-images.sh <image> [<image> ...]
```

The wrapper invokes the shared `bin/publish-internal-image.sh` primitive for
each selected image. All selected images use one resolved Agent LCARS commit.
It preserves the existing provenance/SBOM, remote BuildKit cache, scan, and
registry-side promotion contract.

## Image map

| Select this argument      | Build context                                | Dockerfile                                              | Promotion tag          |
| ------------------------- | -------------------------------------------- | ------------------------------------------------------- | ---------------------- |
| `runner-autoscaler`       | `apps/runner-autoscaler`                     | `apps/runner-autoscaler/Dockerfile`                     | `latest`               |
| `control-plane-runner`    | `apps/runner-autoscaler/control-plane-image` | `apps/runner-autoscaler/control-plane-image/Dockerfile` | `latest`               |
| `homelab-runner`          | `apps/runner-autoscaler/runner-image`        | `apps/runner-autoscaler/runner-image/Dockerfile`        | `jit-node24`           |
| `github-actions-exporter` | `apps/github-actions-exporter`               | `apps/github-actions-exporter/Dockerfile`               | `latest`               |
| `artifact-viewer`         | repo root                                    | `apps/artifact-viewer/Dockerfile`                       | `latest`               |
| `e2e`                     | `tools/e2e`                                  | `tools/e2e/Dockerfile`                                  | `df-<Dockerfile hash>` |
| `e2e-runner`              | repo root                                    | `tools/e2e-runner/Dockerfile`                           | `latest`               |
| `claw-runner`             | `apps/runner-autoscaler/claw-image`          | `apps/runner-autoscaler/claw-image/Dockerfile`          | `latest`               |

The JIT runner receives the selected source SHA as both `CACHE_BUST` and
`AGENT_LCARS_REF`, plus its required C toolchain packages. It also receives
repo-tools' current `main` SHA as `REPO_TOOLS_REF`, so that clone's build
cache invalidates independently whenever repo-tools/main advances, even
across rebuilds of an unchanged agent-lcars commit. The image records that
SHA in its `io.github.jlapenna.repo-tools.revision` label; Homelab's publish
plan rebuilds `homelab-runner` when repo-tools `main` has moved past it, so a
repo-tools-only change reaches the runner without an Agent LCARS input change.
The E2E runner receives
the matching E2E sandbox reference as `SANDBOX_IMAGE`.

The `homelab-runner` Dockerfile makes its complete pnpm seed proof a mandatory
build dependency. It serializes real CLI CPU selection, production fleet fetch,
a lower-image-layer content hit and writable miss, and an independent UID1001
work-mount hit on bounded tmpfs. The final image consumes all success markers
and the exact tested pnpm configuration. Failed proof prevents an artifact from
being built or promoted; a native CI input check does not establish this proof.
On an admitted Docker/BuildKit worker, run the complete target alone with
`docker buildx build --file apps/runner-autoscaler/runner-image/Dockerfile --target pnpm-store-proof --output type=cacheonly apps/runner-autoscaler/runner-image`.

## The `actions-runner` base image (RUNNER_BASE)

`homelab-runner`, `control-plane-runner`, and `e2e-runner` all `FROM` the
upstream `actions/runner` release via a `RUNNER_BASE` build ARG. Each
Dockerfile defaults that ARG to the upstream `ghcr.io/actions/actions-runner`
reference, pinned by the multi-arch index digest, so a plain `docker build`
with no build args works from any network (issue #1729).

A fleet publish is expected to override `RUNNER_BASE` with
`--build-arg RUNNER_BASE=<mirror>@<digest>` so the images this fleet
publishes build from a pre-pulled private-registry mirror instead of an
external registry -- avoiding a registry-availability/rate-limit dependency
during a fleet build, not a property of these images themselves.

> [!NOTE]
> The manual two-step mirror procedure below is superseded:
> Homelab's on-demand Zot mirror (`jlapenna/homelab#4471`) serves any
> consumer-pinned `RUNNER_BASE` digest, and Renovate updates the three
> Dockerfiles together in the `Actions runner base` group, which automerges
> like any other digest update. PR checks do not build the images; a base
> that breaks the build stops promotion and the fleet keeps the previous
> image.

**Homelab example.** `jlapenna/homelab` mirrors the pinned upstream digest
into its own registry and pins the mirror by the same digest
(`registry/pinned-base-mirrors.json`). To update the mirror after an upstream
`actions/runner` release:

```bash
# Socketless publishing lane: the credential arrives as a read-only mount
# and there is no TTY, so use the stdin form -- an interactive prompt just
# hangs there. From a workstation without that mount, drop
# --password-stdin and let it prompt.
docker login docker-registry.lan.jlapenna.net \
  --username publisher --password-stdin < /secrets/registry-password

docker buildx imagetools create \
  --tag docker-registry.lan.jlapenna.net/mirror/actions-runner:vX.Y.Z \
  --tag docker-registry.lan.jlapenna.net/mirror/actions-runner:latest \
  <verified-upstream-actions-runner-index-digest>
```

Then bump the digest in both `registry/pinned-base-mirrors.json` and each
consuming Dockerfile's `RUNNER_BASE` default -- deliberately two steps so
mirroring does not silently change what gets built. Anonymous pulls from the
mirror work; only the `imagetools create` push needs the publisher
credential (the registry enforces Bearer auth on writes, homelab#220 /
agent-lcars#112 -- a missing login fails at the push with a 401, not at the
read, which otherwise reads like a broken upstream digest).

## Select only artifacts whose inputs changed

This command is intentionally explicit rather than triggered from GitHub.
It avoids a repository credential path and keeps each promotion a deliberate
homelab operation. Select:

- `runner-autoscaler` and `control-plane-runner` for control-plane source or
  Dockerfile changes.
- `homelab-runner` for any telemetry-watcher bundle input: the watcher app,
  `libs/telemetry`, `libs/work`, `libs/orchestrator` (imported through
  `libs/work`), `libs/dispatch-contracts`, `libs/logging`,
  `libs/env-vars`, `libs/util`, `libs/util-server`, `package.json`, or
  `pnpm-lock.yaml`.
- `homelab-runner` and `e2e-runner` together when
  `apps/runner-autoscaler/runner-image/repair-node-tar.sh` or
  `apps/runner-autoscaler/runner-image/externals-health.sh` changes:
  `tools/e2e-runner/Dockerfile` copies both.
- `homelab-runner` alone for its other runner-image-only inputs. These go beyond
  `apps/runner-autoscaler/runner-image/**`: the image also bakes in
  `packages/fleet-tools/**` (installed globally via `npm install -g` from
  the same fresh-`main` checkout the telemetry stage builds from, #1328),
  `agents/opencode/**` (the managed provider configuration and its
  referenced standing instructions), `agents/shared/skills/**`,
  `packages/anthropic-code-review/**`,
  `infra/terraform/.terraform.lock.hcl` (to seed `/opt/terraform-plugin-cache`),
  and an action-archive cache derived from the repo's own `.github` tree
  (`populate-action-archive-cache.sh`, #1330) — a change to any of these
  requires re-publishing `homelab-runner`.
- `github-actions-exporter` for its Dockerfile, `exporter.py`, or
  `requirements.lock`.
- `artifact-viewer` for `apps/artifact-viewer/**`, `design/assets/fonts/**`,
  `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` or
  `tsconfig.base.json`: the image builds the viewer from the workspace lockfile.
- `e2e` and `e2e-runner` together when `tools/e2e/Dockerfile` changes.
- `claw-runner` alone for `apps/runner-autoscaler/claw-image/**`. The Homelab
  zone tracks the promoted `claw-runner:latest` with pull policy `Always`.
  New Jobs pick up promotion automatically. Running containers keep their
  current image. A temporary rollback pin stays in effect until removed.
- `e2e-runner` alone for `tools/e2e-runner/**`, `package.json`, or
  `apps/runner-autoscaler/runner-image/pnpm-seed/fleet/jlapenna__agent-lcars/**`
  changes (its runner user's Corepack cache bakes the `packageManager` pnpm,
  and its pnpm store is seeded from this repository's weekly lockfile
  snapshot, #2082).

The E2E sandbox tag is content-addressed. Do not select `e2e` for unrelated
changes: its `df-<hash>` tag must continue to identify the Dockerfile that
created it. `--all` is available only for an intentional complete rebuild.

Before publishing an artifact, run the normal repository validation for its
source revision. The publisher does not replace application tests; it makes
the resulting trusted image deterministic, scanned, and promoted only after
those checks succeed.
