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

The review body carries a single fenced lcars-acceptance JSON array with
1–12 rows. Each row has criterion (1–240 characters), status (passed,
failed or unknown), evidence (1–500 characters) and optionally check (the
exact check run name, 1–120 characters). The Console rejects malformed
blocks and approval with a failed criterion. Older clients without a block
remain compatible. Read only the LCARS reviewer identity's marked reviews
in watched repositories. GitHub supplies the revision and review identity.
A later push makes older results historical. For named checks use current
GitHub Actions check runs for that head, so a pending result can resolve
without another review. Treat ambiguous, skipped or missing checks as
unknown. Never infer success from approval alone.

### Automatic evidence after merge

On a merged same-repository pull request to the watched default branch,
record one durable receipt per repository, PR and head in the dispatch
database (orchestrator-factory). Admit only new events. Re-read GitHub,
require an exact marked LCARS approval and keep its id and ordered
criteria. Ignore forks, generated follow-up branches and missing or stale
evidence. This is asynchronous post-merge work. It cannot approve, merge,
deploy or change the original review. Keep existing pre-merge remediation.

Read named Actions checks directly and wait for pending ones. A criterion with
no named check stays unknown: LCARS starts no work to prove it after the merge.
The receipt feeds Factory Performance and regression capture.

A prior marked change request with a failed criterion followed by a
different approved merged revision qualifies for automatic regression
capture. Reuse the manual case identity and spec. Before setting up a
reproduction, match each correction to existing and pending tests or skill
evaluations. When merged assertions cover every correction and passing
evidence applies to those cases at the reviewed head, cite the revision,
cases and results in a no-op. No replay on the defective revision is needed
for that outcome. Investigate uncertain coverage and avoid duplicating
pending work. For each uncovered case, demonstrate failure before and
success after the fix before proposing a minimal redacted test or skill
evaluation for normal review. Reserve factory/ for generated branches
to prevent follow-up chains. No review prose is copied into Work requests.

Use the unique scheduler grant with live pipeline and repository policy.
Maintenance processes bounded batches with deterministic Work and job ids,
a transactional daily limit of 1,000 new automatic Work or retry reservations
across the fleet (UTC), and a 24-hour admission window. Respect existing
holds and cancellation. Missing authority, exhausted allowance and failed
comparisons cannot count as success. Store evidence and
links separately from original results. No historical paid backfill.
