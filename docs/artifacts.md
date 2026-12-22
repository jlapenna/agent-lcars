# Artifact pass-through interface, collaborative review, and harness hooks

LCARS routes and tracks agent outputs through the same zero-content boundary as
[event subscriptions](event-subscriptions.md): **artifact services keep all
file bytes, authentication, rendering, commenting UI, and backups on the LAN;
LCARS owns canonical pointers, provenance, Console visibility, feedback watch
routing, and default harness hooks.**

## 1. Core principle: human-agent collaboration and viewer extensibility

An artifact is not just a stored file — it is a shared workspace where Joe can
inspect what an agent produced, pin spatial or semantic feedback, edit directly,
and wake the owning session or Work item to iterate in place.

Every output an agent produces follows a four-tier routing hierarchy, resolved
dynamically by priority so **new specialized viewers can be added without
changing `agent-lcars`**:

| Priority                                                                                                                           | Surface                                                                                                                  | When to use                                                                                                                                                                                                                                                   | Human-agent feedback loop                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Specialized viewer or domain editor** (`priority >= 100`, e.g. `x1c`, `labels`, future PCB / trace / slicer / canvas viewers) | Standalone personal service (`lcars-artifact-<provider>`) **or** stateless attachment viewer over Outline storage (§4.4) | Any format or workflow claimed by an installed viewer manifest (`handles.extensions` / `mimeTypes`)                                                                                                                                                           | Domain-native annotations wake the agent via `hook:<service>` (standalone) or `outline:doc:<uuid>` (Outline-backed viewer)                   |
| **2. Native Outline document** (`priority 50`, `outline`)                                                                          | Outline (`outline.lan.jlapenna.net`, `Shares` collection)                                                                | Anything Outline renders and edits natively: Markdown reports, plans, specs, tables, and inline images/diagrams                                                                                                                                               | Collaborative prose editing (`get_document_changes`) + text-selection comments and threaded replies (`outline:doc:<uuid>` + `lcars comment`) |
| **3. Outline + generic `share-viewer`** (`priority 40`, `outline` attachment)                                                      | Outline attachment opened in `share-viewer` on Outline's origin                                                          | Rich interactive or structured formats Outline's prose editor cannot render or pin directly and no specialized viewer claims: interactive HTML / OpenDesign prototypes, PDFs, large CSV/TSV tables, JSON trees, diffs/logs, audio/video, standalone 3D meshes | Spatial/semantic pin comments stored as threaded Outline comments on the parent doc (`outline:doc:<uuid>`)                                   |
| **4. Private object storage** (`priority 10`, `garage`)                                                                            | Garage S3 (`s3.lan.jlapenna.net`, `lcars-job-artifacts` / `eval-history`)                                                | Non-interactive machine archives, raw evaluation traces, or datasets not meant for direct human annotation                                                                                                                                                    | Durable immutable storage; when a run also has human takeaways, it publishes its human summary to Outline referencing the Garage URI         |

Under this hierarchy, `share-media` / `share-viewer` is **not** a competing
destination beside Outline — it is the default fallback attachment viewer and
spatial commenting shell when neither Outline's prose editor nor a higher-priority
specialized viewer claims the format.

### Boundary and non-goals

The Console runs on Firebase App Hosting (GCP) and cannot reach LAN-only or
mesh-VPN services (`outline.lan.jlapenna.net`, `s3.lan.jlapenna.net`,
`replicator.lan.jlapenna.net`, `labels.lan.jlapenna.net`, or future viewer
origins). Consequently:

- **Pass-through execution runs in the caller's environment.** Uploads, updates,
  feedback fetches, and downloads execute inside `lcars artifact` (or an
  external `lcars-artifact-<provider>` plugin) on the workstation or
  QueueExecutor Pod using that environment's own credentials (`secrets` store on
  workstations, granted [job secrets](job-secrets.md) in Pods).
- **Zero third-party bytes, comment bodies, or provider tokens enter LCARS.**
  Work API requests, Firestore records, and hook spools carry only identifiers,
  titles, file manifests (names, byte counts, SHA-256 digests), URLs, and watch
  keys.
- **Zero-touch viewer extensibility.** Adding a new specialized viewer never
  requires editing `libs/work` enums, `lcars hook` hardcoded tool lists, or
  Console badge tables. Providers, viewers, anchor kinds, file extensions, and
  URL origins are open, manifest-driven contracts (§4.4, §5.4).
- **Job result contracts stay intact.** Firestore-staged job results
  (`report.md`, `result.json`, `findings.json`, `coverage.json` in
  [repository-jobs.md](repository-jobs.md)) continue to drive server-side
  baseline comparison and settlement; external Outline, specialized-viewer, and
  Garage artifacts attach to the same `jobOccurrence`.

## 2. Canonical addressing and record schema

Every registered artifact has a canonical URI:

```text
lcars://artifact/<provider>/<external-id>
```

- `<provider>` is an open slug matching `^[a-z][a-z0-9-]{0,31}$` (`outline`,
  `garage`, `x1c`, `labels`, `pcb-viewer`, `trace-viewer`, `external`, …).
- `<external-id>` is the provider's stable identifier path (an Outline document
  UUID, `lcars-job-artifacts/weekly-audit/2026-12-22`, an X1C Replicator project
  slug `clamp-bar`, or a URL digest for `external`).

Storage `provider` and interactive `viewer` are modeled separately so an
artifact stored in Outline (`provider: "outline"`) can open in a specialized
attachment viewer (`viewer: "pcb-viewer"`, `displayName: "PCB Viewer"`) while a
standalone service (`provider: "x1c"`, `viewer: "replicator"`) owns both.

Schema (`libs/work/src/artifacts.ts`, stored in Firestore collection
`artifacts/{id}` in the dispatch database):

| Field            | Type                                                                                         | Meaning                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `id`             | `string` (SHA-256 hex)                                                                       | Deterministic key over `(ownerKey, uri)` so in-place revisions update one record                                |
| `uri`            | `string` (`<= 512` chars)                                                                    | Canonical `lcars://artifact/<provider>/<external-id>`                                                           |
| `provider`       | `string` (`^[a-z][a-z0-9-]{0,31}$`)                                                          | Open storage/service provider slug (`outline`, `garage`, `x1c`, `labels`, `external`, …)                        |
| `viewer`         | `string` (`^[a-z][a-z0-9-]{0,31}$`, optional)                                                | Open viewer slug when distinct from `provider` (`share-viewer`, `pcb-viewer`, `trace-viewer`, …)                |
| `displayName`    | `string` (`1..64` chars, optional)                                                           | Human label rendered by Console badges (`"PCB Viewer"`, `"X1C Replicator"`); falls back to `viewer ?? provider` |
| `externalId`     | `string` (`<= 384` chars)                                                                    | Provider-scoped identifier                                                                                      |
| `title`          | `string` (`1..256` chars)                                                                    | Human-readable artifact title                                                                                   |
| `revision`       | `number` (positive int, optional)                                                            | Monotonic revision counter incremented on each in-place update                                                  |
| `summary`        | `string` (`<= 4096` chars, optional)                                                         | Short plain/Markdown summary (never full document bodies)                                                       |
| `viewerUrl`      | `https://` URL (`<= 2048` chars, optional)                                                   | Primary browser review/editor URL (omitted for raw Garage S3 prefixes)                                          |
| `watchKey`       | `string` (`<= 512` chars, optional)                                                          | Canonical `lcars://...` event subscription address for comments, edits, or annotations                          |
| `subscriptionId` | `string` (optional)                                                                          | Active LCARS event subscription ID when a watch is registered                                                   |
| `files`          | `ArtifactFileEntry[]` (`<= 64` items)                                                        | `{ name, attachmentId?, mimeType?, bytes?, sha256?, viewer?, viewerUrl?, downloadUrl? }`                        |
| `owner`          | `{ type: 'session', host, sessionId }` or `{ type: 'work', workId, runId?, jobOccurrence? }` | Authoritative session or Work/Job owner                                                                         |
| `repository`     | `owner/name` (optional)                                                                      | Associated repository when known from session telemetry or Work target                                          |
| `source`         | `'cli' \| 'hook-auto' \| 'hook-passive' \| 'register'`                                       | How the record was captured                                                                                     |
| `createdAt`      | ISO-8601 UTC                                                                                 | First registration timestamp (preserved across in-place updates)                                                |
| `updatedAt`      | ISO-8601 UTC                                                                                 | Latest upsert timestamp                                                                                         |

Composite indexes on `artifacts` cover `(owner.host, owner.sessionId, updatedAt desc)`,
`(owner.workId, updatedAt desc)`, and `(owner.jobOccurrence, updatedAt desc)`.

## 3. Transport, authentication, and Work API

`lcars artifact` reuses the dual-path authentication model of `lcars watch` and
`lcars comment`, requiring **no new host service accounts or worker keys**:

1. **Workstation sessions (`LCARS_RUN_TOKEN` unset):**
   `lcars artifact` and `lcars hook` send `{ type: 'artifact.upsert' | 'artifact.list' }`
   over the local `lcars-events-agent` Unix domain socket (`LCARS_EVENTS_SOCKET`).
   The host events agent forwards the request to
   `POST /api/work/v1/agent-events/artifacts` authenticated as
   `svc:agent-events-<host>` (`events.deliver` scope). The Console accepts a
   session-owned write only when `host` matches the caller's host grant and
   session telemetry reports `sessionId` on that host; forged host or session
   fields fail with `403`.
2. **Dispatched QueueExecutor runs (`LCARS_RUN_ID` and `LCARS_RUN_TOKEN` set):**
   `lcars artifact` calls `POST /api/work/v1/runs/{runId}/artifacts` directly
   with `Authorization: Bearer $LCARS_RUN_TOKEN`. The Console binds
   `owner: { type: 'work', workId, runId, jobOccurrence }` and `repository`
   from the authoritative Run and Task records; caller body fields cannot
   override ownership.
3. **Operators and Console UI:**
   `GET /api/work/v1/artifacts` filters by `workId`, `jobOccurrence`, or
   `host` + `sessionId` (with optional `repository`), gated by the caller's
   Auth.js session or `work.operator` repository grant (`no-store`).

## 4. CLI, feedback retrieval, and extensible viewer/provider discovery

```sh
# Pass-through upload/update + LCARS pointer upsert + automatic watch registration
# (<provider> may be `auto` to select the highest-priority registered viewer/provider)
lcars artifact publish <provider|auto> [provider-options...] [FILE...]

# Read normalized human feedback (comments, pinned anchors, doc edits, annotations)
lcars artifact feedback <id-url-or-uri> [--since <cursor>] [--json]

# Reply in thread with exact-self attribution (delegates to lcars comment / plugin)
lcars comment <watch-key-or-uri> [--parent-comment-id <id>] --body-file <path>

# Attach an existing editor/viewer URL without uploading files
lcars artifact register <url-or-uri> --title "<text>" [--provider <name>] [--viewer <name>] [--watch <key-or-uri>] [--no-watch]

# Inspect installed providers/viewers and artifacts
lcars artifact providers [--json]
lcars artifact list [--session <id> [--host <host>] | --work <id> | --job <occurrence-id>] [--json]
lcars artifact fetch <id-or-uri> --output <path>
```

Common flags on `publish` and `register`:

- `--watch <key-or-uri>` / `--no-watch`: interactive workstation sessions
  subscribe to a returned `watchKey` by default; one-shot repository job runs
  (`jobOccurrence` set) skip watch registration by default unless `--watch` is
  supplied.
- `--viewer <slug>` / `--viewer-url <template>`: override which attachment
  viewer renders uploaded files on Outline-backed artifacts.
- `--json`: emit the full `ArtifactRecord` JSON rather than the plain URL/URI.

### 4.1 Open anchor schema and unified feedback read (`lcars artifact feedback`)

When an `[lcars-event]` notice wakes an agent on an artifact watch, the agent
calls `lcars artifact feedback <id-url-or-uri>` (passing through directly to
the provider API on the LAN — LCARS never sees the text).

Anchors use an **open, schema-versioned envelope** rather than a closed enum so
specialized viewers can introduce domain-specific coordinate systems (`pcb.net`,
`trace.span`, `gcode.layer`, `schematic.pin`, `canvas.node`) with zero changes
to `agent-lcars`:

```ts
interface ArtifactFeedbackAnchor {
  version: 1;
  /** Open namespaced identifier matching `^[a-z][a-z0-9._-]{0,63}$`. */
  kind: string;
  /** Concise human-readable location summary always shown in prose & prompts. */
  label: string;
  /** Viewer-defined structured payload (<= 16 KiB JSON), passed through untouched. */
  details?: Record<string, unknown>;
}
```

Every provider returns one normalized feedback envelope:

```json
{
  "uri": "lcars://artifact/outline/11111111-2222-3333-4444-555555555555",
  "provider": "outline",
  "viewer": "share-viewer",
  "revision": 2,
  "cursor": "2026-12-22T21:55:00.000Z",
  "documentChangedSinceAgentEdit": false,
  "diff": null,
  "threads": [
    {
      "id": "root-comment-uuid",
      "resolved": false,
      "file": "dashboard.html",
      "attachmentId": "att-uuid",
      "anchor": {
        "version": 1,
        "kind": "dom",
        "label": "slide 2 · #latency-card button.retry",
        "details": {
          "selector": "#latency-card button.retry",
          "slide": 2,
          "rect": { "xPct": 64.2, "yPct": 31.0, "wPct": 12.5, "hPct": 6.0 }
        }
      },
      "messages": [
        {
          "id": "root-comment-uuid",
          "author": "Joe LaPenna",
          "createdAt": "...",
          "body": "Make this secondary, not primary."
        }
      ]
    }
  ]
}
```

### 4.2 Built-in core adapters (`outline` and `garage`)

Built into `apps/telemetry-watcher` so `workstation-cli` and `runner-image`
share one implementation:

- **`outline`:**
  - Flags: `--title "<text>"` (create) or `--doc <uuid-slug-or-url>` (update in
    place; replaces prose by default, `--append` appends), `--summary "<text>"`
    or `--summary-file <path>`, `--collection <name>` (default `Shares`),
    `--viewer <slug>`, `[FILE...]`.
  - Per-file viewer routing:
    - Pure Markdown (`--summary-file report.md` with no extra binary files)
      becomes the Outline document body itself so Joe can edit and comment on
      prose natively.
    - For each attached file, `lcars` consults registered attachment-viewer
      manifests (§4.4) by `priority`: if a specialized attachment viewer claims
      the extension/MIME type (for example `.kicad_pcb` → `pcb-viewer`,
      `.pftrace` → `trace-viewer`), the document links that file to that
      specialized viewer's URL template; inline web images embed inline plus a
      `pin in viewer` link; other rich files link to `share-viewer`; unrecognized
      binaries render a direct download link.
    - Re-publishing a file with the same `name` onto `--doc <id>` updates the
      document's attachment link to the new attachment UUID while preserving
      prior attachment IDs in the viewer's revision selector (§5.3).
  - Credential: `OUTLINE_AGENT_API_KEY` from the environment, falling back on
    workstations only to `secrets get OUTLINE_AGENT_API_KEY`; never accepted on
    argv and never printed.
  - Watch key: `lcars://outline/doc/<doc-uuid>?kinds=all&exclude-self=true`.
- **`garage`:**
  - Flags: `--bucket <name>` (default `lcars-job-artifacts`),
    `--prefix <key-prefix>` (required; no `..` or leading `/`),
    `--title "<text>"`, `--rclone-config <path>` (defaults to
    `$LCARS_JOB_SECRET_FILES_DIR/garage-rclone` when set), `[FILE_OR_DIR...]`.
  - Hashes staged files (SHA-256 + byte size), runs
    `rclone copy --immutable --checksum` to `garage:<bucket>/<prefix>/` (never
    `sync` or `purge`), and registers `uri: lcars://artifact/garage/<bucket>/<prefix>`.

### 4.3 Two extension modes for new specialized viewers

A future specialized viewer can integrate with LCARS in either of two ways,
choosing how much infrastructure it wants to own:

1. **Mode A — Standalone domain service (`mode: "plugin"`):**
   For services with their own backend state, domain API, or physical hardware
   (such as `jlapenna/x1c` Replicator or `jlapenna/labels`). The owning repo
   ships `lcars-artifact-<provider>` on `PATH` implementing:
   - `publish <args...>` → `stdout` JSON receipt (`<= 64 KiB`):
     `{ uri, externalId, title, viewer?, displayName?, revision?, summary?, viewerUrl?, watchKey?, files? }`.
   - `feedback <uri> [--since <cursor>]` → §4.1 feedback JSON envelope.
   - `fetch <uri> --output <path>` → local download.
   - `describe` (optional) → prints its declarative manifest (§4.4) if no static
     manifest file is installed.
2. **Mode B — Stateless attachment viewer over Outline (`mode: "outline-attachment-viewer"`):**
   For specialized visual/interactive viewers (for example a future PCB viewer,
   flamegraph/trace viewer, G-code layer viewer, or notebook viewer) that want
   custom rendering and domain-specific pinning **without** running their own
   database, auth, Restic backup, or webhook service:
   - Uploads go through the built-in `outline` adapter into Garage-backed
     `outline-attachments` on a normal Outline `Shares` document.
   - The viewer is a static/web route (hosted on Outline's origin via Homelab
     Caddy, or embedding inside `share-viewer` via the §5.4 `postMessage`
     bridge) opened with `?doc=<docId>&att=<attId>&name=<name>`.
   - It reads the attachment via `/api/attachments.redirect?id=<attId>` using
     the signed-in reader's Outline session and writes pinned comments with its
     custom `<!-- lcars-anchor:{"version":1,"kind":"<viewer>.<anchor>",...} -->`
     straight to Outline's `comments.create` API — immediately inheriting
     Restic backups, `outline:doc:<uuid>` agent wakeups, `lcars comment`
     threaded replies, and `lcars artifact feedback` parsing with zero backend
     code!

### 4.4 Declarative viewer/provider manifest discovery

Skills, Homelab roles, and runner images register specialized viewers by
dropping a JSON manifest into `~/.config/agent-lcars/artifact-providers.d/<slug>.json`
(and/or `/etc/agent-lcars/artifact-providers.d/<slug>.json` in runner images):

```json
{
  "version": 1,
  "name": "pcb-viewer",
  "displayName": "PCB Viewer",
  "mode": "outline-attachment-viewer",
  "priority": 110,
  "handles": {
    "extensions": [".kicad_pcb", ".kicad_sch", ".gbr"],
    "mimeTypes": ["application/x-kicad-pcb", "application/x-gerber"],
    "urlOrigins": ["https://pcb.lan.jlapenna.net"]
  },
  "attachmentViewerUrlTemplate": "https://share.lan.jlapenna.net/pcb-viewer/?doc={doc}&att={att}&name={name}",
  "hookCapture": {
    "toolPatterns": ["mcp__pcb_workshop__*"],
    "urlFields": ["viewer.url", "viewerUrl"]
  },
  "watchSource": "outline:doc"
}
```

`lcars` and `lcars hook` cache the merged directory table keyed by directory
`mtime` (`< 1 ms` steady-state read). Installing one manifest file automatically
wires five places with **zero edits to `agent-lcars`**:

1. **`lcars artifact publish auto FILE...`:** routes matching files to the
   highest-`priority` manifest (`plugin` → invokes `lcars-artifact-<name>`;
   `outline-attachment-viewer` → publishes via `outline` using that viewer's
   `attachmentViewerUrlTemplate`, `viewer`, and `displayName`).
2. **`lcars artifact publish outline FILE...`:** links matching attachments to
   that specialized viewer instead of generic `share-viewer`.
3. **`SessionStart` hook guidance (§6.2):** dynamically lists currently
   installed specialized viewers and their claimed formats.
4. **`PostToolUse` Tier B passive capture (§6.3):** matches `handles.urlOrigins`
   and `hookCapture` against MCP/CLI tool outputs to auto-register pointers.
5. **`PostToolUse` Tier C smart share nudges (§6.3):** recognizes
   `handles.extensions` on standalone files and suggests the exact
   `lcars artifact publish <name>` command.

## 5. Generic viewing, commenting, and embedded-viewer bridge (`share-viewer` v2)

Homelab's `share-viewer` (`caddy/www/share-viewer/`, served same-origin on
`outline.lan.jlapenna.net/share-viewer/` via the `share.lan` redirect) provides
both:

1. Built-in renderers for common formats Outline's prose editor cannot render or
   pin directly.
2. A reusable **host shell** (Outline session auth, attachment revision
   switcher, pin overlay/recall, threaded comment sidebar, comment resolution)
   that any future embedded viewer or interactive HTML artifact can drive via a
   standard `postMessage` bridge (§5.4).

### 5.1 Built-in format renderers and spatial/semantic anchors

`share-viewer` organizes built-in renderers through a modular ES-module registry
(`registerRenderer({ id, extensions, mimeTypes, mount, renderPins, focusAnchor })`)
so adding a new built-in renderer requires no edits to auth or comment-thread
code:

| Renderer ID | Formats                                                                                  | Pinning & structured `anchor` (`version: 1`)                                                                                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `html`      | `.html`, `.htm` (OpenDesign prototypes, decks, interactive dashboards, embedded viewers) | **Interact vs. Pin/Draw toggle** so normal clicks/scrolling work until pinning is active; bounding-box / freehand callout (`kind: "dom"`) **plus** automatic `lcars-viewer-bridge:v1` custom anchors (§5.4) when the iframe speaks the bridge. |
| `pdf`       | `.pdf`                                                                                   | Hash-pinned `pdf.js` canvas + text layer; pins `(page, rectPct, quote)` (`kind: "pdf"`).                                                                                                                                                       |
| `lines`     | `.diff`, `.patch`, `.log`, `.txt`, source files                                          | Line-numbered monospace/diff view; click or drag `lineStart..lineEnd` (`kind: "lines"`).                                                                                                                                                       |
| `table`     | `.csv`, `.tsv`                                                                           | Sortable/filterable grid; `(row, column, primaryKey)` bound to source row identity (`kind: "table"`).                                                                                                                                          |
| `json`      | `.json`                                                                                  | Searchable collapsible tree; exact `JSONPath` (`$.metrics.p99`, `kind: "json"`).                                                                                                                                                               |
| `image`     | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`                                         | Zoom/pan stage; natural-pixel point `(x, y)` or dragged region `(x, y, w, h)` (`kind: "image"`).                                                                                                                                               |
| `model3d`   | `.stl`, `.3mf`, `.step`, `.stp`                                                          | Hash-pinned `three.js` + `occt-import-js`; raycast 3D surface point `(x, y, z)`, normal, and camera pose (`kind: "3d"`).                                                                                                                       |
| `media`     | `.mp4`, `.webm`, `.mp3`, `.wav`                                                          | Native player; paused timestamp `tSeconds` + optional video frame rect (`kind: "media"`).                                                                                                                                                      |

### 5.2 Dual human-readable + machine-parseable comment encoding

Comments created by `share-viewer` (or any Mode B Outline-attachment viewer)
write clean Outline Markdown with a trailing HTML-comment JSON payload on line 1:

```markdown
📎 board.kicad_pcb (attachment <att-uuid>) · layer F.Cu · net +3V3 at (14.2mm, 8.5mm) <!-- lcars-anchor:{"version":1,"kind":"pcb.net","label":"layer F.Cu · net +3V3 at (14.2mm, 8.5mm)","details":{"layer":"F.Cu","net":"+3V3","xMm":14.2,"yMm":8.5}} -->

Add a 100nF decoupling cap closer to U3 pin 2.
```

Outline web readers see readable prose; `lcars artifact feedback` and the
creating viewer parse the exact `ArtifactFeedbackAnchor` JSON. Legacy v1
comments without `<!-- lcars-anchor:... -->` parse as
`{ version: 1, kind: "legacy", label: "..." }`.

### 5.3 Interactive pin recall, threaded replies, and revision history

1. **Saved pins on stage:** `share-viewer` passes all unresolved anchors for the
   current attachment to the active renderer (`renderPins`), displaying numbered
   markers. Clicking a comment in the sidebar (or a marker on stage) invokes
   `focusAnchor(anchor)` to jump directly to that page, line, cell, JSON node,
   timestamp, DOM slide/selector, 3D camera, or custom viewer coordinate.
2. **Threaded human-agent conversation:** comments group by `parentCommentId`,
   show the agent's `lcars comment` replies inline, support in-thread replies
   and Outline comment resolution (`comments.resolve` / `comments.unresolve`),
   and filter resolved pins.
3. **Attachment revision switcher:** sibling attachments on the same Outline
   document sharing a filename expose a `v1 / v2 (latest)` header switcher so
   Joe can compare updates against earlier comments.

### 5.4 Embedded specialized-viewer `postMessage` bridge (`lcars-viewer-bridge:v1`)

Any sandboxed iframe rendered inside `share-viewer` — whether an agent-generated
interactive HTML prototype, an OpenDesign deck, or a dedicated specialized
viewer bundle — can opt into rich semantic pinning and pin recall without
needing parent-origin cookies or Outline API access by speaking a small
structured `postMessage` protocol (`sandbox="allow-scripts allow-forms"`, opaque
origin preserved):

- **Iframe → `share-viewer` host:**
  - `{ protocol: "lcars-viewer-bridge:v1", type: "ready", capabilities: ["pick", "focus", "pins"] }`
  - `{ protocol: "lcars-viewer-bridge:v1", type: "pick", anchor: { version: 1, kind: "<custom>", label: "...", details: { ... } } }`
- **`share-viewer` host → Iframe:**
  - `{ protocol: "lcars-viewer-bridge:v1", type: "set-mode", mode: "interact" | "pin" }`
  - `{ protocol: "lcars-viewer-bridge:v1", type: "render-pins", pins: [{ commentId, number, resolved, anchor }] }`
  - `{ protocol: "lcars-viewer-bridge:v1", type: "focus-anchor", commentId, anchor }`

Host validation: `share-viewer` verifies `event.source === iframe.contentWindow`,
validates `anchor` against the bounded §4.1 schema (`<= 16 KiB`, plain data
only, never HTML), and renders `label` via `textContent`. This lets a future
specialized viewer ship as a single self-contained HTML/JS bundle (or static
route) while `share-viewer` owns authentication, comment storage, threading, and
LCARS event wakeups.

## 6. Default harness integration (`lcars hook`)

`lcars integration install <claude|codex|opencode|agy>` wires LCARS as the
default artifact system across every supported coding harness on workstations
and QueueExecutor runners (`hook-telemetry-bootstrap.sh`).

### 6.1 Hot-path latency invariant

Non-artifact tool calls classify and skip in **under 1 ms** using the in-memory
manifest table (`tool_name` and path) with zero disk, socket, or network I/O,
preserving the `< 300 ms` `lcars hook` budget in
[hooks-telemetry-design.md](hooks-telemetry-design.md#41-client-lcars-hook).

### 6.2 Dynamic `SessionStart` / initial `PreInvocation` standing rule

On `SessionStart` (Claude Code, Codex) and the first `PreInvocation` of an
Antigravity conversation, `lcars hook` builds a compact 3-line
`additionalContext` rule from the currently installed §4.4 provider manifests:

> Collaborative user-facing outputs go through `lcars artifact`: use an
> installed specialized viewer when its domain/format matches (`<dynamically
listed from manifests>`), native Outline (`lcars artifact publish outline`)
> for prose reports/plans, Outline + `share-viewer` attachments for rich
> interactive/structured files (`lcars artifact publish auto ...` selects
> automatically), and Garage only for non-interactive machine archives. Share
> the returned review URL and read `[lcars-event]` feedback with
> `lcars artifact feedback`.

### 6.3 Manifest-driven `PostToolUse` three-tier handling

| Tier                                        | Trigger                                                                                                                                                                                                                                                                                 | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A — Auto-publish harness artifact sinks** | 1. Antigravity `write_file` / `edit_file` targeting `<appDataDir>/brain/<conversationId>/*.md` with `ArtifactMetadata.UserFacing === true` (excluding `scratch/` and `.system_generated/`).<br>2. Claude Code `Write` / `Edit` targeting `~/.claude/plans/*.md`.                        | Maps `(sessionId, canonicalPath)` in `~/.local/state/agent-lcars/harness-artifacts/<sessionId>.json` (`atomic-file.ts`). First write creates a native Outline `Shares` doc; subsequent edits update that exact `outlineDocId` in place (full body replacement), incrementing `revision`. Upserts the LCARS artifact (`source: 'hook-auto'`), registers `lcars watch` once, and returns `hookSpecificOutput.additionalContext` with the live `https://outline.lan.jlapenna.net/doc/...` URL. |
| **B — Passive MCP / editor capture**        | Any tool response matching `outline` MCP, built-in URL origins, **or any installed §4.4 manifest's `handles.urlOrigins` / `hookCapture` rules**.                                                                                                                                        | Passively upserts the LCARS artifact pointer (`source: 'hook-passive'`, preserving the manifest's `provider`, `viewer`, and `displayName`) and emits a one-line `additionalContext` watch hint if `watchSource` is not yet watched.                                                                                                                                                                                                                                                         |
| **C — Smart standalone-file share nudge**   | `Write` / `Edit` / `write_file` writing a file whose extension is in `share-viewer`'s built-in set **or any installed §4.4 manifest's `handles.extensions`**, located under `/tmp/`, `$TMPDIR`, `*/scratch/*`, or outside any Git worktree (never tracked repo files or harness state). | Emits a one-line `additionalContext` nudge naming the highest-priority matching command (`lcars artifact publish <matched-provider> ...`) at most once per `(sessionId, canonicalPath)`. Replaces homegit's Claude-only `.md` `jq` hook.                                                                                                                                                                                                                                                    |

Failure isolation: Tier A/B/C never exit non-zero and never block tool calls.
If Outline or the local events socket is unreachable during Tier A auto-publish,
the hook logs locally and returns an `additionalContext` warning so the agent
never reports a broken link.

**OpenCode plugin (`agents/opencode/lcars-telemetry/`):** evaluates the same
manifest-driven Tier A/B predicates asynchronously on completed tool parts.

## 7. Console UI and legacy retirement

### 7.1 Unified, viewer-agnostic Console `ArtifactList`

Session detail (`/sessions/...`, Bridge CLI session preview), Work item detail
(`/work/[id]`), and Job detail (`/work/jobs` occurrence view) render registered
`ArtifactRecord` items from `/api/work/v1/artifacts` without hardcoding viewer
types:

- Badge label renders `record.displayName ?? record.viewer ?? record.provider`
  so newly introduced specialized viewers display cleanly with zero Console code
  changes.
- Shows `title`, `v<revision>` badge when `revision > 1`, per-file chips (each
  linking its own `file.viewerUrl` when routed to a specialized viewer or
  `share-viewer`), relative `updatedAt`, active watch indicator
  (`subscriptionId` present), and primary `viewerUrl` link.
- Storage-only records without `viewerUrl` (such as `garage`) render copyable
  `lcars artifact fetch <uri>` and storage path references alongside their
  SHA-256 `files[]` manifest.

### 7.2 Retired and narrowed surfaces

- `share.lan.jlapenna.net/<session>/<file>` URL synthesis in
  `apps/console/src/app/artifact-viewer.tsx` and `SessionSummary.artifacts`
  host-directory discovery (kept only as a read fallback for historical session
  docs).
- `/usr/local/bin/outline-share` in `apps/runner-autoscaler/runner-image/`
  (replaced by `lcars artifact publish outline`; `renderJobArtifactInstructions`
  switches to `lcars artifact publish outline` and `lcars artifact publish garage`).
- `share-media` skill in `jlapenna/homegit`: drops `outline_share.py` upload and
  watch-retry plumbing and narrows to a concise decision skill teaching the §1
  routing hierarchy (`lcars artifact publish auto|outline` and
  `lcars artifact feedback`).
- `~/.claude/settings.json` `.md` `jq` `PostToolUse` hook in `jlapenna/homegit`
  (replaced across all four harnesses by manifest-driven `lcars hook`).

## 8. Phased delivery and acceptance

| Phase                                                                  | Repository                                  | Scope                                                                                                                                                                                                                                                                | Acceptance proof                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 — Open contract, store, API & viewer-agnostic Console UI**         | `jlapenna/agent-lcars`                      | `libs/work/src/artifacts.ts` (open `provider`/`viewer`/`displayName` + open `ArtifactFeedbackAnchor` v1), regenerated OpenAPI, Firestore `artifacts` store + indexes, local-socket + run-token + operator routes, Console `ArtifactList`.                            | Contract + router unit tests (unknown future `provider`/`viewer`/`anchor.kind` round-trip without schema edits; forged session/host `403`; idempotent revision upsert), Console rendering tests with synthetic future viewer records. |
| **2 — `lcars artifact` CLI, manifest discovery & `outline`/`garage`**  | `jlapenna/agent-lcars`                      | `lcars artifact publish\|feedback\|register\|providers\|list\|fetch`, `artifact-providers.d/*.json` loader (`auto` routing + Mode A plugin runner + Mode B `attachmentViewerUrlTemplate`), built-in `outline` & `garage`, `/usr/local/bin/outline-share` retirement. | Unit tests proving a dropped-in fixture manifest (`pcb-viewer`) routes `publish auto`, overrides Outline attachment viewer links, and round-trips custom `pcb.net` feedback anchors with zero code edits.                             |
| **3 — `share-viewer` v2 modular renderers & `lcars-viewer-bridge:v1`** | `jlapenna/homelab`                          | `caddy/www/share-viewer/`: ES-module renderer registry, saved-pin recall, threaded replies & resolution, revision switcher, `lcars-anchor` JSON, `lcars-viewer-bridge:v1` `postMessage` host, plus built-in `pdf`, `lines`, `html`, `media` renderers.               | Playwright tests (`tests/test_share_viewer.py`) including a custom iframe speaking `lcars-viewer-bridge:v1` that emits a custom anchor, reloads saved pins, and receives `focus-anchor`.                                              |
| **4 — Manifest-driven 4-harness `lcars hook` & skill cleanup**         | `jlapenna/agent-lcars` + `jlapenna/homegit` | Dynamic `SessionStart`/`PreInvocation` rule, manifest-driven `PostToolUse` Tiers A/B/C across `claude`, `codex`, `agy`, `opencode`, `< 1 ms` cached fast-path benchmark; simplify `share-media` and remove Claude `.md` `jq` hook.                                   | Unit tests proving a newly added provider manifest automatically activates Tier B passive capture and Tier C extension nudges across all 4 harnesses; live multi-edit Outline sync proof.                                             |
| **5 — Initial domain editor plugins & manifests**                      | `jlapenna/x1c`, `jlapenna/labels`           | `x1c.json` + `lcars-artifact-x1c` and `labels.json` + `lcars-artifact-labels` manifests/plugins installed via their owning skills.                                                                                                                                   | Publishing an X1C revision or label template registers via manifest discovery, displays its `displayName` badge in Console, and round-trips feedback through `lcars artifact feedback`.                                               |
