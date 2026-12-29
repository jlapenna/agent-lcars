import type { WorkSummary } from '@agent-lcars/work/derive';
import { Anchor, Group, Stack, Text } from '@mantine/core';

import { ItemRow } from './item-row';
import { OpsPanel, UNAVAILABLE } from './ops-primitives';
import type { CancelAction, RedispatchAction } from './work/work-actions';

/** Pure renderer: hidden only when no parked work is present or truncated.
 *
 * Every control here acts on exactly one row, and that was not visible: the
 * rows were an undivided stack and every button read just "Redispatch", so a
 * section headed "Stopped work (4)" showing one button read as one control
 * over all of it (#1816). Each row is delimited and its controls name their
 * own item; the sibling half of that report - rows whose anchor has no native
 * work id rendering nothing at all - is answered by `ItemRow`'s
 * `githubIssueHref`. */
export function ParkedWorkPanel({
  items,
  hasMoreTasks,
  nextPageHref,
  firstPageHref,
  error,
  cancel,
  redispatch,
  selectHrefFor,
}: {
  items: WorkSummary[];
  hasMoreTasks: boolean;
  nextPageHref?: string;
  firstPageHref?: string;
  error?: string;
  cancel: CancelAction;
  redispatch: RedispatchAction;
  /** The row's `?sel=` preview on the page that lists it, keeping that
   *  page's filters and stopped-work page. */
  selectHrefFor: (item: WorkSummary) => string;
}) {
  const parked = items
    .filter((item) => item.state === 'parked' || item.state === 'failed')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  if (parked.length === 0 && !hasMoreTasks && !firstPageHref && !error)
    return null;
  return (
    <OpsPanel
      title="Stopped work"
      count={error ? UNAVAILABLE : parked.length}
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
          {parked.map((item) => (
            <ItemRow
              key={item.id}
              form="card"
              stopped={item}
              selectHref={selectHrefFor(item)}
              cancel={cancel}
              redispatch={redispatch}
            />
          ))}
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
