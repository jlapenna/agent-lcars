import { logger } from '@agent-lcars/logging';
import { Button, Group, Text } from '@mantine/core';

import { artifactsPageDeps } from '../../lib/artifacts-listing-runtime';
import {
  ARTIFACTS_PAGE_SIZE,
  type ArtifactsPage,
  readArtifactsPage,
} from '../../lib/artifacts-page';
import { consolePage } from '../console-page';
import { ToolbarSelect, ToolbarToggle } from '../console-toolbar';
import { ConsoleWorkspace } from '../console-workspace';
import { FilterToolbar } from '../filter-toolbar';
import { NavSuspense } from '../nav-suspense';
import { OpsPanel } from '../ops-primitives';
import { PageLoading } from '../page-loading';
import {
  FreshArtifactTable,
  QuietArtifactTable,
  toolName,
} from './artifact-table';
import { ShowOlderButton } from './show-older-button';

interface PageProps {
  searchParams: Promise<{
    feedback?: string;
    provider?: string;
    public?: string;
    show?: string;
  }>;
}

type Filters = Awaited<PageProps['searchParams']>;

function href(filters: Filters): string {
  const query = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value),
  ).toString();
  return query ? `/artifacts?${query}` : '/artifacts';
}

function shownCount(show: string | undefined): number {
  const count = Number(show);
  return Number.isSafeInteger(count) && count > ARTIFACTS_PAGE_SIZE
    ? count
    : ARTIFACTS_PAGE_SIZE;
}

function ArtifactPanels({
  page,
  filters,
  filtered,
}: {
  page: ArtifactsPage;
  filters: Filters;
  filtered: boolean;
}) {
  const { fresh, quiet, quietTotal } = page;
  const now = new Date();
  if (fresh.length === 0 && quietTotal === 0) {
    return filtered ? (
      <OpsPanel title="Nothing matches" className="artifact-panel">
        <Button component="a" href="/artifacts" variant="default" mt="md">
          Clear filters
        </Button>
      </OpsPanel>
    ) : (
      <OpsPanel title="No artifacts yet" className="artifact-panel">
        {null}
      </OpsPanel>
    );
  }
  const older = Math.min(ARTIFACTS_PAGE_SIZE, quietTotal - quiet.length);
  return (
    <>
      {fresh.length > 0 && (
        <OpsPanel
          title="New feedback"
          count={fresh.length}
          className="artifact-panel artifact-panel--fresh"
        >
          <FreshArtifactTable artifacts={fresh} now={now} />
        </OpsPanel>
      )}
      {fresh.length === 0 && !filtered && (
        <OpsPanel
          title="No new feedback"
          className="artifact-panel artifact-panel--none"
        >
          {null}
        </OpsPanel>
      )}
      {quietTotal > 0 && (
        <OpsPanel
          title={
            fresh.length > 0
              ? 'Everything else'
              : filtered
                ? 'Matching artifacts'
                : 'All artifacts'
          }
          className="artifact-panel"
        >
          <QuietArtifactTable artifacts={quiet} now={now} />
          {older > 0 && (
            <Group mt="md" className="artifact-panel__older">
              <ShowOlderButton
                href={href({
                  ...filters,
                  show: String(quiet.length + ARTIFACTS_PAGE_SIZE),
                })}
                count={older}
              />
              <Text size="sm" c="dimmed">
                {quiet.length} of {quietTotal} shown
              </Text>
            </Group>
          )}
        </OpsPanel>
      )}
    </>
  );
}

async function ArtifactsBody({ filters }: { filters: Filters }) {
  const query = {
    newFeedback: filters.feedback === 'new',
    provider: filters.provider || undefined,
    publicOnly: filters.public === 'true',
    show: shownCount(filters.show),
  };
  const page = await readArtifactsPage(artifactsPageDeps, query).catch(
    (error: unknown) => {
      logger.error('agent-lcars: failed to list artifacts:', error);
      return undefined;
    },
  );
  const active = [query.newFeedback, query.provider, query.publicOnly].filter(
    Boolean,
  ).length;
  return (
    <ConsoleWorkspace
      ariaLabel="Artifacts"
      variant="list"
      toolbar={
        <FilterToolbar
          action="/artifacts"
          foldable={false}
          filters={{
            active,
            children: (
              <>
                <ToolbarToggle
                  name="feedback"
                  value="new"
                  label="New feedback"
                  count={page?.counts.newFeedback}
                  checked={query.newFeedback}
                />
                <ToolbarToggle
                  name="public"
                  value="true"
                  label="Public"
                  count={page?.counts.public}
                  checked={query.publicOnly}
                />
                <ToolbarSelect
                  name="provider"
                  label="Tool"
                  value={filters.provider}
                  options={[
                    { value: '', label: 'All tools' },
                    ...(page?.providers ?? []).map((provider) => ({
                      value: provider,
                      label: toolName(provider),
                    })),
                  ]}
                />
              </>
            ),
          }}
        />
      }
    >
      {page ? (
        <ArtifactPanels page={page} filters={filters} filtered={active > 0} />
      ) : (
        <OpsPanel
          title="Could not load artifacts"
          className="artifact-panel artifact-panel--failed"
        >
          {/* A full load: the router would reuse the page it holds. */}
          <Button component="a" href={href(filters)} variant="default" mt="md">
            Try again
          </Button>
        </OpsPanel>
      )}
    </ConsoleWorkspace>
  );
}

export default consolePage<PageProps>({
  current: 'artifacts',
  title: 'Artifacts',
  access: 'admin',
  render: async ({ route }) => ({
    subtitle: 'Documents and files agents made',
    body: (
      <NavSuspense fallback={<PageLoading rows={6} header={false} />}>
        <ArtifactsBody filters={await route.searchParams} />
      </NavSuspense>
    ),
  }),
});
