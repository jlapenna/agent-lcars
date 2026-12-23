import type {
  SessionPlan,
  SessionPlanStep,
  SessionPlanStepStatus,
} from '@agent-lcars/telemetry';
import { SESSION_PLAN_FORMAT_LABELS } from '@agent-lcars/telemetry';
import { Code, Group, Stack, Text } from '@mantine/core';

import { Eyebrow } from '../../eyebrow';
import {
  OpsPanel,
  PLAN_PROOF_TONE,
  PLAN_STEP_TONE,
  StateMark,
  type StateTone,
} from '../../ops-primitives';
import { RelativeTime } from '../../relative-time';

export type SessionPlanSummary = Pick<
  SessionPlan,
  | 'format'
  | 'title'
  | 'totalSteps'
  | 'completedSteps'
  | 'inProgressSteps'
  | 'failedSteps'
  | 'skippedSteps'
>;

export const PLAN_STEP_LABELS: Record<SessionPlanStepStatus, string> = {
  completed: 'Done',
  in_progress: 'In progress',
  failed: 'Failed',
  skipped: 'Skipped',
  pending: 'Pending',
};

export function planProgressTone(plan: SessionPlanSummary): StateTone {
  if (plan.failedSteps > 0) return 'fail';
  if (plan.totalSteps > 0 && plan.completedSteps === plan.totalSteps) {
    return 'ok';
  }
  if (plan.inProgressSteps > 0) return 'busy';
  return 'neutral';
}

export function formatPlanProgress(plan: SessionPlanSummary): string {
  const formatLabel = SESSION_PLAN_FORMAT_LABELS[plan.format];
  if (plan.totalSteps === 0) return formatLabel;
  return `${formatLabel} · ${plan.completedSteps}/${plan.totalSteps}`;
}

/** Compact plan progress indicator for SessionRow (table, card, preview). */
export function PlanProgressMark({
  plan,
}: {
  plan: SessionPlanSummary | undefined;
}) {
  if (!plan) return null;
  const label = formatPlanProgress(plan);
  return (
    <StateMark
      tone={planProgressTone(plan)}
      title={plan.title ? `${label}: ${plan.title}` : label}
      data-testid="session-plan-progress"
    >
      {label}
    </StateMark>
  );
}

interface StepGroup {
  section?: string;
  steps: SessionPlanStep[];
}

function groupStepsBySection(steps: readonly SessionPlanStep[]): StepGroup[] {
  const groups: StepGroup[] = [];
  for (const step of steps) {
    const last = groups[groups.length - 1];
    if (last && last.section === step.section) {
      last.steps.push(step);
    } else {
      groups.push({ section: step.section, steps: [step] });
    }
  }
  return groups;
}

/**
 * Full plan and proof view on `/sessions/<id>` (docs/session-plans.md).
 * Renders format, source path, flat LCARS progress bar, EGM/verification
 * proof gates, and the bounded step list grouped by section.
 */
export function SessionPlanPanel({ plan }: { plan: SessionPlan }) {
  const formatLabel = SESSION_PLAN_FORMAT_LABELS[plan.format];
  const percent =
    plan.totalSteps > 0
      ? Math.round((plan.completedSteps / plan.totalSteps) * 100)
      : 0;
  const countLabel =
    plan.totalSteps > 0
      ? `${plan.completedSteps}/${plan.totalSteps} (${percent}%)`
      : formatLabel;

  const statusParts: string[] = [];
  if (plan.inProgressSteps > 0) {
    statusParts.push(`${plan.inProgressSteps} in progress`);
  }
  if (plan.failedSteps > 0) {
    statusParts.push(`${plan.failedSteps} failed`);
  }
  if (plan.skippedSteps > 0) {
    statusParts.push(`${plan.skippedSteps} skipped`);
  }

  const groups = groupStepsBySection(plan.steps);

  return (
    <OpsPanel
      title="Plan"
      count={countLabel}
      meta={
        plan.updatedAt ? (
          <>
            {formatLabel} · updated <RelativeTime iso={plan.updatedAt} />
          </>
        ) : (
          formatLabel
        )
      }
      data-testid="session-plan-panel"
    >
      <Stack gap="md">
        {(plan.title || plan.sourcePath) && (
          <Group gap="sm" wrap="wrap" align="baseline">
            {plan.title && (
              <Text size="sm" fw={600} data-testid="session-plan-title">
                {plan.title}
              </Text>
            )}
            {plan.sourcePath && (
              <Code data-testid="session-plan-source">{plan.sourcePath}</Code>
            )}
          </Group>
        )}

        {plan.totalSteps > 0 && (
          <Stack gap={6}>
            <div
              className="plan-progress-bar"
              role="progressbar"
              aria-label={`Plan progress: ${plan.completedSteps} of ${plan.totalSteps} steps completed`}
              aria-valuemin={0}
              aria-valuemax={plan.totalSteps}
              aria-valuenow={plan.completedSteps}
              data-testid="session-plan-bar"
            >
              <div
                className="plan-progress-bar__fill"
                style={{ width: `${percent}%` }}
              />
            </div>
            {statusParts.length > 0 && (
              <Text size="xs" c="dimmed">
                {statusParts.join(' · ')}
              </Text>
            )}
          </Stack>
        )}

        {plan.proofs && plan.proofs.length > 0 && (
          <Stack gap={6} data-testid="session-plan-proofs">
            <Eyebrow>Proofs &amp; review gates</Eyebrow>
            <Group gap="sm" wrap="wrap">
              {plan.proofs.map((proof, idx) => (
                <Group
                  key={`${proof.kind}-${proof.label}-${idx}`}
                  gap={6}
                  wrap="nowrap"
                >
                  <StateMark
                    tone={PLAN_PROOF_TONE[proof.status]}
                    title={proof.path}
                    data-testid="session-plan-proof"
                  >
                    {proof.label}
                    {proof.detail ? ` · ${proof.detail}` : ''}
                  </StateMark>
                </Group>
              ))}
            </Group>
          </Stack>
        )}

        {groups.length > 0 && (
          <Stack gap="sm" data-testid="session-plan-steps">
            {groups.map((group, groupIdx) => (
              <Stack key={group.section ?? `group-${groupIdx}`} gap={6}>
                {group.section && <Eyebrow>{group.section}</Eyebrow>}
                <ol className="plan-steps">
                  {group.steps.map((step, stepIdx) => (
                    <li
                      key={`${step.title}-${stepIdx}`}
                      className="plan-step"
                      data-status={step.status}
                    >
                      <StateMark
                        tone={PLAN_STEP_TONE[step.status]}
                        data-testid="session-plan-step-status"
                      >
                        {PLAN_STEP_LABELS[step.status]}
                      </StateMark>
                      <Text size="sm" className="plan-step__title">
                        {step.title}
                      </Text>
                    </li>
                  ))}
                </ol>
              </Stack>
            ))}
            {plan.truncated && (
              <Text size="xs" c="dimmed" data-testid="session-plan-truncated">
                Showing {plan.steps.length} of {plan.totalSteps} steps.
              </Text>
            )}
          </Stack>
        )}
      </Stack>
    </OpsPanel>
  );
}
