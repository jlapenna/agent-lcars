import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  CONSOLE_VIEWS,
  consoleContract,
  type InboxItem,
  type InboxItemDetail,
  workRepository,
} from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import {
  type InboxCard,
  inboxCardAgent,
  inboxCardKey,
  inboxCardMetadata,
  inboxCardSignature,
  nativeCardText,
  nativeReportRun,
  sessionCardTitle,
} from '../app/inbox-card';
import { filterInboxCards, windowMs } from '../app/inbox-filter';
import { clearNeedsHumanLabel } from './backend-actions';
import {
  agentsView,
  bridgeView,
  ConsoleViewError,
  costsView,
  performanceView,
  sessionsView,
  sessionView,
  settingsView,
  shuttlebayView,
  taskView,
} from './console-views';
import { oldestFetchedAt } from './dashboard-data';
import type { DecisionSnoozes } from './decision-snooze-contract';
import type { DecisionSnoozeStore } from './decision-snooze-store';
import { parseRepoFilterParam, repoKey } from './github-client';
import { humanDecisionFromHandoff, issueHumanDecision } from './human-ask';
import { answerGithubItem, answerWorkItem } from './inbox-answer';
import { loadInbox } from './inbox-view';
import type { WorkPrincipal } from './work-auth';
import { isWorkOperatorPrincipal, type WorkContext } from './work-mint';

/** Who sees the Console, and whose snoozes they act on. */
export interface ConsoleViewer {
  /** GitHub's stable numeric id, the key of a person's snoozes. */
  userId: () => Promise<string>;
}

export interface ConsoleContext {
  /** Absent for a caller that may not see the Console. */
  viewer?: ConsoleViewer;
  work: WorkContext;
  snoozes: () => Pick<DecisionSnoozeStore, 'read' | 'change'>;
}

const os = implement(consoleContract).$context<ConsoleContext>();

const admin = os.use(async ({ context, next }) => {
  if (context.viewer === undefined)
    throw new ORPCError(
      context.work.principal === undefined ? 'UNAUTHORIZED' : 'FORBIDDEN',
      { message: 'Console admin access required' },
    );
  return next({ context: { viewer: context.viewer } });
});

/** A change also needs a Work grant. The grant is what binds a cookie caller
 * to the Console's own origin (`workRequestForbiddenReason`). */
const operator = admin.use(async ({ context, next }) => {
  if (!isWorkOperatorPrincipal(context.work.principal))
    throw new ORPCError('FORBIDDEN', {
      message: 'work.operator scope required',
    });
  return next({ context: {} });
});

const SNOOZES_UNAVAILABLE =
  'Snoozes could not be read; snoozed items are listed.';

function readInbox({ work }: ConsoleContext, item?: string) {
  return loadInbox(
    async () => ({ store: work.runtime.store, principal: work.principal }),
    item,
  );
}

function inboxItem(
  card: InboxCard,
  principal: WorkPrincipal | undefined,
  snoozes: DecisionSnoozes,
): InboxItem {
  const key = inboxCardKey(card);
  const signature = inboxCardSignature(card);
  const meta = inboxCardMetadata(card);
  const agent = inboxCardAgent(card);
  const snooze = snoozes[key];
  const operates = isWorkOperatorPrincipal(principal);
  const common = {
    item: key,
    ...(meta.repo && { repository: repoKey(meta.repo) }),
    ...(agent && { agent }),
    reasons: [...meta.actionTypes],
    updatedAt: meta.updatedAt,
    waitingSince: meta.waitingSince,
    signature,
    ...(snooze?.signature === signature && { snoozedUntil: snooze.expiresAt }),
  };
  const snoozable = operates ? (['snooze'] as const) : [];
  if ('session' in card)
    return {
      ...common,
      source: 'session',
      kind: 'decision',
      title: sessionCardTitle(card),
      actions: [...snoozable],
    };
  if ('work' in card) {
    const run =
      card.kind === 'report'
        ? nativeReportRun(card.work)
        : card.work.state === 'parked'
          ? card.work.runs.at(-1)
          : undefined;
    const question =
      card.kind === 'decision' && run
        ? humanDecisionFromHandoff(run.result?.message)
        : undefined;
    return {
      ...common,
      source: 'work',
      kind: card.kind,
      title: workTitle(card.work),
      repository: workRepository(card.work.spec),
      ...(run && { runId: run.runId }),
      ...(question && {
        question: {
          ask: question.ask,
          choices: question.choices.map(({ label }) => label),
        },
      }),
      actions: [
        ...(card.canReply && run ? (['answer'] as const) : []),
        ...snoozable,
      ],
    };
  }
  const { item } = card;
  const question = issueHumanDecision(item);
  const needsHuman = item.actionTypes.includes('needs-human');
  return {
    ...common,
    source: 'github',
    kind: 'decision',
    title: item.title,
    url: item.url,
    ...(item.decisionRunId && { runId: item.decisionRunId }),
    ...(question && {
      question: {
        ask: question.ask,
        choices: question.choices.map(({ label }) => label),
      },
    }),
    actions: [
      ...(operates && needsHuman && item.decisionRunId
        ? (['answer'] as const)
        : []),
      ...snoozable,
      ...(operates && needsHuman ? (['resolve'] as const) : []),
    ],
  };
}

/** `owner/repo#123` as a watched repository and a number. */
function githubItem(key: string) {
  const [repo, number] = key.split('#');
  const watched = parseRepoFilterParam(repo);
  return watched && { repo: watched, number: Number(number) };
}

/** The listed card a change names, provided it is still the one the caller
 * saw. */
async function currentCard(
  context: ConsoleContext,
  input: { item: string; signature: string },
  errors: { NOT_FOUND: () => Error; CONFLICT: () => Error },
): Promise<InboxCard> {
  const { queuedCards } = await readInbox(context);
  const card = queuedCards.find(
    (candidate) => inboxCardKey(candidate) === input.item,
  );
  if (!card) throw errors.NOT_FOUND();
  if (inboxCardSignature(card) !== input.signature) throw errors.CONFLICT();
  return card;
}

/** A view's refusals as the contract's own errors; anything else is a bug or
 * an outage and stays one. */
async function served<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ConsoleViewError)
      throw new ORPCError(error.code, { message: error.message });
    throw error;
  }
}

const inbox = {
  list: admin.inbox.list.handler(async ({ input, context, errors }) => {
    const repo = parseRepoFilterParam(input.repo);
    if (input.repo !== undefined && !repo) throw errors.BAD_REQUEST();
    const [loaded, snoozes] = await Promise.all([
      readInbox(context).catch((error: unknown) => {
        logger.error('agent-lcars: Inbox API read failed: %s', String(error));
        throw errors.SERVICE_UNAVAILABLE();
      }),
      context.viewer
        .userId()
        .then((userId) => context.snoozes().read(userId))
        .catch((error: unknown) => {
          logger.warn('agent-lcars: snoozes unread: %s', String(error));
          return undefined;
        }),
    ]);
    const snoozed = (card: InboxCard) =>
      snoozes?.[inboxCardKey(card)]?.signature === inboxCardSignature(card);
    const cards = filterInboxCards(
      loaded.queuedCards.filter((card) => {
        const owner = inboxCardMetadata(card).repo;
        return (
          !repo || (owner !== undefined && repoKey(owner) === repoKey(repo))
        );
      }),
      {
        reason: input.reason,
        sort: input.sort,
        find: input.q,
        agent: input.agent,
        windowMs: windowMs(input.window),
        isSnoozed: (card) =>
          input.snoozed === 'include'
            ? false
            : snoozed(card) === (input.snoozed === 'exclude'),
      },
    );
    const warnings = [
      ...loaded.warnings,
      ...(snoozes === undefined ? [SNOOZES_UNAVAILABLE] : []),
    ];
    return {
      observedAt: oldestFetchedAt(
        loaded.snapshotStartedAt,
        loaded.itemsFetchedAt,
        loaded.activityFetchedAt,
      ),
      complete: warnings.length === 0,
      warnings,
      items: cards.map((card) =>
        inboxItem(card, context.work.principal, snoozes ?? {}),
      ),
    };
  }),

  get: admin.inbox.get.handler(
    async ({ input, context, errors }): Promise<InboxItemDetail> => {
      const { allCards, queuedCards } = await readInbox(
        context,
        input.item,
      ).catch((error: unknown) => {
        logger.error('agent-lcars: Inbox API read failed: %s', String(error));
        throw errors.SERVICE_UNAVAILABLE();
      });
      const card = allCards.find((c) => inboxCardKey(c) === input.item);
      if (!card) throw errors.NOT_FOUND();
      const snoozes = await context.viewer
        .userId()
        .then((userId) => context.snoozes().read(userId))
        .catch(() => ({}));
      const summary = inboxItem(card, context.work.principal, snoozes);
      const detail = {
        ...summary,
        queued: queuedCards.some((c) => inboxCardKey(c) === input.item),
      };
      if ('session' in card)
        return {
          ...detail,
          ...(card.session.status && { text: card.session.status }),
        };
      if ('work' in card) {
        const awaitingForm =
          card.work.state === 'parked' &&
          summary.runId !== undefined &&
          (await context.work.awaitingForm?.(
            card.work.anchor.workId,
            summary.runId,
          )) === true;
        return {
          ...detail,
          text: nativeCardText(card),
          ...(awaitingForm && {
            awaitingForm,
            actions: summary.actions.filter((action) => action !== 'answer'),
          }),
          ...(card.humanNeededActions && {
            humanNeededActions: card.humanNeededActions,
          }),
        };
      }
      const { body, lastCommentBody, humanNeededActions } = card.item;
      return {
        ...detail,
        ...(lastCommentBody && { text: lastCommentBody }),
        ...(body && { body }),
        ...(humanNeededActions && { humanNeededActions }),
      };
    },
  ),

  answer: operator.inbox.answer.handler(async ({ input, context, errors }) => {
    const answer =
      input.choice === undefined
        ? { text: input.text ?? '', fresh: input.fresh }
        : { selection: { label: input.choice } };
    if (input.item.startsWith('session:'))
      throw errors.BAD_REQUEST({
        message: 'A local session is answered in its terminal.',
      });
    const github = githubItem(input.item);
    if (!github && !input.item.startsWith('work:')) throw errors.NOT_FOUND();
    const outcome = github
      ? await answerGithubItem(
          context.work,
          github.repo,
          github.number,
          input.runId,
          answer,
        )
      : await answerWorkItem(
          context.work,
          input.item.slice('work:'.length),
          input.runId,
          answer,
        );
    if (!outcome.ok) {
      const { code, message } = outcome;
      if (code === 'NOT_FOUND') throw errors.NOT_FOUND();
      if (code === 'FORBIDDEN') throw errors.FORBIDDEN({ message });
      if (code === 'CONFLICT') throw errors.CONFLICT({ message });
      throw errors.BAD_REQUEST({ message });
    }
    return {
      item: input.item,
      admittedRunId: outcome.runId,
      resumed: outcome.resumed,
    };
  }),

  snooze: operator.inbox.snooze.handler(async ({ input, context, errors }) => {
    await currentCard(context, input, errors);
    const { item: anchor, signature, minutes } = input;
    const entries = await context.viewer
      .userId()
      .then((userId) =>
        context.snoozes().change(userId, [{ anchor, signature }], minutes),
      )
      .catch((error: unknown) => {
        logger.error('agent-lcars: snooze not saved: %s', String(error));
        throw errors.SERVICE_UNAVAILABLE();
      });
    const saved = entries[anchor];
    if (!saved) throw errors.SERVICE_UNAVAILABLE();
    return { item: anchor, snoozedUntil: saved.expiresAt };
  }),

  unsnooze: operator.inbox.unsnooze.handler(
    async ({ input, context, errors }) => {
      const { item: anchor, signature } = input;
      try {
        const userId = await context.viewer.userId();
        const store = context.snoozes();
        const before = await store.read(userId);
        await store.change(userId, [{ anchor, signature }]);
        return {
          item: anchor,
          removed: before[anchor]?.signature === signature,
        };
      } catch (error) {
        logger.error('agent-lcars: snooze not removed: %s', String(error));
        throw errors.SERVICE_UNAVAILABLE();
      }
    },
  ),

  resolve: operator.inbox.resolve.handler(
    async ({ input, context, errors }) => {
      const github = githubItem(input.item);
      if (!github) throw errors.BAD_REQUEST();
      const card = await currentCard(context, input, errors);
      if (!('item' in card) || !card.item.actionTypes.includes('needs-human'))
        throw errors.CONFLICT();
      await clearNeedsHumanLabel(github.repo, github.number);
      // The helper logs a refused label write and returns, so the stored
      // labels say whether the item is really clear.
      const anchor =
        await context.work.runtime.store.readGithubAnchorProjection({
          repo: repoKey(github.repo),
          issue: github.number,
        });
      if (anchor?.labels.includes('status:needs-human'))
        throw errors.SERVICE_UNAVAILABLE();
      return { item: input.item };
    },
  ),
};

const views = {
  index: admin.views.index.handler(() => ({
    views: CONSOLE_VIEWS.map((view) => ({ ...view })),
  })),
  bridge: admin.views.bridge.handler(({ input }) => served(bridgeView(input))),
  agents: admin.views.agents.handler(({ input }) => served(agentsView(input))),
  sessions: admin.views.sessions.handler(({ input }) =>
    served(sessionsView(input)),
  ),
  session: admin.views.session.handler(({ input }) =>
    served(sessionView(input.id)),
  ),
  shuttlebay: admin.views.shuttlebay.handler(({ input }) =>
    served(shuttlebayView(input)),
  ),
  costs: admin.views.costs.handler(({ input }) => served(costsView(input))),
  performance: admin.views.performance.handler(() => served(performanceView())),
  settings: admin.views.settings.handler(() => served(settingsView())),
  task: admin.views.task.handler(({ input }) =>
    served(taskView(input.owner, input.repo, input.issue)),
  ),
};

export const consoleRouter = os.router({ inbox, views });

export function createConsoleHandler(): OpenAPIHandler<ConsoleContext> {
  return new OpenAPIHandler(consoleRouter);
}
