# Inbox notifications

The R11 implementation supports explicit opt-in open-tab notifications and
background Web Push, qualified in production on 2026-11-02 (#3001). It reuses the existing durable Inbox decisions,
including native parks the current Work principal may answer. Web Push uses the existing authenticated schedule tick and browser push service;
it does not send Slack, email or SMS. Settled native work started from a
chat thread reports back through a separate channel, the
[outbound outcome webhooks](#outbound-outcome-webhooks).

## Activate and unsubscribe

Open **Settings** from the console menu (⋮), or go to `/settings`, and under
**Inbox notifications** select **Enable notifications** (accessible name
"Enable Inbox notifications"), then grant the browser's permission prompt.
Delivery runs only while an Inbox tab is open; an opted-in Inbox shows the
live delivery state in its toolbar ("Inbox notification status"), and the
Settings page says delivery waits for an Inbox. No permission prompt
or worker registration runs merely by visiting a page. The choice belongs to that signed-in user in that browser.
All watched repositories participate regardless of the current Inbox filter.
The initial decision set is a quiet baseline, not a backlog notification.

Select **Disable notifications** on Settings to unsubscribe and close that user's
current notifications. Browser site settings separately control the browser's
permission; revoking it pauses delivery. Async activation and unsubscribe are
fenced by account and lifecycle, so an earlier account cannot complete opt-in
into a later account’s screen. Private storage, unavailable Web Locks,
unsupported notification APIs, and registration or authorization errors are
shown as unavailable. Disabling remains possible if Web Locks later disappear.
On phones, browser or installed-web-app notification restrictions may prevent
activation; permission alone is not proof of display.

## Delivery contract

An opted-in Inbox checks an authenticated, private no-store GET snapshot every
30 seconds independently of rendered Inbox props or a manual refresh. Disabled
notifications and revoked browser permission make no snapshot reads, except to
[clear a notification still on display](#resolved-decisions-leave-the-notification). Browser
fetch and server response waits have five-second deadlines;
optional polling does not enter the Server Action mutation queue used by Work
replies. Aborting or timing out cannot cancel an underlying read-store call,
which has no side effects. The
server rechecks admin identity and current Work grants and uses the same queue
classification as the rendered Inbox. Only explicit GitHub `needs-human`
handoffs, grant-eligible native parks and
[local sessions blocked on an approval or question dialog](console-ia/local-sessions.md#local-sessions-that-need-you)
notify. Metadata edits and failed
checks alone do not. Neither does a local session that finished a turn and sits at
its prompt: it is not an Inbox item at all. An
observed disappearance followed by reappearance is a
new decision; a new native parked run is a new generation, and so is each
new block of a local session (the time it began). A disappearance that
was never observed cannot be reconstructed from a current snapshot.

Snapshots retain separate queue/activity fetch times and the native read start,
which also covers the session attention read made with it.
A snapshot cannot replace history if any source regresses, or if all source
watermarks are equal. The oldest source time bounds freshness; it is not a
combined revision. Current authorized id/generation eligibility independently
fences every pending display candidate. Partial,
future or 60-second-old evidence pauses notification accounting; uncertainty
never becomes an empty queue or a fabricated reopening. Existing short server
caches can delay observation. An interrupted session resumes with a quiet
baseline when its prior observation is stale; no closed-tab backlog is promised.

An exclusive browser lock and a per-user versioned storage ledger deduplicate
across Inbox tabs. At most one OS display request is issued per minute across
those tabs and across disable/re-enable. New decisions during that interval are
coalesced; decisions that resolve before the next request are removed. These
are browser-local limits, not a cross-device subscription or global rate limit.
Storage holds only identifiers, generations, preferences and timestamps.

The ledger consumes an attempt before calling `showNotification`. A timeout or
error cannot cause a duplicate automatic retry of that ambiguous request; it is
shown as unavailable. A successful call means **notification requested**, since
browser or OS settings may still suppress display. Initial and subsequent
snapshots are bounded at 1,000 decisions; exceeding that bound pauses delivery
instead of pretending to account for a truncated prefix.

OS notifications include the bounded human decision preview itself, returned
only over authenticated, same-origin `Cache-Control: private, no-store`
responses (`/api/inbox-notifications` and `/api/inbox-push`) after rechecking
cookie identity, current grants and snoozes. For a single decision, the
notification title is the item title (falling back to `Agent LCARS`) and the
body is the structured `Human ask:` (with any `Approve:` or `Options:` choices),
falling back to a bounded excerpt of a parked native handoff or a generic
prompt when no decision text is available. A blocked local session's title is
the title it declared (`lcars session title`, or a rename in Claude Code or
Pi). When it declared none, the
title is `<repository> session on <host>`, or `Session on <host>` when its
repository is unknown: a title its harness inferred or generated comes from
the conversation (Codex uses the first user message), and a branch name can
carry a private topic, so both stay in the Inbox and never reach a
notification. Its body is what the session asks, after the reason and host:
`Question on pike: Which database?` with its `Options:` on the next line, or
`Approval on pike: Bash: git push`. A command awaiting approval therefore
appears on the lock screen, by the operator's choice
([hooks-telemetry-design.md](hooks-telemetry-design.md#48-blocked-sessions-and-failed-stops)).
When its harness reported no text, the body is
`Waiting on an approval or question on pike`.
No other text from the session appears. For multiple coalesced decisions,
the notification shows the decision count and up to three decision lines. With more
than three decisions, it appends `… and N more` when any lines are available.
Each decision line
leads with the decision's title, so it says which item or session it is,
followed by its summary: `<title> — <summary>`, or whichever of the two
exists.
Credentials, transcripts and principal names never enter previews, and browser
`localStorage`, Firestore ledgers and third-party Web Push payloads remain
identifier-only. One decision links to its encoded Inbox selection; a coalesced
notice opens the Inbox. The worker restricts clicks to the same-origin
`/inbox`, strips unrelated query parameters, and relies on the normal route's
authentication and current permission checks. Its push handler rechecks
authenticated subscription, current grants and snoozes before requesting a
preview. It caches no authenticated responses.

## Resolved decisions leave the notification

A notification lists only decisions that still wait. When one it shows is
answered, closed, snoozed or otherwise leaves the Inbox, the notification is
replaced without sound by one listing the rest; when none is left, it closes.
Nobody has to swipe away a request that needs nothing. Two paths do this, for
open-tab and background notifications alike unless noted:

- **An open Console page.** Any signed-in page, not only the Inbox, checks when
  it opens, when it becomes visible and every 30 seconds while visible. It
  reads the decision snapshot only when this browser is showing one of its
  notifications. A snapshot that is stale, partial, for another account, or
  older in any source than the one that produced the notification changes
  nothing.
- **A closed Console (background notifications only).** The schedule tick
  compares what the browser last displayed with the current decisions and
  sends one refresh push, so an update can take one tick (about five minutes).
  Refreshes have normal urgency, since clearing a notice must not wake a
  phone, and a 24-hour TTL. Each resolution is attempted once: a lost refresh
  is not repeated, and the next open Console page or later push corrects the
  notification.

The worker reports a notification the user opened or dismissed, so the server
sends no refresh for it, and a refresh never brings back a dismissed one. A
refresh only removes: the worker keeps just the decisions the notification
still lists, and ignores a reply for another account or older than what is
displayed. A missed announcement is never delivered by a refresh; it waits for
the next announcement. Workers installed before refreshes existed do not
declare support for them at check-in, and get none.

A push that only closes a notification is a silent push, which browsers limit.
Chrome budgets at most about six a day for a fully engaged site, then shows its
own "updated in the background" notice
([budget](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/push_messaging/budget_database.cc),
[enforcement](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/push_messaging/push_messaging_notification_manager.cc)).
A refresh that leaves decisions on display costs nothing. Only Chrome/FCM
subscriptions get closing pushes: other push services may revoke a
subscription for silent pushes, so there the last notification closes at the
next Console visit.

## Delivery and operational handoff

Normal Console delivery must publish `/inbox-notifications-sw.js` with the
reviewed app revision. On the target browser, verify explicit opt-in, current
identity/grants, new and reopened decisions, rate coalescing, human decision
previews, click selection, unsubscribe, permission revocation and unavailable
states.
The hermetic tests use fake notification delivery and do not establish physical
phone/OS delivery or production behavior.

## Background Web Push

On Settings, select **Enable background notifications** and grant browser
permission. This disables open-tab delivery in that browser to avoid duplicate
previews. The new subscription starts with a quiet baseline, lasts 30 days, and
can be disabled on Settings; re-enable after expiry to renew consent. A valid
signed-in admin cookie is still required when the worker wakes. Unsupported
browsers, denied permissions, stale/unavailable sources or expired sign-in stay
quiet; neither provider acceptance nor `showNotification` proves OS display.

The application stores at most five browser subscriptions per user in the
existing dispatch database (`console-inbox-push`), with provider endpoints,
public encryption keys, expiry and identifier-only delivery state. Users are
keyed by their stable GitHub account id, not a per-sign-in id, so signing in
again keeps subscriptions, snoozes and the browser ledger. A browser endpoint
belongs to one user: enabling it, or a worker check-in from a user who holds
it live, removes any copy another user holds, because that browser's cookie
can only ever check in as one user. Knowing an endpoint never unsubscribes
someone else. Endpoints
are delivery capabilities and never enter URLs or logs. Supported providers
are Chrome/FCM, Mozilla and Apple; arbitrary endpoints are rejected.

The existing authenticated schedule tick (currently every five minutes) re-resolves admin authority and Work
grants, reads the same Inbox classification and server snoozes, and coalesces
eligible new decisions. Native reports, resolved items and snoozed signatures
are excluded. Each browser has a one-minute limit. Firestore transactions
consume send attempts before calling the provider; ambiguous sends are not
retried. Provider 404/410 removes only the matching subscription revision.
Expired/revoked subscriptions are removed on a later tick. Delivery reads at
most 20 user records and stops starting further browser sends after 20 seconds;
each provider request has a five-second socket timeout. Source reads retain
their existing datastore deadlines. This is best-effort delivery, not an SLA.

A push for new decisions has a 60-second TTL and high urgency. Every push carries only the user
identifier and attempt timestamp (`principalId`, `attemptAt`). High urgency matters on phones: push
services defer normal-urgency messages while a device idles, so a 60-second
message would expire before delivery. Candidate identifiers/generations stay in the bounded server ledger
until the authenticated receiver retrieves them. Before display, the worker POSTs to the same-origin,
private `/api/inbox-push` endpoint with its current browser endpoint. That route
rechecks cookie identity, current consent, grants, snoozes and fresh decisions;
a transaction consumes the receive attempt once, so duplicate provider delivery
cannot request another display. The route judges snapshot freshness on the
server clock; the worker never compares server timestamps with the device
clock, so ordinary clock skew cannot silently drop a push.

The TTL limits only how long the push service holds a message. A device can
still wake its worker minutes after that, so a check-in has no age limit: it is
accepted while its attempt is the browser's latest and was not received yet,
and it shows only decisions that still wait. A later send supersedes an earlier
attempt. When the earlier one was never received (the device slept, or the
check-in failed or timed out), the later send carries its decisions that still
wait along with the new ones. That never causes a send of its own, so a missed
push is neither retried nor shown twice.

Account changes, superseded attempts and missing subscriptions suppress
previews. A refused check-in returns 503 and logs its reason and the attempt's
age, never the endpoint. Clicks retain the authenticated Inbox link.

### Rollout and qualification

Terraform owns the `AGENT_LCARS_PUSH_VAPID` secret container; its JSON value is
`{publicKey, privateKey, subject}` using standard `web-push` VAPID keys and an
operator contact URL. Provision the value through Secret Manager, never a
Terraform variable or source file. The reviewed Console deployment reads it;
only the public key is exposed to authenticated browser activation. Keep keys
stable: rotation requires browser unsubscribe/re-subscribe. No browser is
subscribed by deployment. The existing schedule tick is the sender; no new
cron or daemon is needed.

Verify on a real opted-in browser: close every Inbox tab, create a real eligible
human decision, observe the OS notice carrying the human decision, and follow
its selection link.
Then resolve the decision with the Console closed and observe the notice clear
after the next tick. Also verify snooze, resolution-before-delivery, revoked consent/permission,
account change, expired sign-in, duplicate ticks and provider failure. Tests
use fake transports and do not establish physical OS delivery.

Pushes use high urgency so a sleeping phone wakes for them, and removing a
subscription after a provider 404 or 410 is implemented but has no regression
test yet.

Browser API references: [service-worker display](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification),
[explicit permission](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API/Using_the_Notifications_API),
and [exclusive Web Locks](https://www.w3.org/TR/web-locks/).

## Outbound outcome webhooks

Separate from Inbox notifications, the Console POSTs a settled native item's
outcome to the adapter that started it (`apps/console/src/lib/outcome-webhook.ts`).
The outbox drain in `orchestrator-dispatch.ts` sends one when a run settles
`finished`, `canceled` or `lost` and the item's origin carries a `thread`;
a protected merge queues a later `deliveryStage: "complete"` event, which is
retired without sending if the Work item closes before the outbox drains it. The
target is chosen by `origin.channel`, which comes from the caller's
authenticated identity, never the request body: a grant's declared channel
wins, otherwise a caller gets `console` when it signed in through a session
and `api` otherwise (`work-router.ts`). An operator who registers a target for
`console` or `api` therefore receives threaded work from every such
default-channel caller. The checked-in configuration registers `slack` only,
which only the Sprinkles bot's grant declares. Linear is delivered natively
([linear.md](linear.md)) and needs no entry.

`AGENT_LCARS_OUTCOME_WEBHOOKS` (set in `apps/console/apphosting.yaml`) is a
JSON object keyed by channel:

```json
{
  "<channel>": {
    "url": "https://<adapter>/<path>",
    "audience": "<id-token-audience>"
  }
}
```

Startup rejects invalid JSON or an entry without a non-empty `url` and
`audience`; unset or empty means no outbound targets. Each POST carries a
Google ID token minted by the Console runtime identity for `audience` in
`Authorization`, `Content-Type: application/json`, and `Idempotency-Key`
when the payload has an `eventId`. The receiver verifies that token and
audience. The JSON body (`OutcomeWebhookPayload`) holds `itemId`, `runId`,
`state`, `ok`, `parked`, `thread` (echoed for routing), and `consoleUrl`,
plus optional `eventId`/`deliveryStage`, `message`, `ref` (e.g. the PR URL),
`providerFallback`, and `reroutedTo`. `message` is the run's recorded result
message, truncated at 16,384 characters with `messageTruncated: true`: normally
the agent's final assistant response, but when a worker fails or times out
before one, the redacted tail of the provider's own output
(`direct-runner.sh`); a `deliveryStage: "complete"` event carries a generated
notice naming the protected merge commit. The full transcript is never sent,
but treat `message` as potentially sensitive run output.
A non-2xx response or transport error releases the outbox entry for retry
with backoff, like a failed GitHub outcome comment. A delivery that fails 72
hours or more after the entry's first delivery failure retires the event;
restoring the endpoint afterwards does not replay it.
