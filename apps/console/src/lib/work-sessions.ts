import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  getSessionDoc,
  getSessionDocsByIds,
  listSessionDocs,
} from '@agent-lcars/telemetry/server';
import type { ItemSessionView } from '@agent-lcars/work/derive';

/**
 * Joins a task's runs to the agent telemetry they produced, for both native
 * work and GitHub anchors.
 *
 * The join key is `IssueAgentSessionDoc.intentId`, which the runner-mode
 * shipper writes as the orchestrator run id (`work:<ulid>/rN` or `owner/repo#number/rN`) -- the same
 * value the item view carries as `ItemRunView.runId`. One equality query
 * per run, deliberately: `intentId` alone is an automatic single-field
 * index, while an `in` query over many run ids plus the `source` filter
 * would need a composite one, and an item has a handful of runs at most.
 *
 * Reads through `getAgentTelemetryReaderFirestore` -- the same read-only
 * accessor `runner-sessions.ts` uses -- rather than opening a second
 * client against the same database.
 *
 * Degrades to an empty list rather than throwing, matching
 * `getRunnerSessionsByRunId`: telemetry is a decoration on the item view,
 * and an unreachable telemetry store must not turn a perfectly good
 * `GET /items/{id}` into a 500.
 */
export async function sessionsForRuns(
  runIds: readonly string[],
): Promise<ItemSessionView[]> {
  if (runIds.length === 0) return [];

  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    const perRun = await Promise.all(
      runIds.map((intentId) =>
        listSessionDocs(firestore, { intentId, source: 'issue-agent' }),
      ),
    );
    return perRun.flat().flatMap((doc) => {
      // `intentId` lives on IssueAgentSessionDoc only; the source filter
      // above already restricts the query, and this narrows the union.
      if (doc.source !== 'issue-agent' || doc.intentId === undefined) return [];
      return [
        {
          sessionId: doc.sessionId,
          runId: doc.intentId,
          startedAt: doc.startedAt,
          lastActivityAt: doc.lastActivityAt,
          ...(doc.title === undefined ? {} : { title: doc.title }),
          ...(doc.status === undefined ? {} : { status: doc.status }),
          ...(doc.transcriptGcsUri === undefined
            ? {}
            : { transcriptGcsUri: doc.transcriptGcsUri }),
        },
      ];
    });
  } catch (error) {
    logger.error('agent-lcars: failed to list work item sessions:', error);
    return [];
  }
}

/**
 * Reads one session doc by id, for `redispatch`'s `resumeSessionId`
 * validation (sub-project 6). Read-only, the same accessor `sessionsForRuns`
 * uses; degrades to `undefined` on any failure rather than throwing -- a
 * lookup failure here becomes the handler's own BAD_REQUEST, not a 500.
 */
export async function sessionForResume(
  sessionId: string,
): Promise<SessionDoc | undefined> {
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    return await getSessionDoc(firestore, sessionId);
  } catch (error) {
    logger.error('agent-lcars: failed to read session for resume:', error);
    return undefined;
  }
}

/** One session doc by id, or `undefined` when there is none. Unlike
 * {@link sessionForResume} a failed read throws: for a caller that must
 * tell "no such session" from "telemetry is down". */
export async function readSessionDoc(
  sessionId: string,
): Promise<SessionDoc | undefined> {
  return getSessionDoc(await getAgentTelemetryReaderFirestore(), sessionId);
}

/**
 * Raw session docs for a set of runs, for `requestReply`'s resume selection
 * (`work-reply.ts`). Same query shape as `sessionsForRuns`, but returns the
 * telemetry-native `SessionDoc` instead of the console's trimmed
 * `ItemSessionView` projection: resume ownership and pipeline matching need
 * `source`, `agent`, and `intentId`, none of which survive that projection.
 * Undefined distinguishes an unavailable read from an empty result.
 */
export async function sessionDocsForRuns(
  runIds: readonly string[],
): Promise<SessionDoc[] | undefined> {
  if (runIds.length === 0) return [];

  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    const perRun = await Promise.all(
      runIds.map((intentId) =>
        // Children must not crowd the root session out of the default page.
        listSessionDocs(firestore, {
          intentId,
          source: 'issue-agent',
          exhaustive: true,
        }),
      ),
    );
    return perRun.flat();
  } catch (error) {
    logger.error('agent-lcars: failed to list session docs for reply:', error);
    return undefined;
  }
}

/** The entries of these sessions, without those that are not there. */
export async function readSessionDocs(
  sessionIds: readonly string[],
): Promise<SessionDoc[]> {
  return getSessionDocsByIds(
    await getAgentTelemetryReaderFirestore(),
    sessionIds,
  );
}
