import { execFile, spawn, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  applySessionTitleOverlay,
  claudeCodeAdapter,
  claudeSubagentSessionId,
  getTranscriptAdapter,
  HARNESS_ATTENTION,
  HARNESS_CONTEXT,
  HARNESS_SUBAGENTS,
  HARNESS_TRANSCRIPT,
  isHarnessGap,
  isHerdrPaneId,
  isSafeIdentifier,
  parseClaudeSubagentPath,
  type SessionAgent,
  type SessionEventKind,
  type SessionEventV1,
  type SessionStopFailureReason,
  type SessionSummary,
  totalTokens,
  type TranscriptAdapter,
} from '@agent-lcars/telemetry';

import { reduceCodexChildTranscript } from '../codex-child-transcript';
import { resolveGitBranch as defaultResolveGitBranch } from '../git-branch';
import { applyGitContext } from '../git-context';
import {
  isInsideGitCheckout,
  resolveGitRepo as defaultResolveGitRepo,
} from '../git-repo';
import { resolvePublicationCheckouts } from '../publication-checkouts';
import { readTranscriptLines as defaultReadTranscriptLines } from '../read-transcript-lines';
import {
  readSessionStatusOverlay,
  readSessionTitleOverlay,
} from '../session-title-annotation-source';
import { SESSION_STATE_DIRECTORY } from '../session-title-paths';
import { discoverWorkspacePlan } from '../workspace-plan';
import {
  evaluateArtifactHook,
  scheduleDeliveredArtifactPublish,
} from './artifact-hook';
import { findCodexRollout } from './codex-rollout';
import { acquireFileLock, releaseFileLock } from './file-lock';
import {
  defaultHerdrPaneDependencies,
  type HerdrPaneLookup,
  processStartIdentity,
  resolveHerdrPane,
} from './herdr-pane';
import { loadHookClientConfig } from './hook-config';
import { appendHookLog } from './hook-log';
import { emitHookNotice, injectStepsOutput } from './hook-notice-output';
import {
  HOOK_EVENT_KINDS,
  type HookPayload,
  type HookRuntime,
  isHookRuntime,
  parseHookPayload,
} from './hook-payload';
import {
  answeredAfter,
  hookSessionLockPath,
  type HookSessionState,
  isCurrentEvent,
  isHookFenced,
  markSessionOutside,
  markSubagentOutside,
  openQuestionAfter,
  openQuestionBlock,
  readHookSessionState,
  recordSessionScope,
  SESSION_ITSELF,
  type SessionSeen,
  shouldShipEvent,
  shouldShipSubagentLiveness,
  sinceAboveQuestion,
  stillOutside,
  writeHookSessionState,
} from './hook-state';
import { readHookStdin } from './hook-stdin';
import { addPendingContext, takePendingContext } from './pending-context';
import {
  matchesRepoAllowlist,
  matchesWorkspaceAllowlist,
} from './repo-allowlist';
import { appendToSpool, spoolPath } from './spool';

/** Bumped when the event the client emits changes shape or semantics. */
export const HOOK_CLIENT_VERSION = '0.7.0';

export const HOOK_CLI_USAGE =
  'usage: lcars hook claude [--inline]   (reads one Claude Code hook payload on stdin)\n' +
  '       lcars hook codex  [--inline]   (reads one Codex hook payload on stdin)\n' +
  '       lcars hook opencode [--inline] (reads one payload from the OpenCode lcars-telemetry plugin on stdin)\n' +
  '       lcars hook pi [--inline] (reads one Pi extension payload on stdin)\n' +
  '       lcars hook openclaw [--inline] (reads one payload from the OpenClaw lcars-telemetry plugin on stdin)\n' +
  '       lcars hook agy [<event>] [--inline] (reads one Antigravity hook payload on stdin)\n' +
  '       lcars hook flush               (writes spooled events to the telemetry store, via lcars-hook-flush.cjs)\n' +
  '       lcars hook notice              (returns pending PostToolUse context for the current session)\n' +
  '       Telemetry commands exit 0 and print nothing on stdout; decisions go to\n' +
  '       ~/.local/state/agent-lcars/hook.log.';

export type HookCommandAction =
  | 'notice'
  | 'usage'
  | 'ignored'
  | 'skipped-subagent'
  | 'skipped-unlisted'
  | 'throttled'
  | 'spooled'
  | 'flushed';

export interface HookCommandResult {
  readonly action: HookCommandAction;
  readonly detail?: string;
}

export interface HookCommandDependencies {
  env: NodeJS.ProcessEnv;
  homeDirectory: string;
  now: () => Date;
  readStdin: () => string | Promise<string>;
  readTranscriptLines: (filePath: string) => Iterable<string>;
  fileExists: (filePath: string) => boolean;
  /** Locates a Codex rollout by session id when the payload has no path. */
  findCodexRollout: (
    codexHome: string,
    sessionId: string,
  ) => string | undefined;
  /** Resolves the checkout's repository, canonicalized against the
   * allowlist patterns passed as `watchedRepos` (see `resolveGitRepo`). */
  resolveGitRepo: (
    cwd: string,
    watchedRepos: readonly string[],
  ) => Promise<{ owner: string; name: string } | undefined>;
  resolveGitBranch: (cwd: string) => Promise<string | undefined>;
  /** True when `cwd` is inside any git checkout, resolvable or not. */
  isInsideGitCheckout: (cwd: string) => boolean;
  /** Read from the hook credential, never the transcript. Failure is unknown. */
  resolveGithubActor?: () => Promise<string | undefined>;
  resolvePublicationCheckouts?: (
    cwd: string,
  ) => Promise<{ branch: string; head: string }[] | undefined>;
  /** Finds the herdr terminal this hook runs in. Host sessions only. */
  resolveHerdrPane?: () => Promise<HerdrPaneLookup>;
  /** {@link processStartIdentity} of a local PID; detects a dead recorded foreground process. */
  processStart?: (pid: number) => string | undefined;
  /** Starts the flusher detached from the hook process. */
  spawnFlusher: () => void;
  /** Replaces the detached `lcars artifact register` of a tool nudge. */
  spawnDetachedRegister?: (args: readonly string[]) => void;
  /** Runs the flusher to completion (`lcars hook flush`, `--inline`). */
  runFlusher: () => Promise<void>;
  randomId: () => string;
  hostname: () => string;
  stdout?: (line: string) => void;
  stderr: (line: string) => void;
}

export function defaultHookCommandDependencies(
  env: NodeJS.ProcessEnv = process.env,
): HookCommandDependencies {
  return {
    env,
    homeDirectory: os.homedir(),
    now: () => new Date(),
    readStdin: readHookStdin,
    readTranscriptLines: defaultReadTranscriptLines,
    fileExists: (filePath) => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    },
    findCodexRollout,
    resolveGitRepo: defaultResolveGitRepo,
    resolveGitBranch: defaultResolveGitBranch,
    isInsideGitCheckout,
    resolvePublicationCheckouts,
    resolveHerdrPane: () => resolveHerdrPane(defaultHerdrPaneDependencies(env)),
    processStart: processStartIdentity,
    resolveGithubActor: () =>
      new Promise((resolve) => {
        execFile(
          'gh',
          ['api', '--hostname', 'github.com', 'user', '--jq', '.login'],
          { env, timeout: 2000, maxBuffer: 4096, encoding: 'utf8' },
          (error, stdout) => {
            const login = stdout?.trim();
            resolve(
              !error &&
                /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/u.test(login)
                ? login
                : undefined,
            );
          },
        );
      }),
    // The flusher is its own bundle (lcars-hook-flush.cjs, installed next to
    // this one) so hook invocations never load the Firestore client: with it
    // bundled in, every hook paid ~600 ms of startup.
    spawnFlusher: () => spawnFlusher(env),
    runFlusher: async () => {
      spawnSync(process.execPath, [flusherBundlePath()], {
        stdio: 'ignore',
        env,
        timeout: 120_000,
      });
    },
    randomId: () => crypto.randomUUID(),
    hostname: () => os.hostname(),
    stderr: (line) => process.stderr.write(`${line}\n`),
  };
}

type HerdrPaneState = Pick<
  HookSessionState,
  'herdrPaneId' | 'herdrForeground' | 'herdrPaneResolved' | 'herdrPaneCheckedAt'
>;

/** How long to wait before asking herdr-core again after it failed to answer. */
const HERDR_PANE_RETRY_MS = 5 * 60 * 1000;

function herdrPaneState(state: HookSessionState | undefined): HerdrPaneState {
  return {
    ...(state?.herdrPaneId && { herdrPaneId: state.herdrPaneId }),
    ...(state?.herdrPaneId &&
      state.herdrForeground && { herdrForeground: state.herdrForeground }),
    ...(state?.herdrPaneResolved && { herdrPaneResolved: true }),
    ...(state?.herdrPaneCheckedAt && {
      herdrPaneCheckedAt: state.herdrPaneCheckedAt,
    }),
  };
}

function herdrPaneIsStale(
  deps: HookCommandDependencies,
  state: HookSessionState | undefined,
): boolean {
  if (!state?.herdrPaneResolved) return false;
  const envTerminal = deps.env['HC_TERMINAL_ID'];
  if (
    typeof envTerminal === 'string' &&
    isHerdrPaneId(envTerminal) &&
    envTerminal !== state.herdrPaneId
  ) {
    return true;
  }
  if (
    state.herdrForeground &&
    deps.processStart &&
    deps.processStart(state.herdrForeground.pid) !== state.herdrForeground.start
  ) {
    return true;
  }
  return false;
}

/**
 * Asks herdr-core which terminal this session runs in, when this event
 * should ask at all. `undefined` means it did not ask.
 *
 * A session start asks again, because a resumed session can be in another
 * terminal. Other events also ask again when local evidence shows the cached
 * terminal or foreground process is stale (for example, an `agy` session
 * resumed into a new herdr-core terminal without firing a `start` hook).
 * Otherwise they reuse a definite earlier answer, and wait out
 * {@link HERDR_PANE_RETRY_MS} after a failed one. A dispatched runner never
 * runs in a herdr-core terminal, and a throttled event ships nothing.
 */
async function lookupHerdrPane(
  deps: HookCommandDependencies,
  runner: unknown,
  kind: SessionEventKind,
  state: HookSessionState | undefined,
  now: string,
): Promise<HerdrPaneLookup | undefined> {
  if (runner || !deps.resolveHerdrPane) return undefined;
  const stale = herdrPaneIsStale(deps, state);
  if (kind !== 'start') {
    if (!shouldShipEvent(kind, state, now)) {
      return undefined;
    }
    if (state?.herdrPaneResolved && !stale) {
      return undefined;
    }
    const sinceFailure = state?.herdrPaneCheckedAt
      ? Date.parse(now) - Date.parse(state.herdrPaneCheckedAt)
      : Number.POSITIVE_INFINITY;
    if (sinceFailure >= 0 && sinceFailure < HERDR_PANE_RETRY_MS) {
      return undefined;
    }
  }
  return deps
    .resolveHerdrPane()
    .catch((): HerdrPaneLookup => ({ status: 'unknown' }));
}

/**
 * What to report and remember after {@link lookupHerdrPane}.
 *
 * When herdr-core could not answer, the pane known before is still
 * reported, but it is no longer a definite answer: later events ask again
 * once {@link HERDR_PANE_RETRY_MS} has passed. That matters most on a
 * session start or stale-terminal detection, when the session may have moved.
 *
 * The lookup ran before the session lock, on the state read then. If
 * another event of this session settled the answer in the meantime, a
 * failed lookup from an ordinary event does not unsettle it.
 */
function applyHerdrPaneLookup(
  state: HookSessionState | undefined,
  lookup: HerdrPaneLookup | undefined,
  kind: SessionEventKind,
  now: string,
  stale = false,
): HerdrPaneState {
  const known = herdrPaneState(state);
  if (!lookup) return known;
  if (lookup.status === 'unknown') {
    if (kind !== 'start' && !stale && known.herdrPaneResolved) return known;
    return {
      ...(known.herdrPaneId && { herdrPaneId: known.herdrPaneId }),
      ...(known.herdrForeground && { herdrForeground: known.herdrForeground }),
      herdrPaneCheckedAt: now,
    };
  }
  return {
    ...(lookup.status === 'found' && { herdrPaneId: lookup.paneId }),
    ...(lookup.status === 'found' &&
      lookup.foreground && { herdrForeground: lookup.foreground }),
    herdrPaneResolved: true,
  };
}

/** `lcars-hook-flush.cjs` beside the running bundle (`process.argv[1]`). */
export function flusherBundlePath(entry = process.argv[1] ?? ''): string {
  return path.join(path.dirname(entry), FLUSHER_BUNDLE);
}

export const FLUSHER_BUNDLE = 'lcars-hook-flush.cjs';

export function spawnFlusher(env: NodeJS.ProcessEnv): void {
  const child = spawn(process.execPath, [flusherBundlePath()], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  // An async spawn failure would otherwise be an uncaught exception.
  child.on('error', () => undefined);
  child.unref();
}

/** Whether a named transcript holds nothing yet: missing or zero bytes.
 * An unnamed or unreadable one is not evidence of a new conversation. */
function transcriptIsEmpty(transcriptPath: string | undefined): boolean {
  if (!transcriptPath) return false;
  try {
    return fs.statSync(transcriptPath).size === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function stateDirectoryFor(deps: HookCommandDependencies): string {
  return path.join(deps.homeDirectory, SESSION_STATE_DIRECTORY);
}

function zeroSummary(
  agent: SessionAgent,
  sessionId: string,
  now: string,
  payload: HookPayload,
): SessionSummary {
  return {
    sessionId,
    source: 'cli',
    agent,
    startedAt: now,
    lastActivityAt: now,
    turns: 0,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...(payload.cwd && { cwd: payload.cwd }),
    ...(payload.model && { model: payload.model }),
  };
}

function resolveTranscriptPath(
  deps: HookCommandDependencies,
  runtime: HookRuntime,
  payload: HookPayload,
): string | undefined {
  const { locateBySessionId, siblingFile } = HARNESS_TRANSCRIPT[runtime];
  const named =
    payload.transcriptPath && siblingFile
      ? path.join(path.dirname(payload.transcriptPath), siblingFile)
      : payload.transcriptPath;
  if (named && deps.fileExists(named)) return named;
  if (!locateBySessionId) return undefined;
  const codexHome =
    deps.env['CODEX_HOME'] ?? path.join(deps.homeDirectory, '.codex');
  return deps.findCodexRollout(codexHome, payload.sessionId);
}

function reduceTranscript(
  deps: HookCommandDependencies,
  adapter: TranscriptAdapter | undefined,
  transcriptPath: string | undefined,
  sessionId: string,
):
  | { summary?: SessionSummary; turnFailure?: SessionStopFailureReason }
  | undefined {
  if (!transcriptPath || !adapter) return undefined;
  try {
    const source = deps.readTranscriptLines(transcriptPath);
    const watch = adapter.watchTurnFailure?.(source);
    const summaries = adapter.reduce(watch?.lines ?? source, transcriptPath);
    const turnFailure = watch?.reason();
    return {
      summary:
        summaries.find((summary) => summary.sessionId === sessionId) ??
        summaries[0],
      ...(turnFailure && { turnFailure }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolves the child JSONL path for a Claude Code `SubagentStop` hook.
 * Prefers `agent_transcript_path` when supplied; otherwise derives the
 * canonical `<projectDir>/<parentId>/subagents/agent-<agentId>.jsonl` sibling
 * when `transcript_path` names `<projectDir>/<parentId>.jsonl`. Never falls
 * back to the parent's own transcript.
 */
function resolveClaudeChildTranscriptPath(
  payload: HookPayload,
): string | undefined {
  if (payload.agentTranscriptPath) {
    const parsed = parseClaudeSubagentPath(payload.agentTranscriptPath);
    return parsed &&
      parsed.parentSessionId === payload.sessionId &&
      parsed.agentId === payload.agentId
      ? payload.agentTranscriptPath
      : undefined;
  }
  if (
    !payload.transcriptPath ||
    !payload.agentId ||
    path.basename(payload.transcriptPath) !== `${payload.sessionId}.jsonl`
  ) {
    return undefined;
  }
  return path.join(
    path.dirname(payload.transcriptPath),
    payload.sessionId,
    'subagents',
    `agent-${payload.agentId}.jsonl`,
  );
}

/**
 * Reduces a verified standalone Claude Code `Agent` subagent transcript.
 * Requires the path to match `<parentId>/subagents/agent-<agentId>.jsonl`,
 * every JSONL record to carry `sessionId === parentId`, `agentId`, and
 * `isSidechain: true`, and at least one observed turn or token count so an
 * empty or mismatched file never produces a synthetic child session.
 */
function reduceClaudeChildTranscript(
  deps: HookCommandDependencies,
  transcriptPath: string | undefined,
  childSessionId: string,
  expectedParentId: string | undefined,
  expectedAgentId: string | undefined,
): SessionSummary | undefined {
  if (!transcriptPath || !expectedParentId || !expectedAgentId) {
    return undefined;
  }
  const parsedPath = parseClaudeSubagentPath(transcriptPath);
  if (
    !parsedPath ||
    parsedPath.parentSessionId !== expectedParentId ||
    parsedPath.agentId !== expectedAgentId ||
    parsedPath.sessionId !== childSessionId
  ) {
    return undefined;
  }
  try {
    const summary = claudeCodeAdapter.reduce(
      deps.readTranscriptLines(transcriptPath),
      transcriptPath,
    )[0];
    return summary?.sessionId === childSessionId &&
      (summary.turns > 0 || totalTokens(summary.tokens) > 0)
      ? summary
      : undefined;
  } catch {
    return undefined;
  }
}

function applyAnnotationOverlays(
  stateDirectory: string,
  summary: SessionSummary,
): SessionSummary {
  const titles = readSessionTitleOverlay(stateDirectory, [summary.sessionId]);
  const overlaid = applySessionTitleOverlay(summary, {
    declared: titles.declared.annotations.get(summary.sessionId),
  });
  const statuses = readSessionStatusOverlay(stateDirectory, [
    summary.sessionId,
  ]);
  const status = statuses.annotations.get(summary.sessionId);
  return status
    ? { ...overlaid, status: status.status, statusUpdatedAt: status.updatedAt }
    : overlaid;
}

/** The private directory the OpenCode plugin wrote this payload's snapshot
 *  into (`<tmpdir>/lcars-opencode-XXXXXX/export.json`), or undefined. Only that
 *  exact shape is ever deleted. */
export function opencodeSnapshotDirectory(
  rawPayload: string,
  tempRoot = os.tmpdir(),
): string | undefined {
  let transcriptPath: unknown;
  try {
    transcriptPath = (JSON.parse(rawPayload) as Record<string, unknown>)[
      'transcript_path'
    ];
  } catch {
    return undefined;
  }
  if (typeof transcriptPath !== 'string') return undefined;
  const resolved = path.resolve(transcriptPath);
  const directory = path.dirname(resolved);
  return path.basename(resolved) === 'export.json' &&
    path.dirname(directory) === path.resolve(tempRoot) &&
    /^lcars-opencode-[A-Za-z0-9]{6}$/u.test(path.basename(directory))
    ? directory
    : undefined;
}

/** The plugin hands its snapshot to this detached process, which deletes it
 *  whatever the outcome; the snapshot holds message bodies. */
async function handleOpencodeHook(
  deps: HookCommandDependencies,
  inline: boolean,
): Promise<HookCommandResult> {
  let snapshotDirectory: string | undefined;
  const readStdin = async () => {
    const raw = await deps.readStdin();
    snapshotDirectory = opencodeSnapshotDirectory(raw);
    return raw;
  };
  try {
    return await handleRuntimeHook({ ...deps, readStdin }, 'opencode', inline);
  } finally {
    if (snapshotDirectory) {
      fs.rmSync(snapshotDirectory, { recursive: true, force: true });
    }
  }
}

/** How far a plugin's own event time may lie before its client started. */
const MAX_EVENT_DELAY_MS = 60_000;

function eventTime(reported: string | undefined, startedAt: Date): string {
  const at = reported ? Date.parse(reported) : Number.NaN;
  const delay = startedAt.getTime() - at;
  return delay >= 0 && delay <= MAX_EVENT_DELAY_MS
    ? new Date(at).toISOString()
    : startedAt.toISOString();
}

async function handleRuntimeHook(
  deps: HookCommandDependencies,
  runtime: HookRuntime,
  inline: boolean,
  fallbackEventName?: string,
): Promise<HookCommandResult> {
  const { agent } = HARNESS_TRANSCRIPT[runtime];
  const { collection, toolCallKeepsParentLive } = HARNESS_SUBAGENTS[runtime];
  const children = isHarnessGap(collection) ? undefined : collection;
  const stateDirectory = stateDirectoryFor(deps);
  const startedAt = deps.now();
  let now = startedAt.toISOString();
  const log = (action: string, detail = '') =>
    appendHookLog(
      stateDirectory,
      `${now} ${runtime} ${action} ${detail}`.trimEnd(),
    );

  const rawStdin = await deps.readStdin();
  let payload = parseHookPayload(rawStdin, fallbackEventName);
  if (!payload) {
    log('ignored', 'unparseable payload');
    return { action: 'ignored', detail: 'unparseable payload' };
  }
  now = eventTime(payload.occurredAt, startedAt);
  const config = loadHookClientConfig({
    homeDirectory: deps.homeDirectory,
    env: deps.env,
    hostname: deps.hostname,
  });
  // Where this event found the session working, for standing transcript
  // consent. Recorded first, before anything below can ignore, skip or
  // throttle the event, and against the session the harness named: a
  // subagent's hooks name its parent, whose transcript holds its work.
  const seenRepo =
    !config.runner && payload.cwd
      ? await deps.resolveGitRepo(payload.cwd, config.repos)
      : undefined;
  // A session outside every checkout (one started in `~/p`, say) has no
  // repository to allowlist; a configured workspace root admits it.
  const { cwd } = payload;
  const directoryAdmitted = () =>
    seenRepo
      ? matchesRepoAllowlist(seenRepo, config.repos)
      : cwd !== undefined &&
        matchesWorkspaceAllowlist(cwd, config.workspaces) &&
        !deps.isInsideGitCheckout(cwd);
  if (!config.runner && isSafeIdentifier(payload.sessionId)) {
    const seen: SessionSeen[] = [];
    for (const directory of payload.directories) {
      const found =
        directory === payload.cwd
          ? seenRepo
          : await deps.resolveGitRepo(directory, config.repos);
      seen.push(
        found && matchesRepoAllowlist(found, config.repos) ? found : 'outside',
      );
    }
    // An event that names no directory, or too many, cannot be placed.
    if (seen.length === 0 || payload.directoriesTruncated) seen.push('outside');
    // Only a start the harness calls a new conversation begins a record.
    // One that names no source must show an empty transcript instead.
    const begins =
      payload.hookEventName === 'SessionStart' &&
      !payload.isSubagent &&
      (payload.source === 'startup' ||
        payload.source === 'clear' ||
        (payload.source === undefined &&
          transcriptIsEmpty(payload.transcriptPath)));
    if (!recordSessionScope(stateDirectory, payload.sessionId, seen, begins))
      log('scope-unrecorded', `session=${payload.sessionId.slice(0, 8)}`);
    if (
      payload.isSubagent &&
      !directoryAdmitted() &&
      !markSubagentOutside(stateDirectory, payload.sessionId)
    )
      log(
        'subagent-outside-unrecorded',
        `session=${payload.sessionId.slice(0, 8)}`,
      );
  }
  const kind: SessionEventKind | undefined =
    payload.hookEventName === children?.event
      ? 'stop'
      : HARNESS_ATTENTION[runtime].failedStop === 'stop-reason' &&
          payload.hookEventName === 'Stop' &&
          payload.reason === 'ERROR'
        ? 'stop-failed'
        : HOOK_EVENT_KINDS[payload.hookEventName];
  if (!kind) {
    log('ignored', `event=${payload.hookEventName}`);
    return { action: 'ignored', detail: payload.hookEventName };
  }
  if (payload.hookEventName === 'SubagentStop' && !payload.isSubagent) {
    log('ignored', 'missing child identity');
    return { action: 'ignored', detail: 'missing child identity' };
  }
  let codexParentId: string | undefined;
  let claudeSubagent:
    { parentId: string; agentId: string; childSessionId: string } | undefined;
  // A mid-turn Claude subagent tool call reports that its parent is still
  // working. It ships for the parent as a liveness-only event, so an
  // orchestrator waiting on long subagents does not age out of Console.
  let parentLiveness = false;
  // A block, or its answer, is applied to what is already stored.
  const attention = kind === 'blocked' || kind === 'heartbeat';
  if (payload.isSubagent) {
    const initialPayload = payload;
    const skipSubagent = () => {
      // Name the identities (when safe to print) so a skipped event can be
      // matched to a session instead of only to a timestamp.
      const tag = (id: string | undefined) =>
        id && isSafeIdentifier(id) ? id.slice(0, 8) : 'unsafe';
      log(
        'skipped-subagent',
        `parent=${tag(initialPayload.sessionId)} child=${tag(initialPayload.agentId)} event=${initialPayload.hookEventName}`,
      );
      return { action: 'skipped-subagent' as const };
    };
    if (children?.transcript === 'codex-rollout') {
      if (
        !payload.agentId ||
        !isSafeIdentifier(payload.agentId) ||
        !isSafeIdentifier(payload.sessionId) ||
        payload.agentId === payload.sessionId
      ) {
        return skipSubagent();
      }
      if (
        attention ||
        (kind === 'tool' &&
          readHookSessionState(stateDirectory, payload.sessionId)?.blocked
            ?.by === payload.agentId)
      ) {
        // The prompt shows in the parent's terminal, so the block, and the
        // approved tool call that ends it, are the parent's.
        parentLiveness = true;
      } else {
        // Codex hook session_id identifies the parent. Use only the explicit
        // child path or exact agent_id rollout lookup; the common transcript
        // is parent-owned.
        codexParentId = payload.sessionId;
        payload = {
          ...payload,
          sessionId: payload.agentId,
          transcriptPath: payload.agentTranscriptPath,
        };
      }
    } else if (
      children?.transcript === 'claude-sidechain' &&
      payload.hookEventName === children.event
    ) {
      const childSessionId = payload.agentId
        ? claudeSubagentSessionId(payload.sessionId, payload.agentId)
        : undefined;
      if (!childSessionId || !payload.agentId) {
        return skipSubagent();
      }
      claudeSubagent = {
        parentId: payload.sessionId,
        agentId: payload.agentId,
        childSessionId,
      };
      payload = {
        ...payload,
        sessionId: childSessionId,
        transcriptPath: resolveClaudeChildTranscriptPath(payload),
      };
    } else if (attention || (toolCallKeepsParentLive && kind === 'tool')) {
      // `session_id` already names the parent; keep it. A person answers a
      // subagent's prompt in the parent's terminal, whatever the harness.
      parentLiveness = true;
    } else {
      return skipSubagent();
    }
  }
  if (!isSafeIdentifier(payload.sessionId)) {
    log('ignored', 'unsafe session id');
    return { action: 'ignored', detail: 'unsafe session id' };
  }
  const sessionTag = payload.sessionId.slice(0, 8);

  let repo: { owner: string; name: string } | undefined;
  // The session itself now works outside the allowlist: report that it is
  // alive, and nothing about where or on what.
  let outside = false;
  if (config.runner) {
    repo = config.runner.repo;
  } else if (parentLiveness) {
    // A liveness-only event carries no repository or branch, and the
    // subagent may work in a checkout its parent never named. The parent's
    // own hook state, checked under the lock, is the admission. What the
    // subagent asks is text from where it works, so that must be admitted too.
    if (payload.blockAsk && !directoryAdmitted())
      payload = { ...payload, blockAsk: undefined };
  } else {
    repo = seenRepo;
    if (!directoryAdmitted()) {
      if (!payload.isSubagent)
        await markSessionOutside(stateDirectory, payload.sessionId, {
          kind,
          at: now,
          by: SESSION_ITSELF,
          interrupted: payload.hookEventName === 'Interrupt',
        });
      // What it asks, and that it waits, stays on this host. An `end` alone
      // introduces no session, and a host that lists nothing reports nothing.
      if (
        payload.isSubagent ||
        attention ||
        (config.repos.length === 0 && config.workspaces.length === 0) ||
        (kind === 'end' &&
          !readHookSessionState(stateDirectory, payload.sessionId))
      ) {
        log(
          'skipped-unlisted',
          `session=${sessionTag} event=${payload.hookEventName}`,
        );
        return { action: 'skipped-unlisted' };
      }
      outside = true;
      payload = {
        ...payload,
        cwd: undefined,
        model: undefined,
        blockAsk: undefined,
        asksOpenQuestion: undefined,
        stopFailureReason: undefined,
      };
    }
  }

  // Antigravity takes model context only from PreInvocation, which precedes
  // every model request. Runs outside the telemetry throttle.
  if (
    HARNESS_CONTEXT[runtime].afterTool === 'pre-invocation' &&
    !outside &&
    !payload.isSubagent &&
    !config.runner
  ) {
    if (payload.hookEventName === 'PostToolUse') {
      const { additionalContext } = await evaluateArtifactHook(rawStdin, {
        env: deps.env,
        homeDir: deps.homeDirectory,
        isAllowedCwd: () => true,
        spawnDetachedRegister: deps.spawnDetachedRegister,
      });
      if (additionalContext) {
        addPendingContext(stateDirectory, payload.sessionId, additionalContext);
      }
    } else if (
      payload.hookEventName === 'PreInvocation' &&
      (deps.stdout !== undefined || !process.stdout.isTTY)
    ) {
      const writeOutput = deps.stdout
        ? async (line: string) => {
            deps.stdout?.(line.trimEnd());
          }
        : undefined;
      await emitHookNotice(
        payload.sessionId,
        deps.env,
        writeOutput,
        takePendingContext(stateDirectory, payload.sessionId),
        injectStepsOutput,
      );
    }
  }

  // Platform-level delivered-artifact auto-publishing on Stop: when an
  // admitted workstation session's final message links local/sandbox files
  // (e.g. sandbox:/mnt/data/...), publish them detached to Outline + LCARS.
  if (kind === 'stop' && !outside && !payload.isSubagent && !config.runner) {
    const delivered = scheduleDeliveredArtifactPublish(rawStdin, {
      env: deps.env,
      homeDir: deps.homeDirectory,
      runtime,
      transcriptPath: payload.transcriptPath,
    });
    if (delivered.publishedPaths.length > 0) {
      log(
        'delivered-publish',
        `session=${sessionTag} scheduled files=${delivered.publishedPaths.length}`,
      );
    }
  }

  // The terminal lookup runs herdr-core, so it happens before the session
  // lock: a slow answer must not make the events queued behind this one give
  // up on the lock. The state it reads here only decides whether to ask; the
  // answer is merged into the state read under the lock.
  const herdrPaneLookup = await lookupHerdrPane(
    deps,
    config.runner,
    kind,
    readHookSessionState(stateDirectory, payload.sessionId),
    now,
  );

  // Async hooks (PostToolUse, Stop, SessionEnd) can overlap; the per-session
  // lock makes read-state → append → write-state atomic so no two events
  // share a `seq` and the spool order matches the sequence order.
  const lockPath = hookSessionLockPath(stateDirectory, payload.sessionId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (!(await acquireFileLock(lockPath, { waitMs: 5_000, staleMs: 30_000 }))) {
    log('ignored', `session=${sessionTag} lock busy`);
    return { action: 'ignored', detail: 'lock busy' };
  }
  let lockHeld = true;
  try {
    if (isHookFenced(stateDirectory)) {
      log('fenced', `session=${sessionTag} event=${payload.hookEventName}`);
      return { action: 'ignored', detail: 'fenced' };
    }
    const state = readHookSessionState(stateDirectory, payload.sessionId);
    // A session that shipped under a repository and then moved to a
    // workspace root or an unlisted checkout still reports that it is alive, or Console ages it out
    // and refuses its event subscriptions while it works (#3805). The event
    // carries no summary, so the flusher applies it on top of the stored doc
    // and the repository evidence that doc holds stays as it was.
    // Subagent children keep the skip: their events need a verified child
    // transcript.
    const observed = {
      kind,
      at: now,
      by: payload.agentId ?? SESSION_ITSELF,
      outside,
      ...(payload.durationMs !== undefined && {
        durationMs: payload.durationMs,
      }),
      ...(payload.stopFailureReason && {
        stopFailureReason: payload.stopFailureReason,
      }),
      // Nobody can answer a dispatched run, and a subagent has no prompt.
      asksOpenQuestion:
        payload.asksOpenQuestion === true &&
        !payload.isSubagent &&
        !config.runner,
      interrupted: payload.hookEventName === 'Interrupt',
    };
    if (parentLiveness && state?.outsideAt) {
      log('skipped-unlisted', `session=${sessionTag} parent outside`);
      return { action: 'skipped-unlisted' };
    }
    const openQuestion = openQuestionAfter(state, observed);
    const asksNow =
      openQuestion.openQuestionAt !== undefined &&
      openQuestion.openQuestionAt !== state?.openQuestionAt;
    // A question asked beside a prompt that stops the session waits behind it.
    if (
      (asksNow && state?.lastKind === 'blocked') ||
      !isCurrentEvent(state, observed)
    ) {
      if (state && (kind === 'heartbeat' || kind === 'prompt' || asksNow))
        writeHookSessionState(stateDirectory, {
          ...state,
          openQuestionAt: openQuestion.openQuestionAt,
          ...answeredAfter(state, observed),
          outsideAt: stillOutside(state, observed).outsideAt,
        });
      log('superseded', `session=${sessionTag} event=${payload.hookEventName}`);
      return { action: 'ignored', detail: 'superseded' };
    }
    // From outside, an event also says that the session exists, for the case
    // that nothing is stored: it started there, and any earlier event may
    // have been dropped from the spool. The flusher ignores it otherwise.
    const introduces = outside && kind !== 'end';
    if (parentLiveness && !state) {
      // Nothing stored for the parent to apply liveness on top of; never
      // start a summary-less parent from a child's tool call.
      log('skipped-subagent', `session=${sessionTag} no parent state`);
      return { action: 'skipped-subagent', detail: 'no parent state' };
    }
    if (parentLiveness && state?.lastKind === 'end') {
      // A child's tool call that lost the race with its parent's end must
      // not mark the ended parent live again.
      log('skipped-subagent', `session=${sessionTag} parent ended`);
      return { action: 'skipped-subagent', detail: 'parent ended' };
    }
    const livenessOnly =
      parentLiveness ||
      attention ||
      outside ||
      (!config.runner && !repo && state?.repoScoped === true);
    if (livenessOnly && payload.isSubagent && !parentLiveness) {
      log(
        'skipped-unlisted',
        `session=${sessionTag} event=${payload.hookEventName} repo-scoped`,
      );
      return { action: 'skipped-unlisted' };
    }
    // Liveness has its own, longer window so a busy subagent never takes
    // the window the parent's own summary-bearing events ship in.
    if (
      !asksNow &&
      (parentLiveness && !attention
        ? !shouldShipSubagentLiveness(state, now)
        : !shouldShipEvent(kind, state, now))
    ) {
      writeHookSessionState(stateDirectory, {
        version: 1,
        sessionId: payload.sessionId,
        runtime,
        seq: state?.seq ?? 0,
        ...(state?.lastShippedAt && { lastShippedAt: state.lastShippedAt }),
        ...(state?.lastLivenessAt && { lastLivenessAt: state.lastLivenessAt }),
        ...(state?.lastKind && { lastKind: state.lastKind }),
        ...(state?.blocked && { blocked: state.blocked }),
        ...openQuestion,
        ...answeredAfter(state, observed),
        ...stillOutside(state, observed),
        ...(state?.repoScoped && { repoScoped: true }),
        ...herdrPaneState(state),
        ...(state?.transcriptPath && { transcriptPath: state.transcriptPath }),
        updatedAt: now,
      });
      log('throttled', `session=${sessionTag}`);
      return { action: 'throttled' };
    }

    const transcriptPath = resolveTranscriptPath(deps, runtime, payload);
    // A subagent's event names its own file or says nothing about its
    // parent's, so only the session's own events set the path to follow.
    const ownTranscriptPath =
      !payload.isSubagent && !parentLiveness && transcriptPath
        ? path.resolve(transcriptPath)
        : state?.transcriptPath;
    const own =
      livenessOnly || payload.isSubagent
        ? undefined
        : reduceTranscript(
            deps,
            getTranscriptAdapter(agent),
            transcriptPath,
            payload.sessionId,
          );
    const reduced = livenessOnly
      ? undefined
      : payload.isSubagent
        ? claudeSubagent
          ? reduceClaudeChildTranscript(
              deps,
              transcriptPath,
              claudeSubagent.childSessionId,
              claudeSubagent.parentId,
              claudeSubagent.agentId,
            )
          : reduceCodexChildTranscript(
              () =>
                transcriptPath ? deps.readTranscriptLines(transcriptPath) : [],
              payload.sessionId,
              codexParentId,
            )
        : own?.summary;
    if (payload.isSubagent && !parentLiveness && !reduced) {
      log(
        'skipped-subagent',
        `session=${sessionTag} unverified child transcript`,
      );
      return {
        action: 'skipped-subagent',
        detail: 'unverified child transcript',
      };
    }
    const herdrPane = applyHerdrPaneLookup(
      state,
      herdrPaneLookup,
      kind,
      now,
      herdrPaneIsStale(deps, state),
    );
    let summary: SessionSummary | undefined = introduces
      ? {
          ...zeroSummary(agent, payload.sessionId, now, payload),
          host: config.host,
          ...(herdrPane.herdrPaneId && { herdrPaneId: herdrPane.herdrPaneId }),
        }
      : undefined;
    if (!livenessOnly && (reduced || kind !== 'end')) {
      const base =
        reduced ?? zeroSummary(agent, payload.sessionId, now, payload);
      const withHost: SessionSummary = {
        ...base,
        sessionId: payload.sessionId,
        agent,
        host: config.host,
        ...(payload.cwd && { cwd: payload.cwd }),
        ...(base.model === undefined &&
          payload.model && { model: payload.model }),
        repo,
      };
      // Branch evidence must be observed from the hook checkout. Never keep a
      // reducer-supplied branch when git resolution fails.
      delete withHost.branch;
      // The terminal is observed from the hook's own process, never read
      // from the transcript.
      delete withHost.herdrPaneId;
      if (herdrPane.herdrPaneId) withHost.herdrPaneId = herdrPane.herdrPaneId;
      const withGit = await applyGitContext(
        withHost,
        deps.resolveGitBranch,
        async () => repo,
      );
      // The reducer is deliberately unable to supply this identity. A missing
      // token, failed API read or unsupported installation token stays unknown.
      const githubActor =
        !config.runner &&
        agent === 'claude-code' &&
        payload.cwd &&
        withGit.branch
          ? await deps.resolveGithubActor?.().catch(() => undefined)
          : undefined;
      delete withGit.githubActor;
      // The transcript's worktree may lie inside a checkout this session
      // left; with no checkout of its own a host-scoped session keeps none.
      if (!repo) delete withGit.worktree;
      // A reducer can supply provider identity, never host checkout facts.
      const deliverables = { ...withGit.deliverables };
      delete deliverables.publicationCheckouts;
      // A workspace-admitted session has no checkout that vouches for what
      // its transcript names. Keep only PRs in allowlisted repositories and
      // drop the evidence that names no repository at all.
      if (!repo) {
        const listed = <T extends { repo: { owner: string; name: string } }>(
          prs: T[],
        ) => prs.filter((pr) => matchesRepoAllowlist(pr.repo, config.repos));
        deliverables.prNumbers = [];
        deliverables.commitShas = [];
        delete deliverables.branch;
        if (deliverables.qualifiedPRs)
          deliverables.qualifiedPRs = listed(deliverables.qualifiedPRs);
        if (deliverables.publicationCandidates)
          deliverables.publicationCandidates = listed(
            deliverables.publicationCandidates,
          );
      }
      const checkouts =
        githubActor &&
        payload.cwd &&
        !config.runner &&
        deliverables.claudeSessionId &&
        deliverables.publicationCandidates?.length
          ? await deps
              .resolvePublicationCheckouts?.(payload.cwd)
              .catch(() => undefined)
          : undefined;
      if (checkouts && githubActor && repo)
        deliverables.publicationCheckouts = checkouts.map((checkout) => ({
          ...checkout,
          repo,
          githubActor,
          observedAt: now,
        }));
      const workspacePlan = discoverWorkspacePlan(payload.cwd ?? withGit.cwd, {
        existingPlan: withGit.plan,
      });
      summary = applyAnnotationOverlays(stateDirectory, {
        ...withGit,
        ...(workspacePlan && { plan: workspacePlan }),
        deliverables,
        ...(githubActor && { githubActor }),
      });
    }

    // Claude Code runs a failed turn's hook beside its SessionEnd hook, so
    // either can be recorded first. A failure that comes second is added to
    // the end: the session must not read as idle again.
    // From outside the allowlist the failure ships as a plain stop, decided
    // only here so that its order against the end stays the same.
    const recordedKind =
      kind === 'stop-failed' && state?.lastKind === 'end'
        ? 'end'
        : kind === 'stop-failed' && outside
          ? 'stop'
          : kind;
    // `claude -p` can kill the failed turn's hook before it records anything,
    // but waits for SessionEnd, when the transcript already names the error.
    const stopFailureReason = outside
      ? undefined
      : kind === 'stop-failed'
        ? (payload.stopFailureReason ?? 'unknown')
        : kind === 'end' && state?.lastKind !== 'stop-failed'
          ? own?.turnFailure
          : undefined;
    const seq = (state?.seq ?? 0) + 1;
    const event: SessionEventV1 = {
      version: 1,
      eventId: deps.randomId(),
      seq,
      occurredAt: now,
      host: config.host,
      agent,
      sessionId: payload.sessionId,
      kind: recordedKind,
      runtime: {
        name: agent,
        hookEvent: payload.hookEventName,
        clientVersion: HOOK_CLIENT_VERSION,
      },
      ...(summary && { summary }),
      ...(introduces && { introduces }),
      ...(kind === 'blocked' && {
        blocked: {
          reason: payload.blockReason ?? 'unknown',
          ...sinceAboveQuestion(state, now),
          ...(payload.blockAsk && { ask: payload.blockAsk }),
        },
      }),
      ...(kind !== 'blocked' &&
        openQuestionBlock(
          openQuestion.openQuestionAt,
          asksNow ? payload.blockAsk : undefined,
        )),
      ...(stopFailureReason && { stopFailure: { reason: stopFailureReason } }),
      // A liveness-only event has no summary to carry the terminal, so a
      // session resumed in another pane would keep the stored one.
      ...(livenessOnly &&
        herdrPaneLookup &&
        herdrPaneLookup.status !== 'unknown' && {
          herdrPane: {
            ...(herdrPane.herdrPaneId && { paneId: herdrPane.herdrPaneId }),
          },
        }),
      ...(config.runner && { runner: config.runner }),
    };
    appendToSpool(spoolPath(stateDirectory), event);
    writeHookSessionState(stateDirectory, {
      version: 1,
      sessionId: payload.sessionId,
      seq,
      // Summary-less, so it must not take the summaries' throttle window.
      ...(parentLiveness || attention
        ? {
            ...(state?.lastShippedAt && {
              lastShippedAt: state.lastShippedAt,
            }),
            lastLivenessAt: now,
          }
        : { lastShippedAt: now }),
      runtime,
      lastKind: recordedKind,
      ...(kind === 'blocked' && { blocked: { at: now, by: observed.by } }),
      ...openQuestion,
      ...answeredAfter(state, observed),
      ...stillOutside(state, observed),
      // Only a summary carries the repository to the stored doc.
      ...(((repo && !livenessOnly) || state?.repoScoped) && {
        repoScoped: true,
      }),
      ...herdrPane,
      ...(ownTranscriptPath && { transcriptPath: ownTranscriptPath }),
      updatedAt: now,
    });
    log(
      'spooled',
      `session=${sessionTag} kind=${recordedKind} seq=${seq}${livenessOnly ? ' liveness-only' : ''}`,
    );
    // The flusher marks delivery under this same lock; release it first so
    // an inline flush cannot wait on its own hook.
    releaseFileLock(lockPath);
    lockHeld = false;
    if (inline) {
      await deps.runFlusher();
    } else if (config.writer) {
      // Spool-only clients have no destination for an automatic flush.
      try {
        deps.spawnFlusher();
      } catch {
        log('flusher-spawn-failed');
      }
    }
    return { action: 'spooled', detail: `${recordedKind} seq=${seq}` };
  } finally {
    if (lockHeld) releaseFileLock(lockPath);
  }
}

async function isArtifactCwdAdmitted(
  deps: HookCommandDependencies,
  cwd: string,
): Promise<boolean> {
  const config = loadHookClientConfig({
    homeDirectory: deps.homeDirectory,
    env: deps.env,
    hostname: deps.hostname,
  });
  if (config.runner) return false;
  const repo = await deps.resolveGitRepo(cwd, config.repos);
  if (repo) return matchesRepoAllowlist(repo, config.repos);
  return (
    matchesWorkspaceAllowlist(cwd, config.workspaces) &&
    !deps.isInsideGitCheckout(cwd)
  );
}

/**
 * Telemetry commands fail open and keep stdout silent. Only the synchronous
 * notice hook returns informational context to the harness.
 */
export async function executeHookCommand(
  argv: readonly string[],
  deps: HookCommandDependencies,
): Promise<HookCommandResult> {
  const [subcommand, ...rest] = argv;
  try {
    if (subcommand === 'notice') {
      if (process.stdout.isTTY) return { action: 'ignored' };
      const rawStdin = await deps.readStdin();
      const payload = parseHookPayload(rawStdin);
      if (
        payload?.hookEventName !== 'PostToolUse' ||
        payload.isSubagent ||
        !isSafeIdentifier(payload.sessionId)
      ) {
        return { action: 'ignored' };
      }
      const artifactResult = await evaluateArtifactHook(rawStdin, {
        env: deps.env,
        homeDir: deps.homeDirectory,
        isAllowedCwd: (cwd) => isArtifactCwdAdmitted(deps, cwd),
      });
      await emitHookNotice(
        payload.sessionId,
        deps.env,
        undefined,
        artifactResult.additionalContext,
      );
      return { action: 'notice' };
    }
    if (isHookRuntime(subcommand)) {
      const inline = rest.includes('--inline');
      const fallbackEventName = rest.find((arg) => !arg.startsWith('--'));
      return subcommand === 'opencode'
        ? await handleOpencodeHook(deps, inline)
        : await handleRuntimeHook(deps, subcommand, inline, fallbackEventName);
    }
    if (subcommand === 'flush') {
      await deps.runFlusher();
      return { action: 'flushed' };
    }
    deps.stderr(HOOK_CLI_USAGE);
    return { action: 'usage' };
  } catch (error) {
    appendHookLog(
      stateDirectoryFor(deps),
      `${deps.now().toISOString()} ${subcommand ?? ''} crashed ${(error as Error).message}`,
    );
    return { action: 'ignored', detail: 'crashed' };
  }
}
