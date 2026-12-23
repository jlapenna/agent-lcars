import type { GithubAnchorProjection } from '@agent-lcars/orchestrator';

export function deliveryProgress(pr: GithubAnchorProjection) {
  const failed = pr.failingChecks?.length;
  const threads = pr.unresolvedReviewThreadCount;
  const runs = pr.checkRuns ?? [];
  const review = threads
    ? threads + ' unresolved'
    : pr.requestedReviewerLogins?.length
      ? 'Requested'
      : pr.reviewRequirement === 'not-required'
        ? 'Optional'
        : pr.reviewRequirement === 'required'
          ? 'Required'
          : 'Unknown';
  const checks = failed
    ? failed + ' failed'
    : pr.ciRunning
      ? 'Running'
      : pr.checksTruncated
        ? 'Partial'
        : runs.length &&
            runs.every((check) => check.conclusion?.toLowerCase() === 'success')
          ? runs.length + ' passed'
          : runs.length
            ? 'See checks'
            : 'Unknown';
  return {
    Implementation: pr.draft ? 'Draft' : 'PR opened',
    Review: review,
    Checks: checks,
    Merge: pr.mergedAt
      ? 'Complete'
      : pr.state === 'open'
        ? pr.autoMergeEnabled
          ? 'Automatic'
          : 'Open'
        : pr.mergedAt === null
          ? 'Closed'
          : 'Unknown',
  };
}
