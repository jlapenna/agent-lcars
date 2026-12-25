import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import telemetry from '../../agents/opencode/lcars-telemetry/index.js';
import { attachNotices } from '../../agents/opencode/lcars-telemetry/notices.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  mkdtemp: vi.fn(),
  readdir: vi.fn(),
  rm: vi.fn(async () => undefined),
  stat: vi.fn(),
  writeFile: vi.fn(async () => undefined),
}));
vi.mock('../../agents/opencode/lcars-telemetry/notices.js', () => ({
  attachNotices: vi.fn(),
  detachNotices: vi.fn(),
  noticesAttached: vi.fn(() => false),
  settleNotices: vi.fn(),
}));

const payloads: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  payloads.length = 0;
  vi.stubEnv('LCARS_RUN_ID', 'owned-disposal-run');
  vi.stubEnv('LCARS_TELEMETRY_CREDENTIALS_FILE', '/owned/unused-credential');
  vi.mocked(readdir).mockResolvedValue([]);
  vi.mocked(mkdtemp).mockResolvedValue('/owned/lcars-opencode-ABC123');
  vi.mocked(spawn).mockImplementation(() => {
    const child = new EventEmitter();
    const stdin = new PassThrough();
    let text = '';
    stdin.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    stdin.on('finish', () => payloads.push(text));
    return Object.assign(child, { stdin, unref: vi.fn() }) as ChildProcess;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('hands the final Stop to the detached client before setup cleanup resolves', async () => {
  let releaseGet!: (value?: {
    id: string;
    location: { directory: string };
  }) => void;
  const blocked = new Promise<{
    id: string;
    location: { directory: string };
  }>((resolve) => {
    releaseGet = resolve as never;
  });
  const info = {
    id: 'owned-session',
    location: { directory: '/owned/work' },
  };
  const get = vi
    .fn()
    .mockResolvedValue(info)
    .mockImplementationOnce(() => blocked);
  const context = vi.fn(async () => []);
  const queuedEvents = [
    { type: 'session.execution.started', data: { sessionID: info.id } },
    { type: 'session.execution.succeeded', data: { sessionID: info.id } },
  ];
  const cleanup = await telemetry.setup({
    location: { directory: '/owned/work' },
    session: { get, context },
    event: {
      subscribe: async function* ({ signal }: { signal?: AbortSignal }) {
        for (const ev of queuedEvents) {
          if (signal?.aborted) return;
          yield ev;
        }
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(get).toHaveBeenCalledTimes(1);
  let settled = false;
  const disposal = Promise.resolve(cleanup?.()).then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  releaseGet(info);
  await disposal;
  expect(settled).toBe(true);
  expect(payloads.map((text) => JSON.parse(text).hook_event_name)).toEqual([
    'SessionStart',
    'Stop',
  ]);
  expect(JSON.parse(payloads[1]).cwd).toBe('/owned/work');
});

it('bounds disposal when the session lookup never answers', async () => {
  vi.useFakeTimers();
  const get = vi.fn(() => new Promise(() => undefined));
  const cleanup = await telemetry.setup({
    location: { directory: '/owned/work' },
    session: { get, context: vi.fn(async () => []) },
    event: {
      subscribe: async function* () {
        yield {
          type: 'session.execution.succeeded',
          data: { sessionID: 'owned-session' },
        };
      },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(get).toHaveBeenCalledTimes(1);
  let settled = false;
  const disposal = Promise.resolve(cleanup?.()).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await disposal;
  expect(settled).toBe(true);
  expect(spawn).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
});

it.each([
  ['attaches a session once its lookup answers', false, 1],
  ['does not attach a session after disposal', true, 0],
])('%s', async (_name, dispose, attached) => {
  vi.stubEnv('LCARS_RUN_ID', '');
  const info = { id: 'owned-session', location: { directory: '/owned/work' } };
  let answer!: (value: typeof info) => void;
  const lookup = new Promise<typeof info>((resolve) => {
    answer = resolve;
  });
  const cleanup = await telemetry.setup({
    location: { directory: '/owned/work' },
    session: { get: vi.fn(() => lookup), context: vi.fn(async () => []) },
    event: {
      subscribe: async function* () {
        yield {
          type: 'session.execution.started',
          data: { sessionID: info.id },
        };
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const disposal = dispose ? cleanup?.() : undefined;
  await new Promise((resolve) => setImmediate(resolve));
  answer(info);
  await disposal;
  await new Promise((resolve) => setImmediate(resolve));
  expect(attachNotices).toHaveBeenCalledTimes(attached);
  await cleanup?.();
});

it.each([
  [
    'keeps the latest state when lookups answer out of order',
    undefined,
    ['working'],
  ],
  [
    'does not attach a session deleted during its lookup',
    'session.deleted',
    [],
  ],
])('%s', async (_name, last, expected) => {
  vi.stubEnv('LCARS_RUN_ID', '');
  const info = { id: 'owned-session', location: { directory: '/owned/work' } };
  const answers: (() => void)[] = [];
  const get = vi.fn(
    () =>
      new Promise((resolve) => {
        answers.push(() => resolve(info));
      }),
  );
  const types = ['session.idle', 'session.execution.started', last];
  const cleanup = await telemetry.setup({
    location: { directory: '/owned/work' },
    session: { get, context: vi.fn(async () => []) },
    event: {
      subscribe: async function* () {
        for (const type of types)
          if (type) yield { type, data: { sessionID: info.id } };
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  for (const answer of answers.reverse()) {
    answer();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const states = vi.mocked(attachNotices).mock.calls.map((call) => call[2]);
  expect([...new Set(states)]).toEqual(expected);
  await cleanup?.();
});

it('adds notice context for a completed tool to the running turn', async () => {
  vi.stubEnv('LCARS_RUN_ID', '');
  const notices: string[] = [];
  vi.mocked(spawn).mockImplementation((_command, args) => {
    const child = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let text = '';
    stdin.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    stdin.on('finish', () => {
      if ((args as string[])[1] !== 'notice') return;
      notices.push(text);
      stdout.end(
        JSON.stringify({
          hookSpecificOutput: { additionalContext: 'Context for the model' },
        }),
      );
      stdout.on('end', () => child.emit('close', 0));
    });
    return Object.assign(child, {
      stdin,
      stdout,
      unref: vi.fn(),
    }) as unknown as ChildProcess;
  });
  const synthetic = vi.fn(async () => undefined);
  const sessionID = 'owned-session';
  const cleanup = await telemetry.setup({
    location: { directory: '/owned/work' },
    session: {
      get: vi.fn(async ({ sessionID: id }: { sessionID: string }) =>
        id === sessionID
          ? { id, location: { directory: '/session/work' } }
          : { id },
      ),
      context: vi.fn(async () => []),
      synthetic,
    },
    event: {
      // The event shapes OpenCode 2.6.7 sends.
      subscribe: async function* () {
        // A session whose directory is unknown cannot be admitted.
        const unknown = { sessionID: 'no-directory', id: 'call-0' };
        yield {
          type: 'session.tool.input.started',
          data: { ...unknown, name: 'outline_create_document' },
        };
        yield {
          type: 'session.tool.success',
          data: { ...unknown, content: [] },
        };
        yield {
          type: 'session.tool.input.started',
          data: { sessionID, id: 'call-1', name: 'outline_create_document' },
        };
        yield {
          type: 'session.tool.called',
          data: { sessionID, id: 'call-1', input: { title: 'Plan' } },
        };
        yield {
          type: 'session.tool.success',
          data: {
            sessionID,
            id: 'call-1',
            content: [{ type: 'text', text: '{"id":"doc"}' }],
          },
        };
      },
    },
  });
  await vi.waitFor(() => expect(synthetic).toHaveBeenCalledTimes(1));
  expect(synthetic).toHaveBeenCalledWith({
    sessionID,
    text: 'Context for the model',
    description: 'LCARS notice',
    delivery: 'steer',
  });
  expect(notices).toHaveLength(1);
  expect(JSON.parse(notices[0])).toMatchObject({
    session_id: sessionID,
    cwd: '/session/work',
    tool_name: 'outline_create_document',
    tool_input: { title: 'Plan' },
    tool_response: '{"id":"doc"}',
  });
  await cleanup?.();
});

it('attaches the open sessions again when OpenCode reloads the plugin', async () => {
  vi.useFakeTimers();
  vi.stubEnv('LCARS_RUN_ID', '');
  const setUp = async (directory: string, events: unknown[] = []) => {
    const cleanup = await telemetry.setup({
      location: { directory },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          id: sessionID,
          location: { directory },
        }),
        context: async () => [],
      },
      event: {
        subscribe: async function* () {
          yield* events;
        },
      },
    } as never);
    await vi.advanceTimersByTimeAsync(1);
    return cleanup as () => Promise<void>;
  };
  const created = (sessionID: string) => ({
    type: 'session.created',
    data: { sessionID },
  });
  const attached = () =>
    vi
      .mocked(attachNotices)
      .mock.calls.map(([, id, state]) => `${id}:${state}`);

  const cleanup = await setUp('/a', [
    created('open'),
    created('gone'),
    { type: 'session.deleted', data: { sessionID: 'gone' } },
  ]);
  vi.mocked(attachNotices).mockClear();
  await cleanup();
  // One copy serves every directory, whichever is set up first.
  const reloaded = await setUp('/b');
  expect(attached()).toEqual(['open:idle']);
  const second = await setUp('/a');
  expect(attached()).toEqual(['open:idle']);
  await second();

  // A later start is not a reload.
  vi.mocked(attachNotices).mockClear();
  await reloaded();
  await vi.advanceTimersByTimeAsync(10_000);
  await setUp('/a');
  expect(attached()).toEqual([]);
});
