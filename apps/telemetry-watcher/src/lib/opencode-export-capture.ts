import { DatabaseSync } from 'node:sqlite';

import { logger } from '@agent-lcars/logging';
import { asRecord, isSafeIdentifier } from '@agent-lcars/telemetry';
import { spawn } from 'child_process';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { z } from 'zod';

import { extractLastAssistantText } from './opencode-last-message';

/** OpenCode 2's `session list` scopes to `process.cwd()`'s project and
 * defaults `--max-count` to 100 when omitted. Pass an explicit high count
 * (`LIST_MAX_COUNT`) and spawn in `workspaceDir` when present on disk;
 * `LIST_MAX_BYTES` bounds sidecar memory. */
const LIST_MAX_COUNT = 10_000;
const LIST_MAX_BYTES = 16 * 1024 * 1024;
const EXPORT_MAX_BYTES = 32 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 10_000;

interface CommandOptions {
  timeout: number;
  maxBytes: number;
  cwd?: string;
}

interface CaptureLimitsOverride {
  /** Test seam; production always uses OPENCODE_CAPTURE_LIMITS.timeoutMs. */
  timeoutMs?: number;
  /** Test seam; production always uses OPENCODE_CAPTURE_LIMITS.exportBytes. */
  exportBytes?: number;
}

export type RunOpenCode = (
  args: string[],
  options: CommandOptions,
) => string | Promise<string>;

export type RunOpenCodeToFile = (
  args: string[],
  outputPath: string,
  options: CommandOptions,
) => void | Promise<void>;

export interface CaptureOpenCodeExportsOptions {
  workspaceDir: string;
  exportsDir: string;
  /** Only files committed by this pass are eligible for finalization. */
  onCaptured?: (summaryFile: string, fullExport?: string) => void;
  runOpenCode?: RunOpenCode;
  runOpenCodeToFile?: RunOpenCodeToFile;
  /** Pre-resolved executable test seam. Production resolves only trusted
   * installation locations and fails closed when none passes validation. */
  opencodeExecutable?: string;
  limits?: CaptureLimitsOverride;
  /** Well-known file `direct-runner.sh` points its shared `LAST_MESSAGE_FILE`
   * at for the OpenCode pipeline (issue #1784). When set, this pass writes
   * the last assistant text part of the most recently updated matching
   * session's raw export here -- the same file Claude's `--print` and
   * Codex's `--output-last-message` populate directly, now populated from
   * the sidecar's own structured export instead of scraped terminal output.
   * Unset means skip entirely: only
   * the one-shot `finalize` pass, run once after the provider exits, knows
   * the run is actually over. */
  lastMessageFile?: string;
  /** Physical backend selected by LiteLLM for this OpenCode run. */
  resolvedModel?: string;
}

export interface CaptureOpenCodeExportsResult {
  status: 'ok' | 'cli-unavailable' | 'list-failed';
  selected: number;
  exported: number;
  failed: number;
}

interface ListedSession {
  id: string;
  directory: string;
  updated: number;
}

const CHILD_ENV_ALLOWLIST = [
  'HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TZ',
] as const;

function commandUnavailable(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: 'ENOENT' });
}

function trustedNode(
  candidate: string,
  expectedUid: number,
  type: 'file' | 'directory',
): boolean {
  try {
    const stat = fs.lstatSync(candidate);
    return (
      !stat.isSymbolicLink() &&
      (type === 'file' ? stat.isFile() : stat.isDirectory()) &&
      stat.uid === expectedUid &&
      (stat.mode & 0o022) === 0 &&
      (type === 'directory' || (stat.mode & 0o111) !== 0)
    );
  } catch {
    return false;
  }
}

/** Checks the executable plus its two install directories as one boundary. */
export function isTrustedOpenCodePath(
  candidate: string,
  expectedUid = 0,
): boolean {
  const binDir = path.dirname(candidate);
  const installDir = path.dirname(binDir);
  return (
    trustedNode(installDir, expectedUid, 'directory') &&
    trustedNode(binDir, expectedUid, 'directory') &&
    trustedNode(candidate, expectedUid, 'file')
  );
}

/**
 * Privileged telemetry capture resolves only the root-owned runner-image
 * location. The action-installed `$HOME/.opencode/bin/opencode` is writable by
 * the same uid as the agent and is therefore intentionally never eligible,
 * even with a scrubbed child environment. PATH is never consulted.
 * Until the runner image owns this executable, capture fails closed and the
 * separate non-privileged trajectory artifact remains the available archive.
 */
export function resolveTrustedOpenCodeExecutable(
  candidate = '/usr/local/bin/opencode',
): string | undefined {
  return isTrustedOpenCodePath(candidate) ? candidate : undefined;
}

function openCodeChildEnv(configHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    XDG_CONFIG_HOME: configHome,
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
  };
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function withArchiveConfig<T>(
  run: (
    env: NodeJS.ProcessEnv,
    resolve: (result: T) => void,
    reject: (error: Error) => void,
  ) => void,
): Promise<T> {
  // Keep HOME and XDG_DATA_HOME for the session store while giving each
  // standalone command a private, empty global config root. Project discovery
  // is disabled separately so listing can still use the real workspace cwd.
  const configHome = fs.mkdtempSync(
    path.join(tmpdir(), 'lcars-opencode-config-'),
  );
  try {
    return await new Promise<T>((resolve, reject) =>
      run(openCodeChildEnv(configHome), resolve, reject),
    );
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
}

export function isOpenCodeOutputLimit(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'OUTPUT_LIMIT';
}

function killCommand(child: {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}) {
  if (child.pid !== undefined) {
    try {
      // Commands run in their own process group so plugin/subprocess bugs
      // cannot retain stdout or outlive the timeout after the parent dies.
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to the direct child if it exited between the timer and kill.
    }
  }
  child.kill('SIGKILL');
}

function existingDirectory(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    return fs.statSync(candidate).isDirectory() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function defaultRunOpenCode(
  executable: string,
  args: string[],
  options: CommandOptions,
): Promise<string> {
  return withArchiveConfig<string>((env, resolve, reject) => {
    const cwd = existingDirectory(options.cwd);
    const child = spawn(executable, args, {
      detached: true,
      ...(cwd ? { cwd } : {}),
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const timeout = setTimeout(() => {
      failure = Object.assign(new Error('OpenCode command timed out'), {
        code: 'ETIMEDOUT',
      });
      killCommand(child);
    }, options.timeout);

    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > options.maxBytes) {
        failure = Object.assign(
          new Error(`OpenCode output exceeded ${options.maxBytes} bytes`),
          { code: 'OUTPUT_LIMIT' },
        );
        killCommand(child);
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (failure) {
        reject(failure);
      } else if (code !== 0) {
        reject(
          new Error(
            `OpenCode exited ${code ?? 'without a code'}${signal ? ` (${signal})` : ''}`,
          ),
        );
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
  });
}

function defaultRunOpenCodeToFile(
  executable: string,
  args: string[],
  outputPath: string,
  options: CommandOptions,
): Promise<void> {
  return withArchiveConfig<void>((env, resolve, reject) => {
    const fileBlocks = Math.floor(options.maxBytes / 1024);
    if (fileBlocks < 1) {
      reject(new Error('OpenCode file bound must be at least 1024 bytes'));
      return;
    }
    const output = fs.openSync(outputPath, 'wx', 0o600);
    // OpenCode/Bun truncates large exports when stdout is a pipe, so capture
    // must remain file-backed. RLIMIT_FSIZE is the hard kernel-enforced bound:
    // unlike stat polling, a fast writer cannot overshoot it. The executable
    // and all arguments are passed after the shell program and expanded only
    // through "$@"; no session-controlled value is interpolated as shell code.
    const cwd = existingDirectory(options.cwd);
    const child = spawn(
      '/bin/bash',
      [
        '-c',
        'ulimit -f "$1"; shift; exec "$@"',
        'opencode-bounded-export',
        String(fileBlocks),
        executable,
        ...args,
      ],
      {
        detached: true,
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', output, 'ignore'],
      },
    );
    fs.closeSync(output);
    let failure: Error | undefined;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    const timeout = setTimeout(() => {
      failure = Object.assign(new Error('OpenCode command timed out'), {
        code: 'ETIMEDOUT',
      });
      killCommand(child);
    }, options.timeout);
    child.once('error', (error) => finish(error));
    child.once('close', (code, signal) => {
      if (failure) return finish(failure);
      let size: number;
      try {
        size = fs.statSync(outputPath).size;
      } catch (error) {
        return finish(error as Error);
      }
      if (size > options.maxBytes) {
        return finish(
          Object.assign(
            new Error(`OpenCode output exceeded ${options.maxBytes} bytes`),
            { code: 'OUTPUT_LIMIT' },
          ),
        );
      }
      if (code !== 0) {
        return finish(
          new Error(
            `OpenCode exited ${code ?? 'without a code'}${signal ? ` (${signal})` : ''}`,
          ),
        );
      }
      return finish();
    });
  });
}

function sessionTimestamp(session: Record<string, unknown>): number {
  const candidate = session['updated'] ?? session['created'];
  return typeof candidate === 'number' && Number.isFinite(candidate)
    ? candidate
    : 0;
}

function parseSessionList(
  contents: string,
  workspaceDir: string,
): ListedSession[] {
  const parsed: unknown = JSON.parse(contents);
  if (!Array.isArray(parsed)) throw new Error('session list is not an array');
  const workspace = path.resolve(workspaceDir);
  return parsed
    .flatMap((value): ListedSession[] => {
      if (!value || typeof value !== 'object') return [];
      const session = value as Record<string, unknown>;
      const id = session['id'];
      const directory = session['directory'];
      if (
        typeof id !== 'string' ||
        !isSafeIdentifier(id) ||
        typeof directory !== 'string' ||
        path.resolve(directory) !== workspace
      ) {
        return [];
      }
      return [
        {
          id,
          directory,
          updated: sessionTimestamp(session),
        },
      ];
    })
    .sort((a, b) => b.updated - a.updated);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function boundedString(value: unknown, maxLength = 256): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, maxLength)
    : undefined;
}

function requestedHomelabRoute(normalized: Record<string, unknown>): boolean {
  const messages = Array.isArray(normalized['messages'])
    ? normalized['messages']
    : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const info = asRecord(asRecord(messages[index])?.['info']);
    if (info?.['role'] !== 'assistant') continue;
    return (
      info['providerID'] === 'homelab' && typeof info['modelID'] === 'string'
    );
  }
  return false;
}

function allowlistedTime(
  value: unknown,
  fields: readonly string[],
): Record<string, number> | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const result: Record<string, number> = {};
  for (const field of fields) {
    const number = finiteNumber(source[field]);
    if (number !== undefined) result[field] = number;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function allowlistedTokens(
  value: unknown,
): Record<string, unknown> | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const result: Record<string, unknown> = {};
  for (const field of ['input', 'output', 'reasoning'] as const) {
    const number = finiteNumber(source[field]);
    if (number !== undefined) result[field] = Math.max(0, number);
  }
  const cacheSource = asRecord(source['cache']);
  const cache: Record<string, number> = {};
  for (const field of ['read', 'write'] as const) {
    const number = finiteNumber(cacheSource?.[field]);
    if (number !== undefined) cache[field] = Math.max(0, number);
  }
  if (Object.keys(cache).length > 0) result['cache'] = cache;
  return Object.keys(result).length > 0 ? result : undefined;
}

/** OpenCode tool content: `{type: 'tool', name, time: {created, ran,
 *  completed}}`. Normalized to the `{tool, state: {time: {start, end}}}` part
 *  shape the archive keeps. */
function toolTime(value: unknown): Record<string, number> | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const start = finiteNumber(source['ran']) ?? finiteNumber(source['created']);
  const end = finiteNumber(source['completed']);
  const result: Record<string, number> = {
    ...(start !== undefined && { start }),
    ...(end !== undefined && { end }),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function allowlistedToolPart(
  value: unknown,
): Record<string, unknown> | undefined {
  const part = asRecord(value);
  if (!part || part['type'] !== 'tool') return undefined;
  const tool = boundedString(part['name'], 128);
  if (!tool) return undefined;
  const time = toolTime(part['time']);
  return {
    type: 'tool',
    tool,
    ...(time && { state: { time } }),
  };
}

function allowlistedParts(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.flatMap((part) => {
        const allowlisted = allowlistedToolPart(part);
        return allowlisted ? [allowlisted] : [];
      })
    : [];
}

/** OpenCode exports flat, typed messages (`{type: 'user' | 'assistant' |
 *  'idle' | 'synthetic' | ..., content, model: {id, providerID}}`). Only
 *  user and assistant turns map onto the archive's `{info, parts}` contract
 *  (the shape stored transcripts keep); every other message type is
 *  dropped. */
function allowlistedMessage(
  value: unknown,
): Record<string, unknown> | undefined {
  const message = asRecord(value);
  if (!message) return undefined;
  const role =
    message['type'] === 'user' || message['type'] === 'assistant'
      ? message['type']
      : undefined;
  if (!role) return undefined;
  const time = allowlistedTime(message['time'], ['created', 'completed']);
  const model = asRecord(message['model']);
  const providerID = boundedString(model?.['providerID']);
  const modelID = boundedString(model?.['id']);
  const tokens = allowlistedTokens(message['tokens']);
  const cost = finiteNumber(message['cost']);
  const info: Record<string, unknown> = {
    role,
    ...(time && { time }),
    ...(providerID && { providerID }),
    ...(modelID && { modelID }),
    ...(tokens && { tokens }),
    ...(cost !== undefined && { cost }),
  };
  return { info, parts: allowlistedParts(message['content']) };
}

/** Only allowlisted metadata enters summary reduction, even on a full export. */
function materializeSummary(
  exportRecord: Record<string, unknown>,
  session: ListedSession,
  resolvedModel?: string,
): Record<string, unknown> {
  const rawInfo = asRecord(exportRecord['info']);
  if (
    rawInfo?.['id'] !== session.id ||
    !Array.isArray(exportRecord['messages'])
  ) {
    throw new Error('Invalid OpenCode session export');
  }
  const time = allowlistedTime(rawInfo['time'], ['created', 'updated']);
  const messages = exportRecord['messages'].flatMap((message) => {
    const allowed = allowlistedMessage(message);
    return allowed ? [allowed] : [];
  });
  const model =
    resolvedModel &&
    isSafeIdentifier(resolvedModel) &&
    requestedHomelabRoute({ messages })
      ? resolvedModel
      : undefined;
  return {
    info: {
      id: session.id,
      directory: session.directory,
      ...(time && { time }),
      ...(model && { resolvedModel: model }),
    },
    messages,
  };
}

function isCommandUnavailable(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Materializes OpenCode's SQLite-backed sessions into bounded one-record
 * JSONL files. OpenCode owns the database schema; this capture uses its public
 * `session list --format json` and `session export <id>` commands instead
 * of querying tables directly. The runner watcher can then reuse its existing
 * file/change-detection/archive pipeline without coupling to that schema.
 */
export async function captureOpenCodeExports(
  options: CaptureOpenCodeExportsOptions,
): Promise<CaptureOpenCodeExportsResult> {
  let resolvedExecutable = options.opencodeExecutable;
  const executable = (): string => {
    resolvedExecutable ??= resolveTrustedOpenCodeExecutable();
    if (!resolvedExecutable) {
      throw commandUnavailable(
        'No trusted OpenCode executable was available; refusing PATH execution',
      );
    }
    return resolvedExecutable;
  };
  const runOpenCode =
    options.runOpenCode ??
    ((args, commandOptions) =>
      defaultRunOpenCode(executable(), args, commandOptions));
  const runOpenCodeToFile =
    options.runOpenCodeToFile ??
    ((args, outputPath, commandOptions) =>
      defaultRunOpenCodeToFile(executable(), args, outputPath, commandOptions));
  const commandTimeoutMs = options.limits?.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const exportMaxBytes = options.limits?.exportBytes ?? EXPORT_MAX_BYTES;
  let listOutput: string;
  try {
    listOutput = await runOpenCode(
      [
        'session',
        'list',
        '--standalone',
        '--max-count',
        String(LIST_MAX_COUNT),
        '--format',
        'json',
      ],
      {
        timeout: commandTimeoutMs,
        maxBytes: LIST_MAX_BYTES,
        cwd: options.workspaceDir,
      },
    );
  } catch (error) {
    if (isCommandUnavailable(error)) {
      return { status: 'cli-unavailable', selected: 0, exported: 0, failed: 0 };
    }
    logger.warn(
      'agent-lcars-telemetry-watcher: OpenCode session listing failed; skipping this capture pass',
      error,
    );
    return { status: 'list-failed', selected: 0, exported: 0, failed: 0 };
  }

  let sessions: ListedSession[];
  try {
    sessions = parseSessionList(listOutput, options.workspaceDir);
  } catch (error) {
    logger.warn(
      'agent-lcars-telemetry-watcher: OpenCode session list was malformed; skipping this capture pass',
      error,
    );
    return { status: 'list-failed', selected: 0, exported: 0, failed: 0 };
  }

  const sessionsDir = path.join(options.exportsDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const selectedFiles = new Set(
    sessions.flatMap(({ id }) => [`${id}.jsonl`, `${id}.export.json`]),
  );
  let exported = 0;
  let failed = 0;
  // `sessions` is sorted newest-`updated`-first (see parseSessionList
  // above), so the head of the list is "the session that just ran" -- the
  // only one direct-runner.sh's single `opencode run --auto` invocation for
  // this job could have touched.
  const mostRecentSession = sessions[0];

  for (const session of sessions) {
    const destination = path.join(sessionsDir, `${session.id}.jsonl`);
    const captureFile = `${destination}.capture-${process.pid}-${Date.now()}`;
    const normalizedFile = `${destination}.tmp-${process.pid}-${Date.now()}`;
    const rawDestination = path.join(sessionsDir, `${session.id}.export.json`);
    const capture = async (sanitized: boolean) => {
      await runOpenCodeToFile(
        [
          'session',
          'export',
          '--standalone',
          session.id,
          ...(sanitized ? ['--sanitize'] : []),
        ],
        captureFile,
        {
          timeout: commandTimeoutMs,
          maxBytes: exportMaxBytes,
          cwd: options.workspaceDir,
        },
      );
      const record = asRecord(JSON.parse(fs.readFileSync(captureFile, 'utf8')));
      if (!record) throw new Error('Invalid OpenCode export');
      return materializeSummary(
        record,
        session,
        session === mostRecentSession ? options.resolvedModel : undefined,
      );
    };
    try {
      // A previous pass must never supply the current run's transcript.
      fs.rmSync(rawDestination, { force: true });
      let summary: Record<string, unknown>;
      let fullExport: string | undefined;
      try {
        summary = await capture(false);
        fs.chmodSync(captureFile, 0o600);
        fs.renameSync(captureFile, rawDestination);
        fullExport = rawDestination;
      } catch {
        // JSON parser errors can contain fragments of the private transcript.
        logger.warn(
          `agent-lcars-telemetry-watcher: full OpenCode capture failed for ${session.id}; trying restricted capture`,
        );
        fs.rmSync(captureFile, { force: true });
        summary = await capture(true);
      }
      fs.writeFileSync(normalizedFile, `${JSON.stringify(summary)}\n`, {
        mode: 0o600,
      });
      fs.renameSync(normalizedFile, destination);
      options.onCaptured?.(destination, fullExport);
      exported++;

      if (
        fullExport &&
        options.lastMessageFile &&
        session === mostRecentSession
      ) {
        const lastMessageFile = options.lastMessageFile;
        const text = extractLastAssistantText(fullExport);
        if (text !== undefined) {
          try {
            fs.writeFileSync(lastMessageFile, text, { mode: 0o600 });
          } catch (error) {
            logger.warn(
              `agent-lcars-telemetry-watcher: failed to write the OpenCode final-message file ${lastMessageFile}`,
              error,
            );
          }
        }
      }
    } catch {
      failed++;
      logger.warn(
        `agent-lcars-telemetry-watcher: failed to export OpenCode session ${session.id}; skipping it`,
      );
    } finally {
      for (const temporary of [captureFile, normalizedFile]) {
        try {
          fs.unlinkSync(temporary);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            logger.warn(
              `agent-lcars-telemetry-watcher: failed to remove temporary OpenCode capture ${temporary}`,
              error,
            );
          }
        }
      }
    }
  }

  // The capture directory is task-owned scratch space. Keeping only the
  // sessions this pass listed removes files for sessions OpenCode no longer
  // reports, so a long-lived process does not accumulate stale captures.
  try {
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.name.endsWith('.jsonl') ||
          entry.name.endsWith('.export.json')) &&
        !selectedFiles.has(entry.name)
      ) {
        fs.unlinkSync(path.join(sessionsDir, entry.name));
      }
    }
  } catch (error) {
    logger.warn(
      'agent-lcars-telemetry-watcher: failed to prune stale OpenCode capture files',
      error,
    );
  }

  return { status: 'ok', selected: sessions.length, exported, failed };
}

export const OPENCODE_CAPTURE_LIMITS = {
  listBytes: LIST_MAX_BYTES,
  exportBytes: EXPORT_MAX_BYTES,
  timeoutMs: COMMAND_TIMEOUT_MS,
} as const;

const HOST_EXPORT_TIMEOUT_MS = 60_000;

export function hostOpenCodeDatabase(
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  return path.join(
    env['XDG_DATA_HOME'] || path.join(home, '.local/share'),
    'opencode/opencode.db',
  );
}

const SIGN_IN_COLUMNS = [
  ['credential', 'value'],
  ['env_secret', 'value'],
  ['account', 'access_token'],
  ['account', 'refresh_token'],
  ['control_account', 'access_token'],
  ['control_account', 'refresh_token'],
] as const;

/** The sign-ins and secrets OpenCode keeps in its database, as stored. */
export function openCodeSignIns(databasePath: string): string[] {
  // Throws, unlike `existsSync`, when this account may not look.
  if (!fs.statSync(databasePath, { throwIfNoEntry: false })) return [];
  const database = new DatabaseSync(databasePath, {
    readOnly: true,
    timeout: 5000,
  });
  try {
    const tables = new Set(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(({ name }) => name),
    );
    return SIGN_IN_COLUMNS.filter(([table]) => tables.has(table)).flatMap(
      ([table, column]) =>
        database
          .prepare(
            `SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`,
          )
          .all()
          .map(({ value }) => String(value)),
    );
  } finally {
    database.close();
  }
}

const hostSession = z.object({
  id: z.string().refine(isSafeIdentifier),
  directory: z.string(),
  startedAt: z.number(),
  changedAt: z.number(),
  lastSeq: z.number().nullable(),
});

/** Every session of this account, in any directory. `session list` shows one
 * project's. */
export function listHostOpenCodeSessions(
  databasePath: string,
): z.infer<typeof hostSession>[] {
  if (!fs.existsSync(databasePath)) return [];
  const database = new DatabaseSync(databasePath, {
    readOnly: true,
    timeout: 5000,
  });
  try {
    // OpenCode 2 moves the sessions of an older one when it first runs. A
    // version this does not know must fail, not read the old, stale table.
    const old = !database
      .prepare(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name GLOB 'session_v[0-9]*'`,
      )
      .get();
    const [sessions, messages, seq] = old
      ? ['session', 'message', 'NULL']
      : ['session_v2', 'session_message', 'max(m.seq)'];
    return database
      .prepare(
        `SELECT s.id, s.directory, s.time_created AS startedAt,
                max(s.time_updated, coalesce(max(m.time_updated), 0)) AS changedAt,
                ${seq} AS lastSeq
         FROM ${sessions} s LEFT JOIN ${messages} m ON m.session_id = s.id
         GROUP BY s.id`,
      )
      .all()
      .map((row) => hostSession.parse(row));
  } finally {
    database.close();
  }
}

/** Writes a session's complete export with this account's own OpenCode. */
export function exportHostOpenCodeSession(options: {
  home: string;
  sessionId: string;
  directory: string;
  outputPath: string;
  maxBytes: number;
}): Promise<void> {
  const executable = [
    path.join(options.home, '.opencode/bin/opencode'),
    '/usr/local/bin/opencode',
  ].find((candidate) => fs.existsSync(candidate));
  if (!executable)
    return Promise.reject(commandUnavailable('OpenCode is not installed'));
  return defaultRunOpenCodeToFile(
    executable,
    ['session', 'export', '--standalone', options.sessionId],
    options.outputPath,
    {
      timeout: HOST_EXPORT_TIMEOUT_MS,
      maxBytes: options.maxBytes,
      cwd: options.directory,
    },
  );
}
