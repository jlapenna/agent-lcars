import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import telemetry from '../../agents/opencode/lcars-telemetry/index.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  mkdtemp: vi.fn(),
  readdir: vi.fn(),
  rm: vi.fn(async () => undefined),
  stat: vi.fn(),
  writeFile: vi.fn(async () => undefined),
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
