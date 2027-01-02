import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  CONSOLE_VIEWS,
  consoleContract,
  type InboxItemDetail,
} from '@agent-lcars/work';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import {
  type InboxCard,
  inboxCardKey,
  inboxCardMetadata,
  inboxCardSignature,
  nativeCardText,
  sessionCardAsk,
} from '../app/inbox-card';
import { filterInboxCards, windowMs } from '../app/inbox-filter';
import { requestTranscript, type TranscriptRequest } from './archive-request';
import { SessionFilesError } from './archived-session-files';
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
  transcriptSearchView,
} from './console-views';
import { oldestFetchedAt } from './dashboard-data';
import type { DecisionSnoozes } from './decision-snooze-contract';
import type { DecisionSnoozeStore } from './decision-snooze-store';
import { parseRepoFilterParam, repoKey } from './github-client';
import { answerGithubItem, answerWorkItem } from './inbox-answer';
import { inboxItem } from './inbox-item';
import { loadInbox } from './inbox-view';
import { deleteSessionFiles, listSessionFiles } from './session-files';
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

const TEXT_CUT =
  'The whole text could not be read; `text` holds only its start.';
const SNOOZES_UNAVAILABLE =
  'Snoozes could not be read; snoozed items look unsnoozed.';

type Unavailable = { SERVICE_UNAVAILABLE: () => Error };

async function readInbox(
  { work }: ConsoleContext,
  errors: Unavailable,
  item?: string,
) {
  try {
    return await loadInbox(
      async () => ({ store: work.runtime.store, principal: work.principal }),
      item,
    );
  } catch (error) {
    logger.error('agent-lcars: Inbox API read failed: %s', String(error));
    throw errors.SERVICE_UNAVAILABLE();
  }
}

/** A missing item is gone only if its source was read. */
function missing(
  item: string,
  { partial }: Awaited<ReturnType<typeof readInbox>>,
  errors: Unavailable & { NOT_FOUND: () => Error },
): Error {
  const unread = item.startsWith('session:')
    ? partial.session
    : !item.startsWith('work:') && partial.github;
  return unread ? errors.SERVICE_UNAVAILABLE() : errors.NOT_FOUND();
}

/** Undefined when unread: the caller then says so, and hides nothing. */
async function readSnoozes(
  viewer: ConsoleViewer,
  { snoozes }: ConsoleContext,
): Promise<DecisionSnoozes | undefined> {
  try {
    return await snoozes().read(await viewer.userId());
  } catch (error) {
    logger.warn('agent-lcars: snoozes unread: %s', String(error));
    return undefined;
  }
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
  errors: Unavailable & { NOT_FOUND: () => Error; CONFLICT: () => Error },
): Promise<InboxCard> {
  const loaded = await readInbox(context, errors);
  const card = loaded.queuedCards.find(
    (candidate) => inboxCardKey(candidate) === input.item,
  );
  if (!card) throw missing(input.item, loaded, errors);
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
      readInbox(context, errors),
      readSnoozes(context.viewer, context),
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
      items: await Promise.all(
        cards.map(
          async (card) =>
            (await inboxItem(card, context.work, loaded, snoozes)).item,
        ),
      ),
    };
  }),

  get: admin.inbox.get.handler(
    async ({ input, context, errors }): Promise<InboxItemDetail> => {
      const [loaded, snoozes] = await Promise.all([
        readInbox(context, errors, input.item),
        readSnoozes(context.viewer, context),
      ]);
      const card = loaded.allCards.find((c) => inboxCardKey(c) === input.item);
      if (!card) throw missing(input.item, loaded, errors);
      const { item, queued, awaitingForm } = await inboxItem(
        card,
        context.work,
        loaded,
        snoozes,
      );
      // A long report is stored apart. One that stays marked was not found
      // there, so its text is only the start.
      const cut =
        'work' in card &&
        card.work.runs.some(
          (run) =>
            run.runId === item.runId &&
            run.result?.messageOverflow !== undefined,
        );
      const detail = {
        ...item,
        queued,
        warnings: [
          ...loaded.warnings,
          ...(snoozes === undefined ? [SNOOZES_UNAVAILABLE] : []),
          ...(cut ? [TEXT_CUT] : []),
        ],
      };
      if ('session' in card) {
        const text = sessionCardAsk(card) ?? card.session.status;
        return { ...detail, ...(text && { text }) };
      }
      if ('work' in card)
        return {
          ...detail,
          ...(awaitingForm && { awaitingForm }),
          text: nativeCardText(card),
          ...(card.humanNeededActions && {
            humanNeededActions: card.humanNeededActions,
          }),
        };
      const { body, lastCommentBody, humanNeededActions } = card.item;
      return {
        ...detail,
        ...(awaitingForm && { awaitingForm }),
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
        : { selection: { label: input.choice }, fresh: input.fresh };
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
  bridge: admin.views.bridge.handler(({ input, context: { work } }) =>
    served(bridgeView(input, work)),
  ),
  agents: admin.views.agents.handler(({ input }) => served(agentsView(input))),
  sessions: admin.views.sessions.handler(({ input }) =>
    served(sessionsView(input)),
  ),
  transcriptSearch: admin.views.transcriptSearch.handler(({ input }) =>
    served(transcriptSearchView(input)),
  ),
  session: admin.views.session.handler(({ input }) =>
    served(sessionView(input.id)),
  ),
  sessionFiles: admin.views.sessionFiles.handler(async ({ input, errors }) => {
    try {
      return await listSessionFiles(input.id);
    } catch (error) {
      if (!(error instanceof SessionFilesError)) {
        logger.error(
          'agent-lcars: session files read failed: %s',
          String(error),
        );
        throw errors.SERVICE_UNAVAILABLE();
      }
      throw error.deleted ? errors.GONE() : errors.NOT_FOUND();
    }
  }),
  requestTranscript: admin.views.requestTranscript.handler(
    async ({ input, errors }) => {
      let asked: TranscriptRequest | undefined;
      try {
        asked = await requestTranscript(input.id);
      } catch (error) {
        logger.error(
          'agent-lcars: transcript request failed: %s',
          String(error),
        );
        throw errors.SERVICE_UNAVAILABLE();
      }
      if (!asked) throw errors.NOT_FOUND();
      return asked;
    },
  ),
  deleteTranscript: operator.views.deleteTranscript.handler(
    async ({ input, errors }) => {
      let files: number | undefined;
      try {
        files = await deleteSessionFiles(input.id);
      } catch (error) {
        logger.error(
          'agent-lcars: session files delete failed: %s',
          String(error),
        );
        throw errors.SERVICE_UNAVAILABLE();
      }
      if (files === undefined) throw errors.CONFLICT();
      return { files };
    },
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
