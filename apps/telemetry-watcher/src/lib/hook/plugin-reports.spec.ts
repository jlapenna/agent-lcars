import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPENCODE_TELEMETRY_PLUGIN } from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

/** Runs the installed plugin sources against a fake `lcars` that records the
 * payloads it is given. */
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-plugin-'));
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'lcars'),
    `#!/bin/sh\nline="$(cat)"\nprintf '%s\\n' "$line" >>"${home}/payloads"\n`,
    { mode: 0o700 },
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('LCARS_RUN_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function load(name: string, source: string) {
  const file = path.join(home, name);
  fs.writeFileSync(file, source);
  // eslint-disable-next-line no-restricted-syntax -- loads the generated plugin source written to a temporary home.
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)).default;
}

function payloads(): Record<string, unknown>[] {
  const file = path.join(home, 'payloads');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
}
const names = () => payloads().map((p) => p['hook_event_name']);

describe('OpenCode plugin', () => {
  it('reports prompts for the root session, their answer, and a failed turn', async () => {
    const plugin = await load('plugin.mjs', OPENCODE_TELEMETRY_PLUGIN);
    const events: unknown[] = [];
    let wake = () => undefined as void;
    async function* subscribe({ signal }: { signal: AbortSignal }) {
      signal.addEventListener('abort', () => wake());
      while (!signal.aborted) {
        const next = events.shift();
        if (next) yield next;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    }
    const dispose = await plugin.setup({
      location: { directory: '/w' },
      event: { subscribe },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          id: sessionID,
          directory: '/own',
        }),
        context: async () => [],
      },
    });
    const emit = async (type: string, data: unknown, count: number) => {
      events.push({ type, data });
      wake();
      await vi.waitFor(() => expect(payloads()).toHaveLength(count), 5_000);
    };
    await emit('session.created', { sessionID: 'root' }, 1);
    events.push({
      type: 'session.created',
      data: { sessionID: 'child', parentID: 'root' },
    });
    await emit(
      'permission.asked',
      { id: 'p1', sessionID: 'child', action: 'bash', resources: ['secret'] },
      2,
    );
    await emit(
      'form.created',
      { form: { id: 'f1', sessionID: 'root', title: 'secret' } },
      3,
    );
    // Neither a parallel tool nor the first answer closes the question.
    events.push({
      type: 'session.tool.success',
      data: { id: 't1', sessionID: 'root' },
    });
    events.push({
      type: 'permission.replied',
      data: { sessionID: 'child', requestID: 'p1', reply: 'once' },
    });
    await emit('form.replied', { id: 'f1', sessionID: 'root' }, 4);
    await emit('session.execution.failed', { sessionID: 'root' }, 5);
    await dispose();
    expect(names()).toEqual([
      'SessionStart',
      'PermissionRequest',
      'Elicitation',
      'ElicitationResult',
      'StopFailure',
    ]);
    expect(new Set(payloads().map((p) => p['session_id']))).toEqual(
      new Set(['root']),
    );
    // The client places the session by it, not by where OpenCode serves from.
    expect(new Set(payloads().map((p) => p['cwd']))).toEqual(new Set(['/own']));
    expect(JSON.stringify(payloads())).not.toContain('secret');
  });
});

describe('Pi extension', () => {
  it('reports prompts by kind and a failed turn, never the prompt itself', async () => {
    const extension = await load('extension.mjs', PI_EXTENSION);
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    extension({
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) =>
        handlers.set(name, handler),
    });
    const ctx = {
      cwd: '/w',
      sessionManager: {
        getSessionId: () => 'pi-1',
        getSessionFile: () => '/w/s.jsonl',
      },
    };
    const emit = (name: string, event: unknown = {}) =>
      handlers.get(name)?.(event, ctx);
    emit('agent_start');
    emit('ui_prompt_start', { kind: 'confirm', title: 'secret' });
    emit('tool_execution_end');
    emit('ui_prompt_end', { kind: 'confirm' });
    emit('ui_prompt_start', { kind: 'select', title: 'secret' });
    emit('ui_prompt_end', { kind: 'select' });
    emit('agent_before_settle', { outcome: 'error' });
    emit('agent_settled', { aborted: false });
    emit('agent_start');
    emit('agent_before_settle', { outcome: 'completed' });
    emit('agent_settled', { aborted: false });
    await vi.waitFor(() => expect(payloads()).toHaveLength(8), 5_000);
    expect(names()).toEqual([
      'UserPromptSubmit',
      'PermissionRequest',
      'ElicitationResult',
      'Elicitation',
      'ElicitationResult',
      'StopFailure',
      'UserPromptSubmit',
      'Stop',
    ]);
    expect(JSON.stringify(payloads())).not.toContain('secret');
  });
});
