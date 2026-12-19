import { isSourceManagedWork } from '@agent-lcars/work';
import { Anchor, Card, Stack, Text, Title } from '@mantine/core';

import { ActionItemCard } from './action-item-card';
import {
  CliSessionRow,
  FinishedRunRow,
  LiveRunRow,
} from './agent-activity-panel';
import type { BridgeDetail as BridgeDetailDescriptor } from './bridge-rows';
import { bridgeSelectionHref, type BridgeView } from './bridge-selection';
import { WorkItemSummary } from './item/item-summary';
import { githubIssueHref } from './parked-work-panel';
import { renderCardMarkdown } from './render-card-markdown';
import { type WorkAction, WorkActions } from './work/work-actions';

/**
 * The Bridge's right-hand detail pane. It renders whatever the `?sel=`-keyed
 * row resolved to on the server (`resolveBridgeDetail`). A run or CLI session
 * previews through the detail variant of the row the lists already render. A
 * work item previews its item page through the page's own summary, whose
 * title links to the page (docs/console-information-architecture.md, "One
 * detail page per thing"): stopped work adds its cancel and redispatch
 * controls; a deploy-wait or blocked item keeps the Inbox's workspace card,
 * which heads with that summary.
 * Selection is a link (not state), so the pane is server-rendered and no
 * client boundary is needed to show it.
 *
 * On phones there is no second column, so the "back" control is the only way
 * out of a selected row - it renders for every kind.
 */
export function BridgeDetail({
  detail,
  repoFilterKey,
  stoppedCursor,
  view,
  backHref: suppliedBackHref,
  cancel = async () => [null, undefined] as const,
  redispatch = async () => [null, undefined] as const,
}: {
  detail: BridgeDetailDescriptor;
  repoFilterKey?: string;
  stoppedCursor?: string;
  view?: BridgeView;
  /** The owning surface can clear its selection without leaving that page. */
  backHref?: string;
  /** Only ever invoked for the `parkedWork` kind; every other kind renders
   *  without them, so tests exercising those kinds need not supply either -
   *  the no-op defaults keep this pane's own contract self-sufficient. */
  cancel?: WorkAction;
  redispatch?: WorkAction;
}) {
  if (detail.kind === 'none') {
    return (
      <div className="bridge-detail-state" data-testid="bridge-detail-empty">
        <Title order={2} size="h3">
          No row selected
        </Title>
        <Text c="dimmed" size="sm">
          Select any row - a run, a session, or a post-deploy action - to see
          its full detail here without leaving the Bridge.
        </Text>
      </div>
    );
  }

  const backHref =
    suppliedBackHref ??
    bridgeSelectionHref(undefined, repoFilterKey, stoppedCursor, view);
  const eyebrow =
    detail.kind === 'item'
      ? 'Post-deploy action'
      : detail.kind === 'liveRun'
        ? 'In flight'
        : detail.kind === 'recentRun'
          ? 'Latest outcome'
          : detail.kind === 'parkedWork'
            ? 'Stopped work'
            : 'CLI session';

  return (
    <div className="bridge-detail" data-testid="bridge-detail">
      <div className="bridge-detail__bar">
        <Anchor href={backHref} size="sm" className="bridge-detail-back">
          ← All activity
        </Anchor>
        <Text size="xs" c="dimmed" className="bridge-detail__scope">
          {eyebrow}
        </Text>
      </div>
      {detail.kind === 'item' ? (
        // The workspace card heads with the item page's summary. Its controls
        // stay: retrigger, the local-agent prompt and the reply hand-off are
        // not on the item page, and a wait-only item is not in the Inbox.
        <ActionItemCard
          {...renderCardMarkdown(detail.card)}
          muted={false}
          variant="workspace"
        />
      ) : detail.kind === 'parkedWork' ? (
        // Stopped work previews the item page: the same summary, plus only
        // the cancel and redispatch controls this surface owns.
        <Card
          withBorder
          padding="md"
          className="lcars-panel bridge-detail-card"
        >
          <Stack gap="md">
            <WorkItemSummary work={detail.item} anchor={detail.item.anchor} />
            {isSourceManagedWork({
              origin: detail.item.origin,
              spec: detail.item.spec,
            }) ? null : 'workId' in detail.item.anchor ? (
              <WorkActions
                id={detail.item.anchor.workId}
                state={detail.item.state}
                cancel={cancel}
                redispatch={redispatch}
              />
            ) : (
              <Anchor
                href={githubIssueHref(detail.item.anchor)}
                target="_blank"
                rel="noreferrer"
                size="xs"
                c="dimmed"
              >
                Redispatch on GitHub (remove and re-add its <code>agent:*</code>{' '}
                label) ↗
              </Anchor>
            )}
          </Stack>
        </Card>
      ) : (
        <Card
          withBorder
          padding="md"
          className="lcars-panel bridge-detail-card"
        >
          <Stack gap="sm">
            {detail.kind === 'liveRun' && (
              <LiveRunRow
                run={detail.run}
                item={detail.item}
                session={detail.session}
              />
            )}
            {detail.kind === 'recentRun' && (
              <FinishedRunRow run={detail.run} session={detail.session} />
            )}
            {detail.kind === 'session' && (
              <CliSessionRow session={detail.session} variant="detail" />
            )}
          </Stack>
        </Card>
      )}
    </div>
  );
}
