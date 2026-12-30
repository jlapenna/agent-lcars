import { type WorkflowView, workIdSchema } from '@agent-lcars/work';
import { Group, Stack, Text } from '@mantine/core';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { controlPlaneRepository } from '@/lib/deployment';

import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { LiveDashboard } from '../../live-dashboard';
import { OpsPanel, StateMark } from '../../ops-primitives';
import { PacificTime } from '../../pacific-time';
import { context } from '../context';
import { WorkSubnav } from '../work-subnav';
import { getWorkflow, listWorkflows } from './actions';
import { DependencyGraph } from './dependency-graph';
import { ExampleGraph } from './example-graph';
import {
  initialStepHref,
  type InspectionQuery,
  workflowTelemetry,
} from './inspection';
import { Outcomes, progress } from './outcomes';
import { ProposalReview } from './proposal-review';
import { tone } from './tone';
import { WorkflowControls } from './workflow-controls';

type Query = InspectionQuery & { id?: string };
type Access = { isAdmin: boolean; query: Query };
async function Detail({
  view,
  isAdmin,
  query,
}: { view: WorkflowView } & Access) {
  const ctx = await context();
  const workflow = await ctx.runtime.store.readWorkflow(view.id);
  const proposal =
    workflow?.proposalId && workflow.owner === ctx.principal?.principal
      ? await ctx.runtime.store.readProposal(workflow.proposalId)
      : undefined;
  const source =
    proposal?.approved &&
    proposal.workflowId === view.id &&
    proposal.owner === ctx.principal?.principal
      ? proposal.source
      : undefined;
  const { spend, inspection } = await workflowTelemetry(
    view.steps,
    isAdmin,
    query,
    ctx.sessionDocsForRuns,
  );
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
        {source && (
          <Group gap="xs">
            <Link href={'/work/' + source.workId}>
              Planner report · {source.runId}
            </Link>
            {source.issue && (
              <a
                href={
                  'https://github.com/' +
                  source.repo +
                  '/issues/' +
                  source.issue
                }
              >
                {source.repo}#{source.issue}
              </a>
            )}
          </Group>
        )}
        {view.reason && <Text>{view.reason}</Text>}
        <Outcomes view={view} now={ctx.now().getTime()} spend={spend} />
        {isAdmin && <LiveDashboard />}
        <DependencyGraph
          inspection={inspection}
          workflowId={isAdmin ? view.id : undefined}
          query={isAdmin ? query : undefined}
          key={view.id}
          plan={view.plan}
          results={view.steps}
        />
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
                    {step.prompt && (
                      <Text>
                        {step.prompt.title} · {step.prompt.repo} · {step.agent}
                      </Text>
                    )}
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

async function Content({ query, isAdmin }: Access) {
  const { id } = query;
  if (id !== undefined) {
    if (!workIdSchema.safeParse(id).success)
      return <Text>Invalid workflow id.</Text>;
    const [err, view] = await getWorkflow({ id });
    if (err) return <Text>Could not load workflow. {err.message}</Text>;
    if (isAdmin) {
      const href = initialStepHref(view.id, view.steps, query);
      if (href) redirect(href);
    }
    return <Detail view={view} query={query} isAdmin={isAdmin} />;
  }
  const [err, data] = await listWorkflows({});
  if (err) return <Text>Could not load workflows. {err.message}</Text>;
  return (
    <OpsPanel
      title="Recent workflows"
      count={data.workflows.length}
      actions={
        <Group gap="xs">
          <ProposalReview repo={controlPlaneRepository()} />
          <WorkflowControls repo={controlPlaneRepository()} />
        </Group>
      }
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
              {progress(view.steps)} · <PacificTime value={view.updatedAt} />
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

export default consolePage<{ searchParams: Promise<Query> }>({
  current: 'work',
  title: 'Workflows',
  loadingRows: 4,
  access: 'signed-in',
  async render({ route, session }) {
    const query = await route.searchParams;
    return {
      subtitle: 'Dependent Work items',
      body: (
        <>
          <WorkSubnav current="workflows" />
          <ConsoleWorkspace ariaLabel="Workflows">
            <Content query={query} isAdmin={session.user?.isAdmin === true} />
          </ConsoleWorkspace>
        </>
      ),
    };
  },
});
