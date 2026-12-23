import {
  type AgentPipeline,
  isDispatchPipeline,
} from '@agent-lcars/dispatch-contracts';
import {
  compareRunOrder,
  type FreshSessionReason,
  isLive,
  type RequestInput,
  type Run,
} from '@agent-lcars/orchestrator';
import { parentSessionIdOf, type SessionDoc } from '@agent-lcars/telemetry';

/** The pipelines whose CLI session can be restored. Values are
 *  `SessionAgent` members (`libs/telemetry/src/lib/types.ts`), matching
 *  what `selectResumeSession` compares against `doc.agent` below. */
const RESUMABLE_PIPELINES: Record<AgentPipeline, string> = {
  claude: 'claude-code',
  codex: 'codex',
  opencode: 'opencode',
  pi: 'pi',
  agy: 'antigravity',
};

function resumableAgentFor(pipeline: string): string | undefined {
  return isDispatchPipeline(pipeline)
    ? RESUMABLE_PIPELINES[pipeline]
    : undefined;
}

/** The artifact a resume actually restores from. Claude and Codex archive
 *  their raw session, so it is the transcript itself; OpenCode's transcript
 *  is a sanitized rendering whose every word is a redaction marker, so only
 *  its separate raw export can carry the conversation -- an OpenCode
 *  session therefore never falls back to `transcriptGcsUri`, even when it
 *  has one (e.g. the raw-export capture failed but the sanitized capture
 *  didn't; see `opencode-export-capture.ts`). Falling back there would
 *  silently resume into redaction markers, exactly what `resumeGcsUri` was
 *  added to prevent. */
export function resumeUriFor(doc: SessionDoc): string | undefined {
  if (doc.source !== 'issue-agent' || doc.transcriptGcsUri === undefined) {
    return undefined;
  }
  if (parentSessionIdOf(doc) !== undefined) {
    return undefined;
  }
  if (doc.agent === 'opencode') {
    return doc.resumeGcsUri;
  }
  return doc.resumeGcsUri ?? doc.transcriptGcsUri;
}

/**
 * The newest session that this item can actually resume: it must belong to
 * one of this item's own runs, carry a resumable artifact, and be the
 * agent the requested pipeline runs. Pure, so the ownership rules are
 * testable without a Firestore double.
 */
export function selectResumeSession(
  sessions: readonly SessionDoc[],
  runIds: ReadonlySet<string>,
  pipeline: string,
): SessionDoc | undefined {
  const agent = resumableAgentFor(pipeline);
  if (agent === undefined) return undefined;
  return sessions
    .filter(
      (doc) =>
        doc.source === 'issue-agent' &&
        doc.intentId !== undefined &&
        runIds.has(doc.intentId) &&
        doc.agent === agent &&
        resumeUriFor(doc) !== undefined,
    )
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
}

type Selection =
  | { resumeSessionId: string; resumeTranscriptGcsUri: string }
  | { freshReason: FreshSessionReason };

/** Only a matching top-level conversation can be missing its archive.
 * A child session or a foreign run never supplies even that evidence. */
export function sessionSelection(
  sessions: readonly SessionDoc[] | undefined,
  runIds: ReadonlySet<string>,
  pipeline: string,
): Selection {
  if (sessions === undefined) return { freshReason: 'telemetry-unavailable' };
  const agent = resumableAgentFor(pipeline);
  if (!agent) return { freshReason: 'unsupported-provider' };
  const chosen = selectResumeSession(sessions, runIds, pipeline);
  const uri = chosen && resumeUriFor(chosen);
  if (chosen && uri)
    return { resumeSessionId: chosen.sessionId, resumeTranscriptGcsUri: uri };
  const matching = sessions.some(
    (doc) =>
      doc.source === 'issue-agent' &&
      doc.intentId !== undefined &&
      runIds.has(doc.intentId) &&
      doc.agent === agent &&
      parentSessionIdOf(doc) === undefined,
  );
  return { freshReason: matching ? 'missing-archive' : 'no-session' };
}

export function workSession(selection: Selection) {
  const reason = 'freshReason' in selection ? selection.freshReason : 'resume';
  return {
    sessionDecision: { scope: 'work', reason } as const,
    params: 'freshReason' in selection ? {} : selection,
  };
}

// Share the explicit reply reset marker with issue retries. The next
// lookup may use this run's archive, but never search past this run.
export function freshSessionParams(resume?: boolean): Record<string, string> {
  return resume === false ? { replyResumeRequested: 'false' } : {};
}

/** Continue only the current stretch of compatible issue work. A failed
 * startup can leave no archive, so look back through earlier attempts too. */
export async function issueContinuation(
  runs: readonly Run[],
  readSessions:
    ((ids: string[]) => Promise<SessionDoc[] | undefined>) | undefined,
  skip?: 'explicit-fresh' | 'provider-changed',
  scope: 'pr' | 'issue' = 'issue',
): Promise<RequestInput['continuation']> {
  const newestFirst = [...runs].sort((a, b) => compareRunOrder(b, a));
  const latest = newestFirst[0];
  if (!latest) return undefined;
  const crossRepo = latest.params?.['crossRepo'] === 'true';

  const previous = {
    scope,
    afterRunId: latest.runId,
    crossRepo,
    pipeline: latest.pipeline,
  };
  if (skip) return { ...previous, freshReason: skip };
  const ids = new Set<string>();
  for (const run of newestFirst) {
    const mode = run.params?.['mode'];
    if (
      run.pipeline !== latest.pipeline ||
      (mode !== 'implement' && mode !== 'reply' && mode !== 'event') ||
      run.params?.['runbook'] ||
      (run.params?.['crossRepo'] === 'true') !== crossRepo ||
      isLive(run.state)
    )
      break;
    if (run.state !== 'canceled') ids.add(run.runId);
    if (run.params?.['replyResumeRequested'] === 'false') break;
  }
  if (!ids.size) return { ...previous, freshReason: 'incompatible-history' };
  const sessions = await readSessions?.([...ids]);
  return { ...previous, ...sessionSelection(sessions, ids, latest.pipeline) };
}
