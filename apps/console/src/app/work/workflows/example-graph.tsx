import { workflowPlanSchema } from '@agent-lcars/work';

import { DependencyGraph } from './dependency-graph';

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

export function ExampleGraph() {
  return (
    <DependencyGraph
      plan={example}
      results={[
        { key: 'design', state: 'done' },
        { key: 'api', state: 'done' },
        { key: 'ui', state: 'running' },
        { key: 'verify', state: 'waiting' },
      ]}
    />
  );
}
