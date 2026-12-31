import { logger } from '@agent-lcars/logging';
import {
  applySessionTitleOverlay,
  buildSessionWrite,
  getTranscriptAdapter,
  resumeObjectPath,
  RUNNER_CAPTURE_AGENTS,
  runnerWatchRoots,
  SessionAgent,
  SessionStatusAnnotationV1,
  SessionSummary,
  type TranscriptArchive,
  transcriptArchiveExpiry,
  transcriptArchiveTime,
  transcriptFolderPath,
  transcriptObjectPath,
} from '@agent-lcars/telemetry';
import * as fs from 'fs';

import { exportAntigravityConversation } from './antigravity-conversation';
import { reduceCodexChildTranscript } from './codex-child-transcript';
import { discoverAcrossRoots, discoverTranscriptFiles } from './discover';
import { resolveGitBranch as defaultResolveGitBranch } from './git-branch';
import { applyGitContext } from './git-context';
import { resolveGitRepo as defaultResolveGitRepo } from './git-repo';
import {
  captureOpenCodeExports as defaultCaptureOpenCodeExports,
  CaptureOpenCodeExportsOptions,
  CaptureOpenCodeExportsResult,
} from './opencode-export-capture';
import { RunnerConfig } from './runner-config';
import {
  loadRunnerSecrets,
  redactSecretBytes,
  redactSecrets,
} from './runner-secrets';
import {
  readSessionStatusOverlay as defaultReadSessionStatusOverlay,
  readSessionTitleOverlay as defaultReadSessionTitleOverlay,
  SessionStatusDirectoryRead,
} from './session-title-annotation-source';
import { SessionStore } from './store';
import {
  type CompanionFile,
  discoverToolResults as defaultDiscoverToolResults,
  sessionIdFromTranscriptPath,
} from './transcript-file';
import {
  removeTranscript as defaultRemoveTranscript,
  uploadTranscript as defaultUploadTranscript,
  UploadTranscriptOptions,
} from './transcript-upload';
import { discoverWorkspacePlan } from './workspace-plan';

/**
 * Emits a GitHub Actions `::warning::` workflow command so a failed
 * transcript upload or session upsert surfaces in the Actions UI instead of
 * requiring someone to open this step's raw log (agent-lcars#352 — a WIF
 * grant silently rejected every sprinkles-repo telemetry write for months
 * because the failure never showed up anywhere but plain step output).
 * Only fires under `GITHUB_ACTIONS=true` (unset in local/test runs) and
 * deliberately writes straight to stdout rather than through `logger.warn`
 * — the structured/JSON logging mode `@agent-lcars/logging` can switch to would
 * bury the `::warning::` prefix Actions parses for annotations. `%`/CR/LF
 * are escaped per Actions' workflow-command format so a multi-line error
 * message can't break the single-line annotation.
 */
function annotateWarning(message: string): void {
  if (process.env['GITHUB_ACTIONS'] !== 'true') {
    return;
  }
  const escaped = message
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
  console.log(`::warning::${escaped}`);
}

export interface FinalizeSidecarOptions {
  config: RunnerConfig;
  store: SessionStore;
  /** Test-only injection points, mirrored from `StartSidecarOptions`. */
  discover?: (rootPath: string, allowlist: string[]) => string[];
  readFile?: (filePath: string) => string;
  /** Test-only injection point for Claude Code's companion files. */
  discoverToolResults?: (transcriptFile: string) => CompanionFile[];
  readCompanion?: (filePath: string) => Buffer;
  now?: () => Date;
  resolveGitBranch?: (cwd: string) => Promise<string | undefined>;
  resolveGitRepo?: (
    cwd: string,
  ) => Promise<{ owner: string; name: string } | undefined>;
  uploadTranscript?: (options: UploadTranscriptOptions) => Promise<void>;
  removeTranscript?: typeof defaultRemoveTranscript;
  /** Test-only injection point; production reads the Pod's own credentials
   * with `loadRunnerSecrets`. */
  secrets?: readonly string[];
  captureOpenCodeExports?: (
    options: CaptureOpenCodeExportsOptions,
  ) => CaptureOpenCodeExportsResult | Promise<CaptureOpenCodeExportsResult>;
  /** Test-only injection point — production callers (main.ts) never set
   * this; finalize uses
   * the real `readSessionStatusOverlay` (real `fs`) by default. */
  readSessionStatusOverlay?: (
    stateDirectory: string,
    sessionIds: Iterable<string>,
  ) => SessionStatusDirectoryRead;
  /** Test-only injection point, mirrored from `readSessionStatusOverlay`
   * above — production callers never set this. */
  readSessionTitleOverlay?: (
    stateDirectory: string,
    sessionIds: Iterable<string>,
  ) => ReturnType<typeof defaultReadSessionTitleOverlay>;
}

/**
 * One-shot finalize pass for a runner (issue-agent) session (issue #24),
 * run once the provider has exited: this reduces each discovered transcript exactly
 * once, archives its raw content to `config.archiveBucket` (the runner
 * container is destroyed on job exit, so this is the session's only chance
 * to survive as more than a Firestore summary), and upserts a final
 * `ended` doc pointing at it via `transcriptGcsUri`.
 *
 * Liveness is hardcoded to `'ended'`: by the time QueueExecutor finalization
 * runs, the provider has completed, so the process this session's transcript
 * belonged to is unconditionally gone.
 *
 * Reads BOTH overlay channels only for the session IDs reduced from the
 * current transcript, matching the live sidecar's bounded lookup.
 *
 * #1289 wired only the status channel here, on the reasoning that a merge
 * write leaves an omitted `title` as the last live tick left it. That
 * premise was false and #1293 caught it in production: `buildSessionDoc`
 * emits `...(summary.title && { title })`, and the summary this pass hands
 * it is the pristine reducer output carrying the transcript's GENERATED
 * title. So this write does not omit `title` — it includes the generated
 * one and overwrites whatever a declared-title tick had applied. Title is
 * omitted only when the transcript yields none, which is the rare case;
 * the reasoning described the exception and shipped it as the rule.
 *
 * A dispatched agent that declared a title therefore lost it at job end,
 * while its status survived. Both channels are joined here now, and
 * neither depends on tick timing: a title declared after the last `live`
 * tick still lands, which it must, because a feature that works only when
 * the agent speaks early enough is not working.
 *
 * Status additionally has no free ride: `buildSessionWrite`
 * unconditionally REQUESTS A CLEAR of `status`/`statusUpdatedAt` whenever
 * a summary carries no status (see that function's own doc comment), so a
 * finalize pass that never joined it would blank a status declared moments
 * before job end.
 *
 * Fails soft throughout, per-transcript and per-session: one broken read,
 * reduce, upload, or upsert must never stop the others from shipping, and
 * this function itself never throws.
 */
export async function finalizeSidecar(
  options: FinalizeSidecarOptions,
): Promise<void> {
  const { config, store } = options;
  const discover = options.discover ?? discoverTranscriptFiles;
  // Every transcript and export is read through this one redacting reader,
  // so neither the archived objects nor the summaries reduced from them can
  // carry a credential this Pod holds (jlapenna/homelab#4683). The secrets
  // are read after the provider has exited, so a rotated token is current.
  const secrets = options.secrets ?? loadRunnerSecrets();
  const readRaw =
    options.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const readFile = (p: string): ReadTranscript => {
    const raw = readRaw(p);
    return {
      content: redactSecrets(raw, secrets),
      sourceBytes: Buffer.byteLength(raw),
    };
  };
  const readCompanion =
    options.readCompanion ?? ((p: string) => fs.readFileSync(p));
  const captures = new Map<string, string | undefined>();
  const resolveGitBranch = options.resolveGitBranch ?? defaultResolveGitBranch;
  const resolveGitRepo = options.resolveGitRepo ?? defaultResolveGitRepo;
  const uploadTranscript = options.uploadTranscript ?? defaultUploadTranscript;
  const readStatusOverlay =
    options.readSessionStatusOverlay ?? defaultReadSessionStatusOverlay;
  // Unset means skip entirely — `config.sessionStateDir`
  // is always set for real runner-mode callers (see `runner-config.ts`),
  // so this only ever stays `undefined` for a test fixture that
  // deliberately omits it. A configured-but-nonexistent directory (a
  // container the CLI never wrote in) is a DIFFERENT, always-fail-soft
  // case handled one layer down: `readSessionStatusOverlay` itself catches
  // ENOENT/EACCES/etc. and reports `available: false` rather than
  // throwing (see `session-title-annotation-source.ts`), so this call
  // never needs its own try/catch.
  const readTitleOverlay =
    options.readSessionTitleOverlay ?? defaultReadSessionTitleOverlay;
  if (
    !config.gooseTranscriptsDir &&
    (!options.discover || options.captureOpenCodeExports)
  ) {
    const captureOpenCodeExports =
      options.captureOpenCodeExports ?? defaultCaptureOpenCodeExports;
    try {
      await captureOpenCodeExports({
        workspaceDir: config.opencodeWorkspaceDir,
        onCaptured: (file, full) => captures.set(file, full),
        exportsDir: config.opencodeExportsDir,
        lastMessageFile: config.opencodeLastMessageFile,
        resolvedModel: config.opencodeResolvedModel,
      });
    } catch (error) {
      logger.warn(
        'agent-lcars-telemetry-watcher: final OpenCode capture failed; continuing with existing transcript files',
        error,
      );
    }
  }
  // The single runner-mode watch-root contract (@agent-lcars/telemetry,
  // #645). Before #645 this was a second, hand-copied array that had to
  // mirror the (since retired) live sidecar's roots; finalize is the
  // authoritative last write, so a root a live writer saw but this pass
  // didn't would leave that session stuck on its final `live`/`idle`
  // snapshot, never marked `ended` and never given a transcriptGcsUri —
  // importing one definition instead of two hand-copies makes that drift
  // structurally impossible rather than merely commented against.
  const discovered = discoverAcrossRoots(
    runnerWatchRoots({
      claudeProjectsDir: config.claudeProjectsDir,
      codexSessionsDir: config.codexSessionsDir,
      opencodeExportsDir: config.opencodeExportsDir,
      piAgentDir: config.piAgentDir,
      gooseTranscriptsDir: config.gooseTranscriptsDir,
      ...(config.antigravityBrainDir && {
        antigravityBrainDir: config.antigravityBrainDir,
      }),
    }),
    discover,
  );

  // Counts sessions actually reduced (not just files discovered) across
  // every watch root, so the zero-shipped check below fires whenever this
  // run produced no telemetry for any reason, not only a missing root — see
  // that check's own comment.
  let shippedCount = 0;

  for (const { file, root } of discovered) {
    // Discovery can also find scratch files left over from an earlier pass.
    if (root.adapter === 'opencode' && !captures.has(file)) continue;
    const adapter = getTranscriptAdapter(root.adapter);
    if (!adapter) {
      continue;
    }

    let read: ReadTranscript;
    try {
      read = readFile(file);
    } catch (error) {
      logger.warn(
        `agent-lcars-telemetry-watcher: finalize failed to read transcript ${file}, skipping`,
        error,
      );
      continue;
    }

    const archiveDeps: ArchiveDeps = {
      config,
      store,
      uploadTranscript,
      removeTranscript: options.removeTranscript ?? defaultRemoveTranscript,
      file,
      sourceBytes: read.sourceBytes,
      fullExport: captures.get(file),
      readFile,
      companions:
        root.adapter === 'claude-code'
          ? (options.discoverToolResults ?? defaultDiscoverToolResults)(file)
          : [],
      readCompanion: (p) => redactSecretBytes(readCompanion(p), secrets),
      secrets,
      now: options.now?.() ?? new Date(),
    };

    let summaries: SessionSummary[] = [];
    let reduceError: unknown;
    try {
      summaries = adapter.reduce(read.content.split('\n'), file);
    } catch (error) {
      reduceError = error;
    }
    if (summaries.length === 0) {
      const sessionId = sessionIdFromTranscriptPath(root.adapter, file);
      if (!sessionId || read.content.trim() === '') continue;
      const message = `agent-lcars-telemetry-watcher: finalize could not reduce transcript ${file}; archiving it as session ${sessionId}`;
      logger.warn(message, reduceError);
      annotateWarning(message);
      try {
        const shipped = await finalizeUnreduced(
          sessionId,
          read.content,
          root.adapter,
          archiveDeps,
        );
        if (shipped) shippedCount++;
      } catch (error) {
        logger.warn(
          `agent-lcars-telemetry-watcher: finalize failed to archive session ${sessionId}, skipping`,
          error,
        );
      }
      continue;
    }

    const sessionIds = summaries.map((summary) => summary.sessionId);
    const statusAnnotations = config.sessionStateDir
      ? readStatusOverlay(config.sessionStateDir, sessionIds).annotations
      : undefined;
    const titleOverlay = config.sessionStateDir
      ? readTitleOverlay(config.sessionStateDir, sessionIds)
      : undefined;

    for (const summary of summaries) {
      try {
        const shipped = await finalizeSummary(
          summary,
          read.content,
          root.adapter,
          {
            ...archiveDeps,
            resolveGitBranch,
            resolveGitRepo,
            statusAnnotations,
            titleOverlay,
          },
        );
        if (shipped) shippedCount++;
      } catch (error) {
        const message = `agent-lcars-telemetry-watcher: finalize failed to build session ${summary.sessionId} from ${file}, skipping`;
        logger.warn(message, error);
        annotateWarning(`${message}: ${error}`);
      }
    }
  }

  if (shippedCount === 0) {
    // Bug 2 (agent-lcars#645): before this check, a run whose agent has no
    // registered runner-mode watch root/adapter — OpenCode today, see
    // RUNNER_CAPTURE_AGENTS — authenticated telemetry, started and stopped
    // the sidecar, and both steps reported success, while shipping zero
    // session docs with no warning anywhere. This pass has no reliable way
    // to know which provider invocation produced it (runnerWatchRoots is
    // deliberately agent-agnostic — see its own doc comment), so this fires
    // for ANY zero-session finalize pass, not only OpenCode's: a genuinely
    // idle Claude/Codex run is rare enough that the extra visibility is
    // worth having there too, and it costs nothing when it's a false
    // positive (see annotateWarning above).
    const message =
      `agent-lcars-telemetry-watcher: finalize discovered zero sessions across every configured watch root (run ${config.runId ?? 'unknown'}) — this run's telemetry did not ship. ` +
      `Runner mode has capture paths for ${RUNNER_CAPTURE_AGENTS.join(', ')}; a zero-session pass means no supported session was materialized or discovered.`;
    logger.warn(message);
    annotateWarning(message);
  }
}

interface ReadTranscript {
  /** The file with secrets removed. */
  content: string;
  /** Its size before that. */
  sourceBytes: number;
}

interface ArchiveDeps {
  config: RunnerConfig;
  store: SessionStore;
  uploadTranscript: (options: UploadTranscriptOptions) => Promise<void>;
  removeTranscript: typeof defaultRemoveTranscript;
  file: string;
  sourceBytes: number;
  fullExport: string | undefined;
  readFile: (filePath: string) => ReadTranscript;
  companions: readonly CompanionFile[];
  readCompanion: (filePath: string) => Buffer;
  secrets: readonly string[];
  now: Date;
}

interface ArchivedTranscript {
  transcriptGcsUri?: string;
  resumeGcsUri?: string;
  transcriptArchive?: TranscriptArchive;
}

/** Uploads every file of one session. A failed upload is reported and leaves
 * out what it affects. `deleted` when the operator deleted the transcript, also
 * while it was uploading: nothing stays stored. */
async function archiveTranscript(
  session: Pick<
    SessionSummary,
    'sessionId' | 'lastActivityAt' | 'parentSessionId'
  >,
  content: string,
  adapter: SessionAgent,
  deps: ArchiveDeps,
): Promise<ArchivedTranscript | 'deleted'> {
  const { config, store } = deps;
  if (await store.isTranscriptDeleted(session.sessionId)) return 'deleted';
  const bucket = config.archiveBucket;
  if (!bucket) return {};
  const objects: string[] = [];
  const key = { runId: config.runId, adapter, sessionId: session.sessionId };
  const customTime = transcriptArchiveTime(session.lastActivityAt, deps.now);
  let bytes = 0;
  let sourceBytes = deps.sourceBytes;
  const upload = async (
    object: string,
    contents: string | Buffer,
    contentType?: string,
  ) => {
    await deps.uploadTranscript({
      projectId: config.firestoreProjectId,
      bucket,
      object,
      contents,
      customTime,
      ...(contentType && { contentType }),
    });
    objects.push(object);
    bytes += Buffer.byteLength(contents);
    return `gs://${bucket}/${object}`;
  };
  const report = (message: string, error?: unknown) => {
    logger.warn(message, error);
    annotateWarning(error === undefined ? message : `${message}: ${error}`);
  };

  let transcriptGcsUri: string | undefined;
  let resumeGcsUri: string | undefined;
  if (adapter === 'opencode' && deps.fullExport) {
    try {
      const full = deps.readFile(deps.fullExport);
      resumeGcsUri = await upload(
        resumeObjectPath(key),
        full.content,
        'application/json',
      );
      transcriptGcsUri = resumeGcsUri;
      sourceBytes = full.sourceBytes;
    } catch {
      report(
        `agent-lcars-telemetry-watcher: full OpenCode archive failed for ${session.sessionId}, falling back to metadata`,
      );
    }
  }
  if (!transcriptGcsUri) {
    try {
      transcriptGcsUri = await upload(transcriptObjectPath(key), content);
    } catch (error) {
      report(
        `agent-lcars-telemetry-watcher: finalize failed to upload transcript for session ${session.sessionId}, shipping doc without transcriptGcsUri`,
        error,
      );
      return {};
    }
  }
  if (
    adapter === 'antigravity' &&
    config.antigravityBrainDir &&
    !session.parentSessionId
  ) {
    try {
      resumeGcsUri = await upload(
        resumeObjectPath(key),
        exportAntigravityConversation({
          brainDir: config.antigravityBrainDir,
          conversationId: session.sessionId,
          transcript: content,
          secrets: deps.secrets,
        }),
        'application/json',
      );
    } catch (error) {
      report(
        `agent-lcars-telemetry-watcher: Antigravity conversation archive failed for ${session.sessionId}; this session cannot be resumed`,
        error,
      );
    }
  }
  const folder = transcriptFolderPath(key);
  for (const companion of deps.companions) {
    try {
      await upload(
        `${folder}${companion.name}`,
        deps.readCompanion(companion.file),
        companion.name.endsWith('.json')
          ? 'application/json'
          : 'text/plain; charset=utf-8',
      );
    } catch (error) {
      report(
        `agent-lcars-telemetry-watcher: finalize failed to upload ${companion.name} for session ${session.sessionId}`,
        error,
      );
    }
  }
  if (await store.isTranscriptDeleted(session.sessionId)) {
    for (const object of objects) {
      try {
        await deps.removeTranscript({
          projectId: config.firestoreProjectId,
          bucket,
          object,
        });
      } catch (error) {
        report(
          `agent-lcars-telemetry-watcher: ${object} was uploaded while its session was deleted and could not be removed; repeat lcars session delete`,
          error,
        );
      }
    }
    return 'deleted';
  }
  return {
    transcriptGcsUri,
    ...(resumeGcsUri && { resumeGcsUri }),
    transcriptArchive: {
      status: 'available',
      mainFile: transcriptGcsUri,
      folder: `gs://${bucket}/${folder}`,
      bytes,
      sourceBytes,
      uploadedAt: deps.now.toISOString(),
      expiresAt: transcriptArchiveExpiry(customTime),
    },
  };
}

/** Archives a transcript the adapter could not read, so a changed file format
 * does not lose the session. Its entry gets placeholders only when hooks
 * never created one. */
async function finalizeUnreduced(
  sessionId: string,
  content: string,
  adapter: SessionAgent,
  deps: ArchiveDeps,
): Promise<boolean> {
  const { config, store, now } = deps;
  if (!config.repo) {
    logger.warn(
      `agent-lcars-telemetry-watcher: no repository is known for session ${sessionId}; not archiving it`,
    );
    return false;
  }
  let lastActivityAt = now.toISOString();
  try {
    lastActivityAt = fs.statSync(deps.file).mtime.toISOString();
  } catch {
    // The upload time stands in.
  }
  const archived = await archiveTranscript(
    { sessionId, lastActivityAt },
    content,
    adapter,
    deps,
  );
  if (archived === 'deleted' || !archived.transcriptGcsUri) return false;
  const write = buildSessionWrite(
    {
      sessionId,
      source: 'issue-agent',
      agent: adapter,
      startedAt: lastActivityAt,
      lastActivityAt,
      turns: 0,
      toolCallCounts: {},
      tokens: {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      deliverables: { prNumbers: [], commitShas: [] },
    },
    'ended',
    {
      runId: config.runId,
      intentId: config.intentId,
      issueNumber: config.issueNumber,
      repo: config.repo,
      // Only Antigravity's own database export can be resumed. Naming any
      // other unread transcript here would offer it to the next run, which
      // refuses to start from it.
      ...(archived.resumeGcsUri && {
        transcriptGcsUri: archived.transcriptGcsUri,
        resumeGcsUri: archived.resumeGcsUri,
      }),
      transcriptArchive: archived.transcriptArchive,
    },
  );
  await store.upsertSession({ ...write, transcriptOnly: true });
  return true;
}

async function finalizeSummary(
  summary: SessionSummary,
  rawContent: string,
  adapter: SessionAgent,
  deps: ArchiveDeps & {
    resolveGitBranch: (cwd: string) => Promise<string | undefined>;
    resolveGitRepo: (
      cwd: string,
    ) => Promise<{ owner: string; name: string } | undefined>;
    /** One status-overlay read, shared across every summary this finalize
     * pass ships — see `finalizeSidecar`'s own read of this, and
     * `undefined` when `config.sessionStateDir` was unset there. */
    statusAnnotations?: ReadonlyMap<string, SessionStatusAnnotationV1>;
    titleOverlay?: ReturnType<typeof defaultReadSessionTitleOverlay>;
  },
): Promise<boolean> {
  const { config, store } = deps;
  const archived = await archiveTranscript(summary, rawContent, adapter, deps);
  if (archived === 'deleted') return false;
  const { transcriptGcsUri, resumeGcsUri, transcriptArchive } = archived;

  if (adapter === 'codex' && summary.parentSessionId) {
    const owned = reduceCodexChildTranscript(
      () => rawContent.split('\n'),
      summary.sessionId,
      summary.parentSessionId,
    );
    // Keep the child's exact archive even if verified child usage is missing.
    // A fork's inherited transcript cannot establish its own spend or deliverables.
    if (!owned) return false;
    summary = owned;
  }
  if (adapter === 'pi' && config.opencodeResolvedModel)
    summary.resolvedModel = config.opencodeResolvedModel;
  const finalSummary = await applyGitContext(
    summary,
    deps.resolveGitBranch,
    deps.resolveGitRepo,
  );
  const workspacePlan = discoverWorkspacePlan(finalSummary.cwd, {
    existingPlan: finalSummary.plan,
  });
  if (workspacePlan) {
    finalSummary.plan = workspacePlan;
  }

  // Issue #1289: join the session-status overlay straight onto
  // `finalSummary` (never back onto `summary` — this is a one-shot pass
  // with no last-good/pristine distinction to preserve). Absence (no
  // `config.sessionStateDir`, an unreadable/nonexistent directory, or no
  // final file for this session) leaves `finalSummary` exactly as
  // `applyGitContext` produced it — carrying no `status` — which is what
  // makes `buildSessionWrite` request the field's deletion below,
  // unconditionally and without a separate branch (see that function's own
  // doc comment). That is correct here too: a session that never declared
  // a status, or whose declaration this pass couldn't read, should not
  // retain a stale one in the `ended` doc either.
  // #1293: apply the title overlay too. This write CARRIES `title` (buildSessionDoc emits it whenever the
  // summary has one), so leaving it to merge semantics overwrote a declared
  // title with the transcript's generated one. Applied to `finalSummary`,
  // never back onto `summary`, matching the status join below.
  const finalSummaryWithTitle = deps.titleOverlay
    ? applySessionTitleOverlay(finalSummary, {
        declared: deps.titleOverlay.declared.annotations.get(summary.sessionId),
      })
    : finalSummary;

  const statusAnnotation = deps.statusAnnotations?.get(summary.sessionId);
  const summaryWithStatus = statusAnnotation
    ? {
        ...finalSummaryWithTitle,
        status: statusAnnotation.status,
        statusUpdatedAt: statusAnnotation.updatedAt,
      }
    : finalSummaryWithTitle;

  const write = buildSessionWrite(summaryWithStatus, 'ended', {
    runId: config.runId,
    intentId: config.intentId,
    issueNumber: config.issueNumber,
    repo: config.repo,
    // Same override the sidecar applies (see runner.ts) — this is the
    // authoritative last write, so it must agree with the live snapshots
    // rather than flipping a Codex session back to `cli` at the end.
    forceSource: 'issue-agent',
    ...(transcriptGcsUri && { transcriptGcsUri }),
    ...(resumeGcsUri && { resumeGcsUri }),
    ...(transcriptArchive && { transcriptArchive }),
  });

  try {
    // Only finalization knows whether this run archived successfully.
    // An ordinary lifecycle event with no URI must preserve the archive.
    if (adapter === 'opencode' && !resumeGcsUri) {
      await store.upsertSession({
        doc: write.doc,
        clearFields: transcriptGcsUri
          ? [...write.clearFields, 'resumeGcsUri']
          : [
              ...write.clearFields,
              'resumeGcsUri',
              'transcriptGcsUri',
              'renderable',
              'transcriptArchive',
            ],
      });
    } else if (adapter === 'antigravity' && !resumeGcsUri) {
      await store.upsertSession({
        doc: write.doc,
        clearFields: [...write.clearFields, 'resumeGcsUri'],
      });
    } else {
      await store.upsertSession(write);
    }
    logger.info(
      `agent-lcars-telemetry-watcher: finalized session ${summary.sessionId} (run ${config.runId ?? 'unknown'})${
        transcriptGcsUri ? ` with transcript at ${transcriptGcsUri}` : ''
      }`,
    );
    return true;
  } catch (error) {
    const message = `agent-lcars-telemetry-watcher: finalize failed to upsert session ${summary.sessionId}`;
    logger.warn(message, error);
    annotateWarning(`${message}: ${error}`);
    return false;
  }
}
