import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  isLive,
  isWorkAnchor,
  type Run,
  runRecoveryDeadline,
} from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  type ArtifactOwner,
  type ArtifactRecord,
  artifactsContract,
  canonicalWatchKey,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  jobUsedByKey,
  MAX_ARTIFACT_LIST_LIMIT,
  ownerIdentityKey,
  toArtifactRecord,
  toArtifactSummary,
} from '@agent-lcars/work';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import type { AgentEventSubscriptionStore } from './agent-event-store';
import {
  deliveryHost,
  resumableWorkId,
  sessionLiveOnHost,
} from './agent-event-subscriptions-router';
import {
  listAllArtifacts,
  type OutlineDocumentReader,
  toArtifactListings,
} from './artifacts-listing';
import {
  ArtifactForbiddenError,
  ArtifactLimitError,
  ArtifactNotFoundError,
  type ArtifactStore,
  ArtifactTooLargeError,
  runMayUpdate,
  type UpsertArtifactResult,
} from './artifacts-store';
import { isAdminGithubLogin } from './deployment';
import { runTokenMatches } from './run-token';
import type { WorkPrincipal } from './work-auth';

export interface ArtifactsContext {
  principal?: WorkPrincipal;
  /** Signed-in Auth.js Console viewer login when the caller has a browser
   * session but no `work.operator` grant. */
  viewerLogin?: string;
  bearerToken?: string;
  store: ArtifactStore;
  subscriptions: Pick<AgentEventSubscriptionStore, 'listForKey' | 'delete'>;
  readRun: (runId: string) => Promise<Run | undefined>;
  readTask?: (anchor: Run['task']) => Promise<{ task?: unknown } | undefined>;
  getSessionDoc: (sessionId: string) => Promise<SessionDoc | undefined>;
  now: () => Date;
  outlineDocument: OutlineDocumentReader;
}

const os = implement(artifactsContract).$context<ArtifactsContext>();

const eventsAuth = os.use(async ({ context, next }) => {
  const host = requireDeliveryHost(context.principal);
  return next({ context: { host } });
});

const runAuth = os.use(async ({ context, next }) => {
  if (context.bearerToken === undefined) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Run token required',
    });
  }
  // A bearer that verified as a non-run principal (e.g. work.reader) cannot
  // use run-token endpoints.
  if (context.principal !== undefined) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Run token required',
    });
  }
  return next({ context: {} });
});

const readAuth = os.use(async ({ context, next }) => {
  const { sourceRepository } = authorizeReadCaller(context);
  return next({ context: { sourceRepository } });
});

function requireDeliveryHost(principal: WorkPrincipal | undefined): string {
  if (!principal?.scopes.has('events.deliver')) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'events.deliver scope required',
    });
  }
  const host = deliveryHost(principal);
  if (host === undefined) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Only a host delivery identity may manage session artifacts',
    });
  }
  return host;
}

async function requireClaimedRun(
  context: ArtifactsContext,
  runId: string,
): Promise<Run> {
  if (context.bearerToken === undefined) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Run token required',
    });
  }
  const run = await context.readRun(runId);
  if (
    run?.queue?.tokenHash === undefined ||
    !runTokenMatches(context.bearerToken, run.queue.tokenHash) ||
    !isLive(run.state) ||
    Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) <=
      context.now().getTime()
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Invalid or expired run token',
    });
  }
  return run;
}

function sessionRepository(doc: SessionDoc | undefined): string | undefined {
  if (doc?.repo?.owner && doc.repo.name) {
    return `${doc.repo.owner}/${doc.repo.name}`;
  }
  return undefined;
}

function ownerFromRun(
  run: Run,
  task?: { task?: unknown },
): {
  owner: Extract<ArtifactOwner, { kind: 'work' | 'github' }>;
  repository?: string;
  canWatch: boolean;
} {
  const jobOccurrence =
    typeof run.params?.['jobOccurrence'] === 'string' &&
    /^[0-9a-f]{64}$/u.test(run.params['jobOccurrence'])
      ? run.params['jobOccurrence']
      : undefined;

  if (isWorkAnchor(run.task)) {
    const rawTask = task?.task as { repo?: unknown } | undefined;
    const taskRepo =
      typeof rawTask?.repo === 'string'
        ? rawTask.repo
        : typeof run.params?.['repository'] === 'string'
          ? run.params['repository']
          : undefined;
    return {
      owner: {
        kind: 'work',
        workId: run.task.workId,
        latestRunId: run.runId,
        ...(jobOccurrence === undefined ? {} : { jobOccurrence }),
      },
      repository: taskRepo,
      canWatch: resumableWorkId(run) !== undefined,
    };
  }

  return {
    owner: {
      kind: 'github',
      repo: run.task.repo.toLowerCase(),
      issue: run.task.issue,
      latestRunId: run.runId,
    },
    repository: run.task.repo,
    canWatch: false,
  };
}

/** A current `work.operator` grant, or a signed-in login on the admin list as
 * it is now. A session alone outlives a revoked grant. */
function authorizeReadCaller(context: ArtifactsContext): {
  sourceRepository?: string;
} {
  const { principal, viewerLogin } = context;
  if (principal?.scopes.has('work.operator')) {
    return {
      ...(principal.sourceRepository === undefined
        ? {}
        : { sourceRepository: principal.sourceRepository }),
    };
  }
  if (principal === undefined && viewerLogin === undefined) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Authentication required to read artifacts',
    });
  }
  // `viewerLogin` is set only for a session, never for a bearer token.
  if (viewerLogin !== undefined && isAdminGithubLogin(viewerLogin)) return {};
  throw new ORPCError('FORBIDDEN', {
    message: 'Principal may not read artifacts',
  });
}

function recordVisibleToCaller(
  record: Pick<ArtifactRecord, 'repository'>,
  sourceRepository: string | undefined,
): boolean {
  if (sourceRepository === undefined) return true;
  if (record.repository === undefined) return false;
  return record.repository.toLowerCase() === sourceRepository.toLowerCase();
}

async function requireLiveSession(
  context: Pick<ArtifactsContext, 'getSessionDoc' | 'now'> & { host: string },
  sessionId: string,
  errors: { FORBIDDEN: (opts: { message: string }) => unknown },
) {
  const { host } = context;
  const now = context.now();
  const doc = await context.getSessionDoc(sessionId);
  if (!sessionLiveOnHost(doc, host)) {
    throw errors.FORBIDDEN({
      message: `Session ${sessionId} is not a live session reported by ${host}`,
    });
  }
  return { host, now, doc };
}

/** The watch follows the current owner (docs/artifacts.md §4.3): every other
 * session or Work item that used the artifact stops watching it. */
async function endOtherWatches(
  context: Pick<ArtifactsContext, 'store' | 'subscriptions' | 'now'>,
  record: ArtifactRecord,
  watchKey: string | undefined,
): Promise<void> {
  if (watchKey === undefined) return;
  const watched = canonicalWatchKey(watchKey);
  if (watched === undefined) return;
  const current = ownerIdentityKey(record.owner);
  for (const subscription of await context.subscriptions.listForKey(watched)) {
    const { target } = subscription;
    const holder =
      target.type === 'session'
        ? `session:${target.host}:${target.sessionId}`
        : `work:${target.workId}`;
    if (holder === current || !record.usedBy.includes(holder)) continue;
    // A key such as `hook:<name>` also serves the holder's other artifacts.
    const held = await context.store.listOwnedBy(
      target.type === 'session'
        ? { kind: 'session', sessionId: target.sessionId }
        : { kind: 'work', workId: target.workId },
    );
    if (
      held.some(
        (other) =>
          other.id !== record.id &&
          other.watchKey !== undefined &&
          canonicalWatchKey(other.watchKey) === watched &&
          ownerIdentityKey(other.owner) === holder,
      )
    )
      continue;
    await context.subscriptions.delete(
      subscription.id,
      subscription.createdAt,
      context.now().getTime(),
    );
  }
}

async function upsertArtifact(
  context: Pick<ArtifactsContext, 'store' | 'subscriptions' | 'now'>,
  params: Parameters<ArtifactsContext['store']['upsert']>[0],
  canWatch: boolean,
  errors: {
    CONFLICT: (opts: { message: string }) => unknown;
    BAD_REQUEST: (opts: { message: string }) => unknown;
    FORBIDDEN: (opts: { message: string }) => unknown;
  },
) {
  const { input } = params;
  const writer = `${ownerIdentityKey(params.owner)} on ${input.uri}`;
  let written: UpsertArtifactResult;
  try {
    written = await context.store.upsert(params);
  } catch (error) {
    logger.warn(
      'agent-lcars: artifact write failed for %s: %s',
      writer,
      String(error),
    );
    if (error instanceof ArtifactForbiddenError) {
      throw errors.FORBIDDEN({ message: error.message });
    }
    if (error instanceof ArtifactLimitError) {
      throw errors.CONFLICT({ message: error.message });
    }
    if (
      error instanceof ArtifactTooLargeError ||
      error instanceof ArtifactNotFoundError
    ) {
      throw errors.BAD_REQUEST({ message: error.message });
    }
    throw error;
  }
  const { record, priorWatchKey } = written;
  // Recording a public copy or its removal moves no watch.
  const watches =
    input.copyOf === undefined &&
    !input.unpublished &&
    input.source !== 'hook-passive' &&
    canWatch &&
    (input.watch ?? record.jobOccurrence === undefined);
  if (watches) {
    // The record is written, so a failure here is reported, not returned: the
    // next explicit registration ends the same watches again.
    try {
      await endOtherWatches(context, record, priorWatchKey);
    } catch (error) {
      logger.error(
        'agent-lcars: artifact watch move failed for %s: %s',
        writer,
        String(error),
      );
    }
  }
  return record;
}

export const artifactsRouter = os.router({
  eventsUpsert: eventsAuth.eventsUpsert.handler(
    async ({ input, context, errors }) => {
      const { host, now, doc } = await requireLiveSession(
        context,
        input.sessionId,
        errors,
      );
      const record = await upsertArtifact(
        context,
        {
          input: input.artifact,
          owner: { kind: 'session', host, sessionId: input.sessionId },
          repository: sessionRepository(doc),
          now,
        },
        true,
        errors,
      );
      return { artifact: toArtifactSummary(record) };
    },
  ),

  eventsRead: eventsAuth.eventsRead.handler(
    async ({ input, context, errors }) => {
      const { host } = await requireLiveSession(
        context,
        input.sessionId,
        errors,
      );
      // By id: any record, so a session taking one over can read the last
      // agent revision.
      if (input.id !== undefined) {
        return {
          artifact: await context.store
            .get(input.id, input.uri)
            .then((found) => (found ? toArtifactRecord(found) : null)),
        };
      }
      const artifacts = await context.store.listUsedBy(
        ownerIdentityKey({
          kind: 'session',
          host,
          sessionId: input.sessionId,
        }),
        input.limit,
      );
      return { artifacts };
    },
  ),

  runsUpsert: runAuth.runsUpsert.handler(async ({ input, context, errors }) => {
    const run = await requireClaimedRun(context, input.runId);
    const task = await context.readTask?.(run.task);
    const { owner, repository, canWatch } = ownerFromRun(run, task);
    const record = await upsertArtifact(
      context,
      {
        input: input.artifact,
        owner,
        repository,
        dispatchedRun: true,
        now: context.now(),
      },
      canWatch,
      errors,
    );
    return { artifact: toArtifactSummary(record), canWatch };
  }),

  runsRead: runAuth.runsRead.handler(async ({ input, context }) => {
    const run = await requireClaimedRun(context, input.runId);
    const task = await context.readTask?.(run.task);
    const { owner, repository } = ownerFromRun(run, task);
    const ownerKey = ownerIdentityKey(owner);
    if (input.id !== undefined) {
      const found = await context.store.get(input.id, input.uri);
      return {
        artifact:
          found !== undefined && runMayUpdate(found, ownerKey, repository)
            ? toArtifactRecord(found)
            : null,
      };
    }
    return {
      artifacts: await context.store.listUsedBy(ownerKey, input.limit),
    };
  }),

  list: readAuth.list.handler(async ({ input, context, errors }) => {
    const { sourceRepository } = context;
    const hasWork = input.workId !== undefined;
    const hasJob = input.jobOccurrence !== undefined;
    const hasGithub = input.repo !== undefined || input.issue !== undefined;
    const hasSession =
      input.host !== undefined || input.sessionId !== undefined;
    const count =
      Number(hasWork) + Number(hasJob) + Number(hasGithub) + Number(hasSession);
    if (count > 1) {
      throw errors.BAD_REQUEST({
        message:
          'At most one owner filter (workId, jobOccurrence, repo+issue, or host+sessionId) is allowed',
      });
    }
    const listFilters = [
      input.feedback,
      input.provider,
      input.public,
      input.cursor,
    ];
    if (count === 1 && listFilters.some((value) => value !== undefined)) {
      throw errors.BAD_REQUEST({
        message:
          'feedback, provider, public and cursor apply only without an owner filter',
      });
    }
    if (count === 0) {
      const page = await listAllArtifacts(context, {
        visible: (record) => recordVisibleToCaller(record, sourceRepository),
        newFeedback: input.feedback === 'new',
        provider: input.provider,
        publicOnly: input.public === 'true',
        limit: input.limit,
        cursor: input.cursor,
      });
      if (page === undefined) {
        throw errors.BAD_REQUEST({ message: 'Invalid cursor' });
      }
      return page;
    }
    if (hasGithub && (input.repo === undefined || input.issue === undefined)) {
      throw errors.BAD_REQUEST({
        message: 'Both repo and issue are required for a GitHub filter',
      });
    }
    if (
      hasSession &&
      (input.host === undefined || input.sessionId === undefined)
    ) {
      throw errors.BAD_REQUEST({
        message: 'Both host and sessionId are required for a session filter',
      });
    }
    if (
      hasGithub &&
      sourceRepository !== undefined &&
      input.repo?.toLowerCase() !== sourceRepository.toLowerCase()
    ) {
      throw errors.FORBIDDEN({
        message: 'Caller repository does not match target repository',
      });
    }

    const usedByKey =
      input.workId !== undefined
        ? `work:${input.workId}`
        : input.jobOccurrence !== undefined
          ? jobUsedByKey(input.jobOccurrence)
          : input.repo !== undefined && input.issue !== undefined
            ? `github:${input.repo.toLowerCase()}#${input.issue}`
            : `session:${input.host?.toLowerCase()}:${input.sessionId}`;
    // One owner's list can span repositories, so the limit applies after the
    // visibility filter.
    let artifacts = await context.store.recordsUsedBy(
      usedByKey,
      sourceRepository === undefined ? input.limit : MAX_ARTIFACT_LIST_LIMIT,
    );

    if (sourceRepository !== undefined) {
      if (
        artifacts.some(
          (record) => !recordVisibleToCaller(record, sourceRepository),
        )
      ) {
        artifacts = artifacts.filter((record) =>
          recordVisibleToCaller(record, sourceRepository),
        );
      }
      if (
        hasSession &&
        artifacts.length === 0 &&
        input.sessionId !== undefined
      ) {
        const doc = await context.getSessionDoc(input.sessionId);
        const repo = sessionRepository(doc);
        if (
          repo === undefined ||
          repo.toLowerCase() !== sourceRepository.toLowerCase()
        ) {
          throw errors.FORBIDDEN({
            message: 'Repository-bound caller cannot access this session',
          });
        }
      }
    }
    return {
      artifacts: await toArtifactListings(
        artifacts.slice(0, input.limit ?? DEFAULT_ARTIFACT_LIST_LIMIT),
        context,
      ),
    };
  }),

  get: readAuth.get.handler(async ({ input, context, errors }) => {
    const { sourceRepository } = context;
    const found = await context.store.get(input.id);
    if (found === undefined) {
      if (sourceRepository !== undefined) {
        throw errors.FORBIDDEN({
          message: 'Access to artifact denied',
        });
      }
      throw errors.NOT_FOUND({ message: 'Artifact not found' });
    }
    if (!recordVisibleToCaller(found, sourceRepository)) {
      throw errors.FORBIDDEN({
        message: 'Repository-bound caller cannot access this artifact',
      });
    }
    return { artifact: toArtifactRecord(found) };
  }),
});

export function createArtifactsHandler(): OpenAPIHandler<ArtifactsContext> {
  return new OpenAPIHandler(artifactsRouter);
}
