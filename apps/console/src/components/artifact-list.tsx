'use client';

import type { ArtifactListing } from '@agent-lcars/work';
import { Anchor, Badge, Group, Loader, Stack, Text } from '@mantine/core';
import { useEffect, useState } from 'react';

import { ArtifactPreviewToggle } from '../app/artifact-viewer';
import { DataTable } from '../app/data-table';

export type ArtifactListFilter =
  | {
      readonly kind: 'session';
      readonly host: string;
      readonly sessionId: string;
    }
  | { readonly kind: 'work'; readonly workId: string }
  | { readonly kind: 'job'; readonly jobOccurrence: string }
  | { readonly kind: 'github'; readonly repo: string; readonly issue: number }
  /** Every artifact, drawn as the Artifacts page's table. */
  | { readonly kind: 'all' };

export interface ArtifactListProps {
  readonly filter: ArtifactListFilter;
  readonly heading?: string;
  readonly compact?: boolean;
  /** Read-only fallback filenames from legacy `SessionDoc.artifacts` rendered
   * only when no `ArtifactRecord` rows exist for this owner. */
  readonly legacyFiles?: readonly {
    readonly name: string;
    readonly href: string;
  }[];
  /** Optional preloaded artifacts (SSR, or the page's own read). */
  readonly initialArtifacts?: readonly ArtifactListing[];
}

type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly artifacts: readonly ArtifactListing[] }
  | { readonly status: 'forbidden' }
  | { readonly status: 'error'; readonly message: string };

function filterQuery(filter: ArtifactListFilter): string {
  const params = new URLSearchParams();
  switch (filter.kind) {
    case 'all':
      break;
    case 'session':
      params.set('host', filter.host);
      params.set('sessionId', filter.sessionId);
      break;
    case 'work':
      params.set('workId', filter.workId);
      break;
    case 'job':
      params.set('jobOccurrence', filter.jobOccurrence);
      break;
    case 'github':
      params.set('repo', filter.repo);
      params.set('issue', String(filter.issue));
      break;
  }
  return params.toString();
}

const FEEDBACK_LABEL: Record<ArtifactListing['feedback'], string> = {
  new: 'New feedback',
  none: 'None',
  'not-reported': 'Not reported',
};

const LISTENING_LABEL: Record<ArtifactListing['listening'], string> = {
  watching: 'Listening',
  pending: 'Pending',
  none: 'No',
};

/** The phone's second line has no column heads to name the value. */
const PHONE_LISTENING_LABEL: Record<ArtifactListing['listening'], string> = {
  watching: 'Listening',
  pending: 'Pending watch',
  none: 'Not listening',
};

function FeedbackValue({
  feedback,
}: {
  feedback: ArtifactListing['feedback'];
}) {
  return feedback === 'new' ? (
    <Badge size="xs" variant="filled">
      {FEEDBACK_LABEL.new}
    </Badge>
  ) : (
    <Text span size="xs" c="dimmed">
      {FEEDBACK_LABEL[feedback]}
    </Text>
  );
}

/** A row opens the artifact in its own tool. */
function ArtifactTitle({
  artifact,
  className,
}: {
  artifact: ArtifactListing;
  className?: string;
}) {
  return artifact.viewerUrl ? (
    <Anchor
      href={artifact.viewerUrl}
      target="_blank"
      rel="noreferrer"
      size="sm"
      className={className}
    >
      {artifact.title} ↗
    </Anchor>
  ) : (
    <Text size="sm">{artifact.title}</Text>
  );
}

/** Nothing updates a copy, so it says when the original has moved on. */
function PublicCopyValue({ artifact }: { artifact: ArtifactListing }) {
  const copy = artifact.publicCopy;
  if (!copy) return null;
  return (
    <Anchor
      href={copy.url}
      target="_blank"
      rel="noreferrer"
      size="xs"
      className="artifact-table__public"
    >
      {copy.revision === artifact.revision
        ? 'Current'
        : `Out of date (v${copy.revision})`}{' '}
      ↗
    </Anchor>
  );
}

function ArtifactTable({
  artifacts,
}: {
  artifacts: readonly ArtifactListing[];
}) {
  return (
    <DataTable className="artifact-table" data-testid="artifact-table">
      <thead>
        <tr>
          <th>Artifact</th>
          <th>Tool</th>
          <th>Version</th>
          <th>Feedback</th>
          <th>Listening</th>
          <th>Public copy</th>
        </tr>
      </thead>
      <tbody>
        {artifacts.map((artifact) => (
          <tr key={artifact.id} data-testid="artifact-list-item">
            <td>
              <ArtifactTitle
                artifact={artifact}
                className="artifact-table__link"
              />
            </td>
            <td>{artifact.provider}</td>
            <td>v{artifact.revision}</td>
            <td
              data-label={artifact.feedback === 'new' ? undefined : 'Feedback'}
            >
              <FeedbackValue feedback={artifact.feedback} />
            </td>
            <td data-phone={PHONE_LISTENING_LABEL[artifact.listening]}>
              <span>{LISTENING_LABEL[artifact.listening]}</span>
            </td>
            <td
              data-public-copy
              data-label={artifact.publicCopy ? 'Public copy' : undefined}
            >
              <PublicCopyValue artifact={artifact} />
            </td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}

export function ArtifactList({
  filter,
  heading,
  compact = false,
  legacyFiles = [],
  initialArtifacts,
}: ArtifactListProps) {
  const query = filterQuery(filter);
  const [state, setState] = useState<LoadState>(
    initialArtifacts !== undefined
      ? { status: 'ok', artifacts: initialArtifacts }
      : { status: 'loading' },
  );

  useEffect(() => {
    if (initialArtifacts !== undefined) {
      setState({ status: 'ok', artifacts: initialArtifacts });
      return;
    }
    let cancelled = false;
    setState({ status: 'loading' });
    fetch(`/api/work/v1/artifacts?${query}`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 403) {
          setState({ status: 'forbidden' });
          return;
        }
        if (!res.ok) {
          setState({ status: 'error', message: `HTTP ${res.status}` });
          return;
        }
        const data = (await res.json()) as { artifacts?: ArtifactListing[] };
        setState({
          status: 'ok',
          artifacts: Array.isArray(data.artifacts) ? data.artifacts : [],
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: 'error',
          message:
            error instanceof Error ? error.message : 'Unable to reach LCARS',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [query, initialArtifacts]);

  const renderLegacy = () => (
    <Group gap="xs" wrap="wrap" data-testid="artifact-list-legacy">
      {heading && (
        <Text size="xs" c="dimmed" fw={500}>
          {heading}:
        </Text>
      )}
      {legacyFiles.map((file) => (
        <Group key={file.name} gap={4} wrap="nowrap">
          <Anchor href={file.href} target="_blank" rel="noreferrer" size="xs">
            {file.name} ↗
          </Anchor>
          <ArtifactPreviewToggle url={file.href} filename={file.name} />
        </Group>
      ))}
    </Group>
  );

  if (state.status !== 'ok' || state.artifacts.length === 0) {
    if (legacyFiles.length > 0) return renderLegacy();
    if (compact) return null;
    if (state.status === 'loading') {
      return (
        <Group gap="xs" data-testid="artifact-list-loading">
          <Loader size="xs" />
          <Text size="xs" c="dimmed">
            Loading artifacts…
          </Text>
        </Group>
      );
    }
    if (state.status === 'forbidden') {
      return (
        <Text size="xs" c="dimmed" data-testid="artifact-list-forbidden">
          Artifacts unavailable for this account (403).
        </Text>
      );
    }
    if (state.status === 'error') {
      return (
        <Text size="xs" c="dimmed" data-testid="artifact-list-error">
          Could not load artifacts ({state.message}).
        </Text>
      );
    }
    return (
      <Text size="xs" c="dimmed" data-testid="artifact-list-empty">
        No external artifacts registered yet.
      </Text>
    );
  }

  const { artifacts } = state;

  if (filter.kind === 'all') {
    return <ArtifactTable artifacts={artifacts} />;
  }

  if (compact) {
    return (
      <Group gap="xs" wrap="wrap" data-testid="artifact-list-compact">
        {artifacts.map((artifact) => {
          const badgeLabel =
            artifact.displayName ?? artifact.viewer ?? artifact.provider;
          return (
            <Group key={artifact.id} gap={4} wrap="nowrap">
              <Badge size="xs" variant="light">
                {badgeLabel}
              </Badge>
              {artifact.viewerUrl ? (
                <Anchor
                  href={artifact.viewerUrl}
                  target="_blank"
                  rel="noreferrer"
                  size="xs"
                >
                  {artifact.title} ↗
                </Anchor>
              ) : (
                <Text size="xs">{artifact.title}</Text>
              )}
            </Group>
          );
        })}
      </Group>
    );
  }

  return (
    <Stack gap="xs" data-testid="artifact-list">
      {heading && (
        <Text size="sm" fw={600}>
          {heading}
        </Text>
      )}
      {artifacts.map((artifact) => {
        const badgeLabel =
          artifact.displayName ?? artifact.viewer ?? artifact.provider;
        return (
          <Group
            key={artifact.id}
            gap="xs"
            wrap="wrap"
            align="center"
            data-testid="artifact-list-item"
          >
            <Badge size="xs" variant="light">
              {badgeLabel}
            </Badge>
            <Badge size="xs" variant="outline">
              v{artifact.revision}
            </Badge>
            <ArtifactTitle artifact={artifact} />
            <Text size="xs" c="dimmed">
              Feedback: <FeedbackValue feedback={artifact.feedback} />
            </Text>
            <Text size="xs" c="dimmed">
              Listening: {LISTENING_LABEL[artifact.listening]}
            </Text>
            {artifact.totalFiles > 0 && (
              <Text size="xs" c="dimmed">
                ({artifact.totalFiles}{' '}
                {artifact.totalFiles === 1 ? 'file' : 'files'})
              </Text>
            )}
          </Group>
        );
      })}
    </Stack>
  );
}
