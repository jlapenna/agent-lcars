# Work questions and failures

Part of [Console information architecture](../console-information-architecture.md). Shared questions, failure groups and acceptance.

## Shared Work questions

A native Work item shows the current [agent form](../work-interactions.md) in
Work Home and item detail. A parked human decision offers the same controls
in Inbox. Keep field labels visible, retain drafts on invalid input and show
the accepted reply on resolution. A competing Slack answer closes the form.

In item detail, the Work conversation and Inbox, wait for the current item
and round’s question read before offering a fallback reply, handoff choices
or retry. Only a parked GitHub run prompts a question read in Inbox. A failure
diagnosis can point to an older run. Show loading, then on
failure show “Couldn’t load the question” and “Reload question”. Reload only
reads the interaction. Keep an existing form draft across a failed refresh
with submission disabled until recovery. Rereading the same round likewise
keeps an open reply dialog, its text and its focus. A successful read restores the
current form or, when no unanswered form remains, the usual actions. Never
carry a form draft to a different item, round or request.

## Failure groups and acceptance in Work

In Overview and Needs you, put recurring scheduled failures in a separate
Automation section below the developer lists. Keep developer task counts,
actions and filters independent. Inspect up to 200 recent permitted items
in scope with at most five store pages. Disclose the sample size and
any truncation. Group at least two failed scheduled repository jobs by UTC
creation day, job family (including numbered shards), executing pipeline,
result category and whitespace-normalized error. Keep other items separate.
Show the number of items and repositories, time range, shared error, links
to each item and available previous-day-of-execution outcomes for those jobs.
Grouping is evidence
of similarity only. Never infer a cause or retry from similarity alone. See Factory Performance for diagnosis and verified recovery.

Work detail shows acceptance for a delivered pull request and GitHub PR
detail shows its own. Include the same check in the Progress section of the admin task conversation. Link from workflow steps by captured merge commit. Load live GitHub evidence on demand through Check evidence. Show the reviewed revision,
review link, criteria, evidence, stale and unknown states separately from
merge status. Retain prior reviews as history. A missing review, failed
lookup or check without a result cannot establish success.

Save as regression case previews the repository and source revision. Manual capture requires
confirmation by an operator with Codex access. Automatic capture shares its identity after a corrected failed criterion on a different approved merged revision.
Coverage preflight may avoid that eligible start; missing or unknown coverage
cannot create new eligibility. Both use normal Work to propose a fixture through a
protected PR. Use one deterministic Work id per repository, PR, head and merge time. Carry identifiers only across this boundary. For skill errors,
use the repository's existing eval suite and format. For product defects,
use the owning test suite. Keep raw sessions, private inputs, infrastructure
failures and credentials out of fixtures. Follow the [coverage and reproduction
rules](../lifecycle/acceptance-evidence.md#automatic-evidence-after-merge)
for both manual and automatic capture.
