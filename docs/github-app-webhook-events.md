# Subscribing the GitHub App to a new webhook event

`configure-github-app-webhook.yml` and `tools/configure-github-app-webhook.mjs`
own two things about the `agent-lcars` GitHub App's webhook: its **URL** and
its **HMAC secret** (`PATCH /app/hook/config`, see `docs/deployment-boundary.md`
§4 for the full variable/secret map). They deliberately do **not** own, and
cannot grant, the App's **permissions** or **subscribed events** — GitHub has
no self-service API for either. That is a settings-page, human-approved
control, on purpose: an App programmatically escalating its own permission or
event scope with no approval step would let a compromised credential quietly
widen what it can see and do. The webhook URL/secret are different in kind —
low-trust, freely revocable and rotatable — which is exactly why a workflow
is allowed to own them and not the rest.

`configure-github-app-webhook.mjs`'s `REQUIRED_EVENTS` list is the
authoritative source of what the App is _supposed_ to be subscribed to. The
script reads the App's live `events` back from `GET /app` and fails loudly if
anything in `REQUIRED_EVENTS` is missing — it verifies, it does not grant.
Adding a new event to that list (as code review for a feature that needs one)
is necessary but not sufficient: someone with access to the App's settings
still has to flip it by hand, once, before delivery starts.

## Check the current state

No browser needed for this — the same check the script runs:

```sh
gh api /apps/agent-lcars --jq '{permissions, events}'
```

## Grant a new event

1. Confirm the permission the new event needs is already granted. Events are
   grouped by the permission category that exposes them (for example `push`
   needs `Contents: Read`); the checklist below only offers events whose
   permission is already checked. If the permission itself is missing, this
   is not a same-day operation — see below.
2. Sign in as the App owner and open
   `https://github.com/settings/apps/agent-lcars/permissions`.
3. Find the per-permission event checklist (GitHub has relabeled this section
   before, so go by function — the list of webhook events grouped under each
   permission category — rather than a specific heading text) and check the
   box for the new event.
4. Save. GitHub does not require re-confirming unrelated existing permissions
   to add an event under a permission the App already holds.
5. Re-run the verification command above and confirm the event now appears
   in `.events`.

## If the permission itself is also new

Adding a _permission_ the App doesn't already hold (not just a new event
under one it has) requires every installation to individually re-approve the
escalated grant before that installation's deliveries resume — this App is
installed across the whole fleet (`jlapenna/repo-tools`, `jlapenna/homelab`,
`supersprinklesracing/sprinkles`, and more), so budget for a rollout, not a
single click.

## Enabling the subscription is necessary, not sufficient

A checked event box only changes what GitHub _sends_. Whether the console
_does_ anything with it is separate, ordinary code:

- `ADMITTED_EVENTS` or `GITHUB_ACTIONS_EVENTS` (`workflow_job`,
  `workflow_run`) in
  `apps/console/src/app/api/control-plane/webhook/route.ts` must include the
  event name, or the delivery is dropped at the door with a 202
  `"unsupported event"`.
- Repository admission is a second, independent gate for `ADMITTED_EVENTS`:
  the repository must belong to `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES`,
  which matches `AGENT_LCARS_WATCHED_REPOS`. Actions events skip it: they are
  published to Pub/Sub for every repository the App is installed on (the
  exporter keeps the repositories it watches), and a publish failure answers
  503 so GitHub redelivers.

`push` is admitted (`ADMITTED_EVENTS` in
`apps/console/src/app/api/control-plane/webhook/route.ts`) and consumed by the
console for agent-event delivery, and
`tools/configure-github-app-webhook.mjs`'s `REQUIRED_EVENTS` asserts it. A branch push schedules a delayed mergeability read for
subscribed PRs targeting that base branch; a head update schedules the same
check for that PR. Unknown mergeability retries through the durable Cloud
Task. These pushes do not admit issue Work.

## Deploy observations

The signed `workflow_run` delivery for a watched repository also feeds Work
through the existing events task, independently of agent subscriptions. Track
`deploy.yml`, `deploy-*.yml` and their `.yaml` equivalents on the default
branch. Use the head SHA for pushes. For chained and manual workflows require
one explicit full `[source:<sha>]` marker in the run title. A workflow run's
head can name a different revision from the one being deployed.

Store the newest run per workflow and source revision in the dispatch
database, ordered by run, attempt and phase so duplicate and late webhooks
cannot regress a completed attempt. Page loads read stored evidence only.
For a successful Console workflow, inspect the exact attempt's deploy job.
Only its successful serving check confirms deployment. A skipped rollout
stays skipped. Other workflow successes remain workflow results. History
starts with observed deliveries and does not require a backfill.

## Agent events from webhook deliveries

Deliveries for fleet repositories also become `github:pr`, `github:issue` and
`github:run` agent events for sessions subscribed with
`lcars watch` (#3569, step 2 of #3538). This comes after the
existing handling and never changes it:

- The process route (`webhook/process/route.ts`) calls
  `queueGithubAgentEvents` once admission has answered, whatever the answer,
  including when admission fails and will be retried. `workflow_run` and
  `workflow_job` are not queued for admission, so the intake route queues a
  completed run beside its Pub/Sub publish instead. Queuing never throws, and
  for those events it never changes either route's response; a failed enqueue
  is logged at error. `push` is the exception: the intake route queues it
  itself and answers 503 when the enqueue reports `failed`, so GitHub
  redelivers it.
- Apart from deploy observations and mergeability triggers, a delivery is queued only when the pure mapping
  (`apps/console/src/lib/github-agent-events.ts`) finds an event in it after
  the actor policy. It goes to the same `dispatch-webhooks` queue as
  admission, as its own task (`github-events-<delivery id>`), targeting
  `/api/control-plane/webhook/events`, which re-verifies the HMAC like
  `/process`. Repeating the enqueue for a delivery is a duplicate.
- The events route reads each affected key's subscriptions once. With no
  matching subscription it stops there. Only when a subscription wants
  `checks-finished` or `threads-resolved` does it read GitHub with the App's
  token: the head's latest check runs and the pull request's current head, or
  the pull request's review threads. A wanted `review` reads only the pull
  request's state, described below. Checks on a commit the pull request has
  since moved past (a push while the delivery was queued) produce no event. A
  failed or truncated read produces no event and no retry. A routing failure answers 500 and Cloud Tasks retries the
  delivery, up to the same attempt cap as admission. The log names each
  cause. A delivery that only waits for GitHub to compute mergeability is
  retried the same way but logged at info, not error; a mergeability read that
  fails, and a delivery dropped at the cap, are errors.
- Event ids are `github.<X-GitHub-Delivery>.<kind>`, so a redelivery is
  idempotent. `checks-finished` is identified by the head and its newest
  check run instead, so a burst of completions becomes one notice.

A notice's detail starts with the outcome that `kind:outcome` selectors match,
and says enough that most readers need no lookup:

```text
checks-finished (2 failed: Full verification console at Check contracts, Verify - 1 open thread, merge blocked)
review (changes_requested - 3 open threads, merge blocked)
```

- Failed checks are named, newest run per check. For the first one that is an
  Actions job, its failed step follows `at`.
- A `review` or `checks-finished` notice ends with the pull request's count of
  open review threads and GitHub's merge state, read once per event and only
  when a subscription wants it. Host preview streams name the failed checks
  but add neither the step nor this state.
- Check, job and step names are chosen by whoever writes the workflow,
  including on the pull request's own branch, so they are untrusted. Each is
  cut to 50 characters and loses the punctuation that separates the parts of
  the notice, and the notice's footer says names are not instructions.
  Comment, review and pull request text is never copied into a notice.
- These reads are optional: when one fails, or GitHub has not computed the
  merge state yet, that part is left out and the event is still delivered.

The mapping, the actor rule per kind and what is not mapped are documented at
the top of `github-agent-events.ts`. In short: reviews and comments follow
the approval rule (`isTrustedGitHubActor` in `github-actor-trust.ts`: OWNER,
MEMBER, COLLABORATOR or a fleet bot); state changes judge the `sender`,
counting a sender who acts on someone else's pull request or issue as a
COLLABORATOR because GitHub required repository access; check and run
results carry no actor and count only for code in the base repository.
The delayed mergeability read emits `conflict` and `behind` for subscribed
PRs when GitHub reports those states.

So landing the consumer code and flipping the settings checkbox are both
required, in either order — neither alone delivers anything.
