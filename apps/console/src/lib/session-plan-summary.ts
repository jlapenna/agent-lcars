import type { SessionPlan } from '@agent-lcars/telemetry';

export type SessionPlanSummary = ReturnType<typeof summarizeSessionPlan>;

export function summarizeSessionPlan(plan: SessionPlan) {
  return {
    format: plan.format,
    ...(plan.title && { title: plan.title }),
    totalSteps: plan.totalSteps,
    completedSteps: plan.completedSteps,
    inProgressSteps: plan.inProgressSteps,
    failedSteps: plan.failedSteps,
    skippedSteps: plan.skippedSteps,
  };
}
