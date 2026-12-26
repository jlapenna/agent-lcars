# Fleet testing policy

This policy applies to every fleet repository and every test or CI check.
Keep a test only when it protects an observable production contract or a
previously observed regression, and only when a required merge check, release
gate, or owned signal consumes the result.

Keep safety, security, data-integrity, availability, incident-regression,
public-interface, boundary, and durable-policy coverage. Prefer the narrowest
layer that observes the real contract: unit tests for durable algorithms,
contract/integration tests for interfaces, targeted E2E for external paths,
and reviewed visual tests only where appearance is the contract.

Remove private implementation assertions, hypothetical fields, framework
behavior, unchecked static text, regenerated snapshots, tautologies,
inline-reimplemented expectations, permanently skipped suites, and retired
migration code with its tests. A migration test leaves with the migration
unless it protects the final production contract. Every deletion PR cites its
applicable category from the canonical policy issue (#1486).

Required jobs have no fork/path/draft skip conditions except sanctioned
control flags. A control flag intentionally permits a skipped required check,
but the engaged state must be visible in the affected run and it cannot be
used as evidence that another test is redundant. Every job has a bounded
timeout; PR workflows cancel superseded runs; every secret scanner has a
required or release-gating consumer; and dead event triggers are removed.

For the full rationale, decision record, and rollout inventory, see
[issue #1486](https://github.com/jlapenna/agent-lcars/issues/1486), the
source of truth for this document.

## Hidden Console journey trial

Proposed for [#4405](https://github.com/jlapenna/agent-lcars/issues/4405).
This spec starts no runs. The question is whether independent browser journeys
find real defects before merge that ordinary CI and review both miss. Use real
Console changes only. Keep the existing tests and independent review unchanged.

### Cohort

Take the first ten distinct eligible PRs in transactional enrollment order.
At issue implementation start, include a candidate only when the admitted
issue describes something a Console user can do or observe in the emulator
(navigation, interaction, displayed state, accessibility or responsive layout).
Exclude internal changes, docs, test-only work, live integrations and ambiguous
requests. Record the reason for each exclusion before seeing any results.

At the first PR build, require a matching [reservation](lifecycle-systems.md#hidden-journey-admission),
a same-repository LCARS branch targeting main, a change to the described
Console surface or its backing data path, and ordinary affected selection of
browser E2E. Exclude forks, changes to the trial or CI harness and PRs already
tested before reservation. Bind one PR per issue. Count drafts immediately.
A push, retry or reopen never buys a second slot. Keep withdrawn, unavailable
and abandoned PRs in the denominator. Stop taking candidates at ten, discard
unused reservations and finish enrolled PRs within their original limits.

### Scorecard and decision

Record one row per enrolled PR, with a child record per head and attempt.
Publish the following sanitized results on #4405 after the last disposition.

| Measure  | Record                                                                                                                                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coverage | PR, head, journeys planned, executed and passed, failed assertions, unavailable runs and reasons, retries, corrections and final disposition                                                                                                       |
| Findings | For each distinct symptom, first observation time, confirming evidence, real bug, false alarm or unresolved, and separate CI and review matches with links and timestamps                                                                          |
| Delay    | Minutes from ordinary merge prerequisites being satisfied to trial release, summed across heads, including trial-only corrections and waits. Record the added browser step duration separately. Mark censored intervals on open or abandoned work. |
| Cost     | Writer, triage and extra correction tokens and USD at recorded provider rates, incremental runner minutes and cost at the stated runner rate, and human triage minutes. Mark missing prices unknown.                                               |

Freeze ordinary CI and independent review findings for the same head before
revealing a symptom. Keep both running even after a hidden failure. The
maintainer compares the behavior with the admitted requirement and a clean
reproduction, then matches by underlying defect, even if the wording differs.
Count repeat failures once. Credit a unique catch only if ordinary checks
completed without detecting it, independent review finished without reporting
it, and the fix passes the same journey. Missing comparisons earn no credit.
Report totals, median and maximum delay, and total incremental spend.

**Keep only if at least two distinct PRs yield a unique catch, at least eight
have complete comparisons and false alarms do not outnumber unique defects.**
Otherwise recommend deletion, including an early stop with insufficient
evidence. Leave the switch off pending the decision. Post results and the
recommendation before closing the issue. On rejection remove the setting,
writer, private records and browser gate in follow-up changes, preserving
ordinary checks and the public scorecard.

## Development proof uses real work

During development, prefer a real issue or work item with a useful outcome
to prove functionality end to end. Exercise the normal supported intake,
dispatch, execution, and delivery paths relevant to the change; do not invent
fake work units or no-op tasks just to produce a green run. Choose suitably
scoped work, respect existing ownership, and obtain any required operational
approval. This preference does not authorize extra production changes.

The maintainer grants standing permission to inspect any of our issue trackers
and select suitable real work for this proof. An empty durable work queue is
not a reason to ask the maintainer to supply an issue: inspect the trackers,
check current ownership and recent delivery evidence, and choose useful work
within the authorized scope. Keep separate operational approval requirements
and existing ownership boundaries in force.

Record the issue or work-item identifier, the actual path exercised, and
evidence of the useful result. A successful dispatch or worker exit alone
does not prove that the requested work was delivered. If no suitable real
work is available, state what remains unproven rather than presenting a
synthetic run as real-work acceptance.

Fixtures, mocks, deterministic regression tests, and narrowly scoped synthetic
canaries still belong where they protect a specific contract or safely
exercise a failure. Label their evidence accurately: they supplement, rather
than substitute for, real-work proof of the full development workflow.

## LCARS verification time

Keep server unit tests in Node and give browser-dependent unit tests a DOM.
One CI job runs the Console Node projects and then the DOM projects, each with
its process-isolated cases. Both runs must pass, and a run that finds no tests
fails, so dropping a group cannot leave `Verify` green. A failure in one does
not skip the other. The default Console test target still runs both groups.
Compare the wall time of the job's `Test Console` step, which covers both.
Independent Firestore cases may overlap only with separate data and per-test
invariant checks. The emulator and selected browser suites always execute.
Nx can reuse successful Go vet and isolated runner fixture checks when their
source, test inputs and toolchain match. Measure cold execution separately
from cache hits.

Direct-runner scenarios may overlap in two independent processes. Give each
process a private fake image, reset the executable search path for each
scenario and wait for both results. Either failure fails verification. Keep
the same scenarios and assertions on the serial and concurrent paths.

## Job capacity

Every complete job is limited to 2 CPU, 6 GiB RAM and 40 GiB storage; smaller
lane limits still apply. Requests equal enforced limits, including setup,
helpers, services, caches, images and scratch. Fit the complete envelope on one
supported runner after its host/service reserves. Preserve resource failures;
reduce or split work instead of increasing its allocation.

GitHub-hosted jobs use [`ubuntu-slim`](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
(1 CPU, 5 GB RAM, 14 GB storage), including
fork verification. The provider enforces a 15-minute timeout and unprivileged
execution. A failed or timed-out capped job remains a failed result; it never
falls back to a larger runner. Trusted heavy verification keeps its existing
ARC lane and that lane's equal requests/limits.
