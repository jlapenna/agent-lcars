import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPENCODE_NOTICES_MODULE } from '../hook/opencode-plugin-source';
import {
  type AttachFrame,
  NativeChannels,
  REATTACH_GRACE_MS,
  ROTATE_AFTER_MS,
} from './native-channels';
import { type NoticesServer, serveNotices } from './notices-server';

const SESSION = 'ses_native';
const CLIENT = 'client-a';

function attachable() {
  const channels = new NativeChannels({
    now: Date.now,
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
  });
  const attach = (
    delivered: string[] = [],
    submitted: string[] = [],
    state: 'idle' | 'working' = 'idle',
    client = CLIENT,
  ) => {
    const frames: AttachFrame[] = [];
    const stream = {
      write: (frame: AttachFrame) => void frames.push(frame),
      end: vi.fn(),
    };
    channels.attach(
      {
        sessionId: SESSION,
        client,
        runtime: 'opencode',
        state,
        delivered,
        submitted,
      },
      stream,
    );
    return { frames, stream };
  };
  const submit = (ids: string[], waitMs = 1_000) =>
    channels.submit(SESSION, ids, (missing) => missing.join('+'), waitMs);
  return { channels, attach, submit };
}

describe('NativeChannels', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is delivered only once every notice entered the conversation', async () => {
    const { channels, attach, submit } = attachable();
    const { frames } = attach();
    const result = submit(['a', 'b']);
    expect(frames).toEqual([{ ids: ['a', 'b'], text: 'a+b' }]);
    channels.acknowledge(SESSION, CLIENT, ['a'], true);
    channels.acknowledge(SESSION, CLIENT, ['b'], true);
    expect(await result).toBe('delivered');
  });

  it('never sends again what the session holds or has taken in', async () => {
    const { channels, attach, submit } = attachable();
    const first = attach();
    const slow = submit(['a']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await slow).toBe('pending');

    channels.closed(SESSION, first.stream);
    const second = attach(['b'], ['a']);
    const result = submit(['a', 'b', 'c']);
    expect(second.frames).toEqual([{ ids: ['c'], text: 'c' }]);
    channels.acknowledge(SESSION, CLIENT, ['a', 'c'], true);
    expect(await result).toBe('delivered');
  });

  it('finishes a submission acknowledged after the session reconnected', async () => {
    const { channels, attach, submit } = attachable();
    const { stream } = attach();
    const result = submit(['a']);
    channels.closed(SESSION, stream);
    attach(['a']);
    expect(await result).toBe('delivered');
  });

  it('sends again what a reconnected session never received', async () => {
    const { channels, attach, submit } = attachable();
    const { stream } = attach();
    const lost = submit(['a']);
    channels.closed(SESSION, stream);
    const { frames } = attach();
    expect(await lost).toBe('waiting');
    void submit(['a']);
    expect(frames).toEqual([{ ids: ['a'], text: 'a' }]);
  });

  it('releases a notice the harness refused', async () => {
    const { channels, attach, submit } = attachable();
    const { frames } = attach();
    const refused = submit(['a']);
    channels.acknowledge(SESSION, CLIENT, ['a'], false);
    expect(await refused).toBe('refused');
    const again = submit(['a']);
    channels.acknowledge(SESSION, CLIENT, ['a'], true);
    expect(await again).toBe('delivered');
    expect(frames).toHaveLength(2);
  });

  it('gives a dropped session time to attach before another channel is used', async () => {
    const { channels, attach } = attachable();
    await vi.advanceTimersByTimeAsync(REATTACH_GRACE_MS);
    expect(channels.target(SESSION, 'opencode')).toBeUndefined();
    const { stream } = attach([], [], 'working');
    expect(channels.target(SESSION, 'opencode')).toBe('working');
    channels.setState(SESSION, CLIENT, 'idle');
    expect(channels.target(SESSION, 'opencode')).toBe('idle');
    channels.closed(SESSION, stream);
    expect(channels.target(SESSION, 'opencode')).toBe('settling');
    await vi.advanceTimersByTimeAsync(REATTACH_GRACE_MS);
    expect(channels.target(SESSION, 'opencode')).toBeUndefined();
  });

  it('waits after a start only for harnesses that can attach', () => {
    const { channels } = attachable();
    expect(channels.target(SESSION, 'pi')).toBe('settling');
    expect(channels.target(SESSION, 'codex')).toBeUndefined();
    expect(channels.target(SESSION, undefined)).toBeUndefined();
  });

  it('tells a replaced stream to stop and a long one to attach again', async () => {
    const { channels, attach } = attachable();
    const old = attach();
    const current = attach();
    expect(old.frames).toEqual([{ end: 'replaced' }]);
    channels.closed(SESSION, old.stream);
    expect(channels.target(SESSION, 'opencode')).toBe('idle');
    await vi.advanceTimersByTimeAsync(ROTATE_AFTER_MS);
    expect(current.frames).toEqual([{ end: 'rotate' }]);
  });

  it('ignores a replaced client', async () => {
    const { channels, attach, submit } = attachable();
    attach();
    const { stream } = attach([], [], 'working', 'client-b');
    const result = submit(['a']);
    channels.setState(SESSION, CLIENT, 'idle');
    channels.acknowledge(SESSION, CLIENT, ['a'], false);
    channels.detach(SESSION, CLIENT);
    expect(channels.target(SESSION, 'opencode')).toBe('working');
    expect(stream.end).not.toHaveBeenCalled();
    channels.acknowledge(SESSION, 'client-b', ['a'], true);
    expect(await result).toBe('delivered');
    channels.detach(SESSION, 'client-b');
    expect(stream.end).toHaveBeenCalled();
  });
});

/** The client the OpenCode plugin and the Pi extension ship. */
interface NoticesModule {
  attachNotices(
    runtime: string,
    sessionId: string,
    state: string,
    submit: (frame: { ids: string[]; text: string }) => unknown,
  ): void;
  settleNotices(sessionId: string, ids: string[], ok: boolean): void;
  detachNotices(sessionId: string): void;
}

describe('attached session over the socket', () => {
  let directory: string;
  let server: NoticesServer | undefined;
  let client: NoticesModule;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-notices-'));
    vi.stubEnv('LCARS_RUN_ID', '');
    vi.stubEnv('LCARS_EVENTS_SOCKET', path.join(directory, 'events.sock'));
    const file = path.join(directory, 'notices.mjs');
    fs.writeFileSync(file, OPENCODE_NOTICES_MODULE);
    client = await vi.importActual<NoticesModule>(file);
  });
  afterEach(async () => {
    client.detachNotices(SESSION);
    await server?.close();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const socket = () => path.join(directory, 'notices.sock');

  it('delivers, reconnects after the agent restarts, and does not repeat', async () => {
    const first = attachable();
    const log = vi.fn();
    server = await serveNotices(socket(), first.channels, log);
    expect(fs.statSync(socket()).mode & 0o777).toBe(0o600);
    const received: string[] = [];
    client.attachNotices('opencode', SESSION, 'idle', ({ ids, text }) => {
      received.push(text);
      client.settleNotices(SESSION, ids, true);
    });
    await vi.waitFor(() =>
      expect(first.channels.counts().get('opencode')).toBe(1),
    );
    expect(await first.submit(['a'])).toBe('delivered');
    client.attachNotices('opencode', SESSION, 'working', () => undefined);
    await vi.waitFor(() =>
      expect(first.channels.target(SESSION, 'opencode')).toBe('working'),
    );

    await server.close();
    const second = attachable();
    server = await serveNotices(socket(), second.channels, log);
    await vi.waitFor(
      () => expect(second.channels.target(SESSION, 'opencode')).toBe('working'),
      { timeout: 5_000 },
    );
    expect(await second.submit(['a'])).toBe('delivered');
    expect(received).toEqual(['a']);
    expect(JSON.stringify(log.mock.calls)).not.toContain('"text"');
  });

  it('releases a notice whose submission failed, and stops when detached', async () => {
    const { channels, submit } = attachable();
    server = await serveNotices(socket(), channels, vi.fn());
    client.attachNotices('pi', SESSION, 'idle', () => {
      throw new Error('refused');
    });
    await vi.waitFor(() => expect(channels.counts().get('pi')).toBe(1));
    expect(await submit(['a'])).toBe('refused');
    client.detachNotices(SESSION);
    await vi.waitFor(() => expect(channels.counts().size).toBe(0));
  });

  it('keeps a second process attached when the one it replaced exits', async () => {
    const { channels, submit } = attachable();
    server = await serveNotices(socket(), channels, vi.fn());
    client.attachNotices('opencode', SESSION, 'idle', () => undefined);
    await vi.waitFor(() => expect(channels.counts().size).toBe(1));
    const file = path.join(directory, 'second.mjs');
    fs.writeFileSync(file, OPENCODE_NOTICES_MODULE);
    const second = await vi.importActual<NoticesModule>(file);
    second.attachNotices('opencode', SESSION, 'working', ({ ids }) =>
      second.settleNotices(SESSION, ids, true),
    );
    await vi.waitFor(() =>
      expect(channels.target(SESSION, 'opencode')).toBe('working'),
    );
    const detach = vi.spyOn(channels, 'detach');
    client.detachNotices(SESSION);
    await vi.waitFor(() => expect(detach).toHaveBeenCalled());
    expect(channels.target(SESSION, 'opencode')).toBe('working');
    expect(await submit(['a'])).toBe('delivered');
    second.detachNotices(SESSION);
    await vi.waitFor(() => expect(channels.counts().size).toBe(0));
  });

  it('retries from the start again after each time it attached', async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      if (ms >= 1000 && ms <= 30_000) delays.push(ms);
      return real(fn, ms / 100);
    }) as typeof setTimeout);
    try {
      const agent = async () => {
        const { channels } = attachable();
        server = await serveNotices(socket(), channels, vi.fn());
        return channels;
      };
      let channels = await agent();
      client.attachNotices('opencode', SESSION, 'idle', () => undefined);
      const attached = () =>
        vi.waitFor(() => expect(channels.counts().size).toBe(1));
      await attached();
      await server?.close();
      await vi.waitFor(() => expect(delays).toContain(4000));
      channels = await agent();
      await attached();
      delays.length = 0;
      await server?.close();
      await vi.waitFor(() => expect(delays).toContain(1000));
    } finally {
      vi.mocked(globalThis.setTimeout).mockRestore();
    }
  });

  it('never attaches a dispatched run', async () => {
    vi.stubEnv('LCARS_RUN_ID', 'run-1');
    const { channels } = attachable();
    server = await serveNotices(socket(), channels, vi.fn());
    client.attachNotices('opencode', SESSION, 'idle', () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(channels.counts().size).toBe(0);
  });
});
