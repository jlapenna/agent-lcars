import 'server-only';

import { logger } from '@agent-lcars/logging';
import { isActiveLiveness, SESSION_AGENTS } from '@agent-lcars/telemetry';
import { type ConsoleView, PIPELINES } from '@agent-lcars/work';

import { deriveAgentStates } from '../app/agents/agent-state';
import { parseCostsQuery } from '../app/costs/costs-query';
import { inboxCardAgent, inboxCardMetadata } from '../app/inbox-card';
import {
  matchesCliSessionView,
  matchesFind,
  matchesRunView,
  type RunViewFilters,
} from '../app/run-view-filters';
import {
  executorMatches,
  laneMatches,
  runnerMatches,
  type ShuttlebayFilters,
} from '../app/shuttlebay/shuttlebay-view-filters';
import { metrics, week } from '../app/work/performance/metrics';
import type { ActionItem } from './action-items';
import {
  AGENT_DAY_UNAVAILABLE,
  getAgentRunDay,
  LIVE_RUNS_UNAVAILABLE,
} from './agent-activity';
import { readAgentDispatchSetting } from './agent-dispatch';
import { BigQueryError } from './bigquery';
import { getCliSessions } from './cli-sessions';
import { getCachedAgentActivity } from './dashboard-data';
import { loadExecutionTrajectories } from './execution-trajectories-store';
import { recentFactory } from './factory-store';
import { parseRepoFilterParam, repoKey } from './github-client';
import { inboxItem } from './inbox-item';
import { loadInbox } from './inbox-view';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import { readTimings } from './read-timings';
import { readEffectiveReviewPolicy } from './review-policy';
import { getRunnerSessionsByRunId } from './runner-sessions';
import {
  getArchiveSpendToday,
  getSessionArchive,
  type SessionRow,
  toSessionRow,
} from './session-archive';
import { getSessionDetail } from './session-detail';
import {
  getShuttlebayStatus,
  withProviderAdmission,
} from './shuttlebay-status';
import { getTaskDetail } from './task-detail';
import { fleetTokenRate, TOKEN_RATE_READ_FAILED } from './token-rate';
import { getTokenRateSnapshot } from './token-rate-data';
import {
  type FoundSession,
  searchTranscripts,
  type TranscriptSearch,
} from './transcript-search';
import type { WorkContext } from './work-mint';
import { readSessionDocs } from './work-sessions';

/** The data behind each Console view (docs/console-api.md). A page whose
 * reads need more than one call renders from the loader here, so the page and
 * its API path cannot disagree. */

export class ConsoleViewError extends Error {
  constructor(
    readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'SERVICE_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'ConsoleViewError';
  }
}

export async function loadAgents(filters: RunViewFilters) {
  const timings = readTimings('agents');
  const activityRead = timings.time('activity', getCachedAgentActivity());
  const [
    { data: activity, fetchedAt },
    { sessions: cliSessions, warnings: cliSessionWarnings },
    { sessionsByRunId, warnings: runnerSessionWarnings },
    { providerAdmission, warnings: admissionWarnings },
    day,
  ] = await Promise.all([
    activityRead,
    timings.time('cliSessions', getCliSessions()),
    activityRead.then(({ data }) =>
      timings.time('runnerSessions', getRunnerSessionsByRunId(data.liveRuns)),
    ),
    timings.time('admission', withProviderAdmission({ warnings: [] })),
    timings.time('day', getAgentRunDay()),
  ]);
  timings.log();
  // A session read that stopped at its limit still returns the sessions it
  // read: they count towards an agent's state, not towards a total.
  const sessionsComplete = cliSessionWarnings.length === 0;
  const now = Date.now();
  return {
    fetchedAt,
    warnings: Array.from(
      new Set([
        ...activity.warnings,
        ...cliSessionWarnings,
        ...runnerSessionWarnings,
        ...admissionWarnings,
        ...(day === undefined ? [AGENT_DAY_UNAVAILABLE] : []),
      ]),
    ),
    agents: deriveAgentStates({
      pipelines: filters.agent ? [filters.agent] : PIPELINES,
      live: activity.liveByPipeline,
      day,
      cliSessions,
      sessionsComplete,
      admission: providerAdmission,
      now,
    }),
    /** Undefined when the live-run read failed: unknown, not idle. */
    liveRuns: activity.warnings.includes(LIVE_RUNS_UNAVAILABLE)
      ? undefined
      : activity.liveRuns.filter((run) =>
          matchesRunView(run, filters, { finished: false, now }),
        ),
    allLiveRuns: activity.liveRuns,
    sessionsByRunId,
    activeSessions: cliSessions.filter(
      (session) =>
        isActiveLiveness(session.liveness) &&
        matchesCliSessionView(session, filters),
    ),
    sessionsComplete,
  };
}

/** Undefined when the factory records could not be read. */
export async function loadPerformance(now: number) {
  const sample = await recentFactory(now).catch(() => undefined);
  if (!sample) return undefined;
  const rows = sample.rows.filter(
    (row) => row.kind === 'delivery' || row.members.length > 1,
  );
  const archive = await getSessionArchive(
    { days: 14 },
    { includeSpend: true },
  ).catch(() => undefined);
  const trajectories = await loadExecutionTrajectories({
    from: sample.from,
    until: sample.until,
    receipts: sample.rows,
    archive,
  }).catch(() => undefined);
  const spend = archive?.spend?.deliverables ?? [];
  return {
    trajectories,
    rows: rows.slice(0, 500),
    receiptWindow: {
      from: sample.from,
      until: sample.until,
      complete: true,
      records: rows.length,
      listed: Math.min(rows.length, 500),
    },
    costIncomplete:
      rows.length > 0 &&
      (!archive?.spend ||
        archive.spend.coverageLimited ||
        archive.warnings.length > 0),
    current: metrics(rows, spend, now),
    previous: metrics(rows, spend, now - week),
  };
}

const answer = (
  view: string,
  data: Record<string, unknown>,
  warnings: readonly string[] = [],
  observedAt = new Date().toISOString(),
): ConsoleView => ({ view, observedAt, warnings: [...warnings], data });

function watchedRepository(repo: string | undefined) {
  if (repo === undefined) return undefined;
  const watched = parseRepoFilterParam(repo);
  if (!watched)
    throw new ConsoleViewError('BAD_REQUEST', 'Repository is not watched');
  return watched;
}

/** A list row: the long text belongs to the item's own page. */
function listedItem({
  body: _body,
  lastCommentBody: _comment,
  ...item
}: ActionItem) {
  return item;
}

export async function bridgeView(
  { repo, ...filters }: RunViewFilters & { repo?: string },
  work: WorkContext,
): Promise<ConsoleView> {
  const watched = watchedRepository(repo);
  const [inbox, cli, spendToday] = await Promise.all([
    loadInbox(async () => ({
      store: work.runtime.store,
      principal: work.principal,
    })).catch((error: unknown) => {
      logger.error('agent-lcars: Bridge API read failed: %s', String(error));
      throw new ConsoleViewError(
        'SERVICE_UNAVAILABLE',
        'The Bridge could not be read',
      );
    }),
    getCliSessions(),
    getArchiveSpendToday(repo).catch(() => undefined),
  ]);
  const { activity, queueView } = inbox;
  const inRepo = (candidate?: { owner: string; name: string }) =>
    !watched ||
    (candidate !== undefined && repoKey(candidate) === repoKey(watched));
  const now = Date.now();
  const runs = (list: typeof activity.liveRuns, finished: boolean) =>
    list.filter(
      (run) =>
        inRepo(run.repo) && matchesRunView(run, filters, { finished, now }),
    );
  const items = (list: ActionItem[]) =>
    list
      .filter(
        (item) =>
          inRepo(item.repo) &&
          (!filters.agent || item.labels.includes(`agent:${filters.agent}`)) &&
          matchesFind(
            [item.title, `${repoKey(item.repo)}#${item.number}`],
            filters.q,
          ),
      )
      .map(listedItem);
  return answer(
    'bridge',
    {
      ...(!activity.warnings.includes(LIVE_RUNS_UNAVAILABLE) && {
        liveRuns: runs(activity.liveRuns, false),
      }),
      recentRuns: runs(activity.recentRuns, true),
      cliSessions: cli.sessions.filter(
        (session) =>
          isActiveLiveness(session.liveness) &&
          inRepo(session.repo) &&
          matchesCliSessionView(session, filters),
      ),
      // As the page counts them: a finished report is not a decision.
      decisions: await Promise.all(
        inbox.queuedCards
          .filter((card) => {
            const { repo: owner, search } = inboxCardMetadata(card);
            return (
              !('work' in card && card.kind === 'report') &&
              inRepo(owner) &&
              (!filters.agent || inboxCardAgent(card) === filters.agent) &&
              matchesFind([search], filters.q)
            );
          })
          .map(async (card) => (await inboxItem(card, work, inbox)).item),
      ),
      waitingOnDeploy: items(queueView.waitingOnDeploy),
      blocked: items(queueView.blocked),
      other: items(queueView.rest),
      queue: activity.queue,
      fleet: activity.fleet,
      spendToday,
    },
    new Set([
      ...inbox.warnings,
      ...cli.warnings,
      ...(spendToday === undefined
        ? ['Spend today unavailable (session archive read failed).']
        : []),
    ])
      .values()
      .toArray(),
    inbox.activityFetchedAt,
  );
}

export async function agentsView(filters: RunViewFilters) {
  const { agents, liveRuns, activeSessions, warnings, fetchedAt } =
    await loadAgents(filters);
  return answer(
    'agents',
    { agents, liveRuns, cliSessions: activeSessions },
    warnings,
    fetchedAt,
  );
}

interface ArchiveFilters {
  days?: string;
  source?: string;
  repo?: string;
  agent?: string;
  issue?: number;
  q?: string;
}

/** The pages' own parser, after refusing what it would silently ignore. */
function archiveQuery({ issue, ...filters }: ArchiveFilters) {
  watchedRepository(filters.repo);
  if (
    filters.agent !== undefined &&
    !SESSION_AGENTS.some((agent) => agent === filters.agent)
  )
    throw new ConsoleViewError(
      'BAD_REQUEST',
      `Agent must be one of ${SESSION_AGENTS.join(', ')}`,
    );
  return parseCostsQuery({
    ...filters,
    ...(issue !== undefined && { issue: String(issue) }),
  });
}

function requireArchive(archive: { available?: boolean }) {
  if (archive.available === false)
    throw new ConsoleViewError(
      'SERVICE_UNAVAILABLE',
      'The session archive could not be read',
    );
}

type SessionPosition = Pick<SessionRow, 'lastActivityAt' | 'sessionId'>;

/** Newest first. The ID settles ties, so that a cursor names one place. */
function bySessionPosition(a: SessionPosition, b: SessionPosition): number {
  return (
    b.lastActivityAt.localeCompare(a.lastActivityAt) ||
    b.sessionId.localeCompare(a.sessionId)
  );
}

const sessionCursor = ({ lastActivityAt, sessionId }: SessionPosition) =>
  Buffer.from(`${lastActivityAt} ${sessionId}`).toString('base64url');

function readSessionCursor(cursor: string): SessionPosition {
  const [lastActivityAt, sessionId, ...rest] = Buffer.from(cursor, 'base64url')
    .toString()
    .split(' ');
  if (
    !lastActivityAt ||
    !sessionId ||
    rest.length > 0 ||
    Number.isNaN(Date.parse(lastActivityAt))
  )
    throw new ConsoleViewError('BAD_REQUEST', 'Unknown cursor');
  return { lastActivityAt, sessionId };
}

export async function sessionsView({
  limit,
  repo,
  host,
  cursor,
  ...filters
}: ArchiveFilters & { limit: number; host?: string; cursor?: string }) {
  const after = cursor === undefined ? undefined : readSessionCursor(cursor);
  const [owner, name] = repo?.split('/') ?? [];
  const archive = await getSessionArchive({
    ...archiveQuery(filters),
    // Hosts archive sessions from repositories the Console does not watch.
    ...(owner && name && { repo: { owner, name } }),
    ...(host !== undefined && { host }),
  });
  requireArchive(archive);
  const rows = archive.rows.toSorted(bySessionPosition);
  const rest = after
    ? rows.filter((row) => bySessionPosition(after, row) < 0)
    : rows;
  const sessions = rest.slice(0, limit);
  const last = sessions.at(-1);
  return answer(
    'sessions',
    {
      total: rows.length,
      sessions,
      ...(last && rest.length > limit && { next: sessionCursor(last) }),
    },
    archive.warnings,
  );
}

export async function transcriptSearchView(
  {
    limit,
    repo,
    ...search
  }: TranscriptSearch & { limit: number; repo?: string },
  find = searchTranscripts,
) {
  let found: FoundSession[] | undefined;
  try {
    found = await find(search);
  } catch (error) {
    if (!(error instanceof BigQueryError)) throw error;
    logger.warn(`Transcript search failed: ${error.reason}`);
    if (error.reason === 'bytesBilledLimitExceeded')
      throw new ConsoleViewError('BAD_REQUEST', 'Search fewer days');
    throw new ConsoleViewError(
      'SERVICE_UNAVAILABLE',
      'The transcript index could not be read',
    );
  }
  if (!found)
    throw new ConsoleViewError('BAD_REQUEST', 'Search for at least one word');
  let docs: Awaited<ReturnType<typeof readSessionDocs>>;
  try {
    docs = await readSessionDocs(found.map(({ sessionId }) => sessionId));
  } catch {
    // Whether a match was deleted is not known, so none is shown.
    logger.warn('Transcript search failed: session entries unreadable');
    throw new ConsoleViewError(
      'SERVICE_UNAVAILABLE',
      'The session archive could not be read',
    );
  }
  const entries = new Map(docs.map((doc) => [doc.sessionId, doc]));
  const now = new Date().toISOString();
  let unlisted = 0;
  const sessions = found.flatMap(({ sessionId, passages }) => {
    const doc = entries.get(sessionId);
    // Without its entry, whether it was deleted is not known.
    if (!doc) unlisted += 1;
    if (!doc || doc.transcriptArchive?.status === 'deleted') return [];
    const row = toSessionRow(doc, now);
    if (repo && (!row.repo || repoKey(row.repo) !== repo.toLowerCase()))
      return [];
    const { title, lastActivityAt, agent, source, host } = row;
    return {
      sessionId,
      title,
      lastActivityAt,
      agent,
      source,
      ...(host && { host }),
      ...(row.repo && { repo: row.repo }),
      passages,
    };
  });
  const data = { sessions: sessions.slice(0, limit) };
  return {
    ...answer(
      'transcript-search',
      data,
      unlisted > 0
        ? [`${unlisted} matching session(s) have no entry and are left out`]
        : [],
    ),
    data,
  };
}

export async function costsView(filters: ArchiveFilters) {
  const archive = await getSessionArchive(archiveQuery(filters), {
    includeSpend: true,
    includeCodexSessionUsage: true,
  });
  requireArchive(archive);
  const { ledger, spend, spendByRepository, codexSessionUsage } = archive;
  return answer(
    'costs',
    {
      sessions: archive.rows.length,
      ledger,
      spend,
      spendByRepository,
      codexSessionUsage,
    },
    archive.warnings,
  );
}

export async function sessionView(id: string) {
  const detail = await getSessionDetail(id);
  if (detail.status === 'not-found')
    throw new ConsoleViewError('NOT_FOUND', 'No such session');
  if (detail.status === 'error')
    throw new ConsoleViewError('SERVICE_UNAVAILABLE', detail.warning);
  const { doc, transcript, live } = detail;
  return answer(
    'session',
    {
      session: toSessionRow(doc, new Date().toISOString()),
      transcript,
      live,
    },
    [transcript?.warning, live?.warning].filter((note) => note !== undefined),
  );
}

export async function shuttlebayView(filters: ShuttlebayFilters) {
  watchedRepository(filters.repo);
  const [status, snapshot] = await Promise.all([
    getShuttlebayStatus(),
    getTokenRateSnapshot(),
  ]);
  const lanes = status.lanes ?? [];
  const { hostInventory: inventory } = status;
  return answer(
    'shuttlebay',
    {
      lanes: status.lanes?.filter((lane) => laneMatches(lane, filters)),
      lanesIncomplete: status.lanesIncomplete ?? false,
      hostInventory: inventory && {
        ...inventory,
        runners: inventory.runners?.filter((runner) =>
          runnerMatches(runner, lanes, filters),
        ),
      },
      queueExecutor: executorMatches(filters)
        ? status.queueExecutor
        : undefined,
      providerAdmission: status.providerAdmission,
      tokenRate: fleetTokenRate(snapshot, {
        repo: filters.repo,
        agent: filters.agent,
      }),
    },
    [...status.warnings, ...(snapshot ? [] : [TOKEN_RATE_READ_FAILED])],
  );
}

export async function performanceView() {
  const performance = await loadPerformance(Date.now());
  if (!performance)
    throw new ConsoleViewError(
      'SERVICE_UNAVAILABLE',
      'Factory records could not be read',
    );
  const { costIncomplete, ...data } = performance;
  return answer('performance', data, [
    ...(data.receiptWindow.listed < data.receiptWindow.records
      ? ['Recent receipt list limited to 500; period totals are complete.']
      : []),
    ...(costIncomplete ? ['Cost data is incomplete.'] : []),
    ...(!data.trajectories
      ? ['Execution trajectories could not be read.']
      : !data.trajectories.sessions.available
        ? ['Execution session telemetry unavailable.']
        : !data.trajectories.sessions.complete
          ? ['Execution session joins are incomplete.']
          : []),
  ]);
}

export async function settingsView() {
  const [policy, budget, dispatch] = await Promise.all([
    readEffectiveReviewPolicy(),
    // Undefined when no limit is configured.
    createOrchestratorRuntime()
      .store.readReviewBudget?.(new Date().toISOString())
      .catch(() => null),
    readAgentDispatchSetting(),
  ]);
  const budgetUnread = budget === null || budget?.remaining === null;
  return answer(
    'settings',
    {
      ...(policy.available && { reviewPolicy: policy }),
      ...(budget && !budgetUnread && { reviewBudget: budget }),
      ...(dispatch && { codingAgents: dispatch }),
    },
    [
      // An unread policy reads as every control off, which it may not be.
      ...(policy.available ? [] : ['Review policy could not be read.']),
      ...(budgetUnread ? ['Review budget could not be read.'] : []),
      ...(dispatch ? [] : ['Coding agents could not be read.']),
    ],
  );
}

export async function taskView(owner: string, repo: string, issue: number) {
  const detail = await getTaskDetail(owner, repo, issue);
  if (detail.status === 'not-found')
    throw new ConsoleViewError('NOT_FOUND', 'No such item');
  if (detail.status === 'error')
    throw new ConsoleViewError('SERVICE_UNAVAILABLE', detail.warning);
  // `runs` holds the store's own records, run-token hashes included; the
  // `history` projection carries what the page shows of them.
  const { status: _status, runs: _runs, generatedAt, ...data } = detail;
  return answer('task', data, [], generatedAt);
}
