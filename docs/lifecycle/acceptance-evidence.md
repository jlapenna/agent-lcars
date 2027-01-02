# Acceptance evidence

Part of [Agent dispatch](../lifecycle-systems.md). What proves a Work item done.

## Acceptance evidence

Implementation agents derive observable criteria from the original request
and spec before editing and carry them into the PR description. The
independent reviewer reconciles them against the request and applicable
contract, including on re-review. No manual checklist is required. The
reviewer inspects tests and exact-revision results for each behavior and
reports any unverified behavior explicitly. A validated material defect
uses REQUEST_CHANGES and the existing bounded PR remediation path. Missing
evidence alone does not change the review verdict. Post-deployment checks
remain separate Work and never change delivery semantics.

The review body carries a single fenced lcars-acceptance JSON array. New
receipts contain 1–32 rows, each with a stable `id` (a letter followed by up
to 63 letters, digits, dots, underscores, colons or hyphens), `scope`
(`source`, `ci` or `deployment`), criterion (1–240 characters), status
(passed, failed or unknown), and evidence (1–500 characters). IDs and
criterion text are unique within the receipt. A rename retains its ID. A
split or merge may list related IDs in `reconciles` (up to 32 distinct IDs,
excluding itself); this records the relationship and never retires a
requirement. Keep every prior identified requirement as a row, including
unmet ones. Explain any authorized scope change against the original
request/spec in its evidence; leave unproven requirements unknown.

A source row reports inspected source/assertions. A CI row names `check`
(the exact GitHub Actions check run name, 1–120 characters) whose successful
execution proves that criterion on its own. Source and deployment rows
cannot name a check. The Console refreshes CI outcomes only from an
unambiguous GitHub Actions check on the exact current head; ambiguous,
skipped or missing results remain unknown. Deployment evidence remains
unknown in a review receipt even when source or CI is green. A separately
verified deployment observation is required to prove runtime acceptance;
this contract does not manufacture that observation or mark it passed.
Confirmed failures remain failed. Approval alone proves no criterion.

Read only marked reviews by the LCARS reviewer identity. GitHub supplies
the revision and review identity. A later push makes older results
historical. Build requirement history from all reviews before limiting the
visible history. If a later receipt omits a known ID, show that requirement
as unknown with an explicit unreconciled warning; do not reuse its earlier
pass, CI result, or evidence as current proof. This applies even when the
later review has no receipt or uses the legacy format. Dismissal invalidates
proof without erasing requirement identity. New identified submissions
must retain every prior ID; fail publication closed if prior reviews cannot
be read completely. Recheck run ownership and the PR head after that read.

Older clients without a block, or with 1–12 legacy rows containing only
criterion, status, evidence and optional check, remain compatible. Legacy
rows display unspecified scope: do not infer stable IDs or deployment
proof from their prose. Do not mix identified and legacy rows in one
receipt. The Console rejects malformed blocks and approval with a failed
criterion. Evidence gaps alone do not change the material-defect verdict;
they remain visibly unverified and cannot count as successful acceptance.

### Automatic evidence after merge

On a merged same-repository pull request to the watched default branch,
record one durable receipt per repository, PR and head in the dispatch
database (orchestrator-factory). Admit only new events. Re-read GitHub,
require an exact marked LCARS approval and keep its id and ordered
criteria. Ignore forks, generated follow-up branches and missing or stale
evidence. This is asynchronous post-merge work. It cannot approve, merge,
deploy or change the original review. Keep existing pre-merge remediation.

Carried-forward gaps are presentation and denominator evidence only. They
cannot supply a missing current receipt for automatic admission, and their
inherited check names cannot schedule pending-check retries. Require at least
one actual row from the current approving receipt before admitting Factory
follow-ups; keep all unreconciled rows unknown in its acceptance total.

Read named Actions checks directly and wait for pending ones. A criterion with
no named check stays unknown: LCARS starts no work to prove it after the merge.
The receipt feeds Factory Performance and regression capture.

A prior marked change request with a failed criterion followed by a
different approved merged revision qualifies for automatic regression
capture. Coverage preflight cannot widen this eligibility: an old or dismissed
approval, a finding alone, same-head review history or unknown history does not
establish a corrected failed criterion on a different revision. After existing
eligibility is established, incomplete trusted finding history prevents a
coverage skip and retains ordinary regression admission. Reuse the manual case
identity and spec. Before setting up a
reproduction, match each correction to existing and pending tests or skill
evaluations. When merged assertions cover every correction and passing
evidence applies to those cases at the reviewed head, cite the revision,
cases and results in a no-op. No replay on the defective revision is needed
for that outcome. Investigate uncertain coverage and avoid duplicating
pending work. For each uncovered case, demonstrate failure before and
success after the fix before proposing a minimal redacted test or skill
evaluation for normal review. A correction to documentation or agent
instructions alone gets no repository test: under the
[testing policy](../testing-policy.md), a test that only matches text is not
coverage. Use a skill evaluation when the owning skill has a suite, and
otherwise report a no-op. Reserve factory/ for generated branches
to prevent follow-up chains. No review prose is copied into Work requests.

Use the unique scheduler grant with live pipeline and repository policy.
Maintenance processes bounded batches with deterministic Work and job ids,
a transactional daily limit of 1,000 new automatic Work or retry reservations
across the fleet (UTC), and a 24-hour admission window. Respect existing
holds and cancellation. Missing authority, exhausted allowance and failed
comparisons cannot count as success. Store evidence and
links separately from original results. No historical paid backfill.
