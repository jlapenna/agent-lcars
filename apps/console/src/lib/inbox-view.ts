import 'server-only';

import type { OrchestratorStore } from '@agent-lcars/orchestrator';

import {
  type InboxCard,
  inboxCardKey,
  SESSION_CARD_KEY_PREFIX,
} from '../app/inbox-card';
import { getCachedAgentActivity, getCachedQueueItems } from './dashboard-data';
import { getNativeInboxCards } from './native-inbox';
import { derivePrimaryAction } from './primary-action';
import { buildQueueView } from './queue-view';
import { getRunnerSessionsByRunId } from './runner-sessions';
import { getSessionAttentionCards } from './session-attention-inbox';
import type { WorkPrincipal } from './work-auth';

/**
 * The Inbox's cards, for the page and `GET /inbox`: GitHub items, native work
 * and local sessions, before any repository, toolbar or snooze filter.
 */
export async function loadInbox(
  loadContext: () => Promise<{
    store: OrchestratorStore;
    principal: WorkPrincipal | undefined;
  }>,
  selectedItemKey?: string,
) {
  const snapshotStartedAt = new Date().toISOString();
  const activityRead = getCachedAgentActivity();
  const [
    {
      data: { items, warnings: queueWarnings = [] },
      fetchedAt: itemsFetchedAt,
    },
    { data: activity, fetchedAt: activityFetchedAt },
    { sessionsByRunId, warnings: runnerSessionWarnings },
    nativeCards,
    sessionAttention,
  ] = await Promise.all([
    getCachedQueueItems(),
    activityRead,
    activityRead.then(({ data }) =>
      getRunnerSessionsByRunId([...data.liveRuns, ...data.recentRuns]),
    ),
    loadContext().then(({ store, principal }) =>
      getNativeInboxCards(
        store,
        principal,
        // A selected session is never native work: keep the shared, bounded
        // read instead of scanning every task for it.
        selectedItemKey?.startsWith(SESSION_CARD_KEY_PREFIX)
          ? undefined
          : selectedItemKey,
      ),
    ),
    getSessionAttentionCards(),
  ]);
  const queueView = buildQueueView(items, activity, sessionsByRunId);
  const toCard = (item: (typeof items)[number]) => ({
    item,
    primaryAction: derivePrimaryAction(item),
  });
  const queuedCards: InboxCard[] = [
    ...queueView.yourQueue.map(toCard),
    ...nativeCards.filter((card) => card.queued),
    ...sessionAttention.cards,
  ];
  return {
    /** Every item that can be opened, listed or not. */
    allCards: [
      ...queueView.items.map(toCard),
      ...nativeCards,
      ...sessionAttention.cards,
    ] satisfies InboxCard[] as InboxCard[],
    /** The items the Inbox lists. */
    queuedCards,
    queuedKeys: new Set(queuedCards.map(inboxCardKey)),
    /** The runs that asked a GitHub item's question. A failed run also names
     * itself on its item, but takes no answer. */
    parkedRunIds: new Set(
      items.flatMap(({ actionTypes, decisionRunId }) =>
        actionTypes.includes('needs-human') && decisionRunId
          ? [decisionRunId]
          : [],
      ),
    ),
    /** Sources that were not read in full: an item missing from one of them
     * is unknown, not gone. */
    partial: {
      github: activity.warnings.length > 0,
      session: !sessionAttention.available,
    },
    queueView,
    activity,
    sessionsByRunId,
    warnings: Array.from(
      new Set([
        ...queueWarnings,
        ...activity.warnings,
        ...runnerSessionWarnings,
        ...sessionAttention.warnings,
      ]),
    ),
    snapshotStartedAt,
    itemsFetchedAt,
    activityFetchedAt,
  };
}
