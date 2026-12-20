import { isSourceManagedWork } from '@agent-lcars/work';
import type { WorkSummary } from '@agent-lcars/work/derive';
import { Anchor, Stack, Text, Title } from '@mantine/core';

import type { AgentRun } from '../lib/agent-activity';
import { itemHref } from '../lib/item-href';
import { ActionItemCard } from './action-item-card';
import type { BridgeDetail as BridgeDetailDescriptor } from './bridge-rows';
import { bridgeSelectionHref, type BridgeView } from './bridge-selection';
import { WorkItemSummary } from './item/item-summary';
import { githubIssueHref } from './item-row';
import { OpsPanel } from './ops-primitives';
import { renderCardMarkdown } from './render-card-markdown';
import { DispatchRow, FinishedRunRow } from './run-rows';
import { SessionRow } from './session-row';
import { type WorkAction, WorkActions } from './work/work-actions';

/** Every run of a stopped item with its outcome, so the preview answers
 * "why did it stop, and what did it try" before the item page is opened. */
function StoppedWorkRuns({ runs }: { runs: WorkSummary['runs'] }) {
  if (runs.length === 0) return null;
  return (
    <Stack gap={2} data-testid="stopped-work-runs">
      <Text size="xs" fw={600} c="dimmed">
        Runs ({runs.length})
      </Text>
      {runs.map((run) => (
        <Text
          key={run.runId}
          size="xs"
          c="dimmed"
          style={{ overflowWrap: 'anywhere' }}
        >
          {run.runId} · {run.state}
          {run.result
            ? ` · ${run.result.ok ? 'ok' : 'not ok'}${
                run.result.summary ? ` · ${run.result.summary}` : ''
              }`
            : ''}
        </Text>
      ))}
    </Stack>
  );
}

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
  view,
  backHref: suppliedBackHref,
  backLabel = 'All activity',
  cancel = async () => [null, undefined] as const,
  redispatch = async () => [null, undefined] as const,
  runPreviewHref,
}: {
  detail: BridgeDetailDescriptor;
  repoFilterKey?: string;
  view?: BridgeView;
  /** The owning surface can clear its selection without leaving that page. */
  backHref?: string;
  /** Names where `backHref` leads: the list the preview came from. */
  backLabel?: string;
  /** Only ever invoked for the `parkedWork` kind; every other kind renders
   *  without them, so tests exercising those kinds need not supply either -
   *  the no-op defaults keep this pane's own contract self-sufficient. */
  cancel?: WorkAction;
  redispatch?: WorkAction;
  /** Where a previewed run without an item page links (`previewHref` on the
   * run rows); the Bridge and Agents pass `agentsRunHref`. */
  runPreviewHref?: (run: AgentRun) => string;
}) {
  if (detail.kind === 'none') {
    return (
      <div className="preview-pane__state" data-testid="bridge-detail-empty">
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
    suppliedBackHref ?? bridgeSelectionHref(undefined, repoFilterKey, view);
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
    <div data-testid="bridge-detail">
      <div className="preview-pane__bar">
        <Anchor href={backHref} size="sm" className="preview-pane__back">
          ← {backLabel}
        </Anchor>
        <Text size="xs" c="dimmed" className="preview-pane__scope">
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
        <OpsPanel>
          <Stack gap="md">
            <WorkItemSummary work={detail.item} anchor={detail.item.anchor}>
              <StoppedWorkRuns runs={detail.item.runs} />
            </WorkItemSummary>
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
            <Anchor href={itemHref(detail.item.anchor)} size="xs">
              View full history ↗
            </Anchor>
          </Stack>
        </OpsPanel>
      ) : (
        <OpsPanel>
          <Stack gap="sm">
            {detail.kind === 'liveRun' && (
              <DispatchRow
                form="preview"
                run={detail.run}
                item={detail.item}
                session={detail.session}
                previewHref={runPreviewHref?.(detail.run)}
              />
            )}
            {detail.kind === 'recentRun' && (
              <FinishedRunRow
                form="preview"
                run={detail.run}
                session={detail.session}
                previewHref={runPreviewHref?.(detail.run)}
              />
            )}
            {detail.kind === 'session' && (
              <SessionRow form="preview" cliSession={detail.session} />
            )}
          </Stack>
        </OpsPanel>
      )}
    </div>
  );
}
