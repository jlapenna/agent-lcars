# Artifact pass-through interface, collaborative review, and harness hooks

LCARS routes and tracks agent outputs through the same zero-content boundary as
[event subscriptions](event-subscriptions.md): **artifact services keep all
file bytes, authentication, rendering, commenting UI, and backups on the LAN;
LCARS owns canonical pointers, provenance, Console visibility, feedback watch
routing, and default harness hooks.**

## 1. Core principle: human-agent collaboration first

An artifact is not just a stored file — it is a shared workspace where Joe can
inspect what an agent produced, pin spatial or semantic feedback, edit directly,
and wake the owning session or Work item to iterate in place.

Every output an agent produces therefore follows one four-tier routing
hierarchy, preferring the highest-integration human surface that fits the
format:

| Priority                                                           | Surface                                                                                  | When to use                                                                                                                                                                                                                  | Human-agent feedback loop                                                                                                                                                                          |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Specialized domain editor** (`x1c`, `labels`, future editors) | Owning personal service (`replicator.lan`, `labels.lan`) via `lcars-artifact-<provider>` | Iterative CAD/slicing projects (`jlapenna/x1c`), physical label templates (`jlapenna/labels`), or any domain with native state, tooling, or hardware                                                                         | Domain-native annotations (3D freehand drawings + camera snapshots, template edits) wake the agent via `hook:<service>`                                                                            |
| **2. Native Outline document** (`outline`)                         | Outline (`outline.lan.jlapenna.net`, `Shares` collection)                                | Anything Outline renders and edits natively: Markdown reports, plans, specs, tables, and inline images/diagrams                                                                                                              | Collaborative prose editing (`get_document_changes`) + text-selection comments and threaded replies (`outline:doc:<uuid>` + `lcars comment`)                                                       |
| **3. Outline + generic `share-viewer`** (`outline` attachment)     | Outline attachment opened in `share-viewer` on Outline's origin                          | Rich interactive or structured formats Outline's prose editor cannot render or pin directly: interactive HTML / OpenDesign prototypes, PDFs, large CSV/TSV tables, JSON trees, diffs/logs, audio/video, standalone 3D meshes | Spatial/semantic pin comments (element/slide, PDF page+rect, cell, JSONPath, line range, timestamp, 3D surface point) stored as threaded Outline comments on the parent doc (`outline:doc:<uuid>`) |
| **4. Private object storage** (`garage`)                           | Garage S3 (`s3.lan.jlapenna.net`, `lcars-job-artifacts` / `eval-history`)                | Non-interactive machine archives, raw evaluation traces, or datasets not meant for direct human annotation                                                                                                                   | Durable immutable storage; when a run also has human takeaways, it publishes its human summary to Outline referencing the Garage URI                                                               |

Under this hierarchy, `share-media` / `share-viewer` is **not** a competing
destination beside Outline — it is Outline's rich-attachment renderer and
spatial commenting layer for formats Outline's prose editor cannot handle on
its own.

### Boundary and non-goals

The Console runs on Firebase App Hosting (GCP) and cannot reach LAN-only or
mesh-VPN services (`outline.lan.jlapenna.net`, `s3.lan.jlapenna.net`,
`replicator.lan.jlapenna.net`, `labels.lan.jlapenna.net`). Consequently:

- **Pass-through execution runs in the caller's environment.** Uploads, updates,
  feedback fetches, and downloads execute inside `lcars artifact` (or an
  external `lcars-artifact-<provider>` plugin) on the workstation or
  QueueExecutor Pod using that environment's own credentials (`secrets` store on
  workstations, granted [job secrets](job-secrets.md) in Pods).
- **Zero third-party bytes, comment bodies, or provider tokens enter LCARS.**
  Work API requests, Firestore records, and hook spools carry only identifiers,
  titles, file manifests (names, byte counts, SHA-256 digests), URLs, and watch
  keys.
- **Domain editors stay decoupled from `agent-lcars`.** Only fleet-wide
  infrastructure used by headless runner Pods (`outline` and `garage`) is built
  into `lcars`. Domain editors (`x1c`, `labels`, and future services) live in
  their owning repositories and plug in via `lcars-artifact-<provider>` or
  generic URL registration.
- **Job result contracts stay intact.** Firestore-staged job results
  (`report.md`, `result.json`, `findings.json`, `coverage.json` in
  [repository-jobs.md](repository-jobs.md)) continue to drive server-side
  baseline comparison and settlement; external Outline and Garage artifacts
  attach to the same `jobOccurrence`.

## 2. Canonical addressing and record schema

Every registered artifact has a canonical URI:

```text
lcars://artifact/<provider>/<external-id>
```

- `<provider>` matches `^[a-z][a-z0-9-]{0,31}$` (`outline`, `garage`, `x1c`,
  `labels`, `external`, …).
- `<external-id>` is the provider's stable identifier path (an Outline document
  UUID, `lcars-job-artifacts/weekly-audit/2026-12-22`, an X1C Replicator project
  slug `clamp-bar`, or a URL digest for `external`).

Schema (`libs/work/src/artifacts.ts`, stored in Firestore collection
`artifacts/{id}` in the dispatch database):

| Field            | Type                                                                                         | Meaning                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`             | `string` (SHA-256 hex)                                                                       | Deterministic key over `(ownerKey, uri)` so in-place revisions update one record                 |
| `uri`            | `string` (`<= 512` chars)                                                                    | Canonical `lcars://artifact/<provider>/<external-id>`                                            |
| `provider`       | `string` (`^[a-z][a-z0-9-]{0,31}$`)                                                          | Built-in (`outline`, `garage`, `external`) or plugin provider (`x1c`, `labels`, …)               |
| `externalId`     | `string` (`<= 384` chars)                                                                    | Provider-scoped identifier                                                                       |
| `title`          | `string` (`1..256` chars)                                                                    | Human-readable artifact title                                                                    |
| `revision`       | `number` (positive int, optional)                                                            | Monotonic revision counter incremented on each in-place update                                   |
| `summary`        | `string` (`<= 4096` chars, optional)                                                         | Short plain/Markdown summary (never full document bodies)                                        |
| `viewerUrl`      | `https://` URL (`<= 2048` chars, optional)                                                   | Browser review/editor URL (present for Outline, X1C, Labels; omitted for raw Garage S3 prefixes) |
| `watchKey`       | `string` (`<= 512` chars, optional)                                                          | Canonical `lcars://...` event subscription address for comments, edits, or annotations           |
| `subscriptionId` | `string` (optional)                                                                          | Active LCARS event subscription ID when a watch is registered                                    |
| `files`          | `ArtifactFileEntry[]` (`<= 64` items)                                                        | `{ name, attachmentId?, mimeType?, bytes?, sha256?, viewerUrl?, downloadUrl? }`                  |
| `owner`          | `{ type: 'session', host, sessionId }` or `{ type: 'work', workId, runId?, jobOccurrence? }` | Authoritative session or Work/Job owner                                                          |
| `repository`     | `owner/name` (optional)                                                                      | Associated repository when known from session telemetry or Work target                           |
| `source`         | `'cli' \| 'hook-auto' \| 'hook-passive' \| 'register'`                                       | How the record was captured                                                                      |
| `createdAt`      | ISO-8601 UTC                                                                                 | First registration timestamp (preserved across in-place updates)                                 |
| `updatedAt`      | ISO-8601 UTC                                                                                 | Latest upsert timestamp                                                                          |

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

## 4. CLI, feedback retrieval, and provider adapters (`lcars artifact`)

```sh
# Pass-through upload/update + LCARS pointer upsert + automatic watch registration
lcars artifact publish <provider> [provider-options...] [FILE...]

# Read normalized human feedback (comments, pinned anchors, doc edits, annotations)
lcars artifact feedback <id-url-or-uri> [--since <cursor>] [--json]

# Reply in thread with exact-self attribution (delegates to lcars comment / plugin)
lcars comment <watch-key-or-uri> [--parent-comment-id <id>] --body-file <path>

# Attach an existing editor/viewer URL without uploading files
lcars artifact register <url-or-uri> --title "<text>" [--provider <name>] [--watch <key-or-uri>] [--no-watch]

# List or fetch artifacts
lcars artifact list [--session <id> [--host <host>] | --work <id> | --job <occurrence-id>] [--json]
lcars artifact fetch <id-or-uri> --output <path>
```

Common flags on `publish` and `register`:

- `--watch <key-or-uri>` / `--no-watch`: interactive workstation sessions
  subscribe to a returned `watchKey` by default; one-shot repository job runs
  (`jobOccurrence` set) skip watch registration by default unless `--watch` is
  supplied.
- `--json`: emit the full `ArtifactRecord` JSON rather than the plain URL/URI.

### 4.1 Unified feedback read (`lcars artifact feedback`)

When an `[lcars-event]` notice wakes an agent on an artifact watch, the agent
calls `lcars artifact feedback <id-url-or-uri>` (passing through directly to
the provider API on the LAN — LCARS never sees the text). Every provider returns
one normalized envelope:

```json
{
  "uri": "lcars://artifact/outline/11111111-2222-3333-4444-555555555555",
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
        "kind": "dom",
        "selector": "#latency-card button.retry",
        "slide": 2,
        "rect": { "xPct": 64.2, "yPct": 31.0, "wPct": 12.5, "hPct": 6.0 },
        "label": "slide 2 · #latency-card button.retry"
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

- For `outline`: combines Outline document diff since the agent's last edit
  (`documents.diff` / revision check), top-level + child comments grouped by
  `parentCommentId`, prose highlight quotes, and parsed `share-viewer` spatial
  anchors (§5.2) in a single call.
- For external plugins (`x1c`, `labels`): delegates to
  `lcars-artifact-<provider> feedback <uri> [--since <cursor>]`.

### 4.2 Built-in core adapters (`outline` and `garage`)

Built into `apps/telemetry-watcher` so `workstation-cli` and `runner-image`
share one implementation:

- **`outline`:**
  - Flags: `--title "<text>"` (create) or `--doc <uuid-slug-or-url>` (update in
    place; replaces prose by default, `--append` appends), `--summary "<text>"`
    or `--summary-file <path>`, `--collection <name>` (default `Shares`),
    `[FILE...]`.
  - Routing between native Outline and `share-viewer`:
    - Pure Markdown (`--summary-file report.md` with no extra binary files)
      becomes the Outline document body itself so Joe can edit and comment on
      prose natively.
    - Inline web images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`)
      embed inline in the document **and** include a compact `pin in viewer`
      link to `share-viewer` when pixel/region annotation is useful.
    - Rich/structured attachments (`.html`, `.htm`, `.pdf`, `.csv`, `.tsv`,
      `.json`, `.stl`, `.3mf`, `.step`, `.stp`, `.diff`, `.patch`, `.log`,
      `.mp4`, `.webm`, `.mp3`, `.wav`) upload as Outline attachments (stored in
      Garage `outline-attachments`) and link through `share-viewer` alongside a
      direct download link.
    - Re-publishing a file with the same `name` onto `--doc <id>` updates the
      document's attachment link to the new attachment UUID while preserving
      prior attachment IDs in `share-viewer`'s revision selector (§5.3).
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

### 4.3 External plugin protocol (`lcars-artifact-<provider>`)

For any `<provider>` other than `outline`, `garage`, or `external`, `lcars`
discovers `lcars-artifact-<provider>` on `PATH`:

1. **`publish`:** `lcars-artifact-<provider> publish <forwarded-args...>` runs
   with `LCARS_SESSION_ID`, `LCARS_WORK_ID`, and `LCARS_RUN_ID` exported when
   known, `stdin` closed, `stderr` inherited, and `stdout` captured (`<= 64 KiB`
   JSON receipt: `{ uri, externalId, title, revision?, summary?, viewerUrl?, watchKey?, files? }`).
2. **`feedback`:** `lcars-artifact-<provider> feedback <uri> [--since <cursor>]`
   returns the §4.1 feedback JSON envelope on `stdout`.
3. **`fetch`:** `lcars-artifact-<provider> fetch <uri> --output <path>`
   downloads the artifact bytes locally.

## 5. Generic viewing and commenting capabilities (`share-viewer` v2)

Outline natively handles prose documents, tables, and inline images, while
Homelab's `share-viewer` (`caddy/www/share-viewer/`, running same-origin on
`outline.lan.jlapenna.net/share-viewer/` via the `share.lan` redirect) handles
rich attachment viewing and spatial/semantic commenting — storing every comment
directly on the parent Outline document so **no separate comment database or
webhook pipeline exists**.

To support high-bandwidth human-agent iteration across every file type an agent
generates, `share-viewer` v2 extends its existing 3D/table/JSON/image/HTML
foundation with three capabilities:

### 5.1 Complete format and spatial/semantic anchor coverage

| Format                                                                           | Renderer in `share-viewer`                                           | Pinning & structured `anchor`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Interactive HTML / OpenDesign decks** (`.html`, `.htm`)                        | Sandboxed `srcdoc` iframe (`allow-scripts allow-forms allow-popups`) | **1. Interactive mode vs. Pin/Draw mode:** normal clicks/scrolling work inside the iframe until pinning is toggled.<br>**2. Region & freehand callout:** drag a bounding box or sketch stroke (`rect` + optional SVG path).<br>**3. Optional `postMessage` bridge:** a small injected helper inside `srcdoc` reports the hovered/clicked element's tag, `id` / `data-testid` / `data-slide`, accessible text, and CSS selector (`kind: "dom"`) without granting parent-origin access. |
| **PDF documents** (`.pdf`)                                                       | Hash-pinned `pdf.js` canvas + text layer                             | Page number + normalized bounding box `(page, xPct, yPct, wPct, hPct)` + selected text quote (`kind: "pdf"`).                                                                                                                                                                                                                                                                                                                                                                         |
| **Code, unified diffs & logs** (`.diff`, `.patch`, `.log`, `.txt`, source files) | Line-numbered monospace/diff view                                    | Single line or dragged range `(filePath?, lineStart, lineEnd, side?)` + quoted snippet (`kind: "lines"`).                                                                                                                                                                                                                                                                                                                                                                             |
| **Tables** (`.csv`, `.tsv`)                                                      | Sortable/filterable sticky-header grid                               | `(row, column, primaryKey)` bound to original source row index so sorting never shifts pin identity (`kind: "table"`).                                                                                                                                                                                                                                                                                                                                                                |
| **JSON** (`.json`)                                                               | Collapsible tree with search                                         | Exact `JSONPath` (`$.metrics.p99`) + value preview (`kind: "json"`).                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Images & diagrams** (`.png`, `.jpg`, `.webp`, `.svg`)                          | Zoom/pan stage                                                       | Natural-pixel point `(x, y)` or dragged region `(x, y, w, h)` (`kind: "image"`).                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Standalone 3D meshes** (`.stl`, `.3mf`, `.step`, `.stp`)                       | Hash-pinned `three.js` + `occt-import-js`                            | Raycast 3D surface point `(x, y, z)`, face normal, and camera/target pose (`kind: "3d"`). (Iterative CAD projects still prefer `x1c` Replicator.)                                                                                                                                                                                                                                                                                                                                     |
| **Audio & video** (`.mp4`, `.webm`, `.mp3`, `.wav`)                              | Native media player                                                  | Paused timestamp `tSeconds` + optional video frame point/box (`kind: "media"`).                                                                                                                                                                                                                                                                                                                                                                                                       |

### 5.2 Dual human-readable + machine-parseable comment encoding

Each comment created from `share-viewer` writes standard Outline Markdown whose
first line is clean for human readers in Outline and carries a compact JSON
anchor comment at the end of the header line for `lcars artifact feedback` and
`share-viewer` pin re-hydration:

```markdown
📎 dashboard.html (attachment <att-uuid>) · slide 2 · #latency-card button.retry <!-- lcars-anchor:{"kind":"dom","slide":2,"selector":"#latency-card button.retry","rect":{"xPct":64.2,"yPct":31,"wPct":12.5,"hPct":6}} -->

Make this button secondary so only the main action is filled.
```

Existing v1 comments without `<!-- lcars-anchor:... -->` continue to parse as
`{ kind: "legacy", label: "..." }`.

### 5.3 Interactive pin recall, threaded replies, and revision history

1. **Saved pins on stage:** `share-viewer` renders numbered badges for all
   unresolved comments on the current attachment. Clicking a comment in the
   sidebar (or a pin on stage) jumps the stage to that exact PDF page, line
   range, table cell, JSON node, media timestamp, scroll rect, or 3D camera
   pose.
2. **Threaded human-agent conversation:** `share-viewer` groups Outline comments
   by `parentCommentId`, renders the agent's `lcars comment` replies in-thread,
   lets Joe reply inside an existing thread (`parentCommentId` set on
   `comments.create`), and respects Outline comment resolution (`comments.resolve`
   / `comments.unresolve`, with a filter toggle for resolved pins).
3. **Attachment revision switcher:** when an agent updates `--doc <id>` with a
   newer version of `dashboard.html`, `share-viewer` detects sibling attachments
   with the same filename on that Outline document and shows a `v1 / v2 (latest)`
   selector in the header so Joe can verify what changed against earlier
   comments.

## 6. Default harness integration (`lcars hook`)

`lcars integration install <claude|codex|opencode|agy>` wires LCARS as the
default artifact system across every supported coding harness on workstations
and QueueExecutor runners (`hook-telemetry-bootstrap.sh`).

### 6.1 Hot-path latency invariant

Non-artifact tool calls classify and skip in **under 1 ms** of pure in-memory
string inspection (`tool_name` and path) with zero disk, socket, or network I/O,
preserving the `< 300 ms` `lcars hook` budget in
[hooks-telemetry-design.md](hooks-telemetry-design.md#41-client-lcars-hook).

### 6.2 `SessionStart` / initial `PreInvocation` standing rule

On `SessionStart` (Claude Code, Codex) and the first `PreInvocation` of an
Antigravity conversation, the synchronous hook response injects a 3-line
`additionalContext` rule teaching the §1 routing hierarchy:

> Collaborative user-facing outputs go through `lcars artifact`: use a domain
> editor (`x1c`, `labels`) when one owns the workflow, native Outline
> (`lcars artifact publish outline --title ... --summary-file ...`) for prose
> reports/plans, Outline + `share-viewer` attachments for HTML/PDF/CSV/JSON/media,
> and Garage only for non-interactive machine archives. Always share the
> returned review URL and handle `[lcars-event]` feedback with
> `lcars artifact feedback`.

### 6.3 `PostToolUse` three-tier handling

| Tier                                        | Trigger                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A — Auto-publish harness artifact sinks** | 1. Antigravity `write_file` / `edit_file` targeting `<appDataDir>/brain/<conversationId>/*.md` with `ArtifactMetadata.UserFacing === true` (excluding `scratch/` and `.system_generated/`).<br>2. Claude Code `Write` / `Edit` targeting `~/.claude/plans/*.md`.                                                                                                                                                                                           | Looks up `(sessionId, canonicalPath)` in `~/.local/state/agent-lcars/harness-artifacts/<sessionId>.json` (`atomic-file.ts`). First write creates a native Outline `Shares` doc; subsequent edits update that exact `outlineDocId` in place (full body replacement), incrementing `revision`. Upserts the LCARS artifact (`source: 'hook-auto'`), registers `lcars watch` once, and returns `hookSpecificOutput.additionalContext` with the live `https://outline.lan.jlapenna.net/doc/...` URL so the agent hands it straight to Joe. |
| **B — Passive MCP / editor capture**        | Tool responses from `outline` MCP (`create_document`, `update_document`), `x1c-workshop` MCP (`build_cad`, `render_scad`, `import_model`, `slice_model`, `view_model` carrying `viewer.url`), or `pservice` editor writes returning a viewer URL.                                                                                                                                                                                                          | Passively upserts the LCARS artifact pointer (`source: 'hook-passive'`) so Session/Work views stay complete, and emits a one-line `additionalContext` reminder if a known `watchKey` is not yet watched.                                                                                                                                                                                                                                                                                                                              |
| **C — Smart standalone-file share nudge**   | `Write` / `Edit` / `write_file` writing a shareable file (`.md`, `.html`, `.htm`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.svg`, `.pdf`, `.stl`, `.3mf`, `.step`, `.stp`, `.csv`, `.tsv`, `.diff`) under `/tmp/`, `$TMPDIR`, `*/scratch/*`, or outside any Git worktree. **Never** fires on tracked repository paths (`docs/**`, `README.md`, `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, source/test files) or harness state (`/.claude/`, `/.codex/`, `/.gemini/`). | Emits a one-line `additionalContext` nudge naming `lcars artifact publish outline ...` at most once per `(sessionId, canonicalPath)`. Replaces homegit's noisy Claude-only `.md` `jq` hook.                                                                                                                                                                                                                                                                                                                                           |

Failure isolation: Tier A/B/C never exit non-zero and never block tool calls.
If Outline or the local events socket is unreachable during Tier A auto-publish,
the hook logs locally and returns an `additionalContext` notice that
auto-publish was unavailable so the agent does not claim a broken link.

**OpenCode plugin (`agents/opencode/lcars-telemetry/`):** runs the same Tier A/B
predicates on completed tool parts asynchronously without blocking `opencode run`.

## 7. Console UI and legacy retirement

### 7.1 Unified Console `ArtifactList`

Session detail (`/sessions/...`, Bridge CLI session preview), Work item detail
(`/work/[id]`), and Job detail (`/work/jobs` occurrence view) render registered
`ArtifactRecord` items from `/api/work/v1/artifacts`:

- Shows provider badge (`Outline`, `X1C`, `Labels`, `Garage`, `External`),
  `title`, `v<revision>` badge when `revision > 1`, file chips (opening
  per-attachment `share-viewer` links directly when present), relative
  `updatedAt`, active watch badge (`subscriptionId` present), and direct
  `viewerUrl` link.
- `Garage` artifacts render copyable `lcars artifact fetch <uri>` and
  `garage:<bucket>/<prefix>` references alongside their SHA-256 `files[]`
  manifest.

### 7.2 Retired and narrowed surfaces

- `share.lan.jlapenna.net/<session>/<file>` URL synthesis in
  `apps/console/src/app/artifact-viewer.tsx` and `SessionSummary.artifacts`
  host-directory discovery (kept only as a read fallback for historical session
  docs).
- `/usr/local/bin/outline-share` in `apps/runner-autoscaler/runner-image/`
  (replaced by `lcars artifact publish outline`; `renderJobArtifactInstructions`
  switches to `lcars artifact publish outline` and `lcars artifact publish garage`).
- `share-media` skill in `jlapenna/homegit`: drops `outline_share.py` upload and
  watch-retry plumbing and narrows to a concise decision skill teaching _when_
  native Outline prose suffices vs. _when_ to attach rich files for
  `share-viewer` via `lcars artifact publish outline` and how to act on
  `lcars artifact feedback`.
- `~/.claude/settings.json` `.md` `jq` `PostToolUse` hook in `jlapenna/homegit`
  (replaced across all four harnesses by `lcars hook`).

## 8. Phased delivery and acceptance

| Phase                                                                        | Repository                                  | Scope                                                                                                                                                                                                                                                                                            | Acceptance proof                                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 — Contract, store, API & Console UI**                                    | `jlapenna/agent-lcars`                      | `libs/work/src/artifacts.ts`, regenerated `docs/api/work-v1.openapi.json`, Firestore `artifacts` store + indexes, local-socket + run-token + operator routes, Console `ArtifactList` on Session/Work/Job views.                                                                                  | Contract + router unit tests (forged session/host `403`, run-token ownership binding, idempotent `(owner, uri)` revision upsert), Console component/E2E tests.                                  |
| **2 — `lcars artifact` CLI + `outline`/`garage` + `feedback` + plugin host** | `jlapenna/agent-lcars`                      | `lcars artifact publish\|feedback\|register\|list\|fetch`, built-in `outline` and `garage` adapters, `lcars-artifact-<provider>` `PATH` runner, job prompt switch, `/usr/local/bin/outline-share` retirement.                                                                                    | Adapter + feedback parser unit tests (prose diff, threaded comments, `lcars-anchor` JSON), plugin receipt validation tests, live Outline + Garage smoke.                                        |
| **3 — `share-viewer` v2 generic viewing & commenting**                       | `jlapenna/homelab`                          | `caddy/www/share-viewer/`: saved-pin rendering & click-to-jump, threaded replies & resolution, attachment revision switcher, `lcars-anchor` JSON tags, PDF (`pdf.js`), line-range code/diff/log, HTML interactive/pin toggle + `postMessage` DOM selector bridge, audio/video timestamp pinning. | Playwright viewer tests (`tests/test_share_viewer.py`) verifying pin placement, `lcars-anchor` comment creation, pin re-hydration, thread reply, and SRI/SHA-256 asset checks.                  |
| **4 — 4-harness `lcars hook` default artifacts & skill cleanup**             | `jlapenna/agent-lcars` + `jlapenna/homegit` | `SessionStart`/`PreInvocation` rule, `PostToolUse` Tiers A/B/C across `claude`, `codex`, `agy`, `opencode`, `< 1 ms` fast-path benchmark; simplify `share-media` skill and remove Claude `.md` `jq` hook in `homegit`.                                                                           | Unit tests for all 4 harness payload shapes, live multi-edit Outline sync of an Antigravity `UserFacing: true` brain artifact and Claude plan file, zero-noise proof on repo `docs/*.md` edits. |
| **5 — Domain editor plugins**                                                | `jlapenna/x1c`, `jlapenna/labels`           | `lcars-artifact-x1c` (`publish` + `feedback` wrapping Replicator projects/annotations) and `lcars-artifact-labels`.                                                                                                                                                                              | Publishing an X1C revision or label template registers the pointer + `watchKey` on the live LCARS session and round-trips feedback via `lcars artifact feedback`.                               |
