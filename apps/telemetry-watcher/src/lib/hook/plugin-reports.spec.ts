import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { opencodeAdapter } from '@agent-lcars/telemetry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPENCLAW_PLUGIN_FILES } from './openclaw-plugin-source';
import {
  OPENCODE_NOTICES_MODULE,
  OPENCODE_TELEMETRY_PLUGIN,
} from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

/** Runs the installed plugin sources against a fake `lcars` that records the
 * payloads it is given, and a fake events agent that records the states. */
let home: string;
let events: http.Server;
let states: string[];
let attachedIds: string[];
/** An earlier test's session can attach here too, so by session ID. */
let streams: Map<string, http.ServerResponse>;
let acks: unknown[];
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-plugin-'));
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'lcars'),
    // While `hold` exists a client has its payload but has recorded nothing.
    `#!/bin/sh\nline="$(cat)"\n: >"${home}/started"\nwhile [ -e "${home}/hold" ]; do sleep 0.05; done\nprintf '%s\\n' "$line" >>"${home}/payloads"\n`,
    { mode: 0o700 },
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('LCARS_RUN_ID', '');
  // Never the host's own events agent.
  vi.stubEnv('LCARS_EVENTS_SOCKET', path.join(home, 'events.sock'));
  states = [];
  attachedIds = [];
  streams = new Map();
  acks = [];
  events = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { state, sessionId } = JSON.parse(body) as {
        state?: string;
        sessionId: string;
      };
      if (state) states.push(state);
      if (request.url === '/attach') attachedIds.push(sessionId);
      // An attached session's stream stays open.
      if (request.url === '/ack') acks.push(JSON.parse(body));
      if (request.url === '/attach') {
        response.write('');
        streams.set(sessionId, response);
      } else response.end();
    });
  });
  await new Promise<void>((resolve) =>
    events.listen(path.join(home, 'notices.sock'), resolve),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // What OpenCode plugin copies in one process share.
  for (const name of ['telemetry-copies', 'notice-sessions', 'first-reports'])
    Reflect.deleteProperty(globalThis, Symbol.for(`agent-lcars.${name}`));
  events.closeAllConnections();
  await new Promise((resolve) => events.close(resolve));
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
  let childDirectory = '/child';
  let lookup: Promise<void> | undefined;
  let context: Record<string, unknown>[];
  beforeEach(() => {
    lookup = undefined;
    context = [];
    childDirectory = '/child';
  });

  async function start(directory = '/w') {
    fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(home, 'notices.js'), OPENCODE_NOTICES_MODULE);
    const plugin = await load('plugin.mjs', OPENCODE_TELEMETRY_PLUGIN);
    const queue: unknown[] = [];
    let wake = () => undefined as void;
    async function* subscribe({ signal }: { signal: AbortSignal }) {
      signal.addEventListener('abort', () => wake());
      while (!signal.aborted) {
        const next = queue.shift();
        if (next) yield next;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    }
    const dispose: () => Promise<void> = await plugin.setup({
      location: { directory },
      event: { subscribe },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          await lookup;
          if (sessionID === 'unreadable') throw new Error('no such session');
          return {
            id: sessionID,
            directory: sessionID === 'child' ? childDirectory : '/own',
          };
        },
        context: async () => context,
      },
    });
    return { queue, wake: () => wake(), dispose };
  }

  it('holds a prompt until the first report of its session is recorded', async () => {
    const hold = path.join(home, 'hold');
    fs.writeFileSync(hold, '');
    const { queue, wake, dispose } = await start();
    queue.push(
      { type: 'session.created', data: { sessionID: 'root' } },
      { type: 'permission.asked', data: { id: 'p1', sessionID: 'root' } },
      {
        type: 'permission.replied',
        data: { sessionID: 'root', requestID: 'p1' },
      },
    );
    wake();
    const started = path.join(home, 'started');
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), 5_000);
    fs.rmSync(started);
    // Nothing else reaches the client while the first one still works.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.existsSync(started)).toBe(false);
    fs.rmSync(hold);
    await vi.waitFor(() => expect(payloads()).toHaveLength(3), 5_000);
    expect(names()[0]).toBe('SessionStart');
    const at = (name: string) =>
      String(
        payloads().find((p) => p['hook_event_name'] === name)?.['occurred_at'],
      );
    expect(at('PermissionRequest') <= at('ElicitationResult')).toBe(true);
    await dispose();
  });

  it('counts what a compaction dropped, also after a restart, until the session is deleted', async () => {
    const tool = (id: string, name = 'shell') => ({
      id,
      type: 'assistant',
      time: { created: 1 },
      content: [
        { type: 'text', text: 'private words' },
        { type: 'tool', name, state: { input: { command: 'private' } } },
      ],
    });
    const compaction = (id: string) => ({ id, type: 'compaction' });
    const event = { data: { sessionID: 'root' } };
    const history = path.join(
      home,
      '.local/state/agent-lcars/opencode-history/root.json',
    );
    const saved = () =>
      (
        JSON.parse(fs.readFileSync(history, 'utf8')) as {
          messages: { id: string }[];
        }
      ).messages.map(({ id }) => id);
    /** The tools that the report of the next idle event counts. */
    async function counted(plugin: Awaited<ReturnType<typeof start>>) {
      const stops = () =>
        payloads().filter((p) => p['hook_event_name'] === 'Stop');
      const before = stops().length;
      plugin.queue.push({ type: 'session.idle', ...event });
      plugin.wake();
      await vi.waitFor(() => expect(stops()).toHaveLength(before + 1), 5_000);
      const snapshot = String(stops().at(-1)?.['transcript_path']);
      const [summary] = opencodeAdapter.reduce([
        fs.readFileSync(snapshot, 'utf8'),
      ]);
      fs.rmSync(path.dirname(snapshot), { recursive: true });
      return summary.toolCallCounts;
    }

    const first = await start();
    // Nothing was reported before the first compaction starts.
    context = [tool('a'), tool('b', 'read'), tool('c')];
    first.queue.push({ type: 'session.compaction.started', ...event });
    first.wake();
    await vi.waitFor(() => expect(saved()).toEqual(['a', 'b', 'c']), 5_000);
    expect(fs.readFileSync(history, 'utf8')).not.toContain('private');
    expect(fs.statSync(history).mode & 0o777).toBe(0o600);
    // It kept the last message, and the next one ran beside it.
    context = [compaction('x'), tool('c'), tool('d')];
    expect(await counted(first)).toEqual({ shell: 3, read: 1 });
    context = [...context, tool('e')];
    first.queue.push({ type: 'session.compaction.started', ...event });
    first.wake();
    await vi.waitFor(
      () => expect(saved()).toEqual(['a', 'b', 'x', 'c', 'd', 'e']),
      5_000,
    );
    context = [compaction('y'), tool('e'), tool('f')];
    expect(await counted(first)).toEqual({ shell: 5, read: 1 });
    await first.dispose();

    Reflect.deleteProperty(globalThis, Symbol.for('agent-lcars.first-reports'));
    const second = await start();
    expect(await counted(second)).toEqual({ shell: 5, read: 1 });
    second.queue.push({ type: 'session.deleted', ...event });
    second.wake();
    await vi.waitFor(() => expect(fs.existsSync(history)).toBe(false), 5_000);
    await second.dispose();
  });

  it('reports each event once when several directories are open', async () => {
    // OpenCode sets up one copy per directory and sends each every event.
    let copies = [await start('/a'), await start('/b')];
    const emit = async (type: string, data: object, count: number) => {
      for (const { queue, wake } of copies) {
        queue.push({ type, data, location: { directory: '/b' } });
        wake();
      }
      await vi.waitFor(() => expect(payloads()).toHaveLength(count), 5_000);
    };
    const attached = (count: number) =>
      vi.waitFor(() => expect(states).toHaveLength(count), 5_000);
    const one = { sessionID: 'one' };
    await emit('session.created', one, 1);
    await attached(1);
    for (const { queue } of copies)
      queue.push({
        type: 'session.created',
        data: { sessionID: 'child', parentID: 'one' },
      });
    await emit('permission.asked', { id: 'p0', sessionID: 'child' }, 2);
    await emit('permission.asked', { id: 'p1', ...one }, 3);
    childDirectory = '/moved';
    // The second copy takes over the reports and the idle session, and knows
    // the open prompts and where each was asked. A changed plugin then replaces both copies in turn.
    const [first, second] = copies;
    await first.dispose();
    await attached(2);
    copies = [second];
    await emit('permission.replied', { requestID: 'p1', ...one }, 4);
    expect(payloads()[3]).toMatchObject({ agent_id: 'child', cwd: '/child' });
    const answered = { requestID: 'p0', sessionID: 'child' };
    await emit('permission.replied', answered, 5);
    copies = [await start('/a')];
    await second.dispose();
    copies.push(await start('/b'));
    await attached(3);
    for (const { queue, wake } of copies) {
      // It names no directory, in OpenCode either.
      queue.push({ type: 'session.deleted', data: one });
      wake();
    }
    await vi.waitFor(() => expect(payloads()).toHaveLength(6), 5_000);
    // A second copy's report would come about now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const { dispose } of copies) await dispose();
    expect(names()).toEqual([
      'SessionStart',
      'PermissionRequest',
      'PermissionRequest',
      'PermissionRequest',
      'ElicitationResult',
      'SessionEnd',
    ]);
    // The new plugin saw no other event of the session: it looked it up.
    expect(payloads().at(-1)).toMatchObject({ cwd: '/own' });
  });

  it('takes over while the first report and the session lookup still run', async () => {
    const hold = path.join(home, 'hold');
    fs.writeFileSync(hold, '');
    let release = () => undefined as void;
    lookup = new Promise((resolve) => (release = resolve));
    const copies = [await start('/a'), await start('/b')];
    const emit = (type: string, data: object) => {
      for (const { queue, wake } of copies) {
        queue.push({ type, data });
        wake();
      }
    };
    emit('session.created', { sessionID: 'one' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Looked up for the report, not yet for the notices.
    release();
    const started = path.join(home, 'started');
    lookup = new Promise((resolve) => (release = resolve));
    emit('session.created', { sessionID: 'two' });
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), 5_000);
    const disposed = copies.shift()?.dispose();
    release();
    fs.rmSync(started);
    emit('permission.asked', { id: 'p1', sessionID: 'one' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(names()).toEqual([]);
    fs.rmSync(hold);
    await disposed;
    const own = () =>
      payloads()
        .filter((p) => p['session_id'] === 'one')
        .map((p) => p['hook_event_name']);
    await vi.waitFor(
      () => expect(own()).toEqual(['SessionStart', 'PermissionRequest']),
      5_000,
    );
    await vi.waitFor(() => expect(attachedIds).toContain('two'), 5_000);
    await copies[0].dispose();
  });

  it('names the subagent that asks and where it works, also when it asks again', async () => {
    const { queue, wake, dispose } = await start();
    const emit = async (type: string, data: unknown, count: number) => {
      queue.push({ type, data });
      wake();
      await vi.waitFor(() => expect(payloads()).toHaveLength(count), 5_000);
    };
    await emit('session.created', { sessionID: 'root' }, 1);
    for (const sessionID of ['child', 'unreadable'])
      queue.push({
        type: 'session.created',
        data: { sessionID, parentID: 'root' },
      });
    const asked = { action: 'bash', resources: ['ls'] };
    const ask = (id: string, sessionID: string, count: number) =>
      emit('permission.asked', { id, sessionID, ...asked }, count);
    await ask('p1', 'child', 2);
    await ask('p2', 'root', 3);
    // Moved while it waits: the repeated report keeps where it asked from.
    childDirectory = '/moved';
    await emit('permission.replied', { sessionID: 'root', requestID: 'p2' }, 4);
    await ask('p3', 'unreadable', 5);
    await dispose();
    const [, first, own, again, unreadable] = payloads();
    for (const report of [first, again])
      expect(report).toMatchObject({
        session_id: 'root',
        agent_id: 'child',
        cwd: '/child',
      });
    expect(own).toMatchObject({ session_id: 'root', cwd: '/own' });
    expect(own).not.toHaveProperty('agent_id');
    expect(unreadable).toMatchObject({
      session_id: 'root',
      agent_id: 'unreadable',
    });
    expect(unreadable).not.toHaveProperty('cwd');
  });

  it('reports prompts for the root session, their answer, and a failed turn', async () => {
    const { queue, wake, dispose } = await start();
    const emit = async (type: string, data: unknown, count: number) => {
      queue.push({ type, data });
      wake();
      await vi.waitFor(() => expect(payloads()).toHaveLength(count), 5_000);
    };
    await emit('session.created', { sessionID: 'root' }, 1);
    queue.push({
      type: 'session.created',
      data: { sessionID: 'child', parentID: 'root' },
    });
    await emit(
      'permission.asked',
      { id: 'p1', sessionID: 'child', action: 'bash', resources: ['ls'] },
      2,
    );
    const fields = [{ key: 'q0', type: 'string', description: 'Which?' }];
    const form = { sessionID: 'root', title: 'Questions', fields };
    await emit('form.created', { form: { id: 'f1', ...form } }, 3);
    await emit('form.created', { form: { id: 'f2', ...form, title: 'x' } }, 4);
    // The newest was answered, so the one before it is what still waits.
    await emit('form.replied', { id: 'f2', sessionID: 'root' }, 5);
    // Neither a parallel tool nor the first answer closes the question.
    queue.push({
      type: 'session.tool.success',
      data: { id: 't1', sessionID: 'root' },
    });
    queue.push({
      type: 'permission.replied',
      data: { sessionID: 'child', requestID: 'p1', reply: 'once' },
    });
    await emit('form.replied', { id: 'f1', sessionID: 'root' }, 6);
    queue.push({
      type: 'session.execution.started',
      data: { sessionID: 'root' },
    });
    wake();
    await vi.waitFor(() => expect(states.at(-1)).toBe('working'), 5_000);
    await emit('session.execution.failed', { sessionID: 'root' }, 7);
    // A failed turn leaves the session free to take a notice.
    await vi.waitFor(() => expect(states.at(-1)).toBe('idle'), 5_000);
    await dispose();
    expect(names()).toEqual([
      'SessionStart',
      'PermissionRequest',
      'Elicitation',
      'Elicitation',
      'Elicitation',
      'ElicitationResult',
      'StopFailure',
    ]);
    expect(payloads()[1]).toMatchObject({
      tool_name: 'bash',
      tool_input: { resources: ['ls'] },
    });
    expect(
      payloads()
        .slice(2, 5)
        .map((p) => p['form']),
    ).toEqual([
      { title: 'Questions', fields },
      { title: 'x', fields },
      { title: 'Questions', fields },
    ]);
    expect(new Set(payloads().map((p) => p['session_id']))).toEqual(
      new Set(['root']),
    );
    // The client places each report by it, not by where OpenCode serves.
    expect(payloads().map((p) => p['cwd'])).toEqual([
      '/own',
      '/child',
      ...Array<string>(5).fill('/own'),
    ]);
  });
});

describe('Pi extension', () => {
  it('reports prompts by kind with their title, and a failed turn', async () => {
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
    emit('ui_prompt_start', { kind: 'confirm', title: 'Run it?' });
    emit('tool_execution_end');
    // The newest is answered while the first still waits.
    emit('ui_prompt_start', { kind: 'select', title: 'Which?' });
    emit('ui_prompt_end', { kind: 'select', title: 'Which?' });
    emit('ui_prompt_end', { kind: 'confirm', title: 'Run it?' });
    emit('agent_before_settle', { outcome: 'error' });
    emit('agent_settled', { aborted: false });
    await vi.waitFor(() => expect(states).toEqual(['working', 'idle']), 5_000);
    emit('agent_start');
    emit('agent_before_settle', { outcome: 'completed' });
    emit('agent_settled', { aborted: false });
    await vi.waitFor(() => expect(payloads()).toHaveLength(8), 5_000);
    expect(names()).toEqual([
      'UserPromptSubmit',
      'PermissionRequest',
      'Elicitation',
      'PermissionRequest',
      'ElicitationResult',
      'StopFailure',
      'UserPromptSubmit',
      'Stop',
    ]);
    expect(payloads().flatMap((p) => p['message'] ?? [])).toEqual([
      'Run it?',
      'Which?',
      'Run it?',
    ]);
  });
});

describe('OpenClaw plugin', () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const sessionKey = 'agent:pm:slack:channel:c1:thread:1';
  const pm = { agentId: 'pm', sessionId: 'claw-1', sessionKey };
  /** The plugin's own record of each conversation. */
  let stored: Map<string, { id: string; ended?: boolean }>;
  let run = 0;
  const open = () =>
    [...stored.values()].filter((c) => !c.ended).map((c) => c.id);
  const ids = () => payloads().map((p) => p['session_id']);
  let generation: { sessionId: string; lifecycleRevision: string | null };
  let stop: (() => void) | undefined;
  beforeEach(() => {
    stored = new Map();
    generation = { sessionId: 'claw-1', lifecycleRevision: null };
  });
  afterEach(() => stop?.());
  const attached = () => attachedIds.filter((id) => id === 'claw-1');

  async function start(agents: string[] | undefined = ['pm']) {
    const plugin = await load(
      'openclaw.mjs',
      OPENCLAW_PLUGIN_FILES['index.js'],
    );
    const handlers = new Map<string, Handler>();
    const enqueueSessionEvent = vi.fn((_text: string, _options: unknown) => ({
      accepted: Promise.resolve({ ok: true }),
    }));
    let service: { start(): Promise<void>; stop(): void } | undefined;
    plugin.register({
      pluginConfig: agents && { agents },
      runtime: {
        system: {
          captureSessionEventTarget: async (...target: string[]) => target,
          captureSessionGeneration: async () => ({ ...generation }),
          enqueueSessionEvent,
        },
        state: {
          openKeyedStoreV2: () => ({
            entries: async () =>
              [...stored].map(([key, value]) => ({ key, value })),
            lookup: async (key: string) => stored.get(key),
            register: async (key: string, value: { id: string }) =>
              void stored.set(key, value),
            delete: async (key: string) => stored.delete(key),
          }),
        },
      },
      registerService: (registered: typeof service) => (service = registered),
      on: (name: string, handler: Handler) => handlers.set(name, handler),
    });
    await service?.start();
    stop = service?.stop;
    return {
      handlers,
      enqueueSessionEvent,
      emit: (name: string, event: object = {}, ctx: unknown = pm) => {
        if (name === 'agent_end') run += 1;
        return handlers.get(name)?.({ runId: `run-${run}`, ...event }, ctx);
      },
    };
  }

  it('reports only the lifecycle of the agents it is given', async () => {
    const { emit } = await start();
    await emit('model_call_started');
    await emit('model_call_started');
    await emit('model_call_started', {}, { ...pm, agentId: 'other' });
    await emit(
      'model_call_started',
      {},
      { ...pm, sessionKey: 'agent:pm:subagent:x', sessionId: 'child' },
    );
    emit('after_tool_call', { result: 'private words' });
    emit('after_tool_call');
    emit('agent_end', { messages: ['private words'], success: true });
    await emit('model_call_started');
    emit('agent_end', { messages: [], success: false, error: 'boom' });
    await vi.waitFor(() => expect(payloads()).toHaveLength(6), 5_000);
    expect(names()).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PostToolUse',
      'Stop',
      'UserPromptSubmit',
      'StopFailure',
    ]);
    for (const payload of payloads())
      expect(Object.keys(payload).sort()).toEqual([
        'hook_event_name',
        'occurred_at',
        'session_id',
      ]);
    expect(attachedIds).toContain('claw-1');
    expect(attachedIds).not.toContain('child');
  });

  it('gives a command the session ID only where the command can watch', async () => {
    const { emit } = await start();
    expect(emit('resolve_exec_env', { host: 'gateway' })).toEqual({
      OPENCLAW_SESSION_ID: 'claw-1',
    });
    expect(emit('resolve_exec_env', { host: 'sandbox' })).toBeUndefined();
    expect(
      emit('resolve_exec_env', { host: 'gateway' }, { ...pm, agentId: 'x' }),
    ).toBeUndefined();
  });

  it('attaches an idle session again after a Gateway restart, until it is reset', async () => {
    const first = await start();
    await first.emit('model_call_started');
    await first.emit('session_end', { reason: 'restart' });
    stop?.();
    await vi.waitFor(() => expect(attached()).toEqual(['claw-1']), 5_000);
    const second = await start();
    await vi.waitFor(
      () => expect(attached()).toEqual(['claw-1', 'claw-1']),
      5_000,
    );
    expect(states.at(-1)).toBe('idle');
    await second.emit('session_end', { reason: 'reset' });
    expect(open()).toEqual([]);
    await vi.waitFor(() => expect(names()).toContain('SessionEnd'), 5_000);
    expect(names().filter((name) => name === 'SessionEnd')).toHaveLength(1);
  });

  it('starts a turn in the same conversation for a notice, and says it arrived', async () => {
    const { emit, enqueueSessionEvent } = await start();
    await emit('model_call_started');
    emit('agent_end', { success: true });
    await vi.waitFor(() => expect(streams.has('claw-1')).toBe(true), 5_000);
    const send = (id: string) =>
      streams
        .get('claw-1')
        ?.write(`${JSON.stringify({ ids: [id], text: `notice ${id}` })}\n`);
    send('n1');
    await vi.waitFor(
      () => expect(acks).toMatchObject([{ ids: ['n1'], ok: true }]),
      5_000,
    );
    expect(enqueueSessionEvent).toHaveBeenCalledWith('notice n1', {
      agentId: 'pm',
      sessionKey,
      expectedTarget: ['pm', sessionKey],
    });
    enqueueSessionEvent.mockReturnValueOnce({
      accepted: Promise.resolve({ ok: false }),
    });
    send('n2');
    await vi.waitFor(
      () => expect(acks.at(-1)).toMatchObject({ ids: ['n2'], ok: false }),
      5_000,
    );
  });

  it.each([
    ['a new session', { sessionId: 'claw-2', lifecycleRevision: 'r1' }],
    ['/clear', { sessionId: 'claw-1', lifecycleRevision: 'r1' }],
  ])(
    'ends the watches of a conversation reset while it was off: %s',
    async (_, replaced) => {
      const first = await start();
      await first.emit('model_call_started');
      stop?.();
      await vi.waitFor(() => expect(attached()).toHaveLength(1), 5_000);
      generation = replaced;
      await start([]);
      const second = await start();
      await vi.waitFor(() => expect(names()).toContain('SessionEnd'), 5_000);
      expect(open()).toEqual([]);
      expect(attached()).toHaveLength(1);
      expect(second.enqueueSessionEvent).not.toHaveBeenCalled();
    },
  );

  it('never gives a notice to the conversation that replaced the watching one', async () => {
    const { emit, enqueueSessionEvent } = await start();
    await emit('model_call_started');
    await vi.waitFor(() => expect(streams.has('claw-1')).toBe(true), 5_000);
    generation = { sessionId: 'claw-1', lifecycleRevision: 'r1' };
    streams
      .get('claw-1')
      ?.write(`${JSON.stringify({ ids: ['n1'], text: 'old' })}\n`);
    await vi.waitFor(
      () => expect(acks).toMatchObject([{ ids: ['n1'], ok: false }]),
      5_000,
    );
    await vi.waitFor(() => expect(names()).toContain('SessionEnd'), 5_000);
    expect(enqueueSessionEvent).not.toHaveBeenCalled();
  });

  it('gives the conversation after /clear its own LCARS session', async () => {
    const { emit, enqueueSessionEvent } = await start();
    await emit('model_call_started');
    emit('agent_end');
    await vi.waitFor(() => expect(streams.has('claw-1')).toBe(true), 5_000);
    const old = streams.get('claw-1');
    generation = { sessionId: 'claw-1', lifecycleRevision: 'r1' };
    await emit('model_call_started');
    const [fresh] = open();
    expect(fresh).toMatch(/^claw-1-[0-9a-f]{8}$/u);
    expect(emit('resolve_exec_env', { host: 'gateway' })).toEqual({
      OPENCLAW_SESSION_ID: fresh,
    });
    await vi.waitFor(() => expect(names()).toHaveLength(6), 5_000);
    expect(ids().filter((id) => id === fresh)).toHaveLength(2);
    expect(
      payloads().find((p) => p['hook_event_name'] === 'SessionEnd'),
    ).toMatchObject({ session_id: 'claw-1' });
    // A notice from before /clear that arrives only now.
    old?.write(`${JSON.stringify({ ids: ['late'], text: 'old' })}\n`);
    await vi.waitFor(() => expect(streams.has(fresh)).toBe(true), 5_000);
    streams
      .get(fresh)
      ?.write(`${JSON.stringify({ ids: ['n1'], text: 'new' })}\n`);
    await vi.waitFor(
      () => expect(enqueueSessionEvent).toHaveBeenCalledOnce(),
      5_000,
    );
    expect(enqueueSessionEvent).toHaveBeenCalledWith('new', expect.anything());
  });

  it('does not reuse the ID when it saw the reset itself', async () => {
    const { emit } = await start();
    await emit('model_call_started');
    await emit('session_end', { reason: 'reset' });
    expect(open()).toEqual([]);
    generation = { sessionId: 'claw-1', lifecycleRevision: 'r1' };
    await emit('model_call_started');
    expect(open()).toEqual([expect.stringMatching(/^claw-1-/u)]);
  });

  it('remembers a conversation from its latest turn without agent_end', async () => {
    const { emit } = await start();
    await emit('model_call_started', { runId: 'a' });
    stored.clear();
    await emit('model_call_started', { runId: 'a' });
    expect(stored.size).toBe(0);
    await emit('model_call_started', { runId: 'b' });
    expect(open()).toEqual(['claw-1']);
  });

  it('keeps delivering after a compaction that changes the session ID', async () => {
    const { emit, enqueueSessionEvent } = await start();
    await emit('model_call_started');
    await vi.waitFor(() => expect(streams.has('claw-1')).toBe(true), 5_000);
    generation = { sessionId: 'claw-2', lifecycleRevision: null };
    await emit('session_end', { reason: 'compaction' });
    streams
      .get('claw-1')
      ?.write(`${JSON.stringify({ ids: ['n1'], text: 'still' })}\n`);
    await vi.waitFor(
      () => expect(acks).toMatchObject([{ ids: ['n1'], ok: true }]),
      5_000,
    );
    expect(enqueueSessionEvent).toHaveBeenCalledOnce();
  });

  it('keeps one LCARS session through a compaction, until the reset', async () => {
    const { emit } = await start();
    await emit('model_call_started');
    generation = { sessionId: 'claw-2', lifecycleRevision: null };
    await emit('session_end', { reason: 'compaction' });
    const compacted = { ...pm, sessionId: 'claw-2' };
    await emit('model_call_started', { runId: 'next' }, compacted);
    emit('agent_end', {}, compacted);
    expect(open()).toEqual(['claw-1']);
    await emit('session_end', { reason: 'reset' }, compacted);
    expect(open()).toEqual([]);
    await vi.waitFor(() => expect(names()).toContain('SessionEnd'), 5_000);
    expect(new Set(ids())).toEqual(new Set(['claw-1']));
  });

  it("does not move a replaced conversation's watches at the next compaction", async () => {
    const { emit } = await start();
    await emit('model_call_started');
    // The reset to claw-2 was missed; claw-2 then compacts to claw-3.
    generation = { sessionId: 'claw-3', lifecycleRevision: 'r1' };
    await emit(
      'session_end',
      { reason: 'compaction' },
      { ...pm, sessionId: 'claw-2' },
    );
    await emit(
      'model_call_started',
      { runId: 'next' },
      { ...pm, sessionId: 'claw-3' },
    );
    expect(open()).toEqual(['claw-3']);
    await vi.waitFor(() => expect(names()).toContain('SessionEnd'), 5_000);
  });

  it('reports one session without waiting for another', async () => {
    const { emit } = await start();
    fs.writeFileSync(path.join(home, 'hold'), '');
    await emit('model_call_started');
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(home, 'started'))).toBe(true),
      5_000,
    );
    fs.rmSync(path.join(home, 'started'));
    await emit(
      'model_call_started',
      {},
      {
        ...pm,
        sessionId: 'claw-2',
        sessionKey: 'agent:pm:other',
      },
    );
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(home, 'started'))).toBe(true),
      5_000,
    );
    expect(names()).toEqual([]);
    fs.rmSync(path.join(home, 'hold'));
    await vi.waitFor(() => expect(names()).toHaveLength(4), 5_000);
  });

  it('does nothing until an agent is named', async () => {
    const { handlers } = await start([]);
    expect(handlers.size).toBe(0);
  });
});
