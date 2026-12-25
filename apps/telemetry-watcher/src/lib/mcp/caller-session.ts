import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { isSafeIdentifier } from '@agent-lcars/telemetry';

import type { HookRuntime } from '../hook/hook-payload';
import { SESSION_ID_ENV_VARS, type SessionIdEnvVar } from '../session-id';

/**
 * Whose session a tool call belongs to (docs/mcp-server.md §2). A server
 * outlives a session and inherits the variables of whatever launched its
 * harness, so the ID comes only from the harness named on the command line.
 */
interface CallerSource {
  /** The variable the harness gives its own shell commands. The commands the
   *  tools run read the resolved ID from it. */
  readonly variable: SessionIdEnvVar;
  /** The `_meta` field that names the session on every call. */
  readonly metaKey?: string;
  /** One server process can serve sessions in several terminals, so the
   *  terminal it was started from proves nothing about the caller. */
  readonly sharedServer?: boolean;
}

const CALLER_SOURCES: Readonly<Record<HookRuntime, CallerSource>> = {
  claude: { variable: 'CLAUDE_CODE_SESSION_ID' },
  codex: { variable: 'CODEX_THREAD_ID', metaKey: 'threadId' },
  opencode: {
    variable: 'OPENCODE_SESSION_ID',
    metaKey: 'ai.opencode/sessionID',
    sharedServer: true,
  },
  agy: {
    variable: 'ANTIGRAVITY_CONVERSATION_ID',
    metaKey: 'antigravity.google/conversation_id',
    sharedServer: true,
  },
  pi: { variable: 'PI_SESSION_ID' },
};

export interface CallerDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly parentPid: number;
  readonly readFile?: (file: string) => string;
}

export type CallerEnvironment =
  | { readonly ok: true; readonly env: NodeJS.ProcessEnv }
  | { readonly ok: false; readonly error: string };

/** The session Claude Code's own process record names. Its server keeps
 *  running through `/clear`, which leaves the launch variable stale. */
function claudeRecordedSession(deps: CallerDeps): unknown {
  const configDir =
    deps.env['CLAUDE_CONFIG_DIR']?.trim() ||
    path.join(deps.env['HOME'] ?? os.homedir(), '.claude');
  const read = deps.readFile ?? ((file) => fs.readFileSync(file, 'utf8'));
  try {
    const record = JSON.parse(
      read(path.join(configDir, 'sessions', `${deps.parentPid}.json`)),
    ) as { pid?: unknown; sessionId?: unknown } | null;
    return record?.pid === deps.parentPid ? record.sessionId : undefined;
  } catch {
    return undefined;
  }
}

/** The environment an `lcars` command would see in the calling session. */
export function callerEnvironment(
  runtime: HookRuntime,
  meta: Readonly<Record<string, unknown>> | undefined,
  deps: CallerDeps,
): CallerEnvironment {
  const source = CALLER_SOURCES[runtime];
  const sessionId = source.metaKey
    ? meta?.[source.metaKey]
    : ((runtime === 'claude' ? claudeRecordedSession(deps) : undefined) ??
      deps.env[source.variable]);
  if (typeof sessionId !== 'string' || !isSafeIdentifier(sessionId)) {
    const origin = source.metaKey
      ? `_meta["${source.metaKey}"] on the call`
      : source.variable;
    return {
      ok: false,
      error: `${runtime} supplied no valid session ID (${origin}), so LCARS cannot tell which session is calling`,
    };
  }
  const env = { ...deps.env };
  for (const name of SESSION_ID_ENV_VARS) delete env[name];
  if (source.sharedServer) delete env['HC_TERMINAL_ID'];
  env[source.variable] = sessionId;
  return { ok: true, env };
}
