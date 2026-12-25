import 'server-only';

import { workTitle } from '@agent-lcars/work/derive';

import type { InboxCard, SessionAttentionCard } from '../app/inbox-card';
import {
  inboxCardKey,
  inboxCardSignature,
  nativeDecisionRun,
  sessionCardAsk,
  sessionCardNotificationTitle,
} from '../app/inbox-card';
import { context as workContext } from '../app/work/context';
import { auth } from '../auth';
import { getCachedAgentActivity, getCachedQueueItems } from './dashboard-data';
import { getDecisionSnoozeStore } from './decision-snooze-store';
import {
  type HumanDecision,
  humanDecisionFromHandoff,
  issueHumanDecision,
} from './human-ask';
import type {
  InboxNotificationSnapshot,
  NotificationDecisionSnapshot,
} from './inbox-notifications';
import {
  NOTIFICATION_DECISION_MAX,
  NOTIFICATION_TITLE_MAX,
  notificationSnapshotFresh,
} from './inbox-notifications';
import { getNativeInboxCards } from './native-inbox';
import { buildQueueView } from './queue-view';
import { getRunnerSessionsByRunId } from './runner-sessions';
import { getSessionAttentionCards } from './session-attention-inbox';
import { repoDisplayName } from './watched-repo';

const NATIVE_HANDOFF_FALLBACK_MAX = 400;

function compactText(text: string | undefined, limit: number) {
  const normalized = text?.trim().replace(/\s+/gu, ' ');
  if (!normalized) return undefined;
  return normalized.length <= limit
    ? normalized
    : `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

function formatHumanDecision(decision: HumanDecision): string | undefined {
  const ask = compactText(decision.ask, NOTIFICATION_DECISION_MAX);
  if (!ask) return undefined;
  let suffix = '';
  if (
    decision.choices.length === 1 &&
    decision.choices[0]?.kind === 'approval'
  ) {
    suffix = `\nApprove: ${decision.choices[0].label.trim()}`;
  } else if (decision.choices.length > 1) {
    suffix = `\nOptions: ${decision.choices.map((c) => c.label.trim()).join(' · ')}`;
  }
  if (!suffix) return ask;
  const combined = `${ask}${suffix}`;
  return combined.length <= NOTIFICATION_DECISION_MAX
    ? combined
    : `${combined.slice(0, NOTIFICATION_DECISION_MAX - 1).trimEnd()}…`;
}

/** Only a session blocked on a dialog notifies. A finished turn is an Inbox
 * row, not a notification: turns finish all day across a workstation's
 * sessions and none is a decision. */
function sessionNotifies(card: SessionAttentionCard): boolean {
  return card.attention === 'blocked';
}

/** The question or approval itself, after its kind and host. */
function sessionDecision(card: SessionAttentionCard): string {
  const ask = sessionCardAsk(card);
  if (!ask) return `Waiting on an approval or question on ${card.host}`;
  const kind = {
    permission: 'Approval',
    question: 'Question',
    auth: 'Sign-in',
    unknown: 'Waiting',
  }[card.session.blocked?.reason ?? 'unknown'];
  const text = `${kind} on ${card.host}: ${ask}`;
  return text.length <= NOTIFICATION_DECISION_MAX
    ? text
    : `${text.slice(0, NOTIFICATION_DECISION_MAX - 1).trimEnd()}…`;
}

export function notificationDecisions(
  cards: readonly InboxCard[],
): NotificationDecisionSnapshot[] {
  return cards.flatMap((card) => {
    if ('session' in card) {
      if (!sessionNotifies(card)) return [];
      // Only a title the session declared: one its harness took from the
      // conversation (Codex's is the first user message) would put message
      // text on a lock screen.
      const title = compactText(
        sessionCardNotificationTitle(card),
        NOTIFICATION_TITLE_MAX,
      );
      return [
        {
          id: inboxCardKey(card),
          // Each new block notifies once: when it began.
          generation: inboxCardSignature(card),
          ...(title ? { title } : {}),
          decision: sessionDecision(card),
        },
      ];
    }
    if ('work' in card) {
      if (card.work.state !== 'parked' || !card.canReply) return [];
      const title = compactText(workTitle(card.work), NOTIFICATION_TITLE_MAX);
      const handoff = nativeDecisionRun(card.work)?.result?.message;
      const structured = humanDecisionFromHandoff(handoff);
      const decision = structured
        ? formatHumanDecision(structured)
        : compactText(handoff, NATIVE_HANDOFF_FALLBACK_MAX);
      return [
        {
          id: inboxCardKey(card),
          generation: card.work.runs.at(-1)?.runId ?? card.work.updatedAt,
          ...(title ? { title } : {}),
          ...(decision ? { decision } : {}),
        },
      ];
    }
    // The product's notification trigger is an explicit human handoff.
    // Failed checks, edits and ordinary metadata changes do not spam it.
    if (!card.item.actionTypes.includes('needs-human')) return [];
    const rawTitle = card.item.title?.trim();
    const title = rawTitle
      ? compactText(
          `${repoDisplayName(card.item.repo)} #${card.item.number}: ${rawTitle}`,
          NOTIFICATION_TITLE_MAX,
        )
      : undefined;
    const structured = issueHumanDecision(card.item);
    const decision = structured ? formatHumanDecision(structured) : undefined;
    return [
      {
        id: inboxCardKey(card),
        generation: 'needs-human',
        ...(title ? { title } : {}),
        ...(decision ? { decision } : {}),
      },
    ];
  });
}

/** Re-check both session and native Work grants immediately before display.
 * Returns authorized identifiers with bounded human decision previews, never
 * credentials, transcripts or principal names. */
export async function loadInboxNotificationSnapshot(
  activityRead?: ReturnType<typeof getCachedAgentActivity>,
): Promise<InboxNotificationSnapshot> {
  const session = await auth();
  if (!session?.user?.isAdmin || !session.user.id)
    throw new Error('Unauthorized');
  return loadNotificationSnapshotFor(
    session.user.id,
    await workContext(),
    activityRead,
  );
}

/** The decisions the Inbox pill counts: every decision that notifies, plus
 * local sessions that only finished a turn, which are listed and counted
 * without a notification. A degraded read is `available: false`: the count
 * is then unknown, not zero. */
export async function loadInboxDecisionCount(
  activityRead?: ReturnType<typeof getCachedAgentActivity>,
): Promise<{ available: boolean; count: number }> {
  const session = await auth();
  if (!session?.user?.isAdmin || !session.user.id)
    throw new Error('Unauthorized');
  const { snapshot, quietSessions } = await readInboxDecisions(
    session.user.id,
    await workContext(),
    activityRead,
  );
  return {
    available: snapshot.available,
    count: snapshot.decisions.length + quietSessions,
  };
}

export async function loadNotificationSnapshotFor(
  userId: string,
  ctx: Pick<Awaited<ReturnType<typeof workContext>>, 'runtime' | 'principal'>,
  /** An activity read the caller already started. `React.cache` only shares a
   * read inside a render, so a Route Handler passes its own. */
  activityRead?: ReturnType<typeof getCachedAgentActivity>,
): Promise<InboxNotificationSnapshot> {
  return (await readInboxDecisions(userId, ctx, activityRead)).snapshot;
}

async function readInboxDecisions(
  userId: string,
  ctx: Pick<Awaited<ReturnType<typeof workContext>>, 'runtime' | 'principal'>,
  activityRead: ReturnType<
    typeof getCachedAgentActivity
  > = getCachedAgentActivity(),
): Promise<{
  snapshot: InboxNotificationSnapshot;
  /** Unsnoozed sessions listed in the Inbox that do not notify. */
  quietSessions: number;
}> {
  // The native read time also covers the session attention read, which
  // starts with it.
  const nativeReadStartedAt = Date.now();
  const [queue, activity, sessions, native, attention, snoozes] =
    await Promise.all([
      getCachedQueueItems(),
      activityRead,
      activityRead.then(({ data }) =>
        getRunnerSessionsByRunId([...data.liveRuns, ...data.recentRuns]),
      ),
      getNativeInboxCards(ctx.runtime.store, ctx.principal),
      getSessionAttentionCards(),
      getDecisionSnoozeStore().read(userId),
    ]);
  const now = Date.now();
  const unsnoozed = (card: InboxCard) =>
    snoozes[inboxCardKey(card)]?.signature !== inboxCardSignature(card);
  const view = buildQueueView(
    queue.data.items,
    activity.data,
    sessions.sessionsByRunId,
  );
  const sourceTimes = {
    queue: Date.parse(queue.fetchedAt),
    activity: Date.parse(activity.fetchedAt),
    native: nativeReadStartedAt,
  };
  const snapshot: InboxNotificationSnapshot = {
    principalId: userId,
    observedAt: Math.min(...Object.values(sourceTimes)),
    sourceTimes,
    // Waits that could not be read are unknown, never "nobody waits":
    // accounting pauses rather than retiring their notifications.
    available:
      activity.data.warnings.length === 0 &&
      sessions.warnings.length === 0 &&
      attention.available,
    decisions: notificationDecisions(
      [
        ...view.yourQueue.map((item) => ({ item })),
        ...native,
        ...attention.cards,
      ].filter(unsnoozed),
    ),
  };
  return {
    snapshot: {
      ...snapshot,
      available: notificationSnapshotFresh(snapshot, now),
    },
    quietSessions: attention.cards.filter(
      (card) => unsnoozed(card) && !sessionNotifies(card),
    ).length,
  };
}
