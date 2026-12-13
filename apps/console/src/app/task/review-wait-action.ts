'use server';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { isControlPlaneRepository } from '@/lib/deployment';
import { createOrchestratorRuntime } from '@/lib/orchestrator-runtime';

const requireAdmin = createAdminAction(auth);

export async function inspectReviewWait(repo: string, issue: number) {
  await requireAdmin();
  if (
    typeof repo !== 'string' ||
    !Number.isSafeInteger(issue) ||
    issue <= 0 ||
    !isControlPlaneRepository(repo)
  ) {
    return null;
  }
  try {
    const runtime = createOrchestratorRuntime();
    const state = await runtime.readPullRequestReviewState?.(
      { repo, issue },
      { includePausedReviewWait: true },
    );
    if (!state) return null;
    return {
      head: state.head,
      reviewDecision: state.reviewDecision,
      pausedReviewWait: state.pausedReviewWait,
    };
  } catch {
    return null;
  }
}
