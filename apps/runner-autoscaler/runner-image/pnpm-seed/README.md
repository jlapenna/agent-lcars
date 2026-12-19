# Runner pnpm-store seed

The generic ephemeral runner image carries a pnpm content store seeded with
the anonymously fetchable packages in the fleet JavaScript repositories' lockfiles, so a job's
`pnpm install --frozen-lockfile` reuses image content instead of downloading
it (agent-lcars#2076). Jobs keep their own writable container layer: matching
packages are read from the immutable seed layer, and misses are fetched into
that private layer in the normal way. On runner hosts with overlayfs
`metacopy` (homelab's docker role), a seeded hard link also costs only
metadata rather than a full copy of the file.

`fleet.json` lists the repositories. `fleet/<owner>__<repo>/` holds, as data,
exactly what `pnpm fetch` needs from each at its default-branch head: its
`pnpm-lock.yaml` without the `patchedDependencies` map or its patch-hash
qualifiers (including dependency references and snapshot identities), a `package.json`
carrying only `packageManager`, and its `supportedArchitectures`. No source,
script, patch, or build context is copied (the store holds unpatched package
content either way; pnpm applies patches when it links); the
Dockerfile's `pnpm-store-seed` stage fetches with `--ignore-scripts`, and the
final image copies only the resulting store.

GitHub Packages requires authentication and may contain private packages, and a
git or codeload source can name a private repository. The sync omits GitHub
Packages records, and git or codeload records unless they are https GitHub
sources whose repository GitHub reports as public (ssh, `git://` and other hosts
count as unreadable; other API failures stop the sync), with their
dependency edges from this shared cache, retaining all other package content,
including public dependencies of omitted packages. A consuming job keeps its original lockfile and fetches these cache
misses with its own registry credentials. No consumer credentials or private
GitHub Packages content are baked into the generic runner. The fetch command
and pnpm supply-chain validation are unchanged; failures still fail the build.

The image also carries pnpm's registry-metadata mirror from the same fetch.
pnpm verifies every locked package against its supply-chain policies on
each install and caches the metadata it reads; without the baked cache each
job re-downloaded and re-wrote about 590 MiB of it (#2082). pnpm >= 11.28.5
reads that mirror from `~/.cache/pnpm/v12/metadata` (pnpm/pnpm#13512 moved it
there from `v11/metadata`, which newer pnpm never reads again); earlier pnpm 11
reads `~/.cache/pnpm/v11/metadata`. Each fleet fetch writes the mirror its own
pin reads, the seed stage requires the mirror of every fleet pin to exist, and
the final image copies the whole cache, so `v11/metadata` ships only while a
fleet pin below 11.28.5 still writes it (#2902). Consumers that copy one
mirror directory out of this seed (supersprinklesracing/sprinkles'
`tools/e2e-runner`) must copy the one their pinned pnpm reads.

Each `fleet/*/package.json` `packageManager` pin is also the image's list of
pnpm releases to serve offline. The image warms each pin as the runner
user on the target platform so pnpm 12 downloads its native executable for
the job CPU. It records the pins in
`/usr/local/share/agent-lcars-corepack/fleet-pnpm-pins`, and makes this
repository's own pin the default outside any project
(`COREPACK_DEFAULT_TO_LATEST=0`). `verify-image-invariants.sh` refuses an image
in which any of them needs the registry, so a job whose repository pin matches
the seed starts pnpm without a download.

`tools/sync-runner-pnpm-seed.py` writes `fleet/`, and
`.github/workflows/refresh-runner-pnpm-seed.yml` runs it weekly and opens an
auto-merged bot PR when anything changed. Do not edit `fleet/` by hand.
The sync refuses an empty, non-9.x, or still-patched lockfile before
writing anything. The required `Verify` CI check runs
`pnpm-store-seed-inputs.test.sh` on every revision. The full real-fetch,
CPU-selection, lower-layer hit/miss and separate-work-filesystem proof is a
mandatory dependency of the production Dockerfile: a rejected seed or failed
proof blocks the image build and publication. To run that complete target
alone on an admitted Docker/BuildKit worker, build it with
`docker buildx build --target pnpm-store-proof --output type=cacheonly .`
from the runner-image directory; the native input check alone is not
full-proof evidence. The production fetch
stage carries git because a consumer may lock a public git-hosted package
(`type: git`), which pnpm clones anonymously.
Every listed repository must use pnpm 11 or 12 (both use the `v11` content store);
the seed test fails otherwise.

Homelab's canonical publisher does not gate any publication on seed size
([homelab#3518](https://github.com/jlapenna/homelab/issues/3518)). Its public
pnpm seed is derived from the promoted runner's content-store and
registry-metadata layers. Seed fetching runs on the builder platform without lifecycle
scripts or target binaries. `fetch-pnpm-seed.mjs` reads each repository's pinned
pnpm CPU settings and projects only `current` onto `TARGETARCH` (`amd64` to
`x64`, or `arm64`); missing CPU settings use that target default. Explicit CPU
values, including an empty list, and OS/libc settings stay unchanged. The final
image and its offline invariants still execute for the requested architecture.

## Why the store and cache paths are pinned

Copying the seed into `~/.local/share/pnpm/store` and `~/.cache/pnpm` is not
enough on its own: pnpm's _default_ store-dir is chosen on the same
filesystem as the project being installed, so it can hardlink package
content into the project's virtual store. That default broke once a job's
project directory stopped being on the image's own filesystem -- the k3s
runner pods (homelab#1623) mount `/home/runner/_work` as its own volume
(hostPath before, emptyDir now), so a job there silently got a brand-new,
empty store under `_work` and re-downloaded every locked package on every
run, discarding this seed entirely. The retired Docker runners never hit
this: their `_work` lived on the container's own overlay filesystem, same
as the seed.

The Dockerfile fixes this by writing pnpm's own global config file
(`~/.config/pnpm/config.yaml`, not `.npmrc`) with explicit `storeDir`/
`cacheDir` entries, so the paths above are used regardless of which
filesystem a job's project lives on. Neither the `PNPM_STORE_DIR` nor the
`npm_config_store_dir` environment variable changes pnpm 11's resolved
store-dir; this global config file is the mechanism pnpm 11 actually
honors, and it takes precedence over a project's own `.npmrc` `store-dir`,
so no consuming repository's checkout can accidentally un-pin it. When the
store ends up on a different filesystem than the project (as on the k3s
pods), pnpm falls back from hardlinking to copying package content
(`package-import-method=copy`); that is slower per file than a hardlink,
but the content is still `reused`, never re-downloaded, which is the
property that matters. The mandatory image-build work-mount case proves this
against a bounded tmpfs standing in for `_work`, using the runner UID. It starts
from the same pristine base as the independent hit/miss case. The final image
copies the exact pnpm configuration exercised by those cases.

The pin is config baked into the image at `~/.config/pnpm/config.yaml`, keyed
off the runner user's `$HOME`, not an environment variable threaded through a
specific launch path -- so it applies equally to a QueueExecutor direct-runner
session (`direct-runner.sh`, which runs this same image as a Kubernetes Job and
never reassigns `$HOME`) and to a k3s ARC pod, with no launcher-specific
handling needed in either.
