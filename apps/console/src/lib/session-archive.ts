import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { GithubAnchorMergeEvidence } from '@agent-lcars/orchestrator';
import type {
  SessionAgent,
  SessionBlock,
  SessionDoc,
  SessionLiveness,
  SessionPlan,
  SessionSource,
  SessionStopFailure,
  TranscriptArchive,
} from '@agent-lcars/telemetry';
import {
  displayLiveness,
  SESSION_AGENTS,
  totalTokens,
} from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  listSessionDocs,
  listSessionDocsWrittenSince,
  sumSessionTokensActiveSince,
} from '@agent-lcars/telemetry/server';
import { isE2eTesting } from '@agent-lcars/util-server';

import { DEFAULT_ARCHIVE_DAYS, ONE_HOUR_DAYS } from './archive-window';
import {
  type CodexSessionUsage,
  summarizeCodexSessionUsage,
} from './codex-session-usage';
import {
  getWatchedRepos,
  parseRepoFilterParam,
  repoKey,
  type WatchedRepo,
} from './github-client';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import {
  getArchiveSnapshotFirestore,
  loadArchiveSnapshot,
  saveArchiveSnapshot,
} from './session-archive-snapshot';
import {
  createSessionArchiveSync,
  type SessionArchiveSync,
} from './session-archive-sync';
import { matchesSessionFind } from './session-find';
import { aggregateSessionLedger, type SessionLedger } from './session-ledger';
import {
  aggregateSessionSpend,
  type SessionSpend,
  type SpendPipelineGrouping,
} from './session-spend';
import {
  aggregateSpendByRepository,
  type RepositorySpend,
} from './session-spend-by-repo';
import { loadSpendProjections } from './session-spend-projections';

export {
  archiveDaysParam,
  DEFAULT_ARCHIVE_DAYS,
  ONE_HOUR_DAYS,
} from './archive-window';

export const MAX_ARCHIVE_DAYS = 90;

export interface SessionArchiveQuery {
  /** Whole days, or ONE_HOUR_DAYS (archive-window.ts). */
  days: number;
  source?: SessionSource;
  issueNumber?: number;
  repo?: WatchedRepo;
  /** Narrows to one agent after the fetch, like `repo`. */
  agent?: SessionAgent;
  /** Narrows to the sessions of one host, or of `runner`, after the fetch. */
  host?: string;
  /** FIND (matchesSessionFind), after the fetch. /costs sets it so its ledger
   * sums only the matching sessions; /sessions narrows its rows itself. */
  q?: string;
}

type RawSearchParams = Record<string, string | string[] | undefined>;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Defensive query-param parsing for the /sessions archive page: any
 * missing, malformed, or out-of-range value falls back to a safe default
 * rather than throwing - there's no form validation UI here, just query
 * params a maintainer edits by hand in the URL bar (per the "no filter
 * chrome beyond simple query params" UI philosophy - see #2694/#3019).
 * `repo` reuses the Bridge's `?repo=owner/name` convention
 * (parseRepoFilterParam) so the pages agree on the same param name
 * and fallback-to-"no filter" behavior for an unrecognized value.
 */
export function parseSessionArchiveQuery(
  searchParams: RawSearchParams,
): SessionArchiveQuery {
  const daysParam = firstValue(searchParams['days']);
  const daysRaw = Number(daysParam);
  const days =
    daysParam === '1h'
      ? ONE_HOUR_DAYS
      : Number.isFinite(daysRaw) && daysRaw > 0
        ? Math.min(Math.max(1, Math.round(daysRaw)), MAX_ARCHIVE_DAYS)
        : DEFAULT_ARCHIVE_DAYS;

  const sourceRaw = firstValue(searchParams['source']);
  const source: SessionSource | undefined =
    sourceRaw === 'cli' || sourceRaw === 'issue-agent' ? sourceRaw : undefined;

  const issueRaw = Number(firstValue(searchParams['issue']));
  const issueNumber =
    Number.isInteger(issueRaw) && issueRaw > 0 ? issueRaw : undefined;

  const repo = parseRepoFilterParam(searchParams['repo']);

  const agentRaw = firstValue(searchParams['agent']);
  const agent = SESSION_AGENTS.find((candidate) => candidate === agentRaw);

  return { days, source, issueNumber, repo, ...(agent && { agent }) };
}

/** Human summary of which slice of the archive a page is showing, for the
 * page subtitle. Shared by /sessions and /costs - both read the same
 * archive through the same three query params, so a divergent wording
 * would just be two ways of describing one window. */
export function describeArchiveWindow(query: SessionArchiveQuery): string {
  return [
    query.days === ONE_HOUR_DAYS
      ? 'last 1 hour'
      : `last ${query.days} day${query.days === 1 ? '' : 's'}`,
    ...describeArchiveFilters(query),
  ].join(', ');
}

/** The archive query's narrowing beyond its window, e.g. `repo=owner/name`. */
export function describeArchiveFilters(query: SessionArchiveQuery): string[] {
  const parts: string[] = [];
  if (query.source) parts.push(`source=${query.source}`);
  if (query.issueNumber !== undefined)
    parts.push(`issue #${query.issueNumber}`);
  if (query.repo) parts.push(`repo=${repoKey(query.repo)}`);
  if (query.agent) parts.push(`agent=${query.agent}`);
  if (query.q) parts.push(`find "${query.q}"`);
  return parts;
}

/** Wall-clock span of a session's own recorded activity (lastActivityAt
 * minus startedAt) - not "now minus startedAt", so a long-idle-then-resumed
 * session doesn't inflate this with dead time. Shared by the archive table
 * and the detail page header so the two never disagree on how a session's
 * duration is computed. */
export function sessionDurationSeconds(
  startedAt: string,
  lastActivityAt: string,
): number {
  const started = Date.parse(startedAt);
  const last = Date.parse(lastActivityAt);
  if (Number.isNaN(started) || Number.isNaN(last)) {
    return 0;
  }
  return Math.max(0, (last - started) / 1000);
}

export interface SessionRow {
  sessionId: string;
  source: SessionSource;
  /** Omitted only for a valid host-scoped CLI session. */
  repo?: WatchedRepo;
  /** Explicit adapter identity from the persisted session contract. */
  agent: SessionAgent;
  title: string;
  /** Agent-declared "what it's doing right now" (#1257) - unlike `title`,
   * has no fallback and is genuinely absent on the overwhelming majority of
   * docs, so both this and `statusUpdatedAt` are left undefined rather than
   * defaulted. `statusUpdatedAt` is the envelope's own `updatedAt`, not
   * `lastActivityAt` - see SessionStatusLine's doc comment for why the two
   * must not be conflated. */
  status?: string;
  statusUpdatedAt?: string;
  issueNumber?: number;
  issueUrl?: string;
  prUrls: { number: number; url: string }[];
  /** `cli` sessions only. */
  host?: string;
  /** `issue-agent` sessions only. */
  runId?: string;
  runUrl?: string;
  model?: string;
  resolvedModel?: string;
  turns: number;
  totalTokens: number;
  totalCostUsd?: number;
  startedAt: string;
  lastActivityAt: string;
  liveness: SessionLiveness;
  /** Absent when the session archive never held its transcript. */
  transcript?:
    | { status: 'available'; expiresAt: string }
    | { status: 'expired' | 'deleted' };
  blocked?: SessionBlock;
  stopFailure?: SessionStopFailure;
  plan?: Pick<
    SessionPlan,
    | 'format'
    | 'title'
    | 'totalSteps'
    | 'completedSteps'
    | 'inProgressSteps'
    | 'failedSteps'
    | 'skippedSteps'
  >;
}

function issueUrl(repo: WatchedRepo, issueNumber: number): string {
  return `https://github.com/${repo.owner}/${repo.name}/issues/${issueNumber}`;
}

function prUrl(repo: WatchedRepo, number: number): string {
  return `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
}

function runUrl(repo: WatchedRepo, runId: string): string {
  return `https://github.com/${repo.owner}/${repo.name}/actions/runs/${runId}`;
}

// Pre-queue session documents used GitHub Actions' numeric IDs. Keep those
// retained records readable; broker run IDs are opaque strings and have no
// Actions URL.
function historicalWorkflowRunUrl(
  repo: WatchedRepo,
  runId: string,
): string | undefined {
  return /^[1-9][0-9]*$/u.test(runId) ? runUrl(repo, runId) : undefined;
}

export function transcriptStatus(
  archive: TranscriptArchive,
  now: string,
): NonNullable<SessionRow['transcript']> {
  if (archive.status === 'deleted') return { status: 'deleted' };
  const { expiresAt } = archive;
  return Date.parse(expiresAt) <= Date.parse(now)
    ? { status: 'expired' }
    : { status: 'available', expiresAt };
}

/** Converts a stored doc into the archive table's row view-model. `now` is
 * injected (not read from the clock in here) so liveness recomputation
 * stays deterministic under test - see displayLiveness. */
export function toSessionRow(doc: SessionDoc, now: string): SessionRow {
  const tokens = totalTokens(doc.tokens);
  const title =
    doc.title ??
    (doc.source === 'issue-agent' && doc.issueNumber !== undefined
      ? `Issue #${doc.issueNumber}`
      : doc.source === 'cli'
        ? (doc.branch ??
          (doc.host ? `Session on ${doc.host}` : 'Untitled CLI session'))
        : 'Untitled session');
  const repo = doc.repo;

  return {
    sessionId: doc.sessionId,
    source: doc.source,
    ...(repo && { repo }),
    agent: doc.agent,
    title,
    ...(doc.status !== undefined && { status: doc.status }),
    ...(doc.statusUpdatedAt !== undefined && {
      statusUpdatedAt: doc.statusUpdatedAt,
    }),
    ...(doc.source === 'issue-agent' &&
      doc.issueNumber !== undefined && {
        issueNumber: doc.issueNumber,
        issueUrl: issueUrl(doc.repo, doc.issueNumber),
      }),
    prUrls: repo
      ? doc.deliverables.prNumbers.map((number) => ({
          number,
          url: prUrl(repo, number),
        }))
      : [],
    ...(doc.source === 'cli' && doc.host && { host: doc.host }),
    ...(doc.source === 'issue-agent' &&
      doc.runId && {
        runId: doc.runId,
        runUrl: historicalWorkflowRunUrl(doc.repo, doc.runId),
      }),
    ...(doc.model && { model: doc.model }),
    ...(doc.resolvedModel && { resolvedModel: doc.resolvedModel }),
    turns: doc.turns,
    totalTokens: tokens,
    ...(doc.totalCostUsd !== undefined && { totalCostUsd: doc.totalCostUsd }),
    startedAt: doc.startedAt,
    lastActivityAt: doc.lastActivityAt,
    liveness: displayLiveness(
      doc.liveness,
      doc.lastActivityAt,
      now,
      doc.observedAt,
    ),
    ...(doc.transcriptArchive && {
      transcript: transcriptStatus(doc.transcriptArchive, now),
    }),
    ...(doc.blocked && { blocked: doc.blocked }),
    ...(doc.stopFailure && { stopFailure: doc.stopFailure }),
    ...(doc.plan && {
      plan: {
        format: doc.plan.format,
        ...(doc.plan.title && { title: doc.plan.title }),
        totalSteps: doc.plan.totalSteps,
        completedSteps: doc.plan.completedSteps,
        inProgressSteps: doc.plan.inProgressSteps,
        failedSteps: doc.plan.failedSteps,
        skippedSteps: doc.plan.skippedSteps,
      },
    }),
  };
}

export interface SessionArchiveResult {
  rows: SessionRow[];
  ledger: SessionLedger;
  /** Human-readable notes when the store degraded instead of crashing,
   * matching every other fetcher in this app (cli-sessions.ts,
   * runner-sessions.ts). */
  warnings: string[];
  spend?: SessionSpend;
  codexSessionUsage?: CodexSessionUsage;
  /** False only when the session feed itself could not be read. */
  available?: boolean;
  /** With `includeSpend`: spend by repository for today and seven days. */
  spendByRepository?: RepositorySpend;
}

/**
 * Fetches the session docs for the archive page's window/filters, and
 * derives both the row list (newest activity first - `listSessionDocs`'s
 * own sort) and the cost/token ledger from the *same* doc set, so the two
 * views on the page are always consistent with each other.
 */
type ArchiveDocsFilter = {
  activeSince: string;
  source?: SessionArchiveQuery['source'];
  issueNumber?: number;
};

async function listArchiveDocs(
  filter: ArchiveDocsFilter,
): Promise<SessionDoc[]> {
  const firestore = await getAgentTelemetryReaderFirestore();
  return listSessionDocs(firestore, { ...filter, exhaustive: true });
}

/**
 * The archive window Sessions, Costs and the cost readouts read, kept
 * current in memory: each read fetches only the sessions written since the
 * previous one. The 14-day window is about 6,500 documents and some 2 to
 * 5 s to stream, which is what pages used to pay, or avoid by serving a
 * copy up to a minute old. An instance that has not read it yet starts from
 * the saved snapshot (session-archive-snapshot.ts) instead.
 *
 * Held on `globalThis` rather than in a module-level constant: Next bundles
 * App Router pages and Route Handlers into separate module graphs that
 * share one JS realm, so a module constant would hold two copies of the
 * window and load each on its own (see e2e-github-fixtures.ts).
 */
const ARCHIVE_SYNC_KEY = '__agentLcarsSessionArchiveSync';

function archiveSync(): SessionArchiveSync {
  const realm = globalThis as Record<string, unknown>;
  realm[ARCHIVE_SYNC_KEY] ??= createSessionArchiveSync(
    {
      listActiveSince: (activeSince) => listArchiveDocs({ activeSince }),
      listWrittenSince: async (since) =>
        listSessionDocsWrittenSince(
          await getAgentTelemetryReaderFirestore(),
          since,
        ),
      now: () => Date.now(),
      loadSnapshot: () => loadArchiveSnapshot(getArchiveSnapshotFirestore()),
      saveSnapshot: (snapshot) =>
        saveArchiveSnapshot(getArchiveSnapshotFirestore(), snapshot),
      onSnapshotError: (operation, error) =>
        logger.warn(
          `agent-lcars: session archive snapshot ${operation} failed:`,
          error,
        ),
    },
    DEFAULT_ARCHIVE_DAYS,
  );
  return realm[ARCHIVE_SYNC_KEY] as SessionArchiveSync;
}

/** Windows longer than a day, up to the 14-day default, read the in-memory
 * archive. A day or less (Bridge's readouts) reads
 * Firestore directly: about 500 documents in 0.4 s, where an instance that
 * has not loaded the archive yet would first read all 14 days. Wider
 * windows, a snapshot's own clock, and hermetic E2E fixtures (whose resets
 * delete documents) also read directly. */
async function readArchiveDocs(
  filter: ArchiveDocsFilter,
  syncedDays: number | undefined,
): Promise<SessionDoc[]> {
  if (syncedDays === undefined || syncedDays <= 1 || isE2eTesting())
    return listArchiveDocs(filter);
  return (await archiveSync().read(syncedDays)).filter(
    (doc) =>
      (filter.source === undefined || doc.source === filter.source) &&
      (filter.issueNumber === undefined ||
        (doc.source === 'issue-agent' &&
          doc.issueNumber === filter.issueNumber)),
  );
}

/** Tokens used by every session active within `days`: the indexed
 * `spend.tokens` sum, one aggregation rather than a read of the window
 * (docs/cost-ledger.md). Throws when the session store cannot be read. */
export async function getArchiveTokenTotal(days: number): Promise<number> {
  const activeSince = new Date(
    Date.now() - days * 24 * 60 * 60 * 1000,
  ).toISOString();
  return sumSessionTokensActiveSince(
    await getAgentTelemetryReaderFirestore(),
    activeSince,
  );
}

/** Known session spend since UTC midnight, with the Costs ledger's valuation. */
export async function getArchiveSpendToday(repo?: string) {
  const now = new Date();
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const docs = await readArchiveDocs(
    { activeSince: midnight.toISOString() },
    1,
  );
  const scoped = repo
    ? docs.filter((doc) => doc.repo && repoKey(doc.repo) === repo)
    : docs;
  const { todayUsd, todayEstimated } = aggregateSpendByRepository(
    scoped,
    now.getTime(),
    1,
  );
  return { todayUsd, todayEstimated };
}

export async function getSessionArchive(
  query: SessionArchiveQuery,
  options: {
    includeSpend?: boolean;
    includeCodexSessionUsage?: boolean;
    observedAt?: string;
    spendPipelineGrouping?: SpendPipelineGrouping;
  } = {},
): Promise<SessionArchiveResult> {
  const observed =
    options.observedAt === undefined
      ? Date.now()
      : Date.parse(options.observedAt);
  if (!Number.isFinite(observed))
    throw new RangeError('Invalid archive observation clock');
  const activeSince = new Date(
    observed - query.days * 24 * 60 * 60 * 1000,
  ).toISOString();

  let docs: SessionDoc[];
  try {
    docs = await readArchiveDocs(
      {
        activeSince,
        ...(query.source && { source: query.source }),
        ...(query.issueNumber !== undefined && {
          issueNumber: query.issueNumber,
        }),
      },
      // A snapshot consumer names its own clock, so it reads Firestore directly.
      options.observedAt === undefined && query.days <= DEFAULT_ARCHIVE_DAYS
        ? query.days
        : undefined,
    );
  } catch (error) {
    logger.error('agent-lcars: failed to list session archive:', error);
    return {
      available: false,
      rows: [],
      ledger: { byIssue: [], byWeek: [] },
      warnings: ['Session archive unavailable (agent-telemetry store failed).'],
      ...(options.includeSpend && {
        spend: aggregateSessionSpend([], new Map(), true),
      }),
    };
  }

  let coverageLimited = false;
  // Snapshot consumers must not charge future or malformed activity clocks.
  // Excluded rows make coverage explicitly partial.
  if (options.observedAt !== undefined) {
    const selected = docs.filter((doc) => {
      const activity = Date.parse(doc.lastActivityAt);
      return (
        Number.isFinite(activity) &&
        activity >= Date.parse(activeSince) &&
        activity <= observed
      );
    });
    coverageLimited ||= selected.length !== docs.length;
    docs = selected;
  }

  // No repo field on `listSessionDocs` to filter server-side by, unlike
  // source/issueNumber (which are indexed Firestore query params) - applied
  // here instead, after the fetch, the same way the Bridge
  // narrows its own already-fetched data (see page.tsx). Repo-less
  // CLI sessions are host-scoped and therefore do not match a repo filter.
  if (query.repo) {
    const repoFilter = query.repo;
    docs = docs.filter(
      (doc) =>
        doc.repo !== undefined && repoKey(doc.repo) === repoKey(repoFilter),
    );
  }

  if (query.agent) {
    const agentFilter = query.agent;
    docs = docs.filter((doc) => doc.agent === agentFilter);
  }

  if (query.host) {
    const { host } = query;
    docs = docs.filter((doc) =>
      doc.source === 'cli' ? doc.host === host : host === 'runner',
    );
  }

  if (query.q) {
    const q = query.q;
    const at = new Date().toISOString();
    docs = docs.filter((doc) => matchesSessionFind(toSessionRow(doc, at), q));
  }

  const warnings = [
    ...(coverageLimited
      ? ['Snapshot activity clocks excluded; totals may be partial.']
      : []),
  ];
  const codexSessionUsage = options.includeCodexSessionUsage
    ? (async () => {
        try {
          const store = createOrchestratorRuntime().store;
          return await summarizeCodexSessionUsage(docs, (id) =>
            store.readRun(id),
          );
        } catch {
          return summarizeCodexSessionUsage(docs, async () => undefined);
        }
      })()
    : undefined;
  let spend: SessionSpend | undefined;
  if (options.includeSpend) {
    let projections = new Map<string, GithubAnchorMergeEvidence>();
    try {
      const store = createOrchestratorRuntime().store;
      const result = await loadSpendProjections(
        docs,
        // Only the fields that decide a merge, not each PR's body (#3539).
        (anchors) => store.readGithubAnchorMergeEvidence(anchors),
        5000,
        getWatchedRepos(),
      );
      projections = result.projections;
      if (result.incomplete)
        warnings.push(
          'Some pull request merge evidence is unavailable; those deliverables remain unknown.',
        );
    } catch (error) {
      logger.error('agent-lcars: spend merge evidence unavailable:', error);
      warnings.push(
        'Pull request merge evidence unavailable; deliverables remain unknown.',
      );
    }
    spend = aggregateSessionSpend(
      docs,
      projections,
      coverageLimited,
      options.spendPipelineGrouping,
    );
  }
  const now =
    options.observedAt === undefined
      ? new Date().toISOString()
      : new Date(observed).toISOString();
  return {
    available: true,
    rows: docs.map((doc) => toSessionRow(doc, now)),
    ledger: aggregateSessionLedger(docs),
    ...(codexSessionUsage && { codexSessionUsage: await codexSessionUsage }),
    warnings,
    ...(spend && {
      spend,
      spendByRepository: aggregateSpendByRepository(
        docs,
        Date.now(),
        query.days,
      ),
    }),
  };
}
