import type { SessionBlock, SessionStopFailure } from './session-attention';
import type { SessionPlan } from './session-plan';

export type SessionSource = 'cli' | 'issue-agent';

/**
 * Which coding agent produced a session's transcript. Adapters exist for
 * `'claude-code'`, `'codex'`, `'opencode'`, and `'antigravity'`; `'gemini'`
 * remains reserved in the persisted union for CLI/console badge compatibility.
 */
export type SessionAgent =
  'claude-code' | 'codex' | 'gemini' | 'antigravity' | 'opencode' | 'pi';

/** Every {@link SessionAgent} value, for validating config/env input against
 * the union at runtime (TypeScript unions have no runtime representation). */
export const SESSION_AGENTS: readonly SessionAgent[] = [
  'claude-code',
  'codex',
  'gemini',
  'antigravity',
  'opencode',
  'pi',
];

export function isSessionAgent(value: unknown): value is SessionAgent {
  return SESSION_AGENTS.includes(value as SessionAgent);
}

export interface SessionRepository {
  owner: string;
  name: string;
}

/** GitHub permits a 39-character owner and a 100-character repository name.
 * Keep this validation next to the persisted document contract so writers and
 * readers cannot disagree about what a repository identity means. */
const GITHUB_OWNER_MAX_LENGTH = 39;
const GITHUB_REPOSITORY_NAME_MAX_LENGTH = 100;
const GITHUB_REPOSITORY_COMPONENT_RE = /^[\w.-]+$/u;

export function isCanonicalSessionRepository(
  value: unknown,
): value is SessionRepository {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const { owner, name } = value as Record<string, unknown>;
  return (
    typeof owner === 'string' &&
    owner.length > 0 &&
    owner.length <= GITHUB_OWNER_MAX_LENGTH &&
    GITHUB_REPOSITORY_COMPONENT_RE.test(owner) &&
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= GITHUB_REPOSITORY_NAME_MAX_LENGTH &&
    GITHUB_REPOSITORY_COMPONENT_RE.test(name)
  );
}

export interface TokenUsage {
  /** Non-cached input only. Providers whose input total includes cache reads
   * must subtract `cacheReadTokens` when adapting their native usage. */
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/** Provider totals. Null means the transcript did not expose that field. */
export interface CodexTokenUsage {
  input: number | null;
  cached_input: number | null;
  output: number | null;
  reasoning: number | null;
}

export interface ToolCallDigest {
  name: string;
  timestamp: string;
}

export interface QualifiedSessionPR {
  repo: SessionRepository;
  number: number;
}

/** Hook-observed immutable checkout, not an inference about shell cwd. */
export interface PublicationCheckout {
  repo: SessionRepository;
  githubActor: string;
  branch: string;
  head: string;
  observedAt: string;
}

export function isPublicationCheckout(
  value: unknown,
): value is PublicationCheckout {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const row = value as Record<string, unknown>;
  return (
    isCanonicalSessionRepository(row['repo']) &&
    typeof row['githubActor'] === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/u.test(row['githubActor']) &&
    typeof row['branch'] === 'string' &&
    row['branch'].length > 0 &&
    row['branch'].length <= 1024 &&
    [...row['branch']].every(
      (character) =>
        character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127,
    ) &&
    typeof row['head'] === 'string' &&
    /^[a-f0-9]{40}$/u.test(row['head']) &&
    typeof row['observedAt'] === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(row['observedAt']) &&
    Number.isFinite(Date.parse(row['observedAt']))
  );
}

export interface SessionDeliverables {
  branch?: string;
  prNumbers: number[];
  /** Qualified URLs from a creating command's correlated tool result.
   * Legacy numbers and arbitrary mentions do not establish this evidence. */
  qualifiedPRs?: QualifiedSessionPR[];
  /** Successful correlated create-result URLs; lookup hints only. Costs must
   * verify GitHub author/time/head facts before financial attribution. */
  publicationCandidates?: QualifiedSessionPR[];
  /** Public identity from consistent provider-owned bridge-session records. */
  claudeSessionId?: string;
  /** Same-common-dir checkout corroboration observed by the host hook. */
  publicationCheckouts?: PublicationCheckout[];
  commitShas: string[];
}

/**
 * Claude Code's headless result-message summary, captured from a terminal
 * `type: "result"` transcript line (issue-agent/headless `-p` runs write one
 * when the session ends). Its `is_error` and `error_max_turns` values are
 * the CLI's own result contract, which lets the run-status classifier use
 * the same concrete evidence as the QueueExecutor runtime.
 */
export interface SessionResult {
  /** 'success' | 'error_max_turns' | 'error_during_execution' (Claude Code's
   * own result-message subtypes) — kept as a plain string rather than a
   * union since new subtypes are the CLI's to add, not this schema's. */
  subtype: string;
  isError: boolean;
}

/**
 * In-memory provenance for a selected session title. This is deliberately
 * not part of the persisted SessionDoc contract.
 *
 * These are intent tiers, not data-source labels — the ranking they imply
 * (`declared` > `generated` > `inferred`, see `selectSessionTitle`) is about
 * how current each tier's signal is, not which system produced it. Claude's
 * `aiTitle` is written exactly once, early in the transcript, and never
 * revised afterward (verified against real transcripts: present in 38/40
 * recent sessions, always from the first turn) — so a session that runs long
 * and drifts keeps a stale, first-prompt-era label under `generated` for its
 * entire remaining life. The `declared` tier exists precisely because
 * nothing else in this pipeline can express "the operator says otherwise,
 * right now": it is the only channel that carries current intent, so it has
 * to outrank a machine-generated label even though nothing about being
 * hand-typed makes it more "real" than `aiTitle`. `inferred` (a first-prompt
 * fragment) is the fallback of last resort, used only when nothing more
 * intentional exists yet.
 */
export type SessionTitleSource = 'declared' | 'generated' | 'inferred';

export interface SessionSummary {
  sessionId: string;
  source: SessionSource;
  /** Which coding agent produced this transcript. Current adapters stamp
   * this before a summary reaches the persisted-session writer. */
  agent?: SessionAgent;
  host?: string;
  cwd?: string;
  worktree?: string;
  branch?: string;
  /** The session that spawned this one, when it is a subagent: a Codex
   * thread spawned by another thread (`session_meta.source.subagent.
   * thread_spawn.parent_thread_id`) or a standalone Claude Code subagent
   * transcript (`<parent>/subagents/agent-<id>.jsonl`). Absent on a root
   * session. A run's root session is the one without it (#3496). */
  parentSessionId?: string;
  /** The herdr-core terminal this session runs in, observed by the host hook
   * and never read from the transcript. Only meaningful together with
   * `host`: it names a terminal of that host's herdr-core. */
  herdrPaneId?: string;
  /** Hook-observed GitHub /user identity, never extracted from transcript text. */
  githubActor?: string;
  /** Which GitHub repo this session belongs to. `cli` summaries get this
   * from a per-tick `origin` remote resolution; `issue-agent` summaries
   * never set it here (they're tagged via `BuildSessionDocOptions.repo`
   * instead — see `buildSessionDoc`). */
  repo?: { owner: string; name: string };
  /** Client-reported model selection. For routed providers this is the
   * requested route (for example `homelab/default`), not the physical
   * backend selected later by the gateway. */
  model?: string;
  codexUsage?: CodexTokenUsage;
  codexReasoningEffort?: string | null;
  /** Physical backend observed behind a routed model request. */
  resolvedModel?: string;
  permissionMode?: string;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  toolCallCounts: Record<string, number>;
  tokens: TokenUsage;
  lastToolCall?: ToolCallDigest;
  title?: string;
  /** In-memory only; buildSessionDoc intentionally does not persist this. */
  titleSource?: SessionTitleSource;
  /** What the agent says it is doing RIGHT NOW — `lcars session status
   * "<text>"` (issue #1257), joined onto a pristine reducer summary the same
   * way `title`'s declared/generated overlay is joined (see
   * `applyAnnotationOverlays` in the hook client). Unlike `title`, there is only one source (the
   * declared status annotation) and no precedence to compute: present means
   * "joined this tick", absent means "no current status annotation, clear
   * it" — see `buildSessionWrite`'s `clearFields` derivation, which reads
   * this field's absence as the entire signal. */
  status?: string;
  /** ISO timestamp from the status annotation's own `updatedAt` — when the
   * agent last said so, not when this tick happened to run. Only ever set
   * alongside `status`; the two are always joined and cleared together. */
  statusUpdatedAt?: string;
  deliverables: SessionDeliverables;
  /** Filenames the share-media hook has written under this session's share
   * dir on its host (see `discoverSessionArtifacts` in the watcher). */
  artifacts?: string[];
  /** Running total accumulated from each turn's `costUSD` field (present on
   * some transcript lines alongside `usage`), when the transcript carries
   * it — omitted rather than `0` when no line ever reported a cost, so a
   * genuinely-unmeasured session is distinguishable from a real $0 one only
   * by this field's absence, matching every other "was this present in the
   * transcript" optional field on this type. */
  totalCostUsd?: number;
  /** Present only for sessions whose transcript included a terminal
   * `type: "result"` line — see {@link SessionResult}. */
  result?: SessionResult;
  /** Bounded structured execution plan and proofs observed from EGM/plan files
   * or harness plan tool calls (docs/session-plans.md). */
  plan?: SessionPlan;
}

export interface ReduceTranscriptOptions {
  /** Attached by the host watcher (not present in the transcript itself). */
  host?: string;
  /** Source file path when known; identifies standalone Claude subagent files
   * (`<parentSessionId>/subagents/agent-<agentId>.jsonl`). */
  filePath?: string;
}

/** `blocked` waits on a person inside a turn; `idle` waits at its prompt. */
export type SessionLiveness = 'live' | 'blocked' | 'idle' | 'ended' | 'stale';

/**
 * Who last wrote this doc and from what evidence (docs/hooks-telemetry-design.md
 * §4.4). `hook` docs carry the writing host's per-session `seq` so the
 * ingest route can refuse an out-of-order event from the same host; the
 * polling daemon never sets this field, which is what lets the two writers
 * coexist during the rollout.
 */
export interface SessionObserver {
  kind: 'hook';
  /** Which runtime's hook produced the last event (`claude-code`, ...). */
  runtime: SessionAgent;
  host: string;
  seq: number;
  eventId: string;
  /** The event's own `occurredAt`, not the write time. */
  occurredAt: string;
  clientVersion?: string;
}

/** Tokens a session spent in one UTC minute: the growth of its
 * cost-weighted total across the writes that minute. */
export interface TokenMinute {
  /** Start of the minute, ISO. */
  minute: string;
  tokens: number;
}

interface BaseSessionDoc {
  sessionId: string;
  /** Stored lifecycle assertion. Hooks write
   * `live`/`blocked`/`idle`/`ended`;
   * `runner finalize` writes the authoritative `ended`. When a QueueExecutor
   * worker dies before finalize and the Work API settles its run `lost`, the
   * executor sets only this field to `ended` on that run's still-active docs (`apps/runner-autoscaler/lost_run_sessions.go`). */
  liveness: SessionLiveness;
  /** Present only while `liveness` is `blocked`. */
  blocked?: SessionBlock;
  /** See {@link SessionStopFailure}. */
  stopFailure?: SessionStopFailure;
  observer?: SessionObserver;
  /** Most recent time a host watcher directly observed this CLI session.
   * Quantized by the watcher to avoid a Firestore write every tick. */
  observedAt?: string;
  /** The adapter identity written by the current watcher/reducer. */
  agent: SessionAgent;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  toolCallCounts: Record<string, number>;
  tokens: TokenUsage;
  /** The last 30 minutes of token growth, oldest first. Only hook writes,
   * which re-read the stored doc, maintain it; a session without it is not
   * measured per minute. See `nextTokenMinutes`. */
  tokenMinutes?: TokenMinute[];
  /** The highest total `tokenMinutes` has credited up to, so a total that
   * dips and recovers is not credited twice. */
  tokenMinutesBase?: number;
  lastToolCall?: ToolCallDigest;
  /** See {@link SessionSummary.parentSessionId}. */
  parentSessionId?: string;
  /** Persisted client-reported model selection; see SessionSummary.model. */
  model?: string;
  codexUsage?: CodexTokenUsage;
  codexReasoningEffort?: string | null;
  /** Physical backend observed behind a routed model request. */
  resolvedModel?: string;
  permissionMode?: string;
  title?: string;
  /** See {@link SessionSummary.status}. Rendered under the title with its
   * own age; hidden entirely once `liveness` is `ended` (a console
   * concern — see `SessionSummary.status`'s doc comment for the
   * agent-authorship story). Omitted (never written as `undefined`/`null`
   * — repo Firestore integrity rule) when no current status annotation
   * exists; a previously-written value is explicitly deleted via
   * `SessionWrite.clearFields` rather than left stale. */
  status?: string;
  /** See {@link SessionSummary.statusUpdatedAt}. */
  statusUpdatedAt?: string;
  deliverables: SessionDeliverables;
  /** ISO timestamp `lastActivityAt + CLI_SESSION_RETENTION_DAYS` (`cli`
   * docs) or `lastActivityAt + ISSUE_AGENT_SESSION_RETENTION_DAYS`
   * (`issue-agent` docs) — see `session-doc.ts` for why the two sources get
   * different retention (#3107 follow-up 2). Written as a Firestore
   * `Timestamp` (see `upsertSession`) so the `sessions` collection's TTL
   * policy can garbage-collect it — see issue #2708. Omitted when
   * `lastActivityAt` has no parseable timestamp (e.g. a transcript with no
   * timestamped lines yet), and for a native work item's session, whose
   * expiry is set when the item closes (`isNativeWorkSessionWrite`). */
  expireAt?: string;
  /** See {@link SessionSummary.totalCostUsd}. */
  totalCostUsd?: number;
  /** Indexable totals materialized by session writers. Unpriced sessions add
   * zero to the dollar sum. Use the original pricing inputs for coverage. */
  spend?: { tokens: number; costUsd: number };
  /** See {@link SessionSummary.result} / {@link SessionResult}. */
  result?: SessionResult;
  /** See {@link SessionSummary.plan}. */
  plan?: SessionPlan;
}

export interface CliSessionDoc extends BaseSessionDoc {
  /** Explicit host archive consent/capture outcome; absent means not enabled. */
  cliTranscriptArchive?: import('./cli-transcript-archive').CliTranscriptArchive;
  transcriptGcsUri?: string;
  renderable?: boolean;
  source: 'cli';
  /** Authenticated GitHub /user login observed by the host hook. */
  githubActor?: string;
  /** A host-scoped CLI session is valid without a GitHub repository. When a
   * repository is present it must be canonical; readers never guess one. */
  repo?: SessionRepository;
  host?: string;
  cwd?: string;
  worktree?: string;
  branch?: string;
  /** See {@link SessionSummary.herdrPaneId}. Host-scoped: a runner session
   * never runs in a herdr terminal. */
  herdrPaneId?: string;
  /** Host-scoped, like `cwd`/`branch` - issue-agent (runner) sessions have
   * no artifact story yet, so this only ever appears on `cli` docs. */
  artifacts?: string[];
}

interface IssueAgentSessionDocBase extends BaseSessionDoc {
  source: 'issue-agent';
  /** A QueueExecutor session is a GitHub-work anchor, so its repository is
   * never optional. */
  repo: SessionRepository;
  runId?: string;
  /** The QueueExecutor attempt ID — the join key from a work item to its
   * sessions. `runId` identifies the claimed execution. */
  intentId?: string;
  issueNumber?: number;
  /** `gs://` URI of this run's archived session data (Slice 2's runner-mode
   * shipper — see `apps/telemetry-watcher/src/lib/finalize.ts` and issue
   * #24).
   * Issue-agent sessions
   * only: `cli` docs are built from a transcript already on local disk, so
   * there is no runner-container-destroyed-on-exit problem to solve for
   * them.
   *
   * OpenCode's SQLite-backed store is materialized through the CLI's export
   * contract into one JSONL object per session before upload, while Claude
   * Code and Codex already write per-session files. Do not assume an archived
   * object is console-renderable without checking
   * {@link IssueAgentSessionDoc.renderable} first. The OpenCode
   * metadata archive can render redacted turns; its full export, when present
   * in resumeGcsUri, supplies conversation content. */
}

/** An archived issue-agent transcript carries the capture-time renderability
 * decision for transcriptGcsUri. A separately archived OpenCode resume export
 * is also supported by the console timeline. */
export interface ArchivedIssueAgentSessionDoc extends IssueAgentSessionDocBase {
  transcriptGcsUri: string;
  renderable: boolean;
  /**
   * The artifact a later run can actually resume from, when that is not the
   * same file as the telemetry transcript. Claude and Codex archive their raw CLI
   * session, so `transcriptGcsUri` is both; OpenCode's telemetry archive is
   * metadata-only, so its resumable artifact is a separate full export. The
   * console can also read that export to render conversation turns. Absent means "resume from
   * `transcriptGcsUri`".
   */
  resumeGcsUri?: string;
}

/** Summary-only issue-agent records have no transcript capability to state. */
export interface SummaryIssueAgentSessionDoc extends IssueAgentSessionDocBase {
  transcriptGcsUri?: undefined;
  renderable?: undefined;
}

export type IssueAgentSessionDoc =
  ArchivedIssueAgentSessionDoc | SummaryIssueAgentSessionDoc;

/** Source-discriminated document shape stored at `sessions/{sessionId}`. */
export type SessionDoc = CliSessionDoc | IssueAgentSessionDoc;

export interface BuildSessionDocOptions {
  blocked?: SessionBlock;
  stopFailure?: SessionStopFailure;
  /** Host-watcher observation time for CLI liveness. */
  observedAt?: string;
  /**
   * Overrides `summary.source` when the *caller's* context is more
   * authoritative than the transcript's own self-description.
   *
   * Runner mode is the only such context: the container exists to run one
   * dispatch job, so every transcript on it is by construction an
   * `issue-agent` session. Providers do not share a transcript provenance
   * marker, so the runtime supplies this authoritative context. Without
   * this override, a provider transcript would land as a CLI session: no
   * `runId`, no `issueNumber`, no `repo`, and 30-day instead of 365-day
   * retention.
   */
  forceSource?: SessionSummary['source'];
  /** `issue-agent` sessions only. */
  runId?: string;
  /** `issue-agent` sessions only. */
  intentId?: string;
  /** `issue-agent` sessions only. */
  issueNumber?: number;
  /** `issue-agent` sessions only — `cli` sessions get `repo` from
   * `summary.repo` instead (see {@link SessionSummary.repo}). */
  repo?: { owner: string; name: string };
  /** CLI capture must also supply cliTranscriptArchive.status = available. */
  transcriptGcsUri?: string;
  cliTranscriptArchive?: import('./cli-transcript-archive').CliTranscriptArchive;
  /** `issue-agent` sessions only. Only ever set when `transcriptGcsUri` is
   * also set — see {@link ArchivedIssueAgentSessionDoc.resumeGcsUri}. */
  resumeGcsUri?: string;
}

/**
 * Closed union of `SessionDoc` fields a write can request DELETED from
 * Firestore rather than merely omitted (issue #1257) — `status` and
 * `statusUpdatedAt` (always requested together), `resolvedModel`,
 * `herdrPaneId` (a session no longer observed in a herdr-core terminal), and CLI
 * archive capability fields (revoked when consent is absent; see
 * {@link buildSessionWrite}'s `clearFields` derivation in `session-doc.ts`).
 * Closed on purpose: nothing else on `SessionDoc` is deletable this way, so
 * a caller can never mistakenly request deletion of a field this contract
 * doesn't cover.
 */
export type ClearableSessionField =
  | 'githubActor'
  | 'blocked'
  | 'stopFailure'
  | 'herdrPaneId'
  | 'status'
  | 'statusUpdatedAt'
  | 'resolvedModel'
  | 'codexUsage'
  | 'cliTranscriptArchive'
  | 'transcriptGcsUri'
  | 'renderable';

/**
 * The complete description of one Firestore write: the document to merge,
 * PLUS which fields (if any) must be explicitly deleted rather than simply
 * left out of the merge (Firestore's `set(..., {merge:true})` never removes
 * a field just because the payload omits it — an explicit
 * `FieldValue.delete()` sentinel is required, see `upsertSession` in both
 * `store.ts` modules).
 *
 * This exists so `upsertSession` takes ONE value that IS both the write and
 * the daemon's write-dedupe cache key, rather than a `doc` plus a separate
 * `clearFields` argument. The two-argument shape looks harmless but isn't:
 * a cache keyed only on the doc is narrower than the operation being
 * performed — `(doc, clearFields)` — and anything in the operation but not
 * in the key becomes a silent no-op by construction. See
 * `buildSessionWrite`'s doc comment (`session-doc.ts`) for the full
 * argument.
 */
export interface SessionWrite {
  readonly doc: SessionDoc;
  readonly clearFields: readonly ClearableSessionField[];
}
