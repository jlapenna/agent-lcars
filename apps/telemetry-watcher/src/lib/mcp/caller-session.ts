import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  HARNESS_MCP,
  isHarnessGap,
  isSafeIdentifier,
} from '@agent-lcars/telemetry';

import type { HookRuntime } from '../hook/hook-payload';
import { SESSION_ID_ENV_VARS } from '../session-id';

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

/**
 * The environment an `lcars` command would see in the calling session
 * (docs/mcp-server.md §2). A server outlives a session and inherits the
 * variables of whatever launched its harness, so the ID comes only from the
 * harness named on the command line.
 */
export function callerEnvironment(
  runtime: HookRuntime,
  meta: Readonly<Record<string, unknown>> | undefined,
  deps: CallerDeps,
): CallerEnvironment {
  const { sessionVariable, sessionMetaKey, sharedServer } =
    HARNESS_MCP[runtime];
  const metaKey = isHarnessGap(sessionMetaKey) ? undefined : sessionMetaKey;
  const sessionId = metaKey
    ? meta?.[metaKey]
    : ((runtime === 'claude' ? claudeRecordedSession(deps) : undefined) ??
      deps.env[sessionVariable]);
  if (typeof sessionId !== 'string' || !isSafeIdentifier(sessionId)) {
    const origin = metaKey
      ? `_meta["${metaKey}"] on the call`
      : sessionVariable;
    return {
      ok: false,
      error: `${runtime} supplied no valid session ID (${origin}), so LCARS cannot tell which session is calling`,
    };
  }
  const env = { ...deps.env };
  for (const name of SESSION_ID_ENV_VARS) delete env[name];
  if (sharedServer) delete env['HC_TERMINAL_ID'];
  env[sessionVariable] = sessionId;
  return { ok: true, env };
}
