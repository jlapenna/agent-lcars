import type { SessionPlan } from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  formatPlanProgress,
  PlanProgressMark,
  planProgressTone,
  SessionPlanPanel,
} from './session-plan-panel';

afterEach(() => {
  cleanup();
});

function samplePlan(overrides: Partial<SessionPlan> = {}): SessionPlan {
  return {
    format: 'egm-lite',
    title: 'Native EGM Plan Support',
    sourcePath: 'egm_lite_checklist.md',
    totalSteps: 3,
    completedSteps: 1,
    inProgressSteps: 1,
    failedSteps: 0,
    skippedSteps: 0,
    steps: [
      {
        title: 'Author canonical spec',
        status: 'completed',
        section: 'Phase 1',
      },
      { title: 'Implement parsers', status: 'in_progress', section: 'Phase 1' },
      { title: 'Add console UI', status: 'pending', section: 'Phase 2' },
    ],
    proofs: [
      {
        label: 'Spec Review',
        kind: 'spec-review',
        status: 'passed',
        detail: 'LGTM',
      },
      {
        label: 'Goldfish Review',
        kind: 'goldfish-review',
        status: 'pending',
        path: 'goldfish_review_report.md',
      },
    ],
    ...overrides,
  };
}

describe('SessionPlanPanel', () => {
  it('renders EGM plan title, source path, progress bar, proofs, and grouped steps', () => {
    render(
      <MantineProvider>
        <SessionPlanPanel plan={samplePlan()} />
      </MantineProvider>,
    );

    expect(screen.getByTestId('session-plan-panel')).toBeTruthy();
    expect(screen.getByTestId('session-plan-title').textContent).toBe(
      'Native EGM Plan Support',
    );
    expect(screen.getByTestId('session-plan-source').textContent).toBe(
      'egm_lite_checklist.md',
    );
    const bar = screen.getByTestId('session-plan-bar');
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.getAttribute('aria-valuemax')).toBe('3');

    const proofs = screen.getAllByTestId('session-plan-proof');
    expect(proofs).toHaveLength(2);
    expect(proofs[0]?.textContent).toContain('Spec Review · LGTM');

    expect(screen.getByText('Phase 1')).toBeTruthy();
    expect(screen.getByText('Phase 2')).toBeTruthy();
    expect(screen.getByText('Author canonical spec')).toBeTruthy();
    expect(screen.getByText('Implement parsers')).toBeTruthy();
    expect(screen.getByText('Add console UI')).toBeTruthy();
  });

  it('shows truncation note when plan.truncated is true', () => {
    render(
      <MantineProvider>
        <SessionPlanPanel
          plan={samplePlan({ totalSteps: 62, truncated: true })}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('session-plan-truncated').textContent).toContain(
      'Showing 3 of 62 steps.',
    );
  });

  it('renders compact PlanProgressMark with accurate tone and label', () => {
    const plan = samplePlan();
    expect(formatPlanProgress(plan)).toBe('EGM Lite · 1/3');
    expect(planProgressTone(plan)).toBe('busy');
    expect(
      planProgressTone(samplePlan({ completedSteps: 3, inProgressSteps: 0 })),
    ).toBe('ok');
    expect(planProgressTone(samplePlan({ failedSteps: 1 }))).toBe('fail');

    render(
      <MantineProvider>
        <PlanProgressMark plan={plan} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('session-plan-progress').textContent).toBe(
      'EGM Lite · 1/3',
    );
  });
});
