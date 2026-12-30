import { sessionAsk } from './session-ask';
import { buildSessionWrite } from './session-doc';
import {
  livenessForSessionEvent,
  type SessionEventKind,
  type SessionEventV1,
} from './session-event';
import { nextTokenMinutes } from './token-minutes';
import {
  isPublicationCheckout,
  type SessionDoc,
  type SessionObserver,
  type SessionSummary,
  type SessionWrite,
} from './types';

/**
 * Turns one hook `SessionEventV1` into the same `SessionWrite` shape
 * `runner finalize` produces (docs/hooks-telemetry-design.md §4). The `lcars hook
 * flush` client applies it to Firestore as the `telemetry-writer` account,
 * inside a transaction that re-reads the stored doc first.
 */

/** The stored doc re-expressed as the summary shape `buildSessionWrite`
 *  consumes, for lifecycle-only events (an `end` after the transcript is
 *  gone) that must land on top of what is already recorded. */
export function summaryFromSessionDoc(doc: SessionDoc): SessionSummary {
  return {
    sessionId: doc.sessionId,
    source: doc.source,
    agent: doc.agent,
    startedAt: doc.startedAt,
    lastActivityAt: doc.lastActivityAt,
    turns: doc.turns,
    toolCallCounts: doc.toolCallCounts,
    tokens: doc.tokens,
    deliverables: doc.deliverables,
    ...(doc.parentSessionId && { parentSessionId: doc.parentSessionId }),
    ...(doc.lastToolCall && { lastToolCall: doc.lastToolCall }),
    ...(doc.model && { model: doc.model }),
    ...(doc.resolvedModel && { resolvedModel: doc.resolvedModel }),
    ...(doc.permissionMode && { permissionMode: doc.permissionMode }),
    ...(doc.title && { title: doc.title }),
    ...(doc.title && doc.titleSource && { titleSource: doc.titleSource }),
    ...(doc.status &&
      doc.statusUpdatedAt && {
        status: doc.status,
        statusUpdatedAt: doc.statusUpdatedAt,
      }),
    ...(doc.totalCostUsd !== undefined && { totalCostUsd: doc.totalCostUsd }),
    ...(doc.result && { result: doc.result }),
    ...(doc.plan && { plan: doc.plan }),
    ...(doc.repo && { repo: doc.repo }),
    ...(doc.source === 'cli' && {
      ...(doc.host && { host: doc.host }),
      ...(doc.cwd && { cwd: doc.cwd }),
      ...(doc.worktree && { worktree: doc.worktree }),
      ...(doc.branch && { branch: doc.branch }),
      ...(doc.herdrPaneId && { herdrPaneId: doc.herdrPaneId }),
      ...(doc.githubActor && { githubActor: doc.githubActor }),
      ...(doc.artifacts && { artifacts: doc.artifacts }),
    }),
  };
}

/** The stored doc as the summary of a summary-less event. Any kind but
 *  `end` says the session was active when it fired, so its activity time
 *  advances; otherwise a session whose hook sends only liveness (one that
 *  moved from its checkout to a workspace root, #3805) ages out of Console
 *  while it works. */
function lifecycleSummary(
  doc: SessionDoc,
  event: SessionEventV1,
): SessionSummary {
  const summary = summaryFromSessionDoc(doc);
  if (event.herdrPane && doc.source === 'cli') {
    delete summary.herdrPaneId;
    if (event.herdrPane.paneId) summary.herdrPaneId = event.herdrPane.paneId;
  }
  if (
    event.kind === 'end' ||
    Date.parse(event.occurredAt) <= Date.parse(summary.lastActivityAt)
  )
    return summary;
  return { ...summary, lastActivityAt: event.occurredAt };
}

/**
 * Whether a hook-sourced write may replace what is stored: refused only
 * when the stored doc was last written by a hook on the same host at the
 * same or a later per-session `seq`. A write without hook provenance, or a
 * doc a different writer last touched, always applies.
 */
export function isNewerHookWrite(
  stored: unknown,
  observer: SessionObserver | undefined,
): boolean {
  if (!observer) return true;
  if (typeof stored !== 'object' || stored === null) return true;
  const record = stored as Record<string, unknown>;
  return !(
    record['kind'] === 'hook' &&
    record['host'] === observer.host &&
    typeof record['seq'] === 'number' &&
    record['seq'] >= observer.seq
  );
}

/** Kinds that say nothing about whether the session works again: an ended
 *  session still shows that its last turn failed. */
const KEEPS_STOP_FAILURE: ReadonlySet<SessionEventKind> = new Set([
  'stop-failed',
  'heartbeat',
  'end',
]);

/** Builds the write for one event, or `undefined` when the event carries no
 *  summary and nothing is stored to apply it on top of. */
export function sessionWriteForEvent(
  event: SessionEventV1,
  existing: SessionDoc | undefined,
  now: string,
): SessionWrite | undefined {
  const summary =
    existing && (event.introduces || !event.summary)
      ? lifecycleSummary(existing, event)
      : event.summary;
  if (!summary) return undefined;
  const blocked = event.kind === 'blocked' || event.blocked !== undefined;
  const liveness = blocked ? 'blocked' : livenessForSessionEvent(event.kind);
  const stored =
    existing?.liveness === 'blocked' ? existing.blocked : undefined;
  // A block that names its own time is no continuation of an earlier one.
  const since = event.blocked?.since;
  const standing =
    since === undefined ||
    (stored?.since === since && stored.reason === event.blocked?.reason)
      ? stored
      : undefined;
  const ask =
    sessionAsk(event.blocked?.ask) ??
    (event.blocked?.standing ? standing?.ask : undefined);
  // The retired host daemon archived CLI transcripts and recorded the
  // pointer on the doc. A hook write must carry an existing pointer forward,
  // or buildSessionWrite would clear it.
  const archive =
    !event.runner && existing?.source === 'cli'
      ? {
          ...(existing.cliTranscriptArchive && {
            cliTranscriptArchive: existing.cliTranscriptArchive,
          }),
          ...(existing.transcriptGcsUri && {
            transcriptGcsUri: existing.transcriptGcsUri,
          }),
        }
      : {};
  const write = buildSessionWrite({ ...summary, host: event.host }, liveness, {
    observedAt: now,
    ...archive,
    ...(blocked && {
      blocked: {
        reason: event.blocked?.reason ?? 'unknown',
        since: since ?? (standing?.since || event.occurredAt),
        ...(ask && { ask }),
      },
    }),
    ...((event.kind === 'stop-failed' || event.stopFailure) && {
      stopFailure: {
        reason: event.stopFailure?.reason ?? 'unknown',
        at: event.occurredAt,
      },
    }),
    // Runner context, not the summary's own `source`, decides the source.
    forceSource: event.runner ? 'issue-agent' : 'cli',
    ...(event.runner && {
      runId: event.runner.runId,
      repo: event.runner.repo,
      ...(event.runner.intentId && { intentId: event.runner.intentId }),
      ...(event.runner.issueNumber !== undefined && {
        issueNumber: event.runner.issueNumber,
      }),
    }),
  });
  const observer: SessionObserver = {
    kind: 'hook',
    runtime: event.runtime.name,
    host: event.host,
    seq: event.seq,
    eventId: event.eventId,
    occurredAt: event.occurredAt,
    ...(event.runtime.clientVersion && {
      clientVersion: event.runtime.clientVersion,
    }),
  };
  // Preserve genuine immutable observations after a worktree is retired. This
  // is bounded corroboration, not a backfill from URL mentions. Never merge
  // identities across native sessions, actors or repositories.
  if (
    !event.runner &&
    write.doc.source === 'cli' &&
    write.doc.githubActor &&
    write.doc.repo &&
    existing?.source === 'cli' &&
    existing.sessionId === write.doc.sessionId &&
    existing.githubActor === write.doc.githubActor &&
    existing.repo?.owner.toLowerCase() === write.doc.repo.owner.toLowerCase() &&
    existing.repo.name.toLowerCase() === write.doc.repo.name.toLowerCase()
  ) {
    const checkouts = new Map<
      string,
      NonNullable<
        SessionSummary['deliverables']['publicationCheckouts']
      >[number]
    >();
    for (const checkout of [
      ...(existing.deliverables.publicationCheckouts ?? []),
      ...(write.doc.deliverables.publicationCheckouts ?? []),
    ]) {
      if (isPublicationCheckout(checkout))
        checkouts.set(
          `${checkout.repo.owner}/${checkout.repo.name}:${checkout.githubActor}:${checkout.branch}:${checkout.head}`,
          checkout,
        );
    }
    // Overflow remains unknown instead of silently qualifying a truncated set.
    if (checkouts.size <= 200 && checkouts.size > 0) {
      write.doc.deliverables = {
        ...write.doc.deliverables,
        publicationCheckouts: [...checkouts.values()],
      };
    } else if (write.doc.deliverables.publicationCheckouts !== undefined) {
      const { publicationCheckouts: _dropped, ...rest } =
        write.doc.deliverables;
      write.doc.deliverables = rest;
    }
  }
  const credited = nextTokenMinutes(
    existing,
    write.doc.tokens,
    event.occurredAt,
    now,
  );
  return {
    doc: { ...write.doc, observer, ...credited },
    clearFields: KEEPS_STOP_FAILURE.has(event.kind)
      ? write.clearFields
      : [...write.clearFields, 'stopFailure'],
  };
}
