import { workRepository } from '@agent-lcars/work';
import {
  type ItemState,
  type WorkSummary,
  workTitle,
} from '@agent-lcars/work/derive';
import { Anchor, Badge, Group, Stack, Text, Title } from '@mantine/core';
import type { ReactNode } from 'react';

import type { ActionItem } from '../../lib/action-items';
import { type ItemAnchor, itemHref } from '../../lib/item-href';
import { repoDisplayName, repoKey } from '../../lib/watched-repo';
import { RelativeTime } from '../relative-time';

export const WORK_STATE_COLORS: Record<ItemState, string> = {
  parked: 'yellow',
  failed: 'red',
  running: 'blue',
  done: 'green',
  canceled: 'gray',
};

export interface ItemSummaryProps {
  anchor: ItemAnchor;
  /** `owner/name`, or a watched repository's alias. */
  repository: string;
  title: string;
  state?: { label: string; color: string };
  badges?: ReactNode;
  meta?: ReactNode;
  /** The source link; `status` is the tracker's own status beside it. */
  external?: { href: string; label: string; status?: string };
  menu?: ReactNode;
  /** A preview shows its title as a link to the item page. The page itself
   * shows none: its H1 is the title. */
  linked?: boolean;
  children?: ReactNode;
}

/**
 * The head of a work item, wherever it is shown: the item page
 * (`/work/<id>` or `/task/<owner>/<repo>/<n>`) and the Bridge and Inbox
 * selection panes, which preview that page
 * (docs/console-information-architecture.md, "One detail page per thing").
 * A preview's only link to the page is the title.
 *
 * Plain shared module - no 'use client', no server-only imports - so server
 * pages and client panes both render it.
 */
export function ItemSummary({
  anchor,
  repository,
  title,
  state,
  badges,
  meta,
  external,
  menu,
  linked = true,
  children,
}: ItemSummaryProps) {
  const identity = `${repository} / ${'workId' in anchor ? anchor.workId : `#${anchor.issue}`}`;
  return (
    <Stack
      gap={6}
      data-testid="item-summary"
      style={{ minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <div style={{ minWidth: 0 }}>
          <Text
            component="div"
            size="xs"
            c="dimmed"
            ff="monospace"
            mb={4}
            className="item-summary__identity"
            data-testid="item-summary-identity"
          >
            {identity}
          </Text>
          {/* On the item page the shell's H1 already names the item; a
              second heading would announce it twice. A preview carries the
              title as its one link to that page. */}
          {linked && (
            <Title order={2} fz="inherit" fw={600}>
              <Anchor
                href={itemHref(anchor)}
                c="inherit"
                className="item-summary__title"
              >
                {title}
              </Anchor>
            </Title>
          )}
        </div>
        <Group gap={6} wrap="wrap" style={{ flexShrink: 0 }}>
          {state && (
            <Badge
              color={state.color}
              size="sm"
              data-testid="item-summary-state"
            >
              {state.label}
            </Badge>
          )}
          {badges}
          {external && (
            <Anchor
              href={external.href}
              target="_blank"
              rel="noreferrer"
              size="xs"
              c="dimmed"
              className="item-summary__source-link"
            >
              {external.label} ↗
            </Anchor>
          )}
          {external?.status && (
            <Text
              component="span"
              size="xs"
              c="dimmed"
              data-testid="item-summary-source-status"
            >
              {external.status}
            </Text>
          )}
          {menu}
        </Group>
      </Group>
      {meta && (
        <Text size="xs" c="dimmed" data-testid="item-summary-meta">
          {meta}
        </Text>
      )}
      {children}
    </Stack>
  );
}

type SummarizedWork = Pick<
  WorkSummary,
  'state' | 'spec' | 'origin' | 'issue' | 'updatedAt' | 'providerRouting'
>;

export function workState(work: Pick<WorkSummary, 'state'>) {
  return { label: work.state, color: WORK_STATE_COLORS[work.state] };
}

function effectivePipeline(work: SummarizedWork): string {
  return (
    work.providerRouting?.acceptedGeneration?.pipeline ??
    work.providerRouting?.effectivePipeline ??
    work.spec.pipeline
  );
}

/** Where the work came from and who runs it, as the summary's meta line. */
export function WorkProvenance({
  work,
  anchor,
  revision,
}: {
  work: SummarizedWork;
  anchor: ItemAnchor;
  revision?: number;
}) {
  return (
    <>
      {'workId' in anchor ? 'Native work' : 'GitHub'} · effective provider{' '}
      {effectivePipeline(work)} · {work.origin.principal} via{' '}
      {work.origin.channel} · updated{' '}
      <RelativeTime iso={work.updatedAt} variant="compact" />
      {revision !== undefined && (
        <>
          {' · '}
          <span>authoritative state rev {revision}</span>
        </>
      )}
    </>
  );
}

export function ProviderRoutingNotice({ work }: { work: SummarizedWork }) {
  const routing = work.providerRouting;
  if (routing === undefined) return null;
  return (
    <Text size="sm" role="status">
      Requested provider {routing.requestedPipeline} · effective provider{' '}
      {effectivePipeline(work)} · handoff {routing.status}
      {routing.reason ? ` (${routing.reason})` : ''}
      {' · requested by '}
      {routing.actor}
      {' at '}
      <time dateTime={routing.requestedAt}>{routing.requestedAt}</time>
      {routing.status === 'refused' &&
        (routing.reason === 'run-newer-than-label'
          ? ' · Reapply the intended label to confirm this change for the current work.'
          : routing.reason === 'unauthorized-provider-switch'
            ? ' · An administrator must request this provider change.'
            : ' · Reapply the intended label after ownership settles and physical retirement completes.')}
    </Text>
  );
}

/** A work projection (native or GitHub-anchored) through the one summary. */
export function WorkItemSummary({
  work,
  anchor,
  revision,
  children,
  ...overrides
}: {
  work: SummarizedWork;
  anchor: ItemAnchor;
  revision?: number;
} & Partial<Omit<ItemSummaryProps, 'anchor'>>) {
  return (
    <ItemSummary
      anchor={anchor}
      repository={workRepository(work.spec)}
      title={workTitle(work)}
      state={workState(work)}
      meta={<WorkProvenance work={work} anchor={anchor} revision={revision} />}
      external={
        work.issue
          ? {
              href: work.issue.url,
              label: `${work.issue.reference.tracker === 'linear' ? 'Linear' : 'GitHub'} · ${work.issue.identifier}`,
              status: work.issue.status?.name ?? work.issue.state,
            }
          : 'repo' in anchor
            ? {
                href: `https://github.com/${anchor.repo}/issues/${anchor.issue}`,
                label: 'View on GitHub',
              }
            : undefined
      }
      {...overrides}
    >
      <ProviderRoutingNotice work={work} />
      {children}
    </ItemSummary>
  );
}

/** A GitHub queue item through the one summary. */
export function ActionItemSummary({
  item,
  badges,
  ...overrides
}: { item: ActionItem } & Partial<Omit<ItemSummaryProps, 'anchor'>>) {
  return (
    <ItemSummary
      anchor={{ repo: repoKey(item.repo), issue: item.number }}
      repository={repoDisplayName(item.repo)}
      title={item.title}
      external={{ href: item.url, label: 'View on GitHub' }}
      badges={
        <>
          <Badge variant="outline" color="gray" size="xs">
            {item.kind === 'pr' ? 'PR' : 'Issue'}
          </Badge>
          {badges}
        </>
      }
      {...overrides}
    />
  );
}
