import type { SessionPlan } from '@agent-lcars/telemetry';
import { workflowPlanSchema, type WorkflowResult } from '@agent-lcars/work';

import { DependencyGraph } from './dependency-graph';
import { badge } from './inspection';
import { Outcomes } from './outcomes';

const example = workflowPlanSchema.parse({
  title: 'Split release',
  steps: [
    ['design', 'Define the release contract', 'platform', []],
    ['api', 'Implement the new endpoint', 'api', ['design']],
    ['ui', 'Connect the release screen', 'web', ['design']],
    ['verify', 'Check the integrated release', 'platform', ['api', 'ui']],
  ].map(([key, title, repo, needs]) => ({
    key,
    needs,
    when: key === 'verify' ? 'merged' : 'success',
    spec: {
      title,
      description: title,
      pipeline: 'codex',
      target: { repo: 'example/' + repo },
    },
  })),
});

const steps: WorkflowResult[] = [
  { key: 'design', state: 'done' },
  { key: 'api', state: 'done' },
  { key: 'ui', state: 'running' },
  { key: 'verify', state: 'waiting' },
];

const samplePlan: SessionPlan = {
  format: 'egm-lite',
  title: 'Connect release screen',
  totalSteps: 2,
  completedSteps: 1,
  inProgressSteps: 1,
  failedSteps: 0,
  skippedSteps: 0,
  steps: [
    { title: 'Wire the endpoint', status: 'completed' },
    { title: 'Check the release screen', status: 'in_progress' },
  ],
  proofs: [
    {
      label: 'Browser check',
      kind: 'verification',
      status: 'pending',
      detail: 'Waiting for the preview deployment',
    },
  ],
};
export function ExampleGraph() {
  const createdAt = '2026-01-01T12:00:00Z';
  const updatedAt = '2026-01-01T12:12:00Z';
  return (
    <>
      <Outcomes
        example
        view={{ steps, state: 'running', createdAt, updatedAt }}
        spend="Cost unavailable"
        now={Date.parse(updatedAt)}
      />
      <DependencyGraph
        plan={example}
        results={steps}
        inspection={{
          summary:
            'Example · Select ui to explore the agent plan and proof gates.',
          badges: [badge('ui', samplePlan)],
        }}
        sample={{ key: 'ui', attempts: [1], attempt: 1, plan: samplePlan }}
      />
    </>
  );
}
