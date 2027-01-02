# Console API

Every Console view has an HTTP interface under `/api/work/v1`, so an agent or a
script can read what a page shows and act on the Inbox without a browser. The
page and the API share one loader: a figure that differs between them is a bug.

[`api/work-v1.openapi.json`](api/work-v1.openapi.json) is the generated schema.
[`console-information-architecture.md`](console-information-architecture.md)
owns what each view shows, and [`OPERATIONS.md`](../OPERATIONS.md) owns how a
caller authenticates.

## Who may call it

`/inbox` and `/views` carry what an admin sees in the Console, including
session transcripts and spend.

- A **browser session** needs a login on the current admin list, as the pages
  do.
- A **bearer caller** needs the `console.admin` scope. `work.operator` alone is
  refused, so automation that dispatches work cannot read the Console. Four
  principals hold it: `svc:work-reader`, which the maintainer's Google account
  alone may impersonate; `svc:lcars-admin-job`, the runs of an
  [administrative job](repository-jobs.md#administrative-jobs);
  `svc:lcars-review-job`, the runs of a read-only
  [review job](repository-jobs.md#review-jobs); and `svc:oncall-retro-job`,
  whose dedicated profile grants Console reads without Work or Inbox mutation
  authority.
- Every other run token and repository-bound identities (GitHub Actions) are
  refused.

A caller without credentials gets 401; an authenticated one without access gets 403.

`console.admin` also reads what the Work pages show: `GET /items`,
`/items/{id}`, `/issues`, `/issues/source` and `/jobs` with its occurrences.
The `/jobs` reads also need the `goose` pipeline grant, which
`svc:oncall-retro-job` does not hold, and keep the caller's repository limits.
Changing any of them needs `work.operator`.

Every Inbox change also needs `work.operator`, and an answer is admitted under
the caller's own pipeline grants. A cookie caller must send the Console's
`Origin`.

## Artifacts

The `/artifacts` page reads `GET /artifacts` with no owner filter, so it is a
resource of its own rather than a view. Its filters, fields and paging are in
[artifacts.md](artifacts.md#81-the-artifacts-page-new-feedback-and-listening).
It follows that route's own callers (a browser session or `work.operator`), not
the `console.admin` rule above. `GET /views` lists it.

## Views

`GET /views` lists every Console view with the API path that serves it. Work,
Schedules, Workflows, Jobs and Issue sources already have their own resources;
the list points to them.

| Path                                  | Page                           | Filters                                                                    |
| ------------------------------------- | ------------------------------ | -------------------------------------------------------------------------- |
| `/views/bridge`                       | `/`                            | `repo`, `agent`, `q`                                                       |
| `/views/agents`                       | `/agents`                      | `agent`, `q`                                                               |
| `/views/sessions`                     | `/sessions`                    | `days`, `source`, `repo`, `agent`, `issue`, `q`, `host`, `limit`, `cursor` |
| `/views/sessions/{id}`                | `/sessions/<id>`               |                                                                            |
| `/views/sessions/{id}/files`          | none                           |                                                                            |
| `/views/sessions/{id}/files/{name}`   | none                           |                                                                            |
| `/views/transcript-search`            | none                           | `q`, `days`, `repo`, `agent`, `host`, `kind`, `tool`, `limit`              |
| `/views/shuttlebay`                   | `/shuttlebay`                  | `repo`, `agent`, `q`                                                       |
| `/views/costs`                        | `/costs`                       | `days`, `source`, `repo`, `agent`, `issue`, `q`                            |
| `/views/performance`                  | `/work/performance`            |                                                                            |
| `/views/settings`                     | `/settings`                    |                                                                            |
| `/views/tasks/{owner}/{repo}/{issue}` | `/task/<owner>/<repo>/<issue>` |                                                                            |

Each answers `{ view, observedAt, warnings, data }`. `data` is the page's view
model: it follows the page and is not a versioned schema. `warnings` holds the
same notes the page's banner shows. A source that could not be read is absent
from `data` or named in `warnings`, never reported as zero.

A filter value the page would ignore is refused with 400 here. A script that
misspells a repository must not receive every repository.

`/views/sessions` returns the newest 100 sessions by default and 500 at most,
with `total` for the whole match. When there are more, `next` holds the `cursor`
for the following page; send the same filters with it. `repo` takes any
repository here, because hosts archive sessions from repositories LCARS does not
watch, and `host` takes a host's name, or `runner`. A session's `transcript` says whether the
session archive holds it: `available` with `expiresAt`, `expired` or `deleted`.
It is absent for a session that was never archived there.

`/views/sessions/{id}` returns the latest
transcript page. Views are read-only, except for deleting a
transcript and asking a host for a newer one.

`/views/sessions/{id}/files` lists the files the
[session archive](../apps/telemetry-watcher/README.md#session-archive) keeps for
a session: `{ main, uploadedAt, expiresAt, files: [{ name, bytes }] }`, where `main` names
the transcript. A runner session's resumable copy is listed too. A Claude Code
subagent lists only its own transcript, because its other files belong to its
parent. The answer is 404 for a session that was never archived or whose files
expired, and 410 for a deleted one.

`POST /views/sessions/{id}/transcript` asks a local session's host to upload the
session now, if it has activity newer than the archived copy. It answers
`{ host, uploadedAt }`: `host` is absent when nothing was asked, and `uploadedAt`
is the present copy's time. A new copy has arrived when `uploadedAt` in the list
of files changes. A session is asked for once a minute at most.

`/views/sessions/{id}/files/{name}` answers with that file itself, streamed, as
an attachment. `X-LCARS-File-Bytes` holds the file's size. The Console's host
cuts a response off at about 32 MiB, so fetch a larger file in parts with
`Range: bytes=<start>-<end>`, both included. A part is a 206, and its `ETag`
changes when the file is replaced. Other forms of `Range` are ignored.
Transcripts are private: the archive removes known secrets, not everything
sensitive.

`DELETE /views/sessions/{id}/transcript` deletes every archived file of a
session and its Claude Code subagents, and answers `{ files }`, how many there were. It also
needs `work.operator`. The Console cannot change session entries, so it answers
409 unless the entry is already marked as deleted, which
[`lcars session delete`](../apps/telemetry-watcher/README.md#reading-and-deleting)
does first. Repeating it is safe.

`/views/transcript-search` searches the text of archived sessions
([transcript search](transcript-search.md)). `q` is required. `kind` and `tool`
narrow the passages, `days` is 30 by default and 90 at most, and `limit` is 10
sessions by default and 50 at most. `data` is `{ sessions }`, best first. Each
has `sessionId`, `title`, `lastActivityAt`, `agent`, `source`, `host`, `repo` and
up to three `passages`: `{ kind, tool, at, subagent, excerpt }`. It answers 503 when the
index cannot be read. `repo` is checked against the session's entry, after the
best 200 sessions are found.

## Inbox

An Inbox item is named by `item`, the value of the page's `?item=`:
`owner/repo#123`, `work:<id>` or `session:<id>`. Percent-encode it in a query.

| Request                | Effect                                                      |
| ---------------------- | ----------------------------------------------------------- |
| `GET /inbox`           | The queue, filtered and sorted as the page does             |
| `GET /inbox/item`      | One item with its whole question or report                  |
| `POST /inbox/answer`   | Answer a parked question, or follow up on a report          |
| `POST /inbox/snooze`   | Hide an item until a time, or until it changes              |
| `POST /inbox/unsnooze` | Show it again                                               |
| `POST /inbox/resolve`  | Clear a GitHub item's `status:needs-human` without replying |

**List.** `reason` is `decisions` (the default, everything but finished
reports), `all`, or one reason such as `needs-human` or `report-ready`. `repo`,
`agent`, `window` (`1h`, `24h`, `7d`), `q` and `sort` (`priority`, `newest`,
`oldest`) match the page's controls. `snoozed` is `exclude` (default), `include`
or `only`. `complete: false` means a source could not be read in full: an empty
list is then unknown, not empty. Reading or changing an item whose source could
not be read answers 503, never 404.

Each item carries `signature`, which changes whenever the item does, `runId`
when a parked run asked the question or wrote the report, and `actions`, the changes this caller can make
to it.

**Answer.** Send `runId` from the item and either `text` or `choice`, the label
of one of the offered choices. A decision that has moved on is refused with 409.
Repeating the same answer returns the original receipt; a different answer to
the same run is refused. `fresh: true` starts a new session instead of resuming.
`GET /inbox/item` marks an item that waits on a form with `awaitingForm: true`;
it offers no `answer` action and is answered through `POST /interactions`.

**Snooze.** `minutes` is 15, 60, 1440 or 10080. A stale `signature` is refused
with 409. Dismissing a report is a 10080-minute snooze, as on the page.
Snoozes are personal. A bearer caller acts on the maintainer's, so they show in
the maintainer's Inbox.

**Not offered.** A change made with a person's own GitHub authorization (merge,
approve, public comment) needs that person's browser session; use `gh`. Local
sessions are listed and can be snoozed, but typing into a workstation terminal
stays with a signed-in admin.

## Example

```bash
token=$(gcloud auth print-identity-token \
  --impersonate-service-account=work-reader@agent-lcars.iam.gserviceaccount.com \
  --audiences=agent-lcars-work --include-email)
api=https://lcars.jlapenna.net/api/work/v1
curl -sS -H "Authorization: Bearer $token" "$api/inbox"
curl -sS -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"item":"work:<id>","runId":"work:<id>/r1","choice":"Ship it"}' \
  "$api/inbox/answer"
```
