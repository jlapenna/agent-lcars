import { type WorkflowView, workIdSchema } from '@agent-lcars/work';
import { Group, Stack, Text } from '@mantine/core';
import Link from 'next/link';

import { controlPlaneRepository } from '@/lib/deployment';

import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { OpsPanel, StateMark } from '../../ops-primitives';
import { context } from '../context';
import { WorkSubnav } from '../work-subnav';
import { getWorkflow, listWorkflows } from './actions';
import { DependencyGraph } from './dependency-graph';
import { ExampleGraph } from './example-graph';
import { Outcomes, progress, workflowSpend } from './outcomes';
import { tone } from './tone';
import { WorkflowControls } from './workflow-controls';

async function Detail({ view }: { view: WorkflowView }) {
  const ctx = await context();
  const runs = view.steps.flatMap((s) => (s.runId ? [s.runId] : []));
  const spend = workflowSpend(view.steps, await ctx.sessionDocsForRuns(runs));
  return (
    <OpsPanel
      title={view.plan.title}
      meta={<StateMark tone={tone(view.state)}>{view.state}</StateMark>}
      actions={
        ['running', 'waiting', 'blocked'].includes(view.state) ? (
          <WorkflowControls id={view.id} />
        ) : undefined
      }
    >
      <Stack>
        <Text size="sm">
          {view.id} · Up to {view.plan.parallelism} concurrent steps · Deadline{' '}
          {view.deadline}
        </Text>
        {view.reason && <Text>{view.reason}</Text>}
        <Outcomes view={view} now={ctx.now().getTime()} spend={spend} />
        <DependencyGraph key={view.id} plan={view.plan} results={view.steps} />
        <details>
          <summary>All steps</summary>
          <Stack>
            {view.steps.map((result, i) => {
              const step = view.plan.steps[i];
              if (!step) return null;
              return (
                <Stack gap={4} key={result.key}>
                  <Group gap="xs">
                    <StateMark tone={tone(result.state)}>
                      {result.state}
                    </StateMark>
                    <Text fw={600}>{result.key}</Text>
                    {step.spec && (
                      <Text>
                        {step.spec.title} · {step.spec.target?.repo}
                      </Text>
                    )}
                  </Group>
                  <Text size="sm" c="dimmed">
                    {step.needs.length
                      ? 'After ' + step.needs.join(', ') + ' · ' + step.when
                      : step.workId
                        ? 'Linked work'
                        : 'Starts immediately'}
                  </Text>
                  {result.workId && (
                    <Group gap="xs">
                      <Link href={'/work/' + result.workId}>
                        {result.runId ?? result.workId}
                      </Link>
                      <Text size="sm">
                        {result.attempts}{' '}
                        {result.attempts === 1 ? 'run' : 'runs'}
                      </Text>
                    </Group>
                  )}
                  {result.mergeCommit && (
                    <Text size="sm">Merged at {result.mergeCommit}</Text>
                  )}
                  {result.reason && <Text size="sm">{result.reason}</Text>}
                </Stack>
              );
            })}
          </Stack>
        </details>
        <details>
          <summary>Plan JSON</summary>
          <pre>{JSON.stringify(view.plan, null, 2)}</pre>
        </details>
      </Stack>
    </OpsPanel>
  );
}

async function Content({ id }: { id?: string }) {
  if (id !== undefined) {
    if (!workIdSchema.safeParse(id).success)
      return <Text>Invalid workflow id.</Text>;
    const [err, view] = await getWorkflow({ id });
    if (err) return <Text>Could not load workflow. {err.message}</Text>;
    return <Detail view={view} />;
  }
  const [err, data] = await listWorkflows({});
  if (err) return <Text>Could not load workflows. {err.message}</Text>;
  return (
    <OpsPanel
      title="Recent workflows"
      count={data.workflows.length}
      actions={<WorkflowControls repo={controlPlaneRepository()} />}
    >
      <Stack>
        {!data.workflows.length && (
          <Text>
            No workflows yet. Choose a template or supply a JSON plan.
          </Text>
        )}
        {data.workflows.map((view) => (
          <Group key={view.id}>
            <StateMark tone={tone(view.state)}>{view.state}</StateMark>
            <Link href={'/work/workflows?id=' + view.id}>
              {view.plan.title}
            </Link>
            <Text size="sm" c="dimmed">
              {progress(view.steps)} · {view.updatedAt}
            </Text>
          </Group>
        ))}
        <details open={data.workflows.length === 0}>
          <summary>Example workflow · Split release</summary>
          <ExampleGraph />
        </details>
      </Stack>
    </OpsPanel>
  );
}

export default consolePage<{ searchParams: Promise<{ id?: string }> }>({
  current: 'work',
  title: 'Workflows',
  loadingRows: 4,
  access: 'signed-in',
  async render({ route }) {
    const { id } = await route.searchParams;
    return {
      subtitle: 'Dependent Work items',
      body: (
        <>
          <WorkSubnav current="workflows" />
          <ConsoleWorkspace ariaLabel="Workflows">
            <Content id={id} />
          </ConsoleWorkspace>
        </>
      ),
    };
  },
});
