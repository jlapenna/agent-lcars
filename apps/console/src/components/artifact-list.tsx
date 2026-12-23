'use client';

import type { ArtifactSummary } from '@agent-lcars/work';
import { Anchor, Badge, Group, Loader, Stack, Text } from '@mantine/core';
import { useEffect, useState } from 'react';

import { ArtifactPreviewToggle } from '../app/artifact-viewer';

export type ArtifactListFilter =
  | {
      readonly kind: 'session';
      readonly host: string;
      readonly sessionId: string;
    }
  | { readonly kind: 'work'; readonly workId: string }
  | { readonly kind: 'job'; readonly jobOccurrence: string }
  | { readonly kind: 'github'; readonly repo: string; readonly issue: number };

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
  /** Optional map of active `watchKey` -> `'watching' | 'pending'` derived
   * from live `agent-event-subscriptions`. */
  readonly watchStates?: Readonly<Record<string, 'watching' | 'pending'>>;
  /** Optional preloaded artifacts (for tests or SSR hydration). */
  readonly initialArtifacts?: readonly ArtifactSummary[];
}

type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly artifacts: readonly ArtifactSummary[] }
  | { readonly status: 'forbidden' }
  | { readonly status: 'error'; readonly message: string };

function filterQuery(filter: ArtifactListFilter): string {
  const params = new URLSearchParams();
  switch (filter.kind) {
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

export function ArtifactList({
  filter,
  heading,
  compact = false,
  legacyFiles = [],
  watchStates,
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
        const data = (await res.json()) as { artifacts?: ArtifactSummary[] };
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

  if (state.status === 'loading') {
    if (legacyFiles.length > 0) return renderLegacy();
    if (compact) return null;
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
    if (legacyFiles.length > 0) return renderLegacy();
    if (compact) return null;
    return (
      <Text size="xs" c="dimmed" data-testid="artifact-list-forbidden">
        Artifacts unavailable for this account (403).
      </Text>
    );
  }

  if (state.status === 'error') {
    if (legacyFiles.length > 0) return renderLegacy();
    if (compact) return null;
    return (
      <Text size="xs" c="dimmed" data-testid="artifact-list-error">
        Could not load artifacts ({state.message}).
      </Text>
    );
  }

  const { artifacts } = state;

  if (artifacts.length === 0) {
    if (legacyFiles.length > 0) return renderLegacy();
    if (compact) return null;
    return (
      <Text size="xs" c="dimmed" data-testid="artifact-list-empty">
        No external artifacts registered yet.
      </Text>
    );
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
        const watchState =
          artifact.watchKey !== undefined
            ? watchStates?.[artifact.watchKey]
            : undefined;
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
            {artifact.revision > 1 && (
              <Badge size="xs" variant="outline">
                v{artifact.revision}
              </Badge>
            )}
            {watchState && (
              <Badge
                size="xs"
                variant="dot"
                color={watchState === 'watching' ? 'teal' : 'yellow'}
              >
                {watchState}
              </Badge>
            )}
            {artifact.viewerUrl ? (
              <Anchor
                href={artifact.viewerUrl}
                target="_blank"
                rel="noreferrer"
                size="sm"
              >
                {artifact.title} ↗
              </Anchor>
            ) : (
              <Text size="sm">{artifact.title}</Text>
            )}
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
