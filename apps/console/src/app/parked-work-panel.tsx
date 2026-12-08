import { isSourceManagedWork, workRepository } from '@agent-lcars/work';
import type { WorkSummary } from '@agent-lcars/work/derive';
import { Anchor, Group, Stack, Text } from '@mantine/core';

import { BridgePaneLink } from './bridge-pane-link';
import {
  bridgeSelectionHref,
  type BridgeView,
  parkedWorkKey,
} from './bridge-selection';
import { formatRelativeTime } from './format';
import { OpsPanel } from './ops-primitives';
import { type WorkAction, WorkActions } from './work/work-actions';

/** The item's own full page - the conversation transcript and complete runs
 *  table this panel's row, and the Bridge's detail pane, both stop short of.
 *  Exported for `parked-work-detail.tsx`'s escape hatch off the Bridge. */
export function summaryHref(item: WorkSummary): string {
  if ('workId' in item.anchor) return `/work/${item.anchor.workId}`;
  const [owner, repo] = item.anchor.repo.split('/');
  return `/task/${owner}/${repo}/${item.anchor.issue}`;
}

/** A GitHub-anchored parked item has no native `workId` for `redispatch`
 *  (see `workIdSchema`), so it never gets the native `WorkActions` button
 *  a native item does -- it can look, at a glance, like redispatch is
 *  broken for every row but the last (#1816). Point at the one recovery
 *  step that actually works for this anchor instead of rendering nothing.
 *  Exported for `parked-work-detail.tsx`, which repeats the same fallback. */
export function githubIssueHref(anchor: {
  repo: string;
  issue: number;
}): string {
  return `https://github.com/${anchor.repo}/issues/${anchor.issue}`;
}

/** Pure renderer: hidden only when no parked work is present or truncated.
 *
 * Every control here acts on exactly one row, and that was not visible: the
 * rows were an undivided stack and every button read just "Redispatch", so a
 * section headed "Stopped work (4)" showing one button read as one control
 * over all of it (#1816). Each row is delimited and its controls name their
 * own item; the sibling half of that report - rows whose anchor has no native
 * work id rendering nothing at all - is answered by `githubIssueHref` above. */
export function ParkedWorkPanel({
  items,
  hasMoreTasks,
  nextPageHref,
  firstPageHref,
  error,
  cancel,
  redispatch,
  repoFilterKey,
  stoppedCursor,
  view,
}: {
  items: WorkSummary[];
  hasMoreTasks: boolean;
  nextPageHref?: string;
  firstPageHref?: string;
  error?: string;
  cancel: WorkAction;
  redispatch: WorkAction;
  /** Threaded through to `bridgeSelectionHref` so a row's selection link
   *  preserves the Bridge's active repo scope, matching every other
   *  selectable row (`IdleItemsSection`, the operational rows). */
  repoFilterKey?: string;
  stoppedCursor?: string;
  view?: BridgeView;
}) {
  const parked = items
    .filter((item) => item.state === 'parked' || item.state === 'failed')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  if (parked.length === 0 && !hasMoreTasks && !firstPageHref && !error)
    return null;
  return (
    <OpsPanel
      title="Stopped work"
      count={parked.length}
      meta="parked or failed native work"
      aria-label="Stopped work"
      className="operations-panel"
      data-testid="parked-work-panel"
    >
      {parked.length === 0 && !error ? (
        <Text size="sm" c="dimmed" mt="xs">
          No stopped work on this page.
        </Text>
      ) : (
        <Stack gap={0} mt="xs">
          {parked.map((item) => {
            const latest = item.runs[item.runs.length - 1];
            return (
              <Group
                key={item.id}
                className="parked-work-row"
                justify="space-between"
                wrap="wrap"
                gap="sm"
              >
                <Stack gap={2} style={{ minWidth: 0, flex: '1 1 16rem' }}>
                  <BridgePaneLink
                    mobileHref={summaryHref(item)}
                    paneHref={bridgeSelectionHref(
                      parkedWorkKey(item),
                      repoFilterKey,
                      stoppedCursor,
                      view,
                    )}
                    size="sm"
                    fw={600}
                    c="inherit"
                    td="none"
                    className="bridge-row-select operations-item-title"
                  >
                    {item.spec.title}
                  </BridgePaneLink>
                  <Text size="xs" c="dimmed">
                    {workRepository(item.spec)} ·{' '}
                    <span>{latest?.result?.summary ?? 'lost'}</span> ·{' '}
                    {item.state} {formatRelativeTime(item.updatedAt)}
                  </Text>
                </Stack>
                {isSourceManagedWork({
                  origin: item.origin,
                  spec: item.spec,
                }) ? null : 'workId' in item.anchor ? (
                  <WorkActions
                    id={item.anchor.workId}
                    state={item.state}
                    label={item.spec.title}
                    cancel={cancel}
                    redispatch={redispatch}
                  />
                ) : (
                  <Anchor
                    href={githubIssueHref(item.anchor)}
                    target="_blank"
                    rel="noreferrer"
                    size="xs"
                    c="dimmed"
                  >
                    Redispatch on GitHub (remove and re-add its{' '}
                    <code>agent:*</code> label) ↗
                  </Anchor>
                )}
              </Group>
            );
          })}
        </Stack>
      )}
      {error && (
        <Text role="alert" size="sm">
          {error}
        </Text>
      )}
      <Group mt="xs" wrap="wrap">
        {firstPageHref && (
          <Anchor href={firstPageHref} size="sm">
            Reset stopped-work page
          </Anchor>
        )}
        {nextPageHref && (
          <Anchor href={nextPageHref} size="sm">
            Older stopped work →
          </Anchor>
        )}
      </Group>
      {hasMoreTasks && (
        <Text size="xs" c="dimmed" mt="xs">
          Older pages hold more stopped work.
        </Text>
      )}
    </OpsPanel>
  );
}
