import { describe, expect, it } from 'vitest';

import type { HookRuntime } from '../hook/hook-payload';
import { resolveSessionId } from '../session-id';
import { callerEnvironment } from './caller-session';

// What a harness launched from another harness's shell inherits.
const INHERITED = {
  HOME: '/home/u',
  LCARS_SESSION_ID: 'stale-override',
  CLAUDE_CODE_SESSION_ID: 'launch-claude',
  PI_SESSION_ID: 'launch-pi',
  HC_TERMINAL_ID: 't7',
};
const noRecord = () => {
  throw new Error('ENOENT');
};

function caller(
  runtime: HookRuntime,
  meta?: Record<string, unknown>,
  readFile: (file: string) => string = noRecord,
) {
  const result = callerEnvironment(runtime, meta, {
    env: INHERITED,
    parentPid: 42,
    readFile,
  });
  return result.ok
    ? { session: resolveSessionId(result.env), env: result.env }
    : result;
}

describe('callerEnvironment', () => {
  it.each([
    ['codex', 'threadId', 'CODEX_THREAD_ID'],
    ['opencode', 'ai.opencode/sessionID', 'OPENCODE_SESSION_ID'],
    [
      'agy',
      'antigravity.google/conversation_id',
      'ANTIGRAVITY_CONVERSATION_ID',
    ],
  ] as const)(
    'takes the %s session from the call, never from inherited variables',
    (runtime, key, source) => {
      expect(caller(runtime, { [key]: 'caller-1' })).toMatchObject({
        session: { ok: true, sessionId: 'caller-1', source },
      });
      expect(caller(runtime)).toMatchObject({
        ok: false,
        error: expect.stringContaining(key),
      });
      expect(caller(runtime, { [key]: '../x' })).toMatchObject({ ok: false });
    },
  );

  it("follows Claude Code's own record through /clear", () => {
    const files: string[] = [];
    const result = caller('claude', undefined, (file) => {
      files.push(file);
      return JSON.stringify({ pid: 42, sessionId: 'after-clear' });
    });
    expect(files).toEqual(['/home/u/.claude/sessions/42.json']);
    expect(result).toMatchObject({ session: { sessionId: 'after-clear' } });
  });

  it.each([
    ['is missing', noRecord],
    ['names another process', () => '{"pid":7,"sessionId":"other"}'],
    ['is not a record', () => 'null'],
  ])('uses the Claude launch ID when the record %s', (_name, readFile) => {
    expect(caller('claude', undefined, readFile)).toMatchObject({
      session: { sessionId: 'launch-claude' },
    });
  });

  it('takes the Pi session from the variable its extension sets', () => {
    expect(caller('pi')).toMatchObject({ session: { sessionId: 'launch-pi' } });
  });

  it('keeps the terminal only where a server belongs to one', () => {
    const terminal = (runtime: HookRuntime, meta?: Record<string, unknown>) =>
      (caller(runtime, meta) as { env: NodeJS.ProcessEnv }).env[
        'HC_TERMINAL_ID'
      ];
    expect(terminal('claude')).toBe('t7');
    expect(terminal('codex', { threadId: 'a' })).toBe('t7');
    expect(terminal('opencode', { 'ai.opencode/sessionID': 'a' })).toBe(
      undefined,
    );
  });
});
