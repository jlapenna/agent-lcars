import {
  parseSessionBlock,
  parseSessionStopFailure,
} from './session-attention';
import { parseSessionPlan } from './session-plan';
import { isRenderableTranscriptAgent } from './transcript-timeline';
import {
  BuildSessionDocOptions,
  ClearableSessionField,
  isCanonicalSessionRepository,
  isPublicationCheckout,
  isSessionAgent,
  SessionAgent,
  SessionDoc,
  SessionLiveness,
  SessionRepository,
  SessionSummary,
  SessionWrite,
} from './types';
import { isHerdrPaneId } from './unknown-value';

/** Horizon past `lastActivityAt` at which a `source: 'cli'` session doc
 * becomes eligible for Firestore TTL deletion (see issue #2708). CLI
 * sessions run on a developer's own machine/worktree — 30d comfortably
 * outlives the console's 24h `activeSince` read cutoff (#2694/#2701)
 * without retaining that host/cwd/branch detail indefinitely (privacy +
 * noise; see #3107 follow-up 2, which split this from
 * `ISSUE_AGENT_SESSION_RETENTION_DAYS` below). */
export const CLI_SESSION_RETENTION_DAYS = 30;

/** Horizon past `lastActivityAt` at which a `source: 'issue-agent'` session
 * doc becomes eligible for Firestore TTL deletion. issue-agent docs are the
 * only index into the durable GCS transcript archive (`transcriptGcsUri`,
 * Slice 2) — that archived transcript has no TTL of its own, so once the
 * Firestore doc pointing at it expires, the archive becomes unbrowsable
 * from the console. 365d keeps that index alive for a full year (#3107
 * follow-up 2), well past the 30d `cli` docs get. */
export const ISSUE_AGENT_SESSION_RETENTION_DAYS = 365;

/** Field every session writer stamps with the Firestore server's commit time
 * (`FieldValue.serverTimestamp()`). Readers that keep an archive in memory
 * ask for the documents written since their last read, which keeps their
 * view current without re-reading the window. It is storage metadata, not
 * part of {@link SessionDoc}: readers drop it before parsing. */
export const SESSION_WRITTEN_AT_FIELD = 'writtenAt';

/**
 * Put an `activeSince` cutoff into the spelling `lastActivityAt` is stored in —
 * UTC with millisecond precision, the output of `Date.toISOString()`.
 *
 * Firestore's `>=` on the string field is a *lexicographic* comparison, so it is a
 * time comparison only while both sides are the same canonical spelling. A cutoff
 * carrying a non-UTC offset (`2026-11-12T20:00:00+02:00` is 18:00Z) or omitting
 * the milliseconds (`…T18:00:00Z` sorts after `…T18:00:00.000Z`) silently bounds
 * the window at the wrong instant, dropping sessions the caller asked for.
 *
 * @throws RangeError if the value is not a parseable instant, rather than
 * letting a typo through as an arbitrary string bound.
 */
export function canonicalActiveSince(activeSince: string): string {
  const ms = Date.parse(activeSince);
  if (Number.isNaN(ms)) {
    throw new RangeError(
      `activeSince must be a parseable timestamp, got "${activeSince}"`,
    );
  }
  return new Date(ms).toISOString();
}

/**
 * Lexicographic lower bound for a Firestore string range over
 * `lastActivityAt`. Stored timestamps are UTC ISO strings, but writers have not
 * all agreed on fractional precision: `…T10:00:00Z` is an earlier instant than
 * `…T10:00:00.500Z` yet sorts *after* it as text. Truncating the canonical
 * cutoff to its second and appending `.` makes the range include every
 * spelling at or after that second (`…00Z`, `…00.000Z`, `…00.500Z`) while
 * excluding earlier seconds. Callers must still filter the returned docs by
 * parsed instant to drop same-second timestamps before the cutoff; doing only
 * the string range would bring those into an indexed total the instant-based
 * spend backfill left untouched.
 */
export function activeSinceRangeLowerBound(activeSince: string): string {
  return `${canonicalActiveSince(activeSince).slice(0, 19)}.`;
}

/** `intentId` prefix of a run that belongs to a native work item
 * (`work:<ulid>/r<n>`, the orchestrator's `taskKey` plus run generation). */
const NATIVE_WORK_INTENT_PREFIX = 'work:';

/**
 * Whether a write describes a session of a native work item. Such a session
 * carries NO `expireAt` while it is being written: a native item can stay
 * open (parked) for any length of time, and its sessions must outlive it.
 * The item's close transition stamps `expireAt` instead (the console
 * dispatches `work-session-expiry.yml`, which sets it to close time +
 * {@link ISSUE_AGENT_SESSION_RETENTION_DAYS}). Firestore's TTL policy
 * ignores a document without the field. A write never clears an existing
 * stamp: a reopened item's earlier stamp (a year out) is simply restamped
 * at its next close.
 */
export function isNativeWorkSessionWrite(
  source: SessionSummary['source'],
  options: BuildSessionDocOptions,
): boolean {
  return (
    source === 'issue-agent' &&
    options.intentId?.startsWith(NATIVE_WORK_INTENT_PREFIX) === true
  );
}

function requiredSessionAgent(summary: SessionSummary): SessionAgent {
  if (!isSessionAgent(summary.agent)) {
    throw new Error(`Session ${summary.sessionId} requires an explicit agent`);
  }
  return summary.agent;
}

function requiredIssueAgentRepository(
  sessionId: string,
  repo: unknown,
): SessionRepository {
  if (!isCanonicalSessionRepository(repo)) {
    throw new Error(
      `Issue-agent session ${sessionId} requires a canonical GitHub repo`,
    );
  }
  return repo;
}

/** Returns `undefined` for a session with no parseable `lastActivityAt`
 * (e.g. a transcript with no timestamped lines yet — `reducer.ts` falls back
 * to `''` in that case) rather than throwing on `Invalid Date`. Retention
 * horizon is source-aware — see {@link CLI_SESSION_RETENTION_DAYS} /
 * {@link ISSUE_AGENT_SESSION_RETENTION_DAYS}. */
function computeExpireAt(
  lastActivityAt: string,
  source: SessionSummary['source'],
): string | undefined {
  const lastActivityMs = new Date(lastActivityAt).getTime();
  if (Number.isNaN(lastActivityMs)) {
    return undefined;
  }
  const retentionDays =
    source === 'issue-agent'
      ? ISSUE_AGENT_SESSION_RETENTION_DAYS
      : CLI_SESSION_RETENTION_DAYS;
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  return new Date(lastActivityMs + retentionMs).toISOString();
}

/**
 * Maps a {@link SessionSummary} (source-agnostic reducer output) into the
 * source-discriminated `SessionDoc` schema stored at `sessions/{sessionId}`.
 * Omits every optional key that has no value rather than writing
 * `undefined`/`null` placeholders (repo Firestore integrity rule).
 */
export function buildSessionDoc(
  summary: SessionSummary,
  liveness: SessionLiveness,
  options: BuildSessionDocOptions = {},
): SessionDoc {
  const source = options.forceSource ?? summary.source;
  const agent = requiredSessionAgent(summary);
  const expireAt = isNativeWorkSessionWrite(source, options)
    ? undefined
    : computeExpireAt(summary.lastActivityAt, source);
  const base = {
    sessionId: summary.sessionId,
    liveness,
    ...(liveness === 'blocked' &&
      options.blocked && { blocked: options.blocked }),
    ...(options.stopFailure && { stopFailure: options.stopFailure }),
    agent,
    ...(summary.parentSessionId && {
      parentSessionId: summary.parentSessionId,
    }),
    startedAt: summary.startedAt,
    lastActivityAt: summary.lastActivityAt,
    ...(expireAt && { expireAt }),
    turns: summary.turns,
    toolCallCounts: summary.toolCallCounts,
    tokens: summary.tokens,
    ...(summary.lastToolCall && { lastToolCall: summary.lastToolCall }),
    ...(summary.model && { model: summary.model }),
    ...(summary.codexUsage && { codexUsage: summary.codexUsage }),
    ...(summary.agent === 'codex' && {
      codexReasoningEffort: summary.codexReasoningEffort ?? null,
    }),
    ...(summary.resolvedModel && { resolvedModel: summary.resolvedModel }),
    ...(summary.permissionMode && { permissionMode: summary.permissionMode }),
    ...(summary.title && { title: summary.title }),
    ...(summary.title &&
      summary.titleSource && { titleSource: summary.titleSource }),
    ...(summary.status && { status: summary.status }),
    ...(summary.statusUpdatedAt && {
      statusUpdatedAt: summary.statusUpdatedAt,
    }),
    ...(summary.totalCostUsd !== undefined && {
      totalCostUsd: summary.totalCostUsd,
    }),
    ...(summary.result && { result: summary.result }),
    ...(summary.plan && { plan: summary.plan }),
    deliverables: summary.deliverables,
  };

  if (source === 'issue-agent') {
    const repo = requiredIssueAgentRepository(
      summary.sessionId,
      options.repo ?? summary.repo,
    );
    const issueAgentBase = {
      ...base,
      source: 'issue-agent',
      ...(options.runId && { runId: options.runId }),
      ...(options.intentId && { intentId: options.intentId }),
      ...(options.issueNumber !== undefined && {
        issueNumber: options.issueNumber,
      }),
      repo,
    } as const;
    // renderable travels with transcriptGcsUri, never on its own — it
    // describes whether *this* archived transcript can be rendered, so it
    // has no meaning when there is nothing archived to render. Set once
    // here, from the capturing adapter's own identity (see
    // isRenderableTranscriptAgent's doc comment for why this is NOT the
    // same question as "does a TranscriptAdapter exist for this agent")
    // — this is this doc's only writer; the console reads the field rather
    // than re-deriving it.
    if (options.transcriptGcsUri) {
      return {
        ...issueAgentBase,
        transcriptGcsUri: options.transcriptGcsUri,
        renderable: isRenderableTranscriptAgent(agent),
        ...(options.resumeGcsUri && { resumeGcsUri: options.resumeGcsUri }),
      };
    }
    return issueAgentBase;
  }

  if (
    options.cliTranscriptArchive?.status === 'available' &&
    (!options.transcriptGcsUri ||
      !options.cliTranscriptArchive.expiresAt ||
      !Number.isFinite(Date.parse(options.cliTranscriptArchive.expiresAt)))
  ) {
    throw new Error('CLI archive requires a transcript URI and valid expiry');
  }
  return {
    ...base,
    source: 'cli',
    ...(options.cliTranscriptArchive && {
      cliTranscriptArchive: options.cliTranscriptArchive,
    }),
    ...(options.cliTranscriptArchive?.status === 'available' &&
      options.transcriptGcsUri && {
        transcriptGcsUri: options.transcriptGcsUri,
        renderable: isRenderableTranscriptAgent(agent),
      }),
    ...(options.observedAt && { observedAt: options.observedAt }),
    ...(summary.host && { host: summary.host }),
    ...(summary.cwd && { cwd: summary.cwd }),
    ...(summary.worktree && { worktree: summary.worktree }),
    ...(summary.branch && { branch: summary.branch }),
    ...(summary.herdrPaneId && { herdrPaneId: summary.herdrPaneId }),
    ...(summary.githubActor && { githubActor: summary.githubActor }),
    ...(summary.repo && { repo: summary.repo }),
    ...(summary.artifacts &&
      summary.artifacts.length > 0 && { artifacts: summary.artifacts }),
  };
}

type StoredDocument = Record<string, unknown>;

function isStoredDocument(value: unknown): value is StoredDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNonEmptyTranscript(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validates the current persisted-session boundary. This deliberately has no
 * provider or repository fallback: phase 2 only merges after the bounded
 * backfill proves every stored document satisfies this contract.
 */
export function parseSessionDoc(value: unknown): SessionDoc {
  if (!isStoredDocument(value)) {
    throw new Error('Persisted session document must be an object');
  }
  const source = value['source'];
  if (source !== 'cli' && source !== 'issue-agent') {
    throw new Error('Persisted session document has an unsupported source');
  }
  if (!isSessionAgent(value['agent'])) {
    throw new Error('Persisted session document requires an explicit agent');
  }
  const deliverables = value['deliverables'];
  if (isStoredDocument(deliverables)) {
    const bridge = deliverables['claudeSessionId'];
    const checkouts = deliverables['publicationCheckouts'];
    if (
      bridge !== undefined &&
      (typeof bridge !== 'string' ||
        !/^session_[A-Za-z0-9_]{1,124}$/u.test(bridge))
    )
      throw new Error('Persisted session has invalid provider bridge evidence');
    if (
      checkouts !== undefined &&
      (!Array.isArray(checkouts) ||
        checkouts.length > 200 ||
        !checkouts.every(isPublicationCheckout))
    )
      throw new Error('Persisted session has invalid checkout evidence');
  }
  for (const field of ['qualifiedPRs', 'publicationCandidates']) {
    if (isStoredDocument(deliverables) && deliverables[field] !== undefined) {
      const refs = deliverables[field];
      if (
        !Array.isArray(refs) ||
        refs.some(
          (ref) =>
            !isStoredDocument(ref) ||
            !isCanonicalSessionRepository(ref['repo']) ||
            !Number.isSafeInteger(ref['number']) ||
            Number(ref['number']) <= 0,
        )
      ) {
        throw new Error('Persisted session has invalid qualified PR evidence');
      }
    }
  }
  if (
    value['githubActor'] !== undefined &&
    (typeof value['githubActor'] !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/u.test(
        value['githubActor'],
      ))
  ) {
    throw new Error('Persisted session has an invalid GitHub actor');
  }
  const repo = value['repo'];
  if (source === 'issue-agent' && !isCanonicalSessionRepository(repo)) {
    throw new Error(
      'Persisted issue-agent session requires a canonical GitHub repo',
    );
  }
  if (
    source === 'cli' &&
    repo !== undefined &&
    !isCanonicalSessionRepository(repo)
  ) {
    throw new Error('Persisted CLI session has a malformed GitHub repo');
  }
  if (source === 'issue-agent') {
    const transcriptGcsUri = value['transcriptGcsUri'];
    if (
      transcriptGcsUri !== undefined &&
      !hasNonEmptyTranscript(transcriptGcsUri)
    ) {
      throw new Error(
        'Persisted issue-agent session has an invalid transcript URI',
      );
    }
    if (
      transcriptGcsUri !== undefined &&
      typeof value['renderable'] !== 'boolean'
    ) {
      throw new Error(
        'Persisted archived issue-agent session requires explicit renderable',
      );
    }
    if (transcriptGcsUri === undefined && value['renderable'] !== undefined) {
      throw new Error(
        'Persisted summary-only issue-agent session cannot declare renderable',
      );
    }
  }
  if (source === 'cli') {
    const archive = value['cliTranscriptArchive'];
    if (
      archive !== undefined &&
      (!isStoredDocument(archive) ||
        ![
          'pending',
          'available',
          'failed',
          'too-large',
          'expired',
          'unsupported',
        ].includes(String(archive['status'])))
    ) {
      throw new Error('Persisted CLI session has an invalid archive outcome');
    }
    const uri = value['transcriptGcsUri'];
    if (isStoredDocument(archive) && archive['status'] === 'available') {
      if (
        !hasNonEmptyTranscript(uri) ||
        typeof value['renderable'] !== 'boolean' ||
        typeof archive['expiresAt'] !== 'string' ||
        !Number.isFinite(Date.parse(archive['expiresAt']))
      ) {
        throw new Error(
          'Persisted CLI archive requires URI, renderability and expiry',
        );
      }
    } else if (uri !== undefined || value['renderable'] !== undefined) {
      throw new Error(
        'Persisted CLI transcript requires explicit available archive consent',
      );
    }
  }
  // A pane or plan is a convenience/display surface, never evidence. One that
  // is malformed, or a pane left on a document a runner has since taken over,
  // is dropped rather than refused, so it can never make a session unreadable.
  const herdrPaneId = value['herdrPaneId'];
  const dropHerdrPane =
    herdrPaneId !== undefined &&
    (source !== 'cli' ||
      typeof herdrPaneId !== 'string' ||
      !isHerdrPaneId(herdrPaneId));
  const rawPlan = value['plan'];
  const parsedPlan =
    rawPlan !== undefined ? parseSessionPlan(rawPlan) : undefined;
  const dropPlan = rawPlan !== undefined && parsedPlan === undefined;
  const dropped = [
    ...(dropHerdrPane ? ['herdrPaneId'] : []),
    ...(dropPlan ? ['plan'] : []),
    ...(value['blocked'] !== undefined && !parseSessionBlock(value['blocked'])
      ? ['blocked']
      : []),
    ...(value['stopFailure'] !== undefined &&
    !parseSessionStopFailure(value['stopFailure'])
      ? ['stopFailure']
      : []),
  ];

  if (dropped.length > 0) {
    const rest: StoredDocument = { ...value };
    for (const field of dropped) delete rest[field];
    if (parsedPlan) rest['plan'] = parsedPlan;
    return rest as unknown as SessionDoc;
  }
  if (parsedPlan) {
    return { ...value, plan: parsedPlan } as unknown as SessionDoc;
  }
  return value as unknown as SessionDoc;
}

/**
 * Builds the complete description of one Firestore write (issue #1257):
 * the {@link SessionDoc} from {@link buildSessionDoc}, plus which fields (if
 * any) must be explicitly DELETED rather than merely omitted from the
 * merge. This is now the one function every `upsertSession` caller should
 * go through — see {@link SessionWrite}'s doc comment in `types.ts` for why
 * the write and the daemon's dedupe-cache key are deliberately the same
 * value.
 *
 * `clearFields` is derived solely from the current summary and options.
 * Missing status clears both status fields; a missing OpenCode backend
 * observation clears `resolvedModel`, preventing a resumed run from
 * displaying the backend from an earlier request; any write with no
 * observed herdr-core terminal clears `herdrPaneId`; a native work item's
 * session omits `expireAt` but never clears it: the close stamp may land
 * before the sidecar's final write, and clearing would make the session
 * permanent (see {@link isNativeWorkSessionWrite}). Deleting an absent Firestore field is a no-op, and the
 * write cache deduplicates identical writes. Keeping this derivation stateless
 * also ensures the cache key describes the entire write operation.
 */
export function buildSessionWrite(
  summary: SessionSummary,
  liveness: SessionLiveness,
  options: BuildSessionDocOptions = {},
): SessionWrite {
  const doc = buildSessionDoc(summary, liveness, options);
  const clearFields: ClearableSessionField[] = [];
  // Every writer clears a block it does not assert, `runner finalize`
  // included. A failed stop outlives the session's end, so only the event
  // write (`session-event-write.ts`) knows when to clear it.
  if (!doc.blocked) clearFields.push('blocked');
  if (summary.status === undefined) {
    clearFields.push('status', 'statusUpdatedAt');
  }
  // A stored `declared` must not outlive the title it described: a title
  // of unknown source is never passed off as the operator's own.
  if (!doc.titleSource) clearFields.push('titleSource');
  if (
    doc.source === 'issue-agent' &&
    liveness === 'ended' &&
    summary.agent === 'codex' &&
    !summary.codexUsage
  ) {
    clearFields.push('codexUsage');
  }
  if (summary.agent === 'opencode' && summary.resolvedModel === undefined) {
    clearFields.push('resolvedModel');
  }
  // A session resumed outside herdr-core, or taken over by a runner, must not
  // keep a link to a terminal address that may since have been handed out
  // again.
  if (doc.source !== 'cli' || !doc.herdrPaneId) {
    clearFields.push('herdrPaneId');
  }
  if (doc.source === 'cli') {
    if (!doc.githubActor) clearFields.push('githubActor');
    if (!doc.cliTranscriptArchive) clearFields.push('cliTranscriptArchive');
    if (!doc.transcriptGcsUri)
      clearFields.push('transcriptGcsUri', 'renderable');
  }
  return { doc, clearFields };
}
