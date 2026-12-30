# Artifact pass-through interface, collaborative review, and harness hooks

LCARS routes and tracks agent outputs through the same zero-content boundary as
[event-subscriptions.md](event-subscriptions.md): **artifact services keep all
file bytes, prose/comment bodies, authentication, rendering, commenting UI, and
backups on the LAN (one bucket there is also readable from the internet, §5.2
`public`); LCARS owns canonical pointers, provenance, Console
visibility, feedback watch routing, and harness context hooks.**

## 1. Problem, goals, and non-goals

### 1.1 Problem

The interface addresses gaps in the earlier publishing tools:

- `outline-share` uploads files to Outline without recording provenance on the
  owning LCARS session, Work item, or job occurrence, leaving Console blind to
  what an agent published.
- `SessionDoc.artifacts` only tracks legacy `share.lan` filenames and cannot
  represent Outline documents, Garage prefixes, or domain editors (`x1c`,
  `labels`).
- `share-viewer` v1 lacks paginated comment reconstruction, threaded agent
  replies, structured anchor recall, and page-level CSP isolation for untrusted
  HTML attachments.
- Harness artifact behavior is split across host-specific glue (such as a
  `PostToolUse` `.md` `jq` hook in `jlapenna/homegit`, the operator's dotfiles
  and skills repository) with no unified privacy gate or cross-harness contract.

### 1.2 Goals

1. Give agents one CLI (`lcars artifact`) and one pointer record
   (`ArtifactRecord`) across interactive workstations and dispatched runners.
2. Support collaborative human-agent review: Outline prose editing, spatial
   attachment pinning via `share-viewer`, and exact-self-suppressed replies via
   existing `lcars comment`.
3. Keep the pointer schema and viewer URL contract open so domain editors
   (`x1c`, `labels`) and future specialized viewers plug in without schema
   migrations in `agent-lcars`.
4. Integrate with all five coding harnesses (`claude`, `codex`, `opencode`,
   `agy`, `pi`) without invalidating Codex's hook-command trust hashes (Codex hashes
   the exact command string in its hook config for user approval) or coupling
   outbound artifact publishing into the telemetry flusher.
5. Show an artifact's viewer beside the workstation session that produced it
   when that session runs in an Ovis pane (§5.5), without storing or proxying
   anything new in LCARS.

### 1.3 Non-goals (v1)

- Storing file bytes, prose, comment bodies, or anchor payloads in Firestore or
  LCARS APIs. (Existing structured job outputs `report.md` and `result.json`
  from [repository-jobs.md](repository-jobs.md) remain separate from external
  LAN artifacts.)
- Building an OS-level plugin discovery/IPC framework before three or more
  external providers require automatic format routing, or a sandboxed
  third-party micro-frontend iframe runtime before a concrete specialized
  viewer is built.
- Mutating destination Garage buckets or human-editable Outline prose with
  machine-only manifest files.
- Heuristic `PostToolUse` scraping that guesses which written files are
  deliverables, or adding a unified download wrapper (`fetch`). Agents publish
  explicitly via `lcars artifact publish` and receive confirmed URLs in-turn;
  the only automatic upload is the `Stop` hook publishing files the final
  assistant message explicitly links (§7.2).
- In-viewer historical attachment revision switching in `share-viewer` (Outline
  native revision history covers prior document revisions).

## 2. Routing hierarchy and separated responsibilities

An artifact is a shared workspace where a human reviewer can inspect what an
agent produced, pin spatial or semantic feedback, edit directly, and wake the
owning session or Work item to iterate in place.

| Tier                                       | Surface                                                                                                                             | When to use                                                                                                                                                                         | Human-agent feedback loop                                                                                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **1. Specialized domain editor or viewer** | Standalone service (`x1c`, `labels`, …) registered via `lcars artifact register`, or a named `share-viewer` mode (`?viewer=<slug>`) | Domain workflows that already have a dedicated LAN editor or specialized viewer                                                                                                     | Domain-native annotations wake the agent via `hook:<service>` or `outline:doc:<uuid>`                                                                                                                        |
| **2. Native Outline document**             | Outline (`outline.lan.jlapenna.net`, `Shares` collection)                                                                           | Anything Outline renders and edits natively: Markdown reports, plans, specs, tables, and inline images/diagrams                                                                     | Collaborative prose editing (`documents.info` revision check) + text-quote comments and threaded replies (`outline:doc:<uuid>` + `lcars comment`)                                                            |
| **3. Outline + generic `share-viewer`**    | Outline attachment opened at `share.lan.jlapenna.net/share-viewer/`                                                                 | Interactive or structured formats Outline's prose editor cannot render or pin directly: HTML prototypes/decks, PDFs, CSV/TSV tables, JSON trees, diffs/logs, audio/video, 3D meshes | Spatial/semantic pin comments stored as threaded Outline comments on the parent doc (`outline:doc:<uuid>`)                                                                                                   |
| **4. Private object storage**              | Garage S3 (`s3.lan.jlapenna.net`, `lcars-job-artifacts` / `eval-history`)                                                           | Non-interactive machine archives, raw evaluation traces, or datasets not meant for direct human annotation                                                                          | Immutable storage (`repo-eval-history`, the eval-archive CLI, for `eval-history`; `rclone copy --immutable` for `lcars-job-artifacts`); human takeaways publish separately to Outline linking the Garage URI |
| **5. Public files**                        | `https://pub.jlapenna.net/<name>/`, Garage bucket `public-artifacts`                                                                | Only when the operator asks for that item to be public. Anyone on the internet can read it without a login                                                                          | None; discuss a draft in Outline first                                                                                                                                                                       |

`share-viewer` (and the `lcars-artifacts` agent skill in `jlapenna/homegit`) is
**not** a competing destination beside Outline — `share-viewer` is the
attachment viewing and spatial-commenting layer on Outline's origin when
neither Outline's prose editor nor a dedicated domain editor handles the format
natively. It is an LCARS application, `apps/artifact-viewer` (§6); only its
public path keeps the older name, because documents already link to it.

### 2.1 Four separated responsibilities

1. **Detection:** privacy-gated local inspection of tool completions and file
   paths.
2. **Publication:** explicit caller-side upload or update directly against the
   provider API using caller-scoped credentials.
3. **Pointer registration:** bounded, zero-content metadata upsert into
   Firestore `artifacts/{id}`.
4. **Collaboration context delivery:** delivering review nudges and
   `[lcars-event]` feedback notices through each harness's synchronous context
   channel without touching telemetry shipping.

## 3. Canonical addressing, pointer schema, and URL hygiene

Every registered artifact has a canonical URI:

```text
lcars://artifact/<provider>/<external-id>
```

Storage `provider` (`outline`, `garage`, `x1c`, `labels`, `external`, …) and
interactive `viewer` (`share-viewer`, `pcb-viewer`, …) are separate open slugs
so an Outline-stored attachment (`provider: "outline"`) can open in a
specialized viewer without changing LCARS schemas. Field-level syntax, regex,
and size constraints are owned by `libs/work/src/artifacts.ts` and
[artifact-feedback-v1.schema.json](schemas/artifact-feedback-v1.schema.json).

### 3.1 Firestore pointer record (`artifacts/{id}`)

Stored in LCARS's named Firestore dispatch database (the database configured
for Work, runs, and sessions). **No prose summary, comment text, anchor
payload, or duplicated watch-subscription state is stored in `ArtifactRecord`:**

| Field            | Set by | Meaning                                                                                                                                                                                   |
| ---------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | Server | SHA-256 of `uri` alone, so one artifact has one record whoever touches it                                                                                                                 |
| `uri`            | Caller | Canonical `lcars://artifact/<provider>/<external-id>`                                                                                                                                     |
| `provider`       | Caller | Open storage/service provider slug                                                                                                                                                        |
| `viewer`         | Caller | Optional open viewer slug when distinct from `provider`                                                                                                                                   |
| `displayName`    | Caller | Optional human badge label (Console falls back to `viewer ?? provider`)                                                                                                                   |
| `externalId`     | Caller | Provider-scoped stable identifier                                                                                                                                                         |
| `title`          | Caller | Single-line human-readable title                                                                                                                                                          |
| `revision`       | Server | Monotonic positive integer incremented transactionally when `contentSha256` changes                                                                                                       |
| `contentSha256`  | Caller | Optional aggregate digest of published inputs; identical digest makes re-upsert a no-op                                                                                                   |
| `remoteRevision` | Caller | Optional provider revision counter (e.g. Outline `doc.revision`) from the agent's last write, enabling human-edit conflict checks across ephemeral runners                                |
| `viewerUrl`      | Caller | Optional sanitized `https://` browser review/editor URL (omitted for raw Garage prefixes)                                                                                                 |
| `watchKey`       | Caller | Optional subscription address when watchable, as registered, set by the first registration that supplies one and then fixed (live watch state lives in `agent-event-subscriptions`)       |
| `totalFiles`     | Caller | Non-negative total file count (may exceed `files.length` when capped at 32 entries)                                                                                                       |
| `files`          | Caller | Bounded manifest (`<= 32` entries): `{ name, attachmentId?, mimeType?, bytes?, sha256?, viewer?, viewerUrl?, downloadUrl? }`                                                              |
| `owner`          | Server | The **current** session, native Work or GitHub-anchored run: the last to register the artifact explicitly (§3.2)                                                                          |
| `jobOccurrence`  | Server | Optional repository job occurrence ID mirrored from the current `owner.jobOccurrence`                                                                                                     |
| `repository`     | Server | Optional authoritative `owner/name` (from Work/GitHub target or verified session telemetry), fixed at creation, even when absent                                                          |
| `source`         | Caller | `'cli' \| 'hook-passive' \| 'register'`                                                                                                                                                   |
| `usedBy`         | Server | Bounded (`<= 64`) keys of every session, Work item, job occurrence and issue that worked on the artifact (§3.2)                                                                           |
| `publicCopy`     | Server | The artifact's public copy, `{ name, url, revision }`, where `revision` is the record's version the copy was made from. `null` after a public item with no original is unpublished (§5.3) |
| `createdAt`      | Server | Immutable ISO-8601 UTC creation timestamp                                                                                                                                                 |
| `updatedAt`      | Server | Latest changed upsert timestamp; a passive capture of an existing record leaves it                                                                                                        |

`ArtifactUpsertInput` (sent on upsert requests in §4.1–§4.2) consists strictly
of the **Caller**-set fields above; all **Server**-set fields are derived
authoritatively by LCARS and rejected or ignored if supplied by the caller.
Compact list view `ArtifactSummary` omits `files`, `contentSha256` and
`usedBy`. An upsert may also carry `watch` (`true` for `--watch`, `false` for
`--no-watch`); it steers §4.3 and is never stored. A public publish may carry
`copyOf` (the original's `uri`) and `unpublish` sends `unpublished: true`
(§5.3); neither is stored. `lcars artifact register`
(any `--source` other than a `publish`) keeps the stored `viewer`,
`displayName`, `viewerUrl`, `contentSha256`, `remoteRevision` and `files` it
does not supply. No registration changes or removes a stored `watchKey`.

**Quotas and size bounds:**

- Serialized `ArtifactRecord` size is bounded to `<= 32 KiB` UTF-8 so
  `artifact-get` responses stay well below the local socket's 64 KiB frame cap.
- Server enforces per-owner caps (`MAX_ARTIFACTS_PER_SESSION = 64`,
  `MAX_ARTIFACTS_PER_WORK = 64`, `MAX_ARTIFACTS_PER_GITHUB_ANCHOR = 64`),
  returning `409 Conflict` when an owner not yet in a record's `usedBy` would
  exceed its cap (updates to an artifact it already used remain allowed).
  When `usedBy` is full, the oldest key other than the current owner's is
  dropped.
- Every owner list is one used-by lookup (`usedBy array-contains <key>`),
  ordered newest-first in memory. The caps bound each result, so it needs no
  composite index.

### 3.2 Owner identity and `ownerIdentityKey`

Artifact owners span three anchor shapes (matching
`apps/console/src/lib/runs-router.ts` and workstation telemetry):

1. **Workstation session:** `{ kind: 'session', host, sessionId }` →
   `session:<host>:<sessionId>`.
2. **Native Work item (including repository jobs):**
   `{ kind: 'work', workId, latestRunId?, jobOccurrence? }` → `work:<workId>`
   (stable across resumed runs; `jobOccurrence` is mirrored at top level when
   present).
3. **GitHub-anchored run without native `workId`:**
   `{ kind: 'github', repo, issue, latestRunId }` → `github:<repo>#<issue>`.

`usedBy` holds these keys, plus `job:<jobOccurrence>` for a repository job
run. An **explicit** registration (`publish`, `register`) makes the caller the
current `owner` and adds it to `usedBy`. **Automatic capture**
(`source: 'hook-passive'`) only adds to `usedBy`: it never changes the current
owner, the record's other fields or a watch. A capture that creates the record
makes the caller its owner and watches nothing.

### 3.3 URL credential and signed-URL hygiene

Both the CLI and server enforce URL hygiene on `viewerUrl` and
`files[].viewerUrl` / `downloadUrl`:

- Scheme must be `https:` with no embedded userinfo and bounded length.
- URLs carrying credential or presigned-URL query parameters (such as AWS S3
  signature parameters, tokens, or API keys) are **rejected with `400`** — never
  stripped silently — so callers store stable redirect links (such as Outline's
  `attachments.redirect?id=<uuid>`) or `attachmentId` rather than short-lived
  signed URLs.
- Built-in providers validate against their known origins (`outline.lan.jlapenna.net`
  and `share.lan.jlapenna.net` for `outline`, `pub.jlapenna.net` for `public`); explicit `lcars artifact register` accepts arbitrary
  `https://` origins subject to the credential-parameter rejection above.

## 4. Transport, wire protocol, and authorization

### 4.1 Local workstation events socket (`apps/telemetry-watcher/src/lib/events/local-protocol.ts`)

Workstation commands talk to `lcars-events-agent` (the host-level event
delivery daemon documented in [event-subscriptions.md](event-subscriptions.md))
over its Unix domain socket `LCARS_EVENTS_SOCKET`, extending the existing
`version: 1`, `op`-discriminated NDJSON protocol without ever accepting `host`
from the client:

```ts
// Requests
{ version: 1, op: 'artifact-upsert', sessionId: string, artifact: ArtifactUpsertInput }
{ version: 1, op: 'artifact-list', sessionId: string, limit?: number }
{ version: 1, op: 'artifact-get', sessionId: string, id: string }

// Responses
{ ok: true, artifact: ArtifactSummary }
{ ok: true, artifacts: ArtifactSummary[] }
{ ok: true, artifact: ArtifactRecord | null }
```

- `artifact-list` returns compact `ArtifactSummary` items with a bounded
  `limit` (default `20`, max `64`, matching `MAX_ARTIFACTS_PER_SESSION`) so
  every artifact for a session is reachable and responses fit inside the
  existing 64 KiB socket frame cap without cursor machinery. Full `files[]`
  manifests are fetched per item via `artifact-get`.
- `artifact-get` returns any record by `id`, so a session taking over an
  artifact can read the last agent revision. `artifact-list` returns only
  artifacts the session is in `usedBy` of.
- **Same-user trust boundary and anti-enumeration:** matching `lcars watch` and
  `lcars comment`, the mode-`0600` socket inside a mode-`0700` directory
  authenticates the local OS user, while `lcars-events-agent` authenticates the
  host to LCARS as `svc:agent-events-<host>` (`events.deliver`). Server-side
  validation in `apps/console/src/lib/agent-event-subscriptions-router.ts`
  reuses `deliveryHost()` and `sessionLiveOnHost()`, returning a single
  `403 FORBIDDEN` whenever `sessionLiveOnHost()` is false (preserving the
  anti-enumeration invariant across unknown, foreign-host, and ended sessions).
  A session is ended only when its end was recorded, however long it was quiet.

### 4.2 Work API routes and per-caller authorization

Routes reuse LCARS's existing auth schemes: `bearerAuth` (service/operator
bearer tokens scoped by role such as `events.deliver` or `work.operator`),
`runToken` (per-run worker token issued when a runner claims a run), and
Auth.js browser sessions for Console users.

| Route                                      | Auth scheme                                       | Caller & server-enforced scope                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/work/v1/events/artifacts`       | `bearerAuth` (`events.deliver`)                   | `svc:agent-events-<host>` only. Derives `host` from `deliveryHost()`, requires `sessionLiveOnHost(host, sessionId)` (`403` otherwise), sets `repository` from stored session doc when present.                                                                                                                                                |
| `GET /api/work/v1/events/artifacts`        | `bearerAuth` (`events.deliver`)                   | `svc:agent-events-<host>` only. Lists bounded `ArtifactSummary` rows or fetches one `id` for a `sessionId` belonging to `deliveryHost()`.                                                                                                                                                                                                     |
| `POST /api/work/v1/runs/{runId}/artifacts` | `runToken`                                        | Active claimed worker for `runId`. Derives `owner`, `jobOccurrence`, and `repository` strictly from the authoritative Run and Task records; returns `{ artifact: ArtifactSummary, canWatch: boolean }`. An existing record is updated only if it belongs to the run's repository or the run's owner is already in `usedBy` (`403` otherwise). |
| `GET /api/work/v1/runs/{runId}/artifacts`  | `runToken`                                        | Active claimed worker for `runId`. Lists artifacts this run's Work (or `github` anchor) is in `usedBy` of; fetches by `id` any record the run may update.                                                                                                                                                                                     |
| `GET /api/work/v1/artifacts`               | Auth.js session or `bearerAuth` (`work.operator`) | List endpoint. With one owner filter (`workId`, `jobOccurrence`, `repo`+`issue`, or `host`+`sessionId`) it matches `usedBy`; with none it lists every artifact the caller may see, one page at a time (§8.1). Enforces the caller policy below.                                                                                               |
| `GET /api/work/v1/artifacts/{id}`          | Auth.js session or `bearerAuth` (`work.operator`) | Point lookup by `id` (no owner query filter required); loads the record and authorizes against `record.owner` and `record.repository` using the caller policy below, returning `403`/`404` without leaking existence.                                                                                                                         |

Caller authorization policy for `GET /api/work/v1/artifacts` and
`GET /api/work/v1/artifacts/{id}`:

- **Operator principal (`work.operator`):** limited to repositories covered by
  its grant. An unscoped operator may read repo-less workstation session
  artifacts; repository-bound principals (such as GitHub OIDC) enforce
  `record.repository === caller.repository` and return `403` on repo-less
  records.
- **Signed-in Console viewer without `work.operator`:** permitted only when the
  login is on the admin list as it is now (`403` otherwise). A session outlives
  a revoked grant, so signing in alone reads nothing.

All responses set `Cache-Control: no-store`. A refused or failed write (`400`,
`403`, `409`, or a store or watch error) is logged by the Console with an
`agent-lcars: artifact` prefix.

### 4.3 Watch eligibility (`canWatch`) and Outline subscription reconciliation

**The watch follows the current owner.** On an explicit registration by a
caller that will watch (`canWatch`, and `watch` is `true`, or is unset outside
a repository job occurrence), the Console ends the subscriptions on the
`watchKey` the record **already had** held by every **other** session or Work
item in `usedBy`; the registration that first sets a key ends nothing. The key is
fixed, so a caller cannot point a handoff at another subscription, and a
`--no-watch` registration keeps the association.
`--no-watch` and automatic capture end nothing. A key that covers more than one
artifact (`hook:<name>`) stays with a holder that is still the current owner of
another artifact with that key, including one the §12 merge has not reached.
The publisher subscribes the caller to the record's stored `watchKey`, not the
key it sent. A publisher that subscribes nobody (`publish garage`) sends
`watch: false`, so it ends nothing.

Watch state has a **single source of truth**: `agent-event-subscriptions`
([event-subscriptions.md](event-subscriptions.md)). `ArtifactRecord` stores only
the static `watchKey` when applicable, and Console derives live watch status by
matching `watchKey` against active subscriptions for the session or Work item.

1. **Run watch eligibility (`canWatch`):**
   - Workstation live sessions: `canWatch = true` (`lcars artifact publish outline`
     auto-subscribes by default; pass `--no-watch` to opt out).
   - Native Work coding/report runs supporting event-resume: `canWatch = true`
     (auto-subscribes by default; scheduled repository job runs with
     `jobOccurrence` set default to not watching unless `--watch` is passed).
   - Non-resumable single-shot `goose` recipe runs and GitHub-anchored runs
     without a native `workId` (neither can be woken by an LCARS event):
     `canWatch = false`. Passing `--watch` prints a warning on `stderr`
     explaining that the run cannot be woken by events, without discarding the
     published artifact.
2. **Pending Outline verification in `agent-event-subscriptions`:**
   Outline creator verification runs in `outline-observe` on Pike (the LAN
   events host documented in [event-subscriptions.md](event-subscriptions.md)).
   In `apps/console/src/lib/agent-event-subscriptions-router.ts`,
   `requireAvailableSource` dispatches `{ type: 'outline-observe', documentId }`
   to Pike on demand, and Pike attests creator ownership via `observeOutline`
   (`context.outline.store.observe(documentId, agentCreated)`). Immediately
   after creating a new Outline document, that attestation may not have arrived
   yet, causing `subscribe` to return `503` (`outline creator verification is pending`).
   To eliminate client polling loops for both `lcars artifact` and direct
   `lcars watch outline:doc:<uuid>` callers:
   - `subscribe` still publishes `{ type: 'outline-observe', documentId }` to
     Pike and creates a `pending` subscription record with a **5-minute TTL**
     counting against existing `MAX_SUBSCRIPTIONS_PER_SESSION` (64) and
     `MAX_SUBSCRIPTIONS_PER_WORK` (16) caps.
   - **Authorization invariant:** `routeEvent` / webhook routing MUST NOT
     deliver any event to a `pending` subscription until `observeOutline`
     confirms `agentCreated === true` and transitions the subscription to
     active.
   - If `observeOutline` reports `agentCreated === false`, the `pending`
     subscription is immediately revoked. Expired `pending` records are ignored
     on read/route and pruned on maintenance ticks or Firestore TTL.

## 5. CLI, collaboration loop, and extensibility seam

```sh
# Pass-through upload/update + pointer upsert + optional lcars watch
lcars artifact publish <outline|garage|public> [provider-options...] [--watch | --no-watch] [--no-open] [FILE...]

# Publish a public copy of an existing artifact, recorded on that artifact (§5.3)
lcars artifact publish public --from <id-or-uri> (--title "<text>" | --name <name>) <FILE_OR_DIR...>

# Take a public item down
lcars artifact unpublish <name-or-url>

# Read normalized human feedback (comments, anchors, prose diff)
lcars artifact feedback <id-url-or-uri> [--since <cursor>] [--json]

# Attach an existing editor/viewer URL without uploading files (x1c, labels, future services).
# An Outline document (`--provider outline`) is watched by default, as `publish outline` does,
# and is recorded under its document UUID.
lcars artifact register <url-or-uri> --title "<text>" --provider <name> [--viewer <name>] [--display-name "<label>"] [--external-id "<id>"] [--source <register|hook-passive>] [--watch <key-or-uri>] [--no-watch] [--no-open]

# Inspect registered artifacts (`list --all` pages every one you may see, §8.1)
lcars artifact list [--session <id> [--host <host>] | --work <id> | --job <occurrence-id>] [--json]
lcars artifact list --public [--json]
lcars artifact get <id> [--json]
```

**Replies reuse `lcars comment`:** replying to Outline or GitHub artifact
feedback uses existing `lcars comment <key-or-uri> --body-file <path> [--parent-comment-id <uuid>]`
([event-subscriptions.md](event-subscriptions.md#attribute-a-comment)), which
already owns exact-self watch suppression and begin/confirm receipt attribution.

### 5.1 Caller-side feedback envelope and open anchor schema

Because comment bodies and anchor coordinates never enter LCARS storage, their
wire contract is published in
[artifact-feedback-v1.schema.json](schemas/artifact-feedback-v1.schema.json).
Anchors carry `{ version: 1, kind, label, details? }` where `kind` is an open
namespaced slug (`viewport`, `pdf`, `lines`, `table`, `json`, `image`,
`model3d`, `media`, `legacy`, or any future domain slug such as `pcb.net`) and
`details` is preserved untouched so future specialized viewers work without
LCARS schema changes.

`lcars artifact feedback` returns:

- `cursor`: opaque composite cursor (`"<updatedAt>|<id>"`, or `""` when
  `threads` is empty) covering new comments, edits, and resolution transitions
  without timestamp-tie loss.
- `remoteRevision` and `conflictWithLocal`: whether a human edited the Outline
  document since the `remoteRevision` / `contentSha256` recorded on the owning
  `ArtifactRecord`.
- `threads[]`: reconstructed across **all** paginated comment pages on the
  document:
  1. Root comments (`parentCommentId == null`) are classified as either
     attachment-scoped (first line carries `(attachment <att-uuid>)`) or
     document-prose-scoped (`attachmentId: null`, carrying Outline's highlighted
     text quote when present).
  2. Child replies (`parentCommentId != null`) are joined onto their root thread
     by `parentCommentId` regardless of arrival order and without requiring
     replies to repeat the attachment header.

### 5.2 Built-in adapters (`outline`, `garage` and `public`)

- **`outline`:**
  - Flags: `--title "<text>"` (create, or rename when combined with `--doc`
    without resetting the stored body `remoteRevision` / `contentSha256`
    baseline on a title-only rename) or
    `--doc <uuid-slug-or-url>` (update),
    `--replace` vs `--append` (default `--append` on explicit CLI `--doc` calls
    for backwards compatibility with `outline-share`; `--replace` replaces the
    body only after passing the human-edit conflict check), `--force-replace`
    (explicit override after reconciling human edits), `--summary` /
    `--summary-file`, `--collection <name>` (default `Shares`), `--viewer <slug>`,
    `--watch` / `--no-watch`, `--no-open` (§5.5), `[FILE...]`.
  - **Markdown files inline as native prose (never raw file attachments):** every
    `.md` or `.markdown` file in `[FILE...]` is read as UTF-8 and rendered inline
    in the Outline document body—placed below `--summary` / `--summary-file` when
    both are given (deduplicated when identical to the summary) and stripping a
    leading top-level `# <heading>` line when it duplicates the document title—so
    Markdown reports, plans, and RFCs never become downloadable
    `attachments.redirect` file links. Only non-Markdown files upload through
    `attachments.create`.
  - **Every file the viewer renders links to it:** an attachment whose extension
    has a surface in `apps/artifact-viewer/src/surfaces.ts` (§6.2) gets a
    `share-viewer` link and a download link. An image also stays inline, with
    its links on the line below, because Outline's own image view cannot pin a
    comment. Other files get only a download link, unless `--viewer` names a
    viewer. A contract test fails when the publisher's list and the viewer's
    surfaces differ.
  - **Bold emphasis splits cleanly around inline code spans:** Outline's
    ProseMirror Markdown serializer re-emits `strong` marks on `code_inline`
    nodes as literal `**` characters inside backticks (turning
    ``**Independent `{ workId }` Runs:**`` into
    ``**Independent** `**{ workId }**` **Runs:**``). Before submitting prose
    Markdown (`--summary`, `--summary-file`, and inlined `.md` / `.markdown`
    files) to Outline, `publish outline` splits `**...**` bold spans around any
    inline code spans they wrap while leaving fenced code blocks and code-span
    interiors untouched, preserving bold prose and clean inline code with no
    stray `**` markers.
  - **Human-edit conflict protection (works across runners and handoffs):**
    the one `ArtifactRecord` holds the Outline `remoteRevision` and
    `contentSha256` from the last version **any** agent wrote. Before
    `--replace`, `lcars` fetches `documents.info` and compares against them: if
    `doc.revision` advanced and the current body digest differs (a human edit),
    or if no agent revision is recorded or readable, `--replace` fails closed
    and directs the agent to run `lcars artifact feedback` and reconcile (or
    pass `--force-replace` once reconciled).
  - **No prose mutation for revision tracking:** `lcars` does not embed machine
    metadata inside human-editable Outline Markdown.
  - Credential: `OUTLINE_AGENT_API_KEY` from the environment, falling back on
    workstations only to the operator's encrypted `secrets` CLI
    (`secrets get OUTLINE_AGENT_API_KEY`).
- **`garage`:**
  - `eval-history` is reserved for `repo-eval-history` (see `jlapenna/homelab`
    `docs/garage.md`); `lcars artifact publish garage --bucket eval-history`
    refuses raw file copies and points callers to `repo-eval-history`.
  - General job blobs default to `--bucket lcars-job-artifacts` using
    `--rclone-config "$LCARS_JOB_SECRET_FILES_DIR/garage-rclone"`
    ([job-secrets.md](job-secrets.md)) — jobs that bind a different secret
    filename (such as `skill-evals-garage-rclone`) pass `--rclone-config`
    explicitly. Callers must provide a safe `--prefix <job>/<occurrence-or-run>/...`
    matching `[A-Za-z0-9._/-]` (no spaces, `%`, `..`, or leading `/`). On
    workstations without an explicit `--rclone-config` granting the requested
    bucket, `publish garage` fails closed before invoking `rclone`.
  - Never writes synthetic manifest files into the destination Garage bucket;
    when a directory has `> 32` files, LCARS records the prefix URI, `totalFiles`,
    and the first 32 entries in `ArtifactRecord.files`.
- **`public`:** puts files on the internet at `https://pub.jlapenna.net/<name>/`,
  readable by anyone without a login. `jlapenna/homelab` `docs/garage.md`
  ("Public files") owns the bucket, the site and its page isolation.
  - **Only on request.** An agent runs it only when its user asked for that item
    to be public. No hook runs it, nothing is copied from Outline, and repository
    jobs are not given its credential.
  - Flags: `--title "<text>"`, `--name <name>` (the folder in the URL, lowercase
    letters, digits and hyphens; defaults to the title in that form),
    `--replace`, `--rclone-config <path>`, `--json`, `<FILE_OR_DIR...>`.
  - One Markdown file becomes the page `index.html`. Raw HTML inside the Markdown
    is left out. A relative image must be among the published files, or the
    command fails. A single top-level HTML file also becomes `index.html`. Other
    files keep their names. The command prints the page's URL, or each file's URL
    when there is no page.
  - A name already in use is refused without `--replace`, and a first publish
    never changes or deletes an object that is already there. `--replace` makes the
    folder match the given files and removes the rest.
  - Hidden files and directories, symbolic links, and files over 100 MiB are
    refused before anything is uploaded. This covers each given source and
    everything inside it, not the folders leading to it: worktrees and scratch
    folders often sit under a hidden one.
  - An option these commands do not know is refused, so its value is never taken
    as a file to publish.
  - `unpublish` deletes the folder and `list --public` lists what is public.
    Browsers may show a deleted file for five more minutes, and copies people
    made stay with them. LCARS records the change as §5.3 describes.
  - Credential: `~/.config/agent-lcars/public-artifacts-rclone.conf`, installed by
    Homelab, or `--rclone-config`. Without it the command fails.

### 5.3 Public copies

A public copy belongs to the artifact it was made from, so it gets no record of
its own.

- `publish public --from <id-or-uri>` names the original. The CLI reads the
  original before it uploads anything, and publishes nothing when the original
  is not found, is itself a public item, or the caller cannot register
  artifacts.
- The Console stores `publicCopy` on the original: the folder `name`, the
  copy's `url`, and the original's current `revision`. It adds the caller to
  `usedBy` and sets `updatedAt`. It changes no other field: the current owner,
  version, files and watch stay as they were. A dispatched run may do this only
  to a record it may update (§4.2).
- A folder name belongs to one record. A publish or `unpublish` of a name
  removes that name's `publicCopy` from every other record, and `--from` also
  deletes the name's own `public/<name>` record, if there is one.
- A public item with no original (`publish public` without `--from`) keeps its
  own `lcars://artifact/public/<name>` record.
- `unpublish` removes `publicCopy` from the original. On a public item's own
  record it stores `publicCopy: null`: the record stays as what was published
  and no longer counts as public. Run it again from a session if LCARS could
  not be reached: with nothing left to delete it still clears the record.
- Nothing updates a public copy. It is **current** while its `revision` equals
  the original's, and otherwise **out of date**.

### 5.4 Extensibility seam for domain editors and future specialized viewers

- **Standalone domain editors today (`x1c`, `labels`, future services):**
  Domain skills/tools publish through their own LAN API and call
  `lcars artifact register <url> --title "<text>" --provider <name> [--viewer <name>] --watch <hook-key>`.
  This requires zero schema or code changes in `agent-lcars`.
- **Specialized viewers over Outline storage:**
  A future specialized viewer (e.g. `pcb-viewer`, `trace-viewer`) uploads files
  as normal Outline attachments and opens them through the single canonical
  `share-viewer` URL (`?viewer=<slug>&doc=<uuid>&att=<uuid>&name=<encoded>`),
  writing comments with its own `kind` slug under
  [artifact-feedback-v1.schema.json](schemas/artifact-feedback-v1.schema.json).
- **Deferred until needed:** static manifest auto-routing (`artifact-providers.d`),
  compiled manifest caches, and external plugin `execFile` IPC are deferred
  until at least three independent external providers require automatic format
  dispatch.

### 5.5 Ovis viewer panel beside the publishing session

[Ovis](https://github.com/ovis-sh/ovis) is the browser and phone client that
shows a workstation's herdr-core terminals. When a workstation session running
in a terminal Ovis shows publishes or registers an artifact that has a
`viewerUrl`, `lcars` asks that host's own Ovis to open the viewer as a browser
panel beside the session's pane, so the person reviews the artifact in its
LCARS viewer (Outline, `share-viewer`, a domain editor) without leaving the
conversation.

- **Trigger:** a successful `lcars artifact publish outline` (the Outline
  document URL) or `lcars artifact register` whose pointer carries a
  `viewerUrl`. This includes the detached `Stop` delivered-artifact publish
  and Tier B passive capture (§7.3). `publish garage` has no viewer and opens
  nothing. `--no-open` skips the request for one call.
- **Where it applies:** workstations only, never a dispatched run
  (`LCARS_RUN_ID`), and only when the process carries its own herdr-core
  terminal ID (`HC_TERMINAL_ID`), which is the pane ID Ovis opens that
  terminal by ([hooks-telemetry-design.md](hooks-telemetry-design.md)).
  `lcars` never picks a pane from focus or from another session.
- **Request:** one `POST /api/browser-panels` to Ovis on the same host with
  `{ "pane_id", "url", "profile": "viewer", "placement": "pane" }`, bounded
  to 3 seconds. Ovis reuses an existing panel for the same URL.
- **`profile: "viewer"` is the gate.** It asks Ovis to draw the page in the
  person's own browser, with their own sign-ins. Ovis draws a site it has not
  been told to frame only in the PC's agent browser, where the person sees a
  notice in place of the viewer; for such a site it answers this request with
  `403 browser_profile_not_shared` and opens nothing. An Ovis whose operator
  lists the viewer's origin as one its windows frame accepts the same request.
  `lcars` never requests the agent profile and never starts a browser control.
- **Address and credential:** `OVIS_URL` and `OVIS_TOKEN` from the
  environment when set. Otherwise the port and token come from Ovis's own
  herdr plugin settings (`env`, then `.env`, in
  `<XDG_CONFIG_HOME>/herdr/plugins/config/devswha.ovis/`, keys `PORT` and
  `OVIS_TOKEN`), defaulting to `http://127.0.0.1:7317` with no token. Only a
  loopback address is called: an `OVIS_URL` that names another computer
  opens nothing. The token is read at call time and is never stored, logged,
  printed or sent to LCARS.
- **Zero-content boundary:** the request carries the pane ID and a
  `viewerUrl` that passes §3.3 hygiene for its provider, checked before the
  request whether or not the pointer was registered, and goes only to the
  same host's Ovis: over a direct connection that ignores environment proxy
  settings (`HTTP_PROXY`, `NODE_USE_ENV_PROXY`), and a redirect is never
  followed. Nothing is added to `ArtifactRecord` or sent to the Work API.
- **Best effort:** publication and pointer registration never depend on it.
  An absent Ovis, a refusal, a timeout or a full panel list
  (`409 browser_panels_full`; Ovis keeps a bounded number of panels per PC)
  leaves the exit status and stdout unchanged. On success `lcars` prints one
  stderr line saying the artifact is shown beside the session; a full panel
  list prints one stderr line naming that limit; every other outcome is
  silent.
- **Owned elsewhere:** which origins an Ovis window frames is Ovis's own
  per-PC configuration, and which origins may frame Outline and
  `share-viewer` is Homelab's Caddy policy (`jlapenna/homelab`
  `docs/outline.md`). Until both allow a viewer's origin, this section has no
  visible effect.

## 6. `share-viewer`: the LCARS artifact viewer

`agent-lcars` owns the viewer: its source, renderers, comment panel, HTML
sandbox page, container image and browser tests live in
[`apps/artifact-viewer`](../apps/artifact-viewer/README.md). `jlapenna/homelab`
deploys that image and owns the Caddy routes, response headers and probes in
front of it (`jlapenna/homelab` `docs/outline.md`). Neither repository keeps a
copy of the other's part.

### 6.1 Address

`https://share.lan.jlapenna.net/share-viewer/?doc=<doc-uuid>&att=<att-uuid>&name=<encoded-name>[&viewer=<slug>]`

Homelab's Caddy redirects that address, with its query, to the same path on
`https://outline.lan.jlapenna.net`. The viewer runs there because it reads files
and comments with the reader's own Outline session and CSRF token. Both
addresses are permanent: documents already contain them.

- `doc`, `att` and `name` together open one attachment. The extension of
  `name` picks the surface (§6.2).
- `doc` without `att`, or with `viewer=outline`, opens the Outline document
  itself.
- `viewer` names an embedded surface. A value the viewer does not know is
  ignored and the extension decides, so an old link never breaks on it.
- `doc` and `att` must be exactly UUIDs; anything else is refused before any
  request. `name` is reduced to one line of plain text. A crafted link can
  therefore add nothing to a comment the reader posts.
- Commenting needs proof that the file belongs to `doc`, because a pin can quote
  the file to everyone who reads that document. Outline does not record an
  attachment's document, so the proof is the document's own content, read as
  Outline's structured nodes: a link, image or embed whose target is this
  viewer's address with exactly this `doc` and `att`, or Outline's
  `attachments.redirect` with this `id`. Text, code and addresses for another
  document prove nothing. Otherwise the file is shown alone, no comments are
  read, and a line says why commenting is off.
- A reader who is signed out goes to Outline's sign-in page.

### 6.2 Surfaces and who owns comments

Every surface is one entry in the registry `apps/artifact-viewer/src/surfaces.ts`,
and every entry must declare `comments`. The viewer decides whether to show any
comment interface from that property alone. It never inspects the shown page or
guesses from its address.

| `comments` | Meaning                                                                              | Surfaces                                                    |
| ---------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `pinned`   | LCARS renders the file and nothing else can comment on it, so LCARS pins comments    | image, PDF, table, JSON, text and diff, 3D model            |
| `own`      | The embedded page has its own comments; LCARS adds none                              | Outline document; any later domain editor that has comments |
| `document` | The file is shown alone and its comments belong on the Outline document it came from | HTML page; a file type with no renderer                     |

For `own` and `document` the viewer shows no comment panel, button, pin or form,
and does not read comments. The header still links to the Outline document.
Adding an embedded provider means adding its entry, including `comments`, and
allowing its origin in the page's `frame-src`; an address is never taken from
the query string.

### 6.3 Pinned comments

Comments are ordinary threaded Outline comments on the parent document, so the
publishing agent hears about them through the document's watch (§4.3) and
answers with `lcars comment`.

- **Anchor wire format.** To survive Outline 1.14 ProseMirror serialization
  without Markdown emphasis or bracket escaping bugs, an anchor is a backticked
  inline-code token (`code_inline`) in the comment's first paragraph:

  ```markdown
  📎 plate.png (attachment 11111111-2222-3333-4444-555555555555) · pixel 420, 180 `lcars-anchor:{"version":1,"kind":"image","label":"pixel 420, 180","details":{"x":420,"y":180}}`

  Tighten the spacing on the header cards.
  ```

  Readers parse the `lcars-anchor:` token in the first paragraph and fall back
  to the first line's label text (`kind: "legacy"`) when it is absent or
  malformed.

- **Attachment key.** `(attachment <uuid>)` after the file name says which file
  a comment is about. The first key in the line counts, for the viewer and
  `lcars artifact feedback` alike. The name comes from the link, so the viewer
  writes a key found inside it with square brackets, and escapes the name and
  label so that they render as exactly their own text.

- **Anchor kinds.** `image` `{ x, y }` in image pixels, `viewport`
  `{ x, y, page }` as fractions of a PDF page, `table`
  `{ row, col, index }`, where `index` counts columns from 0 because names can
  repeat, `json` `{ pointer }`, which writes a key containing `.`, `[` or `]` as
  `["a.b"]`, `line` `{ line }`, `model3d` `{ position: [x, y, z] }`.
  `viewport` without `page` is an old HTML pin; nothing writes it any more.
  Older table pins have no `index` and older pointers no quoted keys; both
  still resolve by name.
- **Threads.** The panel pages through `comments.list`, joins replies by
  `parentCommentId`, and offers reply, resolve and unresolve. Choosing a
  comment's anchor scrolls to that place in the file, clearing a table filter
  that hides it.

### 6.4 Layout

The file is what the reader came for. The viewer follows
[`design/DESIGN.md`](../design/DESIGN.md), in light and dark from the reader's
system setting.

- The header is one row: file name, a link to the Outline document, and, on
  `pinned` surfaces, a Comments button with the count of open threads.
- Below 768px the comment panel starts closed, so the file has the whole
  screen. Opening it splits the height and keeps the file visible; closing it
  returns focus to the button. From 768px the panel starts open beside the file.
- Closing the panel, or placing a pin while writing, keeps what was typed.
- Pinning works with the panel closed: a bar at the bottom names the pinned
  place and opens the comment form.
- Every control is at least 44px on touch, the page never scrolls sideways at
  360px, and everything except placing a pin works from the keyboard.

### 6.5 Isolation

The viewer runs on Outline's origin with the reader's session, so untrusted
content must never run there.

- **Own code only.** Every library is bundled at build time from the lockfile.
  The viewer's own server sends the page's content policy
  (`apps/artifact-viewer/Caddyfile`): no CDN, no inline script or style, and no
  `eval`. The STEP converter needs `eval`, so it runs in a worker whose policy
  allows that and no network access.
- **HTML attachments** render in `<iframe sandbox="allow-scripts allow-forms">`,
  never with `allow-same-origin`, loading a bootstrap page from the cookie-less
  `https://share.lan.jlapenna.net/share-viewer-sandbox/`. That page accepts one
  `{ type: "render-html", html }` message, only from its parent window and only
  from Outline's origin, then stops listening. The document it renders has an
  opaque origin: it cannot read Outline cookies, CSRF tokens or comments, and
  nothing it sends is acted on.
- **Data files** are shown as text. Table cells and headers are escaped before
  the table library sees them.
- **Who may frame it** is Homelab's to say: its edge adds a second policy header
  with `frame-ancestors`, and browsers enforce both.

## 7. Harness integration (`lcars hook`)

`lcars integration install <claude|codex|opencode|agy|pi|all>` keeps the existing
telemetry flusher (`lcars-hook-flush.cjs`, its `events.ndjson` spool, and its
`telemetry-writer` Firestore credentials; see
[hooks-telemetry-design.md](hooks-telemetry-design.md)) **strictly
telemetry-only** — zero outbound Outline API calls and no `Stop` / `SessionEnd`
network drain barriers.

### 7.1 Harness-specific context delivery (preserving Codex trust hashes)

Telemetry hooks (`lcars hook <runtime>`) retain their existing per-event
sync/async configuration in
`apps/telemetry-watcher/src/lib/hook/integration.ts`, remain silent on `stdout`
for `claude`/`codex`, and make no Outline API calls. Model-visible artifact
nudges reuse each harness's existing synchronous channel after a tool call:

| Harness                 | Installed synchronous entrypoint                                                         | Delivery mechanism & required stub change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude Code**         | Existing `lcars hook notice` on `PostToolUse`                                            | Composes pending `[lcars-event]` socket notices and local artifact nudges inside `emitHookNotice` (`apps/telemetry-watcher/src/lib/hook/hook-notice-output.ts`) into a single `{ hookSpecificOutput: { hookEventName, additionalContext } }` payload. Keep the `LCARS_RUN_ID` early-exit guard in `stubScript` so dispatched runners never boot Node.js synchronously on `PostToolUse` (runners receive explicit `lcars artifact publish` instructions in dispatch/job prompts); remove only the `HC_TERMINAL_ID` gate so non-herdr interactive Claude workstations receive artifact nudges. |
| **Codex**               | Existing `lcars hook notice` on `PostToolUse` (command string in `hooks.json` unchanged) | Preserves both Codex's `hooks.json` command string/trust hash (`apps/telemetry-watcher/src/lib/hook/integration.ts`) and the `LCARS_RUN_ID` early-exit gate in `stubScript`, enabling workstation artifact nudges through `emitHookNotice` without adding runner startup overhead.                                                                                                                                                                                                                                                                                                           |
| **Antigravity (`agy`)** | `lcars hook agy <SessionStart\|PreInvocation\|PostToolUse\|Stop>`                        | The stub forwards the JSON that `lcars hook agy` prints and falls back to `{}` on error. `PostToolUse` output cannot carry context, so a nudge found there waits in local hook state and the next `PreInvocation` returns it as an `injectSteps` system message ([hooks-telemetry-design.md §5.4](hooks-telemetry-design.md#54-antigravity-geminiconfighooksjson)).                                                                                                                                                                                                                          |
| **OpenCode**            | `agents/opencode/lcars-telemetry/index.js` in-process plugin                             | Runs `lcars hook notice` for each completed tool, independent of the 15s telemetry snapshot throttle, and adds the result to the running turn with `ctx.session.synthetic` ([hooks-telemetry-design.md §5.3](hooks-telemetry-design.md#53-opencode-agentsopencodelcars-telemetryindexjs)).                                                                                                                                                                                                                                                                                                   |

### 7.2 Privacy-gated detection and platform-level delivery

1. **Subagent and non-matching tool fast-path:** child/subagent invocations and
   non-Outline `PostToolUse` tools exit immediately before running any `git`
   privacy-gate subprocesses (`{}` on `agy`, silent on `claude`/`codex`).
2. **Repository/workspace privacy gate ([hooks-telemetry-design.md §4.1](hooks-telemetry-design.md#41-client-lcars-hook)):**
   `cwd` must resolve to an enrolled repository or configured workspace root in
   the local LCARS allowlist; unadmitted directories are skipped before any
   filesystem `stat`/hashing or emitting artifact pointers.
3. **No heuristic `PostToolUse` file scraping:** `PostToolUse` does not guess
   which intermediate file writes or shell outputs are user deliverables (avoiding
   false positives on internal temp/state files and false negatives on subshell
   scripts). Instead:
   - **Delivered-artifact auto-publishing on `Stop`:** when an admitted
     workstation session completes a turn whose final assistant message links
     local/sandbox files (`sandbox:/mnt/data/...`, `file:///mnt/data/...`,
     `file:///tmp/...`, or markdown links to `/mnt/data/...` or `/tmp/...`),
     `lcars` uses a nonblank `last_assistant_message` first. Otherwise it reads
     the last assistant reply from the OpenCode JSON export or the Claude,
     Codex, Antigravity or Pi JSONL transcript when available. Pi sends
     `Stop` on `agent_settled`. The hook verifies the files on disk, deduplicates by
     `(sessionId, canonicalPath, fingerprint)`, and spawns a detached
     `lcars artifact publish outline --title <title> <files...>` so deliverables
     appear automatically in Outline, `share-viewer`, and LCARS Console without
     nagging or blocking the model.
   - **Deterministic Tier B MCP capture on `PostToolUse`:** captures explicit
     `outline` MCP `create_document` / `update_document` responses returning a
     verified `outline.lan.jlapenna.net` URL.

### 7.3 Automated artifact capture behavior

| Channel                                          | Trigger (post privacy-gate)                                                                                      | Action                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Delivered-artifact auto-publish (`Stop`)**     | The final assistant message links one or more existing local/sandbox files (`/mnt/data/...`, `/tmp/...`).        | Computes `(sessionId, canonicalPath, fingerprint)` (`SHA-256` for `<= 4 MiB`, `(size, mtimeMs)` above `4 MiB`), deduplicates in local state, and spawns a detached, fire-and-forget `lcars artifact publish outline --title <title> <files...>` (isolated from `lcars-hook-flush.cjs`) to publish, register the pointer, and watch comments. |
| **Tier B — Passive MCP capture (`PostToolUse`)** | Tool response from `outline` MCP returning a verified `outline.lan.jlapenna.net` URL (passing §3.3 URL hygiene). | Deduplicates per `(sessionId, canonicalUrl)` in local hook state, then spawns a detached, fire-and-forget `lcars artifact register --source hook-passive ...` (isolated from `lcars-hook-flush.cjs`) and emits a one-line `additionalContext` watch hint if not yet watched.                                                                 |

## 8. Console UI migration and legacy retirement

- **Viewer-agnostic `ArtifactList`:** renders `ArtifactSummary` /
  `ArtifactRecord` items with loading, empty, `403` forbidden, and
  LAN-unreachable states, showing `displayName ?? viewer ?? provider`,
  `v<revision>`, and the feedback and listening of §8.1. Never iframes arbitrary LAN
  URLs inside Console.
- **Console views:** session list row (`apps/console/src/app/session-row.tsx`),
  session detail header (`apps/console/src/app/sessions/[id]/session-header.tsx`),
  Work / GitHub item detail (`apps/console/src/app/item/item-page.tsx`,
  rendering both `/work/[id]` and `/task/<owner>/<repo>/<issue>`), and job
  occurrence detail (`apps/console/src/app/work/jobs/job-presentation.tsx`,
  visually distinct as **External artifacts** alongside existing structured
  Firestore job result artifacts `report.md` / `result.json` from
  [repository-jobs.md](repository-jobs.md)).
- **Historical `share.lan` compatibility:** existing `SessionDoc.artifacts`
  string filenames render through a read-only legacy adapter only for historical
  sessions with no `ArtifactRecord` rows.
- **Retired/narrowed surfaces (once replacement capabilities ship):**
  - `renderJobArtifactInstructions` (`apps/console/src/lib/repository-job-definition.ts`)
    directs jobs to `lcars artifact publish outline` and `lcars artifact publish garage`
    instead of the retired `/usr/local/bin/outline-share`.
  - `share-media` skill (`jlapenna/homegit`) → drops `outline_share.py` upload
    and watch-retry code, narrowing to routing guidance on `lcars artifact`.
  - `~/.claude/settings.json` `.md` `jq` `PostToolUse` hook (`jlapenna/homegit`)
    → removed once four-harness `lcars hook` artifact nudges roll out.

### 8.1 The Artifacts page, new feedback and listening

The Console's **Artifacts** page (`/artifacts`, Developer workspace) lists every
record. A row opens the artifact in its own tool (`viewerUrl`); LCARS has no
viewer of its own for it, and a record with no `viewerUrl` does not open.

**API.** `GET /api/work/v1/artifacts` rows are `ArtifactSummary` plus:

| Field       | Values                        | Meaning                                                                           |
| ----------- | ----------------------------- | --------------------------------------------------------------------------------- |
| `feedback`  | `new`, `none`, `not-reported` | New human feedback, none since the last agent activity, or a tool that sends none |
| `listening` | `watching`, `pending`, `none` | Read at request time from the stored event subscriptions on `watchKey`            |

With no owner filter it takes `feedback=new`, `provider=<slug>` (the tool),
`public=true`, `limit` (default 20, at most 64) and `cursor`. Rows with new
feedback come first, then the most recently updated. `next` is the cursor for
the following page and is absent on the last one; `providers` lists the tools
among the records the caller may see. A repository-bound caller sees only its
repository's records. The Console reads and orders the whole collection for each
page: one small pointer per artifact, with no composite index.

`public=true` keeps artifacts that are on the internet: those with a public
copy, and public items' own records that are not unpublished (§5.3). The page's
**Public copy** column links to the copy and says `Current`, or `Out of date`
with the version it was made from. It is blank without one.

`lcars artifact list --all [--feedback new] [--provider <name>] [--public-only]
[--limit <n>] [--cursor <cursor>]` reads the same list with the operator
credentials.

A `watchKey` is the subscription address as registered, options included.
Listening and feedback compare its object key, so `lcars://hook/x/y?…` and
`hook:x:y` are the same object.

A hook event without `occurredAt` happened when its id was first received; a
retry keeps that time.

**Listening** is `watching` when a subscription on the record's `watchKey` is
active, `pending` when the only ones are still awaiting activation, and `none`
otherwise, including a record with no `watchKey`. It is never copied onto the
record.

**New feedback.** A tool sends feedback when its `watchKey` is
`outline:doc:<uuid>` for a document an agent created, or an object-level hook
key (`hook:<name>:<object>`). Every other record, including an Outline
document LCARS has seen to be someone else's, is `not-reported`. The record
keeps two times, neither returned by the API: the latest human feedback and the
latest agent activity. Feedback is `new` while the first is later than the
second. Each only moves forward, by event time (never later than when the
Console first received the event, even for a publisher whose clock is ahead), so
a late or repeated event never brings back an older state. No
comment is counted and no content is stored.

- **Sets it:** an Outline source report with outcome `accepted`, or a hook event
  on the exact object-level key, whether or not anything is subscribed.
- **Clears it:** an Outline `own-change` report (the agent's reply or edit), or
  a publish (`source: cli`) that creates the artifact or changes its content
  hash or remote revision. A publish of an existing record that sends neither
  clears nothing. LCARS's own "session has ended" comment does not:
  the Console remembers the ID of each such comment it queues and ignores its
  reports.

A mark that cannot be written is logged with the `agent-lcars: artifact`
prefix and does not hold up delivery of the event. A comment that arrives before
the artifact is registered marks nothing. Marking never changes `updatedAt`.

## 9. Alternatives Considered

| Decision                     | Chosen design                                                                                                                 | Rejected alternative(s)                                                                                 | Rejection rationale                                                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Content boundary**         | Zero-content Firestore pointers (`artifacts/{id}`); bytes and comments stay in LAN services                                   | Store artifact bytes, prose summaries, or comment mirrors in Firestore                                  | Duplicates LAN backup/auth surfaces, risks leaking private repo/personal content into GCP, and drifts from Outline/Garage truth.                                          |
| **Firestore layout**         | Top-level `artifacts/{id}` collection keyed by `SHA-256(uri)` with a bounded `usedBy` list                                    | Subcollections under `sessions/{id}/artifacts` and `work/{id}/artifacts`                                | Splits queries across three parent collections (`session`, `work`, `github`), complicates `jobOccurrence` lookups, and requires duplicate security/index definitions.     |
| **Watch state ownership**    | Single source of truth in `agent-event-subscriptions` (with `pending` Outline verification in `subscribe` + `observeOutline`) | Mirror `watchState` / `subscriptionId` on `ArtifactRecord` or sleep in a 15s CLI polling loop           | Mirrored watch fields go stale on `lcars watch`/`unwatch`; client polling adds latency and leaves direct `lcars watch` callers with the same `503` race.                  |
| **Anchor storage**           | Inline-code `lcars-anchor:{...}` token inside Outline ProseMirror comments                                                    | Separate LCARS annotation database or HTML comments in Markdown                                         | Separate DB violates zero-content boundary and disconnects pins from Outline's comment UI; HTML comments are stripped by ProseMirror.                                     |
| **Untrusted HTML isolation** | Cookie-less `share.lan.jlapenna.net` opaque-origin sandbox + one-shot `postMessage` load + host overlay                       | `srcdoc` iframe with no page-level CSP on Outline's origin, or iframe-to-parent `pick` RPC              | `srcdoc` inherits parent CSP, forcing Outline's authenticated origin to drop CSP; untrusted `pick` RPC expands XSS/spoofing surface without solving scroll safely.        |
| **Harness publishing**       | Synchronous zero-network `PostToolUse` nudges + explicit in-turn `lcars artifact publish`                                     | Background auto-upload queue coupled into `lcars-hook-flush.cjs` with `Stop`/`SessionEnd` drain barrier | Mixes `OUTLINE_AGENT_API_KEY` into the `telemetry-writer` flusher, conflicts with Codex's 3s `SessionEnd` kill cap, and strands confirmed URLs after the final tool call. |
| **Provider extensibility**   | Open `provider`/`viewer` slugs + `lcars artifact register` + `?viewer=<slug>` URL seam                                        | OS-level `artifact-providers.d/*.json` manifest discovery, compiled cache, and `execFile` plugin IPC    | YAGNI with only two built-in providers (`outline`, `garage`) and zero external viewers needing auto-routing today.                                                        |

## 10. Risks, Limits & Mitigations

| Risk or limit                                         | Impact                                                                                                                                              | Mitigation                                                                                                                                                                                                                                                              |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Unbounded Firestore growth / runaway loops**        | A noisy agent or passive MCP hook could flood `artifacts/{id}` or exceed the 64 KiB local socket frame limit.                                       | Server enforces `MAX_ARTIFACTS_PER_SESSION = 64`, `MAX_ARTIFACTS_PER_WORK = 64`, `MAX_ARTIFACTS_PER_GITHUB_ANCHOR = 64` (`409 Conflict`), caps `ArtifactRecord` at `<= 32 KiB` UTF-8 (`<= 32` file entries), and dedupes Tier B spawns per `(sessionId, canonicalUrl)`. |
| **Pending Outline subscription authorization bypass** | A caller subscribing to a non-agent-created human Outline doc could receive private comment events before Pike responds.                            | `routeEvent` strictly blocks delivery to `pending` subscriptions until `observeOutline` confirms `agentCreated === true`; `pending` entries count against existing session/work subscription caps and expire after a 5-minute TTL.                                      |
| **Credential leakage via signed URLs**                | Presigned Garage S3 URLs or tokenized links stored in Firestore would expose bearer credentials in Console/API responses.                           | Both CLI and server reject URLs with userinfo or credential/presigned query parameters with `400` (never silently stripping).                                                                                                                                           |
| **Cross-origin sandbox XSS / auth redirect**          | An opaque-origin iframe cannot send Authelia cookies and must not read Outline session cookies or accept untrusted `postMessage` frames.            | Homelab serves the static sandbox bootstrap page without Authelia auth and pinned to Outline via `frame-ancestors`; sandbox verifies `event.origin` and `event.source === window.parent` and accepts only a single `postMessage` load.                                  |
| **Human-edit overwrites across resumed runs**         | A resumed Work run on a new ephemeral runner lacks local CLI state and could overwrite human edits in Outline.                                      | Store `remoteRevision` and `contentSha256` of the last agent write on the artifact's one `ArtifactRecord`; `--replace` fails closed on revision mismatch or missing prior `remoteRevision` unless `--force-replace` is passed.                                          |
| **Hook latency / `PostToolUse` timeout**              | Hashing large files or spawning `git` on every tool call could breach Codex/Claude hook timeouts.                                                   | Fast-path exit on non-matching tool names before the privacy gate; cap synchronous SHA-256 hashing at `4 MiB` (falling back to `(size, mtimeMs)`).                                                                                                                      |
| **Isolated HTML scroll offset**                       | Parent `#overlay` cannot inspect an opaque-origin iframe's scroll position, so `viewport` pins shift if the user scrolls inside an HTML attachment. | Documented as a known v1 trade-off of strict CSP isolation; interactive multi-section documents should use native Outline prose or a dedicated native renderer.                                                                                                         |

## 11. Detailed Implementation Plan

Each phase ships as a self-contained, verifiable pull request (or pair of PRs
when spanning repositories) in sequence. This is the plan as built; §3–§4 are
the current contract where they differ (record IDs, indexes and owner queries).

### Phase 1 — Pointer contract, store, dual-path routes, socket, pending Outline watch & Console UI (`jlapenna/agent-lcars`)

**File changes:**

| Action | Path                                                                                                                                                                                                                                          | Purpose                                                                                                                                                                                                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create | `libs/work/src/artifacts.ts`                                                                                                                                                                                                                  | Pure Zod schemas (`ArtifactOwner`, `ArtifactFileEntry`, `ArtifactUpsertInput`, `ArtifactRecord`, `ArtifactSummary`), URL hygiene validator, ID helper, and `<= 32 KiB` size check (zero Firestore imports).                                                                                                                |
| Modify | `libs/work/src/index.ts`, `libs/work/src/contract.ts`, `libs/work/src/agent-events.ts`                                                                                                                                                        | Re-export artifact schemas, register Work API artifact routes in the oRPC contract, and add `status: 'active' \| 'pending'` + `pendingExpiresAt?: string` to `AgentEventSubscription` / `AgentEventSubscriptionView`.                                                                                                      |
| Modify | `docs/api/work-v1.openapi.json` (regenerated via `pnpm run work:openapi`)                                                                                                                                                                     | Regenerate the OpenAPI schema and verify with `pnpm exec tsx tools/work-openapi.mts --check`.                                                                                                                                                                                                                              |
| Create | `apps/console/src/lib/artifacts-store.ts`                                                                                                                                                                                                     | Server-only (`import 'server-only'`) Firestore store on the `dispatch_controller` database with transactional upsert, per-owner 64-item cap, list, and point-lookup queries.                                                                                                                                               |
| Create | `apps/console/src/lib/artifacts-router.ts`                                                                                                                                                                                                    | Dedicated oRPC routers for `/events/artifacts`, `/runs/{runId}/artifacts`, and `/artifacts` + `/artifacts/{id}` (mounted outside `workRouter`'s `operator` middleware so Auth.js Console viewers without `work.operator` are authorized directly).                                                                         |
| Modify | `apps/console/src/lib/work-authorization.ts`, `apps/console/src/app/api/work/v1/[[...rest]]/route.ts`                                                                                                                                         | Add `GET /artifacts` and `GET /artifacts/{id}` to `repositoryBoundOperations`; wire the artifacts handlers and `withNoStore` into `[[...rest]]/route.ts`.                                                                                                                                                                  |
| Modify | `apps/console/src/lib/agent-event-store.ts`, `apps/console/src/lib/agent-event-subscriptions-router.ts`, `apps/console/src/lib/agent-event-routing.ts`, `apps/console/src/lib/outline-event-source.ts`                                        | Persist `pending` Outline subscriptions (5-min TTL), block delivery to `pending` subscriptions in `routeAgentEvent` / `routeAgentEventToSubscriptions`, and activate/revoke matching `outline:doc:<documentId>` subscriptions on `observeOutline`.                                                                         |
| Modify | `infra/terraform/main.tf`                                                                                                                                                                                                                     | Add the 3 initial `google_firestore_index` resources on `artifacts` (`(owner.kind, owner.host, owner.sessionId, updatedAt desc)`, `(owner.kind, owner.workId, updatedAt desc)`, `(jobOccurrence, updatedAt desc)`) and Firestore TTL field config on `agentEventSubscriptions` (`pendingExpiresAt`) if TTL expiry is used. |
| Modify | `apps/telemetry-watcher/src/lib/events/local-protocol.ts`, `apps/telemetry-watcher/src/lib/events/local-socket-server.ts`, `apps/telemetry-watcher/src/lib/events/subscribe-forwarder.ts`                                                     | Add `version: 1` `artifact-upsert`, `artifact-list` (`limit <= 64`), and `artifact-get` ops and forward them to `/api/work/v1/events/artifacts`.                                                                                                                                                                           |
| Create | `apps/console/src/components/artifact-list.tsx`                                                                                                                                                                                               | Viewer-agnostic `ArtifactList` component (loading, empty, `403`, LAN-unreachable states; badge `displayName ?? viewer ?? provider`; `v<revision>`; live watch badge showing `watching` / `pending` from active subscriptions; no arbitrary LAN iframes).                                                                   |
| Modify | `apps/console/src/app/session-row.tsx`, `apps/console/src/app/sessions/[id]/session-header.tsx`, `apps/console/src/app/item/item-page.tsx`, `apps/console/src/app/work/jobs/job-presentation.tsx`, `apps/console/src/app/artifact-viewer.tsx` | Wire `ArtifactList` into all 4 views (preserving read-only legacy `SessionDoc.artifacts` fallback when no `ArtifactRecord` rows exist).                                                                                                                                                                                    |

**Concrete Phase 1 contracts:**

- **Field & ID rules (`libs/work/src/artifacts.ts`):**
  - `provider`, `viewer`: `^[a-z][a-z0-9-]{0,31}$`; `displayName`: `1..64` chars;
    `externalId`: `1..384` chars matching `^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,383}$`
    (no `..`); `title`: single-line `1..256` chars; `remoteRevision`: optional
    `integer | string`; `files`: `<= 32` entries; `id`: full 64-char hex
    `SHA-256(JSON.stringify([ownerIdentityKey, uri]))`; size bound:
    `Buffer.byteLength(JSON.stringify(record), 'utf8') <= 32768`.
  - **URL hygiene denylist (case-insensitive query parameter names rejected with `400`):**
    `x-amz-*`, `awsaccesskeyid`, `signature`, `sig`, `token`, `access_token`,
    `api_key`, `apikey`, `key`, `secret`, `auth`, `credential`.
- **HTTP route envelopes:**
  - `POST /api/work/v1/events/artifacts` → `{ artifact: ArtifactSummary }`;
    `GET /api/work/v1/events/artifacts?sessionId=<id>&limit=<1..64>` →
    `{ artifacts: ArtifactSummary[] }`;
    `GET /api/work/v1/events/artifacts?sessionId=<id>&id=<artifactId>` →
    `{ artifact: ArtifactRecord | null }`.
  - `POST /api/work/v1/runs/{runId}/artifacts` →
    `{ artifact: ArtifactSummary, canWatch: boolean }`;
    `GET /api/work/v1/runs/{runId}/artifacts?limit=<1..64>` →
    `{ artifacts: ArtifactSummary[] }`;
    `GET /api/work/v1/runs/{runId}/artifacts?id=<artifactId>` →
    `{ artifact: ArtifactRecord | null }`.
  - `GET /api/work/v1/artifacts?workId|jobOccurrence|(repo&issue)|(host&sessionId)&limit=<1..64>`
    → `{ artifacts: ArtifactSummary[] }`;
    `GET /api/work/v1/artifacts/{id}` → `{ artifact: ArtifactRecord }`.
- **Pending Outline subscriptions:** `list` returns `pending` subscriptions with
  `status: 'pending'` (ignoring expired ones); `subscribe` replaces an expired
  `pending` record in place and returns an unexpired one idempotently;
  `AgentEventSubscriptionStore` adds `activatePendingOutline(documentId)` and
  `revokePendingOutline(documentId)` called by `observeOutline`.

**Verification:** unit, store, router, socket, and component tests verifying
single `403` anti-enumeration, `409` per-owner cap, repository-bound OIDC `403`
on repo-less/foreign-repo rows, Auth.js viewer point-lookup auth, presigned-URL
`400`, `> 32 KiB` rejection, concurrent revision upsert, pending Outline
`subscribe` → active/revoked/expired & blocked-delivery, and all 4 Console
views.

---

### Phase 2 — `lcars artifact` CLI, `outline`/`garage` adapters & `feedback` (`jlapenna/agent-lcars`)

**File changes:**

| Action          | Path                                                                                                                                                                                                                                                                                                    | Purpose                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create          | `apps/telemetry-watcher/src/lib/artifact/artifact-command.ts`, `apps/telemetry-watcher/src/lib/artifact/transport.ts`, `apps/telemetry-watcher/src/lib/artifact/outline-adapter.ts`, `apps/telemetry-watcher/src/lib/artifact/garage-adapter.ts`, `apps/telemetry-watcher/src/lib/artifact/feedback.ts` | Implement `lcars artifact publish\|feedback\|register\|list\|get`, workstation/runner transport resolution, Outline & Garage adapters, and feedback envelope reconstruction. |
| Modify          | `apps/telemetry-watcher/src/lib/session-title-annotation-command.ts`                                                                                                                                                                                                                                    | Dispatch `lcars artifact ...` in the `lcars` CLI bundle.                                                                                                                     |
| Modify          | `apps/console/src/lib/repository-job-definition.ts`                                                                                                                                                                                                                                                     | Cut over `renderJobArtifactInstructions` from `outline-share` to `lcars artifact publish outline` and `lcars artifact publish garage`.                                       |
| Modify / Delete | `apps/runner-autoscaler/runner-image/Dockerfile`, delete `apps/runner-autoscaler/runner-image/runtime/outline-share.py`                                                                                                                                                                                 | Retire `/usr/local/bin/outline-share` from the runner image.                                                                                                                 |

**Concrete Phase 2 contracts:**

- **Transport & auth precedence:** if `LCARS_RUN_ID` + `LCARS_RUN_TOKEN` +
  `LCARS_API_URL` are set, use `/api/work/v1/runs/{runId}/artifacts`; else if
  `LCARS_EVENTS_SOCKET` is reachable, use the local Unix socket for the active
  session; for operator cross-session queries (`list --work`, `--job`, `--host`),
  use `LCARS_API_URL` + operator bearer token (`LCARS_API_TOKEN` / `work.operator`).
- **`contentSha256` & Outline body format:** for `outline`, `contentSha256` is
  the SHA-256 of the UTF-8 document Markdown text submitted to Outline (matching
  `documents.info`'s `data.text` for conflict comparison). When `[FILE...]`
  includes one or more `.md` / `.markdown` files (whether alone, alongside
  `--summary` / `--summary-file`, or mixed with images/other files), their
  contents are inlined directly into the document body (stripping a leading
  `# <heading>` that duplicates the title and splitting `**...**` bold spans
  around inline code spans outside fenced code blocks) rather than uploaded as
  file attachments; non-Markdown files upload via Outline `attachments.create` and
  append/embed links (`share.lan.jlapenna.net/share-viewer/?doc=<doc>&att=<att>&name=<encoded>[&viewer=<slug>]`)
  below the prose body.
- **`--since <cursor>` semantics:** `cursor` is `"<updatedAt>|<id>"` (or `""`
  when `threads` is empty). A thread is included when its latest message
  `updatedAt` or resolution timestamp sorts lexicographically after `cursor`, and
  matching threads are returned in full (root + all replies).
- **Garage adapter:** `externalId` is `<bucket>/<prefix>` (prefix matching
  `^[A-Za-z0-9._/-]+$`, no `..` or leading `/`). Runs
  `rclone copy --immutable --config <rclone-config> <src> garage:<bucket>/<prefix>`
  and populates up to 32 `files[]` entries (`name`, `bytes`, `sha256`, `mimeType`)
  from local file stat/hash before upload without writing any manifest object to
  Garage.

**Verification:** automated tests verifying Outline 1.14 ProseMirror
`code_inline` anchor round-trip, `> 100`-comment out-of-order `parentCommentId`
thread join, `--since` cursor filtering, cross-runner and missing-revision
`--replace` refusal, custom `--provider`/`--viewer`/`--display-name` `register`,
and Garage `eval-history` refusal + `> 32`-file no-bucket-mutation.

---

### Phase 3 — `share-viewer` v2 collaborative review & CSP isolation (`jlapenna/homelab`)

_Superseded by [Phase 5](#phase-5--the-viewer-becomes-an-lcars-app-jlapennaagent-lcars--jlapennahomelab):
the static pages below are the ones it replaces. §6 is the current contract._

**File changes (`jlapenna/homelab`):**

| Action          | Path                                        | Purpose                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modify          | `caddy/Caddyfile`, `docs/outline.md`        | Serve static `/share-viewer-sandbox/` on `share.lan.jlapenna.net` before Authelia `forward_auth` with `Content-Security-Policy: frame-ancestors https://outline.lan.jlapenna.net`; add strict page-level CSP header on `outline.lan.jlapenna.net/share-viewer/`.                                                                                                             |
| Create          | `caddy/www/share-viewer-sandbox/index.html` | Minimal static bootstrap page verifying `event.origin === "https://outline.lan.jlapenna.net"` and `event.source === window.parent`, emitting `{ type: "sandbox-ready" }`, and rendering a single `{ type: "render-html", html }` payload.                                                                                                                                    |
| Modify          | `caddy/www/share-viewer/index.html`         | Load untrusted HTML via `<iframe sandbox="allow-scripts allow-forms" src="https://share.lan.jlapenna.net/share-viewer-sandbox/">`, add paginated `comments.list` thread sidebar with `parentCommentId` replies and resolve/unresolve, and read/write `code_inline` `lcars-anchor:` tokens for existing built-in renderers (`viewport`, `image`, `table`, `json`, `model3d`). |
| Create / Modify | `tests/test_share_viewer.py`                | Browser verification tests.                                                                                                                                                                                                                                                                                                                                                  |

_Scope note:_ additional renderers (`pdf`, `lines`, `media`) ship in follow-up
PRs in `jlapenna/homelab` after Phase 3 core review and CSP isolation land.
Concrete per-renderer `details` schemas (`viewport: { x, y }`,
`image: { x, y, w?, h? }`, `table: { row, col? }`, `json: { pointer }`,
`model3d: { position: [x,y,z], normal?: [x,y,z] }`) are validated against
[artifact-feedback-v1.schema.json](schemas/artifact-feedback-v1.schema.json).

**Verification:** browser tests in `jlapenna/homelab` verifying page-level CSP
on Outline origin, Authelia-free sandbox load, untrusted HTML isolation from
cookies/comments, single-load origin check, `code_inline` anchor round-trip
with `lcars artifact feedback`, and in-thread rendering of `lcars comment`
replies.

---

### Phase 4 — 4-harness `lcars hook` context & passive capture (`jlapenna/agent-lcars` + `jlapenna/homegit`)

**File changes:**

| Action          | Path                                                                                                                                                                    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modify          | `apps/telemetry-watcher/src/lib/hook/integration.ts`                                                                                                                    | Keep `[ -z "${LCARS_RUN_ID:-}" ]                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |     | exit 0`and Codex's`hooks.json`command string unchanged; remove`HC_TERMINAL_ID`gate on Claude's`notice`branch; update`stubScript('agy')`to forward`lcars hook agy`JSON stdout; bump`INTEGRATION_VERSION`. |
| Modify          | `apps/telemetry-watcher/src/lib/hook/hook-command.ts`, `apps/telemetry-watcher/src/lib/hook/hook-notice-output.ts`, `apps/telemetry-watcher/src/lib/hook/hook-state.ts` | Read `PostToolUse` stdin in `lcars hook notice`, fast-path exit on non-matching tool names before the privacy gate, capture Tier B `outline` MCP pointers independently of `lcars-events-agent` socket availability, store bounded deduplication entries (`<= 256` LRU entries per session in `hook-state.ts`), publish delivered artifacts linked from the final assistant message on `Stop` (`artifact-hook.ts`), and compose pointer hints with socket notices in `emitHookNotice` (keeping receipt confirmation scoped only to socket notices). |
| Modify          | `agents/opencode/lcars-telemetry/index.js`, `apps/telemetry-watcher/src/lib/hook/opencode-plugin-source.ts`                                                             | Update both in lockstep (required by `integration.spec.ts`) to evaluate normalized `ToolCompleted` events outside the 15s telemetry throttle and inject nudges via the OpenCode plugin context hook.                                                                                                                                                                                                                                                                                                                                                |
| Modify / Delete | `jlapenna/homegit`: `skills/share-media/SKILL.md`, `.claude/settings.json`                                                                                              | Narrow `share-media` to `lcars artifact` routing guidance and remove the legacy `.md` `jq` `PostToolUse` hook.                                                                                                                                                                                                                                                                                                                                                                                                                                      |

**Concrete Phase 4 rules:**

- **Delivered-artifact roots (`Stop`):** no extension filter. Publishes any
  regular, non-symlink file linked from the final assistant message whose
  `realpath` is under `/mnt/data/`, `/tmp/` or `$TMPDIR`; `.git`, `.claude`,
  `.codex` and `.gemini` paths are rejected.
- **Tier B Outline MCP matching:** matches tool names ending in
  `create_document` or `update_document` (e.g. `mcp__outline__*`) whose JSON
  response contains a verified `https://outline.lan.jlapenna.net/doc/...` URL
  and `id`/`title`, spawning detached `lcars artifact register --source hook-passive --provider outline --external-id <id> --title <title> <url>`
  (isolated from `lcars-hook-flush.cjs`). Both values are repeated to the model,
  so the URL is cut to its document slug and an `id` that is not a UUID is
  refused.

**Verification:** execution tests of generated hook-wrapper scripts inspecting
`stdout` across all 4 harnesses, Codex `hooks.json` command-string invariance
test, runner `LCARS_RUN_ID` early-exit test, unadmitted-repo privacy rejection
test, `> 4 MiB` fallback hash test, telemetry flusher isolation check,
`integration.spec.ts` OpenCode source parity test, and deduplicated nudge /
Tier B spawn tests.

---

### Phase 5 — The viewer becomes an LCARS app (`jlapenna/agent-lcars` + `jlapenna/homelab`)

Three changes, in this order, so the viewer keeps working between them:

1. `jlapenna/agent-lcars`: `apps/artifact-viewer`, its image and its tests (§6).
2. `jlapenna/homelab`: publish `agent-lcars/artifact-viewer` with the other
   Agent LCARS consumer images and run it on the edge host. No route changes.
3. `jlapenna/homelab`: once that container is healthy, route `/share-viewer/`
   and `/share-viewer-sandbox/` to it and delete the static pages.

**Verification:** browser tests in `apps/artifact-viewer` cover each renderer,
both comment-ownership cases, the sandbox's isolation and the 360px layout
against a stubbed Outline API; Homelab's edge tests cover headers, redirects and
framing; after each deploy, the live routes answer.

---

### Follow-up Consumer Integration — Domain editors (`jlapenna/x1c`, `jlapenna/labels`)

Out of scope for the `agent-lcars` PR sequence above; once Phase 2 ships, each
domain repository adds a lightweight registration call in its own PR:

- `jlapenna/x1c`: invoke
  `lcars artifact register <viewerUrl> --title "<text>" --provider x1c --display-name "X1C Workshop" --watch hook:x1c`.
- `jlapenna/labels`: invoke
  `lcars artifact register <viewerUrl> --title "<text>" --provider labels --display-name "Label Editor" --watch hook:labels`.
- **Verification:** workstation session test in each repo confirming Console
  displays the `displayName` badge and `hook:<service>` wakes the session.

### Follow-up — Ovis viewer panel (`jlapenna/agent-lcars`, Ovis, `jlapenna/homelab`)

§5.5 is three independent changes that only show a viewer once all are live:

- `jlapenna/agent-lcars`: `lcars artifact publish outline` and
  `lcars artifact register` send the §5.5 request (`ovis-panel.ts` beside the
  artifact command), with `--no-open`.
- Ovis: a per-PC list of site origins its windows frame themselves, so a
  `profile: "viewer"` request for a listed origin is accepted.
- `jlapenna/homelab`: Caddy lets the Ovis origin frame Outline, the
  `share-viewer` page and the share sandbox origin.
- **Verification:** unit tests for the request, gate and refusal handling; on
  a workstation, a publish from an Ovis pane against an Ovis that does not
  list the origin opens nothing and exits `0`; once Ovis and Homelab allow the
  origin, the same publish shows the Outline document beside the pane.

## 12. One-time merge to one record per artifact

Records written before the ID depended only on `uri` have no `usedBy` and are
not listed. The Console merges them by itself: each maintenance tick (no new
schedule) runs `mergeLegacyArtifacts`, which reads the collection in ID order in
batches of 50 and stops starting batches after ten seconds. No operator runs a
command.

A write, and a by-id read that names the `uri` (the optional `uri` query on the
host and run read routes, sent by `publish outline --doc`), first runs the same
transaction for that `uri`, so authorization, the watch handoff and append see
the earlier history before the sweep reaches it.

For each `uri` with a legacy record, one transaction:

- keeps the most recently updated record (a passive capture only when there is
  no other), filling what it lacks from the older ones;
- takes `files` and `totalFiles` from the latest publish, even when that
  publish had none;
- takes `repository` from the oldest record, absent if that one had none;
- puts every record's owner and job occurrence into `usedBy`; and
- writes the record under the `uri` ID and deletes the others.

A merged record over the 32 KiB bound is not written: its old records are kept,
the `uri` is logged and a write to it is refused (`400`).

The position is stored in `artifact-merge/one-record`, so an interrupted merge
resumes, and repeating any step changes nothing. A pass that merged something or
had a failure is followed by another; the first pass with neither marks the
merge done, and later ticks only read that document. The Console logs
`agent-lcars: artifact merge` start, progress, completion (with the count of
records left unmerged) and failure. A failure never fails the maintenance tick.
Step 3 of #4597 removes this code once the completion log is seen in
production.
