# Nx remote cache

This repo builds against a two-level Nx cache. Nothing here is required for a
correct build — every level is an optimization, and losing all of them costs
recomputation, not correctness.

## The two levels

**L1 — local, content-addressed, per primary checkout.** Nx's own task cache.
`tools/nx` points a linked worktree at the primary checkout's `.nx/cache`, so
concurrent agent worktrees reuse each other's task results instead of each
recompiling the same unchanged libraries. Cache keys are content hashes over
declared inputs, so sharing across branches is safe: different content hashes
differently and cannot collide.

**L2 — shared, over HTTPS, on a fleet-provided host.** A self-hosted
implementation of Nx 23.1's built-in remote-cache protocol
(`GET`/`PUT /v1/cache/{hash}`, bearer auth). This repo's own fleet (homelab)
deploys it on `laforge` behind that host's TLS front door at `https://nx-cache.lan.jlapenna.net` — a role
alias that survives the server being renamed or moved, documented in the
`homelab` repo under `nx-cache-server/`. Any fleet running this tooling points
`NX_REMOTE_CACHE_URL` / `vars.NX_CACHE_URL` at its own equivalent endpoint;
nothing here assumes a specific host. Because entries are keyed purely by
content hash, L2 dedupes across worktrees, across hosts, and between local
development and CI automatically.

L1 is a per-host disk budget, not a shared directory — the fleet caps it via
`nx_cache_cap_kb` in the homelab inventory (pike: 10G). Do **not** try to make
repos share one L1 directory with `NX_CACHE_DIRECTORY`. That variable is
repo-agnostic: an absolute value is used verbatim by every workspace on the
box, and a relative value is re-resolved against each workspace root. Neither
gives you "one cache per repo," and pointing two repos at one directory makes
them fight over each other's `maxCacheSize` eviction budget. L2 is the sharing
layer; that is what it is for.

### App Hosting production builds

The production deployment workflow builds a native amd64 standalone Console and
packages it with the pinned distroless `nonroot` base of the node base image's
major using Crane, without a Docker daemon or
Cloud Build. Its construction job stays on GitHub-hosted `ubuntu-slim` within
that lane's 1 CPU / 5 GiB / 14 GiB / 15-minute ceiling; the architecture-neutral
import job runs on `agent-lcars-ci-light`. CI's `Build Console image` job runs the
same build ahead of time on that lane, as
[deployment boundary](deployment-boundary.md) describes. The private-LAN L2
is not a production prerequisite; dependencies and the complete bundle are
prepared inside the construction job.

The importer verifies the exact artifact, uploads its immutable image to the
existing `firebaseapphosting-images` repository, and registers App Hosting's
`source.container.image`. Runtime configuration and secret references still
come from `apphosting.yaml`. The existing serialized source-order guard and
exact-build, rollout and 100% traffic checks remain the deployment boundary.
The former managed-build and `locallyBuilt` archive production paths are retired.

### Restored files and `tsc --build`

Nx restores cached files with their original modification times. `tsc --build`
uses those times to decide whether a dependent project is stale, so a restored
declaration can look older than output built from different source. tsc then
compiles nothing, and Nx caches the pass for every checkout (#4371).

`tools/nx` therefore removes leftover `.tsbuildinfo` files before it starts Nx,
so a task that runs always compiles its own project. This changes no cache key.
Run Nx through `tools/nx`; a direct `nx` call does not have this protection.

## How a checkout gets configured

`tools/setup-nx-remote-cache.sh` writes the gitignored `.nx-remote-cache.env`
in the **primary checkout**, holding the server URL and the access token. The
credential is deliberately kept out of `.env.local` so that only `tools/nx`
consumes it, and only after a fast reachability probe — Nx fails open on an
unreachable server but pays roughly 45s of request timeouts per task write,
which would punish a laptop off the VPN.

The token is resolved from two sources, in order:

1. **The encrypted age secret store** (`secrets get`, named key
   `NX_CACHE_TOKEN_SPARK` — the name predates the L2 host's rename to
   `picard` and is tracked for a follow-up rename in `homegit`, the repo
   that owns the secret store). Covers the maintainer's home directory on
   any fleet host, with no cloud login.
2. **This repo's own GCP project** (`nx-cache-access-token` in `agent-lcars`).
   Covers runs that do not happen in that home directory — CI containers,
   self-hosted runners, and any host with workload identity but no age key.

The project is always passed explicitly and never inherited from
`gcloud config`. An ambient default belongs to whatever the developer last
worked on, so a bare `gcloud secrets access` would quietly read the wrong
project.

### A source must authenticate, not merely exist

Resolution takes the first source whose token the server accepts. A stale
token in an earlier source would otherwise mask a working token in a later
one. In Nx 24.1.1, a rejected cache read can fail a task that needs to fetch
its result from the remote cache.

The probe is a `GET` for an absent hash — `404` means the bearer token was
accepted. Only `404` verifies a candidate: `403`, redirects, server errors and
network failures do not install it. Resolution continues to the explicit
fallback; if neither candidate verifies, setup preserves an existing file or
leaves caching unconfigured. The authorization header travels through Curl
stdin rather than process arguments. Printable ASCII validation and literal
Bash quoting keep token contents from becoming header controls or shell code.

Pass `--force` to rewrite an existing file; that is the rotation path.

## Worktrees

Linked worktrees do not inherit ignored files, and a worktree created by a bare
`git worktree add` never runs `tools/setup-worktree.sh`. Rather than copy the
credential into each worktree, `tools/nx` reads through to the primary
checkout's `.nx-remote-cache.env` when the worktree has none.

That keeps exactly one credential on disk and makes a rotation in the primary
reach every worktree immediately. A per-worktree copy would reintroduce the
stale-copy problem: an old file would win over the freshly rotated primary, and
you would be back to silent 403s.

`tools/setup-worktree.sh` therefore does **not** copy this file. That omission
is intentional.

## Verifying

Confirm the server is up and the local credential is accepted:

```bash
set -a; . ./.nx-remote-cache.env; set +a
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN" \
  "$NX_SELF_HOSTED_REMOTE_CACHE_SERVER/v1/cache/authprobe000000000000000000000"
```

`404` means authenticated (the hash legitimately does not exist). `403` means
the token was refused — re-run `tools/setup-nx-remote-cache.sh --force`.

The server keeps two distinct tokens: a write token and a read-only token that
receives `403` on `PUT` while retaining reads. Both return `404` on the probe
above, so the probe proves authentication but not publish rights. A checkout
holding the read-only token will pull from L2 and never populate it.

## CI and E2E

CI reads its endpoint from the repository variable `NX_CACHE_URL`. Changing a
checkout's default URL does not update that variable. When the cache endpoint
moves, update the repository variable as part of the cutover:

```bash
gh variable set NX_CACHE_URL --body 'https://nx-cache.lan.jlapenna.net'
```

A retired endpoint makes Nx recompute tasks locally while logging failed cache
requests; a green CI result alone does not prove that the cache is working.

CI gives the write capability to same-repository PRs as well as protected
branch and manual runs. Contributors opening those PRs already
have repository write access, and PRs are the predominant cache workload; a
read-only policy there would prevent most useful cache warming. Fork PRs are
routed off the private network and receive neither cache variable.

As part of token rotation, update the `NX_CACHE_TOKEN` CI secret that supplies
`NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN`. Verify the new token with the same
absent-hash GET above from the CI network, then start a fresh run so it receives
the updated secret. The local file setup and its authentication probe do not
validate or replace an explicitly exported CI token.

Two checks span projects, so their inputs are declared rather than inferred
from one project:

- **`@agent-lcars/console:test-firestore`** runs the Firestore store and
  authenticated HTTP contracts. Console depends on every project those tests
  import, so its inputs are all files of Console and of its dependency
  projects, the scheduled job definitions in `.lcars/`, the shared Vitest and
  TypeScript configuration, the emulator gate and contract scripts,
  `firebase.json`, the lockfile (which fixes the emulator version), the Node
  and Java versions, and the environment variables that change what the gate
  runs. The emulator starts empty and local, so nothing else decides the
  result.
- **`@repo/source:check-contracts`** (`pnpm check:contracts`) reads workflows,
  docs, scripts and source across the repository. Its input is every tracked
  file, so any change at all runs it again. It replays only for an identical
  tree, such as `main` right after a pull request that was tested on the
  current base. Do not narrow it to a list of paths: a new contract test could
  read a file outside the list and a stale pass would hide the failure.

Nx hashes file contents only, not symlinks or executable bits. Both targets
therefore also hash what the Git index records for the ones they depend on.

A test that starts reading a file outside its target's inputs must add that
file to the inputs in the same change.

The E2E targets are explicitly `cache: false`, so a prior green test run can
never be replayed while Nx still restores cached deterministic dependency
artifacts. Its hermetic environment forwards only the complete L2
server/token pair to cache the separate console bundle that the suite builds
as a dependency. No broader CI credential crosses that boundary.
