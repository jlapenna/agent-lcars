import { isDispatchPipeline } from '@agent-lcars/dispatch-contracts';
import { Anchor, Stack, Text } from '@mantine/core';
import type { Session } from 'next-auth';

import { getWatchedRepos } from '@/lib/github-client';
import { linearConfig } from '@/lib/linear-config';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { consolePage } from '../../console-page';
import { ToolbarSelect } from '../../console-toolbar';
import { ConsoleWorkspace } from '../../console-workspace';
import { FilterToolbar } from '../../filter-toolbar';
import { OpsPanel } from '../../ops-primitives';
import { RelatedWork } from '../related-work';
import { WorkSubnav } from '../work-subnav';
import { listSources } from './actions';
import { RefreshIssueSources, RunIssue } from './issue-controls';

type Query = { tracker?: string; repo?: string; cursor?: string };
async function IssuesContent({
  query,
  session,
}: {
  query: Query;
  session: Session;
}) {
  const tracker = query.tracker === 'linear' ? 'linear' : 'github';
  const principal = session.user?.login
    ? resolvePrincipal(`github:${session.user.login}`, workGrants())
    : undefined;
  const canRun = principal?.scopes.includes('work.operator') === true;
  const watchedRepos = getWatchedRepos();
  const config = linearConfig();
  const teams = [...new Set(config?.routes.map((route) => route.teamId))].map(
    (id, index) => ({
      id,
      name:
        config?.teams?.find((team) => team.teamId === id)?.name ??
        `Configured team ${index + 1}`,
    }),
  );
  const [error, page] = await listSources({
    tracker,
    ...(query.repo ? { repo: query.repo } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
    limit: 50,
  });
  return (
    <>
      <WorkSubnav current="issues" />
      <ConsoleWorkspace
        ariaLabel="Issue sources"
        toolbar={
          <FilterToolbar
            action="/work/issues"
            primary={
              canRun ? (
                <RefreshIssueSources tracker={tracker} teams={teams} />
              ) : undefined
            }
            repo={{ value: query.repo, repos: watchedRepos }}
            filters={{
              // Always set: GitHub is the default tracker.
              active: 0,
              children: (
                <ToolbarSelect
                  name="tracker"
                  label="Tracker"
                  value={tracker}
                  options={[
                    { value: 'github', label: 'GitHub' },
                    { value: 'linear', label: 'Linear' },
                  ]}
                />
              ),
            }}
          />
        }
      >
        <OpsPanel
          title="Issue sources"
          count={page?.issues.length}
          meta="Current tracker state"
        >
          {error ? (
            <Text role="alert">Could not read issues: {error.message}</Text>
          ) : (
            <Stack gap="lg">
              {page.issues.length === 0 ? (
                <Text c="dimmed">
                  No issues on this page. Refresh the tracker to load its
                  current issues.
                </Text>
              ) : null}
              {page.issues.map((source) => {
                const reference = source.issue.reference;
                const choices =
                  reference.tracker === 'linear'
                    ? (config?.routes ?? [])
                        .filter(
                          (route) =>
                            route.teamId === source.issue.teamId &&
                            principal?.pipelines.includes(route.pipeline),
                        )
                        .map(({ repo, pipeline }) => ({ repo, pipeline }))
                    : (principal?.pipelines ?? [])
                        .filter(isDispatchPipeline)
                        .map((pipeline) => ({
                          repo: reference.repo,
                          pipeline,
                        }));
                return (
                  <div
                    key={source.issue.url}
                    data-testid={`issue-source-${source.issue.identifier}`}
                    className="issue-source-row"
                  >
                    <Stack gap={4}>
                      <Anchor
                        href={source.issue.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {source.issue.identifier} · {source.issue.title}
                      </Anchor>
                      <Text size="xs" c="dimmed">
                        {reference.tracker === 'linear' ? 'Linear' : 'GitHub'} ·{' '}
                        {source.repo ?? 'Repository not selected'} ·{' '}
                        {source.issue.status?.name ?? source.issue.state}
                      </Text>
                      <Text size="xs">
                        {source.issue.assignees
                          .map((assignee) => assignee.name)
                          .join(', ') || 'Unassigned'}
                      </Text>
                    </Stack>
                    <div className="issue-source-actions">
                      {source.workId ? (
                        <Anchor href={`/work/${source.workId}`}>
                          Open Work →
                        </Anchor>
                      ) : canRun ? (
                        <RunIssue
                          issue={reference}
                          sourceUrl={source.issue.url}
                          repository={source.repo}
                          choices={choices}
                        />
                      ) : null}
                      {canRun && reference.tracker === 'github' && (
                        <RelatedWork
                          draftLabel="New work draft"
                          repos={watchedRepos}
                          repository={reference.repo}
                          kind="issue"
                          id={reference.repo + '#' + reference.issue}
                          title={source.issue.title}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
              {page.nextCursor ? (
                <Anchor
                  href={`/work/issues?${new URLSearchParams({ tracker, ...(query.repo ? { repo: query.repo } : {}), cursor: page.nextCursor })}`}
                >
                  Next issues →
                </Anchor>
              ) : null}
            </Stack>
          )}
        </OpsPanel>
      </ConsoleWorkspace>
    </>
  );
}

export default consolePage<{ searchParams: Promise<Query> }>({
  current: 'work',
  title: 'Issue sources',
  loadingRows: 4,
  access: 'signed-in',
  async render({ route, session }) {
    const query = await route.searchParams;
    return {
      subtitle: 'GitHub and Linear',
      utilities: { initialRepoKey: query.repo },
      body: <IssuesContent query={query} session={session} />,
    };
  },
});
