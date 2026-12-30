import { Button, Group } from '@mantine/core';

import { ArtifactList } from '../../components/artifact-list';
import {
  artifactListingDeps,
  listAllArtifacts,
} from '../../lib/artifacts-listing-runtime';
import { artifactStore } from '../../lib/artifacts-store';
import { consolePage } from '../console-page';
import { ToolbarSelect } from '../console-toolbar';
import { ConsoleWorkspace } from '../console-workspace';
import { FilterToolbar } from '../filter-toolbar';
import { NavSuspense } from '../nav-suspense';
import { OpsPanel } from '../ops-primitives';
import { PageLoading } from '../page-loading';

interface PageProps {
  searchParams: Promise<{
    feedback?: string;
    provider?: string;
    public?: string;
    cursor?: string;
  }>;
}

type Filters = Awaited<PageProps['searchParams']>;

function href(filters: Filters): string {
  const query = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value),
  ).toString();
  return query ? `/artifacts?${query}` : '/artifacts';
}

async function ArtifactsBody({ filters }: { filters: Filters }) {
  const query = {
    newFeedback: filters.feedback === 'new',
    provider: filters.provider || undefined,
    publicOnly: filters.public === 'true',
  };
  const deps = { ...artifactListingDeps, store: artifactStore };
  // A cursor the list did not issue opens the first page.
  const page =
    (await listAllArtifacts(deps, { ...query, cursor: filters.cursor })) ??
    (await listAllArtifacts(deps, query));
  const artifacts = page?.artifacts ?? [];
  return (
    <ConsoleWorkspace
      ariaLabel="Artifacts"
      variant="list"
      toolbar={
        <FilterToolbar
          action="/artifacts"
          filters={{
            active: [
              query.newFeedback,
              query.provider,
              query.publicOnly,
            ].filter(Boolean).length,
            children: (
              <>
                <ToolbarSelect
                  name="feedback"
                  label="Feedback"
                  value={filters.feedback}
                  options={[
                    { value: '', label: 'All feedback' },
                    { value: 'new', label: 'New feedback' },
                  ]}
                />
                <ToolbarSelect
                  name="provider"
                  label="Tool"
                  value={filters.provider}
                  options={[
                    { value: '', label: 'All tools' },
                    ...(page?.providers ?? []).map((provider) => ({
                      value: provider,
                      label: provider,
                    })),
                  ]}
                />
                <ToolbarSelect
                  name="public"
                  label="Visibility"
                  value={filters.public}
                  options={[
                    { value: '', label: 'All visibility' },
                    { value: 'true', label: 'Public' },
                  ]}
                />
              </>
            ),
          }}
        />
      }
    >
      <OpsPanel
        title="Artifacts"
        count={artifacts.length}
        meta="new feedback first"
        className="ops-panel--inset"
      >
        <ArtifactList filter={{ kind: 'all' }} initialArtifacts={artifacts} />
        {(filters.cursor || page?.next) && (
          <Group mt="md" justify="space-between">
            {filters.cursor && (
              <Button
                component="a"
                href={href({ ...filters, cursor: undefined })}
                variant="default"
              >
                First page
              </Button>
            )}
            {page?.next && (
              <Button
                component="a"
                href={href({ ...filters, cursor: page.next })}
                variant="default"
                ml="auto"
              >
                Next page
              </Button>
            )}
          </Group>
        )}
      </OpsPanel>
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
