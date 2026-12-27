# Artifact viewer

Shows the files agents publish to Outline and pins comments to places in them.
Served at `/share-viewer/` on Outline's origin. The contract (addresses, which
files take comments here, the comment format, layout and isolation) is
[`docs/artifacts.md` §6](../../docs/artifacts.md#6-share-viewer-the-lcars-artifact-viewer).

Vite, React 19 and Tailwind 4. Each renderer is its own chunk, so opening a
picture does not download the 3D, PDF or table libraries.

| Path                      | What it owns                                                               |
| ------------------------- | -------------------------------------------------------------------------- |
| `src/surfaces.ts`         | The registry: which renderer shows a file, and who takes comments on it    |
| `src/renderers/`          | One module per kind of file                                                |
| `src/anchors.ts`          | The pinned-comment wire format                                             |
| `src/outline-api.ts`      | Outline calls, as the signed-in reader                                     |
| `src/deployment.ts`       | The sandbox's address                                                      |
| `sandbox/`                | The page that holds untrusted HTML, served from a host without cookies     |
| `Caddyfile`, `Dockerfile` | The image: static files, their policies, `/healthz` and `/metrics` on 8080 |

## Work on it

```bash
./tools/nx run @agent-lcars/artifact-viewer:test      # wire format, table and JSON reading
./tools/nx run @agent-lcars/artifact-viewer:e2e-run   # every renderer in a browser
./tools/nx run @agent-lcars/artifact-viewer:docker-build
```

The browser suite answers every request from the build and
`e2e/outline-stub.ts`, under the policies in `Caddyfile`. It never contacts
Outline, and it fails on any policy violation or request to another host.

## Add a file type or an embedded page

Add an entry to `src/surfaces.ts`. Its `comments` value decides whether the
viewer offers comments: use `own` for anything that has its own, so LCARS never
puts a second comment interface on top. Then add the file to `e2e/fixtures.ts`.

## Ship it

Homelab builds and publishes this image after a merge to `main`, then runs it
behind its Caddy. See the
[deployment boundary](../../docs/deployment-boundary.md).
