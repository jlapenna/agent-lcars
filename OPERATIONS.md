# Operations

## Work API access

The production Work API is `https://lcars.jlapenna.net/api/work/v1`.
Use application routes for routine maintenance. The generated
[OpenAPI contract](docs/api/work-v1.openapi.json) omits some routes served
directly by the handler, including `GET /costs/budget` (below), `GET /jobs`,
`GET /credentials/sets`, `GET /runs/{runId}/control` and
`GET /views/sessions/{id}/files/{name}`.

The server also checks constraints beyond the generated request schemas.
For `createItem`, each fallback pipeline must be unique and differ from the
primary pipeline. The JSON string for `spec.description`, including quotes
and escapes, must fit in 253,952 UTF-8 bytes. For `createWorkflow`, supply
[one execution choice per step](docs/workflows.md) even though the schema
only marks `key` as required.

Console admin status and Work authorization are separate. An authenticated
admin can still receive `401` with `work.operator or work.reaper scope
required`. Work grants are declared in `AGENT_LCARS_WORK_GRANTS` in
[apphosting.yaml](apps/console/apphosting.yaml), parsed by
[work-grants.ts](apps/console/src/lib/work-grants.ts), and matched against the
verified identity by [work-auth.ts](apps/console/src/lib/work-auth.ts).

`AGENT_LCARS_WORK_GRANTS` is the authoritative grant list; it also covers
service, workflow, executor, scheduler and adapter principals. The rows below
are examples of the grants operators most often meet, not the full list.

| Identity                                                    | Work principal            | Scopes                                                          |
| ----------------------------------------------------------- | ------------------------- | --------------------------------------------------------------- |
| `jlapenna`                                                  | `user:jlapenna`           | `work.operator`, `secrets.admin`, `work.claw.admit`             |
| `agent-lcars-production-verifier`                           | `svc:production-verifier` | `work.operator`                                                 |
| Google SA `work-reader@agent-lcars.iam.gserviceaccount.com` | `svc:work-reader`         | `work.reader`, `costs.reader`, `work.operator`, `console.admin` |

The production-verifier grant applies to sessions with that login, including
existing unexpired sessions. It is an identity grant, not a grant limited to
one browser or one cleanup. `work.operator` permits Work creation, cancellation,
redispatch, replies, and schedule management across the configured pipelines.
The shared verification credential therefore carries operational authority;
its holders must act only within the requested task.

`work.reader` alone authorizes only the read-only issue-owner queries,
`GET /anchors/github/owner` and `GET /issues/owner` (`lcars work owner`). It cannot
list or read items, mutate, or manage schedules. `costs.reader` separately
authorizes the read-only spend readout `GET /costs/budget`, which requires
an explicit `days` selection (for example `?days=1h`; a bare request returns
400; see [cost ledger](docs/cost-ledger.md)). Interactive Claude and Codex
sessions use `LCARS_SERVICE_ACCOUNT=work-reader@agent-lcars.iam.gserviceaccount.com`.
`console.admin` lets a bearer caller read every Console view and, with
`work.operator`, manage the Inbox ([Console API](docs/console-api.md)).
Despite its historical name, that identity also holds `work.operator` for
`claude`, `codex`, `opencode`, `agy`, `pi` and `goose`, enabling issue inspection,
dispatch, item reads, Work management and repository jobs on the built-in
`repository` profile. Only the maintainer's Google account may
impersonate it. Operations still require authorization within the user's task.

Grant changes go through a PR, required checks, merge, and the normal
[Deploy console workflow](.github/workflows/deploy-console.yml). The server
caches grants, so editing source alone does not change live authorization.
After rollout, verify the session login at `GET /api/auth/session`, then verify
Work access with `GET /api/work/v1/items?limit=1` (an identity holding only
`work.reader` instead with the owner query, and expect `items` to be refused). Admin status
alone is not proof. Removing the grant through the same deployment path revokes Work access
for that identity without having to wait for its sessions to expire.

### Integrating Work platforms

All `/api/work/v1` adapters share authentication and cookie-origin enforcement
at the catch-all route. Resource authorization lives in
[`work-authorization.ts`](apps/console/src/lib/work-authorization.ts): admitted
repository, verified source-repository restriction, and pipeline capability.
Native minting, GitHub admission, delivery evidence, provider fallback and
repository jobs consume that policy. Stored-item reads and mutations use
`readWorkTask`; lists use the same stored-resource policy without changing
pagination cursors. Unbound operator/reaper read access remains unchanged.

Repository-bound identities are refused at the shared HTTP entry point unless
the operation declares repository-bound access. Adding an adapter therefore
does not silently grant it cross-repository authority. Adapters declare their
operation scope and bind their resource to the shared policy; they do not interpret
OIDC claims or implement repository comparisons. Services with transaction-time
grant checks bind their callback with `scopedWorkGrant`, so replay, disabling,
and concurrent requests keep the authenticated repository boundary. Keep live
grant revalidation and platform-specific execution/profile validation in place.

### Authentication options

- Reuse an existing authenticated console session. For dedicated verification
  sessions, follow the [saved-session skill](.agents/skills/verifying-console-session/SKILL.md).
  Its local backend is `${XDG_STATE_HOME:-~/.local/state}/agent-lcars/sessions/admin.json`;
  the shared backend is the latest `AGENT_LCARS_ADMIN_STORAGE_STATE` secret
  version in project `agent-lcars` (base64-encoded Playwright storage state).
  Use its matching-origin cookies in the consuming HTTP client without printing
  them. Keep storage state private and outside the repository.
- For service-account callers, the [Work CLI](libs/work/README.md) accepts
  `LCARS_TOKEN`, or `LCARS_SERVICE_ACCOUNT` plus optional `LCARS_AUDIENCE`
  (default `agent-lcars-work`). Google impersonation requires IAM permission
  as well as an application Work grant. Interactive sessions on the
  maintainer's hosts use `work-reader` for ownership queries and authorized
  coding-work and repository-job operations. Its grant includes
  `work.operator`; impersonating
  the workflow's `codex-agent` identity is unnecessary.

A failed bearer token does not fall back to session cookies. Use one valid
method. If a session expires, follow the saved-session capture or maintainer
mint workflow; never print session cookies or `AUTH_SECRET` into logs. Do not
use the saved-session verification tool's `--click` option for mutations;
use the authorized application API operation.

## Worker investigation client

`lcars investigate --request-id <key> (--question <text> | --question-file <path>) [--context … | --context-file …] [--agent <owner/repo/name>]`
runs as the `lcars` CLI inside a run, with `LCARS_RUN_ID` and `LCARS_RUN_TOKEN`; operator
credentials are not used. It admits one round of a repository-owned agent
(default `jlapenna/homelab/investigator`, or `LCARS_INVESTIGATE_AGENT`) as
`run:<runId>` through `POST /api/work/v1/runs/{runId}/agents/{owner}/{repo}/{name}`,
then polls `GET /api/work/v1/runs/{runId}/agent-runs/{workId}` until the round
settles (default deadline 20 minutes, `LCARS_INVESTIGATE_TIMEOUT_SECONDS`) and
prints its status and report as JSON. A failed wait after admission still
prints the admitted `{workId}` and exits nonzero. Use that ID to inspect the
existing investigation.

A run may invoke an agent only when the agent's operator profile sets
`runCallers: true` (`AGENT_LCARS_AGENT_PROFILES`, docs/repository-agents.md);
`homelab-ops` does. A run reads back only the rounds it admitted. The former
Homelab gateway (`investigate.lan.jlapenna.net`) is retired.

## Operator evidence for stopped work

When a worker cannot observe a required runtime or remote-source fact, use the
[bounded evidence handoff](.agents/skills/debug-agent-run/references/evidence-handoff.md).
The operator-bastion helper is not a worker capability. Preserve the original
trust/access error and request a credential-free receipt bound to the subject
run, original Job UID, controller revision and missing observation.

This reuses existing owners: the shared protocol's marker-bound PARK artifact
is the request; `run.result.message` retains the human handoff; explicit native
parks derive `state: parked` and the decision inbox offers Reply; GitHub parks
project `status:needs-human` from the accepted outcome. The console owns those
projections, not the worker. No new evidence state or endpoint is required.

An authorized operator returns the bounded receipt through the existing native
[Work reply](libs/work/README.md#replying-from-the-cli) or the GitHub anchor's
evidence comment and recognized provider reply command. The Work reply stores
the authenticated principal/channel and admits the next run with the text in
its `reply` context; keep the idempotency key and verify `admittedRunId`.
GitHub workers read paginated anchor/linked-PR comments on redispatch. Receipts
are evidence, not authorization to change trust, credentials or runtime.

Operator access is an external prerequisite. If it is unavailable, retain the
explicit request rather than provision access or duplicate delivered source.
If the required natural event is absent, its observation gate remains separate
from the access handoff. A parked exit 0 is not accepted verification.

## Clear obsolete parked native work

Cancellation preserves the item and run history while removing it from the
parked state. It does not mean the work succeeded. Use it when the maintainer
has authorized clearing obsolete work, such as superseded “main advanced”
items.

1. Enumerate `GET /api/work/v1/items?state=parked&limit=200`. Follow every
   `nextCursor` by passing it as `cursor`, even when a filtered page contains
   no items. Stop only when the response omits `nextCursor`.
2. Inspect each candidate's title, description, and run results. Confirm the
   reported blocker and that the work is obsolete; matching words in an older
   run are not sufficient evidence for canceling unrelated current work.
   Record the selected IDs and reasons before mutation.
3. Immediately re-read `GET /api/work/v1/items/{id}`. Require the item still
   to be parked and its runs unchanged since inspection. Leave running,
   already settled, or newly updated items for separate assessment. The
   cancellation API can also stop live runs, so this check matters.
4. Submit `POST /api/work/v1/items/{id}/cancel` for each approved candidate.
   Require a successful response with `state: canceled`, then re-read each
   item to verify the persisted state and `closedAt`.
5. Enumerate all parked pages again and report how many selected items were
   canceled and whether any matching candidates remain. Report skips and
   errors explicitly. Never infer success from an HTTP request being sent.

Do not redispatch obsolete work to clear the list. GitHub-anchored tasks are
separate from native `/items`; use their supported console workflow and
verify the linked issue/PR state before changing them.

## Settle a stranded GitHub-anchored attempt

A GitHub issue or PR task can stay `running` while its active run sits
`queued` on a provider that will not claim it, for example one out of quota
whose fallback chain is exhausted. A redispatch then answers `busy`. When the
maintainer has authorized it:

1. Read `lcars work owner '<owner/repo>#<n>' --json`. Confirm the active run's
   `queue.state` is `queued` and note its run id.
2. Run `lcars work cancel '<owner/repo>#<n>' --run '<run id>'`
   (`POST /api/work/v1/dispatches/github/cancel`, `work.operator`). It cancels
   only that attempt and only while no executor has claimed it; a claimed run,
   a settled run or a newer attempt is refused with 409. The anchor stays open.
3. Request the fresh run the task needs: `lcars work redispatch
'<owner/repo>#<n>' --mode <implement|review> --request-id <new key>`, or the
   anchor's label or comment command. Re-read `work owner` to confirm the new
   run and its pipeline.

For a stale provider queue, compare the pipeline's queue age and provider
waits in `lcars work metrics` with the shared executor's claim rate and logs.
The protected maintenance response supplies these same queue gauges to the
executor's Prometheus exporter. Check the provider cooldown and run history
before assuming an executor is down. A provider-reported quota reset stays in
force until its recorded expiry, unless the provider's usage API reports
quota at the next review admission (`docs/lifecycle-systems.md`). Queued runs
in deliberate provider backoff, including every queued run on a pipeline with
an unexpired provider cooldown, count as provider waits and are excluded from
stale queue age until the backoff ends.

### Compare Codex account quota and measured sessions

The authenticated Costs readout at
`/api/work/v1/costs/budget?days=1h&view=codex-usage` returns cumulative counters
from selected sessions active in the past hour, with measured counts per token
field. Compare observations on the same time axis as the account quota poll.
Sessions can recur between observations. Token totals cannot be summed across
observations or converted into account quota. Missing measurements and zero
measurements have distinct coverage.

### Stop starting runs of one coding agent

On Console Settings, set the agent to **Off** under **Coding agents** and save.
Its queued and new runs wait until it is turned on again. Runs already started
go on; stop one with `lcars work cancel`. To run waiting work on another agent,
redispatch it there.

### Verify a code-review pause

Use the Console Review policy setting and reload it to confirm the saved revision
and effective values. If the intent is to block every code review start, turn
off both **Automatic code reviews** and **Allow manual review labels**. The
paused-mode approval setting controls GitHub approvals independently.

Use `lcars work metrics` and require a complete snapshot. The `lcars_product_live_review_runs` series
separates queued reviews, claimed reviews without a recorded provider start,
claimed reviews with a recorded provider start, and live reviews with no known
queue state. A recorded start is historical evidence attached to the claim.
Verify physical execution separately through the supported Homelab workload
inventory. Queue-created Jobs and Pods carry the claimed Work mode as
`agent-lcars.work-mode` when the API recorded one. After runner rollout, use
`kubectl get pods -A -l agent-lcars.queue-job=true -o json` and inspect that
annotation together with Pod phase and deletion timestamp. Inspect missing
mode annotations by exact run ID before concluding that reviews have drained.
Check suspended Jobs separately before restoring claim paths. Zero active pods
and zero durable claims answer different questions.

Before recovering an executor or changing deployments during an emergency
hold, verify which Console revision serves all traffic and confirm that its
effective policy still blocks the intended claims and starts. Use the normal
deployment path and keep any temporary hold in place until that check passes.
After restoration, confirm executor readiness and inspect naturally arriving
work. Do not submit a review simply to verify the pause.

Record the policy revision, serving revision, snapshot timestamp, review
counts, and any hold restoration steps once. Subscribe to the relevant CI or
PR events through LCARS. Resume from this evidence when an event arrives
instead of repeating unchanged status checks in a model session. Treat
account quota samples as account-wide readings and record their freshness
separately from LCARS starts and measured token coverage.

### Seed or re-seed the Console's Claude quota login

The Console checks a Claude quota hold with its own Claude login. Seed it once,
and again when the Console logs that its Claude quota login renewal failed or
was interrupted. Run this as the maintainer on a Linux host: macOS keeps the
login in the Keychain, not in the directory. The login completes in the
browser through Anthropic's own flow, and no CLI keeps the login afterwards,
so the Console is its only renewer. Sign in with the same Claude account and
organization that issued the runners' `claude setup-token` credential
(`docs/fleet-credentials.md`): the Console ends a hold for the whole fleet on
this login's quota, so a different subscription would release reviews into an
exhausted one. Re-seed whenever the fleet's Claude subscription changes. The
block prints the signed-in account and asks before uploading:

```bash
(
  set -euo pipefail
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  CLAUDE_CONFIG_DIR="$dir" claude auth login
  CLAUDE_CONFIG_DIR="$dir" claude auth status
  read -rp 'Same account and organization as the fleet token? [y/N] ' same
  [ "$same" = y ]
  gcloud storage cp "$dir/.credentials.json" \
    gs://agent-lcars-codex-auth/claude/quota-login.json
)
```

## Retire an outbox delivery that can never succeed

The outbox retries a failing delivery with backoff and retires it on its own
after 72 hours (`OUTBOX_RETIRE_AFTER_MS`); an outcome comment GitHub refuses
permanently (403 without a rate limit, 404, 410, 422) retires at once. When an
entry keeps failing for another reason that no retry can fix:

1. `lcars work outbox` (`GET /api/work/v1/outbox`, `work.operator`) lists
   pending and leased entries, oldest first, with their attempts, delivery
   failures and first failure. Confirm the stuck entry's cause from its
   `agent-lcars: outbox drain failed for <entryId>` log lines.
2. `lcars work outbox retire '<entryId>' --reason '<why>'`
   (`POST /api/work/v1/outbox/{entryId}/retire`) settles that one pending entry
   `failed`, logging the operator and reason. A leased entry (a drain owns it
   right now) or a settled one is refused with 409; retry after the lease ends.

Retiring drops that delivery for good: an outcome comment, label or dispatch it
carried is not sent. Re-request the work if it still needs to happen.

## Changing a GitHub task's provider

An administrator may remove the current canonical `agent:*` label and apply
one supported replacement. Apply it only after the complete label set has one
choice. The signed delivery's actor and source clock authorize and order this
request; missing clocks, conflicting labels and out-of-order deliveries fail
closed. Same-provider requests preserve ordinary redispatch semantics.

The controller replaces only an unclaimed queued attempt. Work stays immutable;
the canceled predecessor retains its provider and the successor is a fresh run.
No production-data repair or direct queue manipulation is needed. Task history
shows the requested provider, effective provider and handoff refusal. A claimed
or physically retained attempt must settle, resolve credential cleanup and
complete physical retirement first. A refusal never schedules a competing
executor: reapply the chosen label after those gates pass (and after GitHub's
source clock advances). Parked and terminal tasks follow those same gates and
start fresh across providers; provider-specific sessions are never resumed.

## Hook event sources

A hook source is a service that tells LCARS when something happened, so an
agent can `lcars watch hook:<name>` instead of polling the service. The
service posts one small signed JSON event; LCARS routes it like any other
event source, to a waiting session (idle or mid-turn) or to the Work a
dispatched run subscribed.

### Publisher contract

`POST https://lcars.jlapenna.net/api/hooks/<name>` with the event as the JSON
body. `<name>` is the registered source name: a lowercase letter followed by
up to 31 lowercase letters, digits or hyphens.

| Field        | Required | Rule                                                                                                                                              |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | yes      | The publisher's id for this event: 1 to 96 of `A-Z a-z 0-9 _ . -`, starting with a letter or digit. A repeated id is acknowledged and not routed. |
| `kind`       | yes      | One of the kinds the source's registration lists (`print-finished`). Any other kind is refused.                                                   |
| `object`     | no       | What the event is about (a job, an order, a document): 1 to 64 of `A-Z a-z 0-9 _ -`, starting with a letter or digit. No `.`, `:` or `/`.         |
| `occurredAt` | no       | ISO 8601 UTC time (`2026-12-09T12:00:00Z`). Defaults to the time LCARS received the event. More than five minutes in the future is refused.       |

Any other field is refused, so a service cannot post a message body, a
summary or a link by accident. The body is at most 4096 bytes.

A publisher supplies no text for the notice. The notice is typed into a
terminal and stored, so it is built only from what the operator registered
(the source name, its kinds and its link template) and the object token:

```
[lcars-event] hook:bambu print-finished (object job-7)
Details: https://bambu.lan.jlapenna.net/jobs/job-7
```

The object id is what the agent looks up in the service with its own tools.
Never encode a name, a phone number, message text or other personal content
in an object id.

Sign every request with the source's key in an `LCARS-Signature` header:

```
LCARS-Signature: t=<unix time in milliseconds>,s=<hex HMAC-SHA256>
```

The HMAC is over the timestamp, a period, and the exact body bytes sent,
keyed with the source's secret. A timestamp more than five minutes from the
Console's clock is refused. This is the scheme the Outline receiver uses.

Sign in the publishing process, as below. Do not sign from a shell with
`openssl dgst -hmac "$KEY"`: that puts the key in a process's arguments,
where anything on the host that can list processes reads it.

```python
import hashlib, hmac, json, os, time, urllib.request

def publish(name: str, event: dict) -> dict:
    body = json.dumps(event, separators=(",", ":")).encode()
    t = str(int(time.time() * 1000))
    s = hmac.new(os.environ["LCARS_HOOK_SECRET"].encode(), t.encode() + b"." + body, hashlib.sha256).hexdigest()
    request = urllib.request.Request(
        f"https://lcars.jlapenna.net/api/hooks/{name}", data=body, method="POST",
        headers={"LCARS-Signature": f"t={t},s={s}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)

publish("bambu", {"id": "job-7.finished", "kind": "print-finished", "object": "job-7"})
```

The same request with curl, once the body, `t` and `s` are computed that way:

```sh
curl -sS -X POST "https://lcars.jlapenna.net/api/hooks/bambu" \
  -H "LCARS-Signature: t=$t,s=$s" -H 'Content-Type: application/json' \
  --data-binary "$body"
```

| Answer | Meaning                                                                                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | `{"ok":true,"outcome":"routed","delivered":<n>}`, or `{"ok":true,"outcome":"duplicate"}` for a repeated `id`. Do not retry.                                                                                                        |
| 400    | The JSON or a field is wrong; the error names the field. Fix the publisher; a retry fails the same way.                                                                                                                            |
| 401    | `{"error":"Unauthorized"}`: no or stale signature, an unregistered name, or the wrong key. The answer is the same for all of them by design.                                                                                       |
| 408    | The body did not arrive within five seconds.                                                                                                                                                                                       |
| 413    | The body is larger than 4096 bytes.                                                                                                                                                                                                |
| 429    | More than 60 verified requests a minute from this source, rejected and repeated ones included (a burst of 60, refilled one a second, counted per Console instance). Wait `Retry-After` seconds.                                    |
| 503    | LCARS could not read its registry, record the event or route it, an earlier request with the same `id` is still being routed, or LCARS is in maintenance. Retry with the same `id` after `Retry-After` seconds; it is routed once. |

`delivered` counts the subscriptions the event reached; 0 means nobody is
watching, which is not an error. A publisher that cannot reach LCARS should
retry a few times with backoff (also on a timeout) and then drop the event: it is a wake-up, and
the service stays the record of what happened.

### Watching a source

```sh
lcars watch hook:bambu --until print-finished     # every event, until a print finishes
lcars watch hook:bambu:job-7 --kinds print-finished,print-failed
```

`hook:<name>` receives every event of the source and `hook:<name>:<object>`
only those naming that object. `--kinds` narrows either; a hook source has no
attention preset, so a watch without `--kinds` receives every kind, and
`--kinds attention` cannot be combined with named kinds.

Each registration names its audience: the workstation hosts whose sessions
may watch it, and whether a dispatched run may subscribe its Work. A watch
from anyone else is refused with `Hook source <name> is not available to
this subscriber`, the same answer as for a name that is not registered, so a
subscriber outside the audience cannot tell whether a source exists or what
it publishes. A permitted subscriber that asks for a kind the registration
does not list is told the kinds.

The audience is enforced again when an event is delivered and each time the
registry is reread (at most a minute apart). A watch whose host or Work is no
longer in the audience, or whose source was removed, receives nothing from
the next event on, and is deleted by a reread that happens more than a
minute after the watch was made.

### Registering a source

The registry is the latest version of the Secret Manager secret
`AGENT_LCARS_HOOK_SOURCES` in the `agent-lcars` project. Terraform owns the
container and the Console's read grant (`infra/terraform/main.tf`); the value
is never in Terraform or this repository. The Console rereads it at most once
a minute, so a new version takes effect without a rollout. If the secret
cannot be read for five minutes, the Console stops trusting its copy:
publishers and watches get 503 until a read succeeds, so a rotated key or a
narrowed audience is never honoured for longer than that.

```json
{
  "sources": {
    "bambu": {
      "secret": "<at least 32 characters>",
      "kinds": ["print-finished", "print-failed"],
      "linkTemplate": "https://bambu.lan.jlapenna.net/jobs/{object}",
      "audience": { "hosts": ["pike"], "work": false }
    }
  }
}
```

`secret`, `kinds` and `audience` are required. `kinds` lists the 1 to 32
kinds the source may publish (lowercase words joined by hyphens, at most 64
characters each, and never `attention` or `all`, which are watch filter
words), so every kind in a notice is one the operator
wrote. `audience.hosts` lists up to 16 workstation hosts (as LCARS names
them, such as `pike`) and `audience.work` says whether dispatched Work may
subscribe. Grant the narrowest audience that has a use for the events; a
notice lands in the transcript of whoever watches.

`linkTemplate` is optional: an `https://<host>/<path>` of at most 512
characters, with no port or credentials, in which `{object}` is replaced by
the event's object token. An event with no object gets no link from a
template that names one. Without a template a notice has no link.

At most 64 sources are read. A malformed entry is skipped and logged as
`registration_invalid`; the others still work.

Homelab owns each source's key, because the publishing service runs there:

1. In Homelab, generate the key (`openssl rand -hex 32`) into the vault entry
   of the publishing service, `<service>_lcars_hook_secret`, and render it to
   that service as `LCARS_HOOK_SECRET` the way the service's other
   credentials are rendered (Homelab `docs/secrets.md`, "LCARS hook source
   keys", which also lists the keys).
2. Add the source to the registry with the same key, as an operator who can
   both read and add versions of the secret
   (`secretmanager.versions.access` and `secretmanager.versions.add`). The
   new version replaces the whole registry, and LCARS deletes the watches
   of any source a version leaves out, so the update must start from the
   current version and must stop if that cannot be read:

   ```sh
   set -euo pipefail
   current=$(gcloud secrets versions access latest \
     --secret=AGENT_LCARS_HOOK_SOURCES --project=agent-lcars)
   key=$(ssh homelab 'cd /home/homelab/homelab && ./bin/manage-secrets.sh get <vault entry of the key>')
   [ "${#key}" -ge 32 ] || { echo 'vault read failed or key too short' >&2; exit 1; }
   next=$(jq -e --rawfile secret <(printf '%s' "$key") \
     '.sources.bambu = {
        secret: $secret,
        kinds: ["print-finished", "print-failed"],
        linkTemplate: "https://bambu.lan.jlapenna.net/jobs/{object}",
        audience: {hosts: ["pike"], work: false}
      }' <<<"$current")
   gcloud secrets versions add AGENT_LCARS_HOOK_SOURCES \
     --project=agent-lcars --data-file=- <<<"$next"
   unset key next current
   ```

   The key is in Homelab's vault, not the personal `secrets` store:
   `manage-secrets.sh get` prints one key to a non-terminal stdout and only
   from Homelab's canonical checkout, so read it there over SSH once the
   vault change is merged and deployed.

   Each read is a plain assignment, so `set -e` stops the update when the
   registry or the vault cannot be read, and the key's length is checked
   before anything is written. Do not fold the vault read into a pipeline
   or a `<(...)`: bash ignores a failure there, and an entry with an empty
   key is invalid, which deletes that source's watches. The key is handed
   to `jq` by the shell builtin `printf` through a file descriptor and to
   `gcloud` on standard input, so it is never a process argument, a file
   or shell history. Do not substitute an empty registry for a failed read.

   The first registration is the only time there is no version to read.
   Confirm that is why the read fails
   (`gcloud secrets versions list AGENT_LCARS_HOOK_SOURCES --project=agent-lcars`
   lists none), then run the same command with `current='{"sources":{}}'`.

3. After a minute, `lcars watch hook:<name>` from a session on an audience
   host is accepted, and
   the service's first real event answers 200.

Rotate a key the same way: write the new key to the vault and the registry,
then restart the publisher; events signed with the old key are refused once
the Console has reread the registry. Remove a source by deleting its entry:
its events are refused, and its watches are deleted on a registry reread
more than a minute after each watch was made. Restoring the entry does not
bring them back; sessions watch again.

### Signals

The Console logs one structured line per request with
`component="lcars-hook-events"` and an `outcome`: `routed`, `duplicate`,
`unauthorized`, `invalid` (with a `reason`), `rate_limited`, `oversized`,
`body_timeout`, `in_progress` (a retry while the first attempt is still
routing), `failed`, `complete_failed` (when marking a routed delivery claim done
fails), `subscription_skipped` and `subscription_purged` (a watch not served, then removed, because its target left the audience), and `registration_invalid` or
`registry_unavailable` for the registry itself, and `purge_failed` when
removing watches after a registry load failed and will be retried. Verified requests carry the
`source`, `kind` and event id; an unverified request never logs the name it
asked for. The `LCARS hook event intake
failed` alert policy (`infra/terraform/hook_events.tf`) fires on `failed`.
Homelab's `homelab-lcars-webhooks` monitor turns the stream into
`node_lcars_hook_events{source,outcome}`, `node_lcars_hook_events_invalid` and
`node_lcars_hook_events_delivered` with the Runner fleet (ARC) dashboard
panels and the `LcarsHookEventIntakeFailing`, `LcarsHookEventsRejected` and
`LcarsHookEventMonitoringUnavailable` tickets
([Homelab observability](https://github.com/jlapenna/homelab/blob/main/docs/observability.md#lcars-hook-event-sources)).
Adding an outcome to the stream means extending that monitor's known
outcomes in the same change, or its read fails closed.
No traffic is idle, not failure. Do not post a synthetic event to a
registered source as a health check: it would be typed into a watching
session. Routed events appear in the same host delivery metrics as every
other source.
