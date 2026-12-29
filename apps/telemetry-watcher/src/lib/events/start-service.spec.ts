import { describe, expect, it, vi } from 'vitest';

import {
  executeEventsEnsureCommand,
  startEventsService,
  type StartServiceDeps,
} from './start-service';

const SOCKET = '/run/user/1000/agent-lcars/events.sock';

function deps(options: {
  show?: string;
  startFails?: boolean;
  /** How many probes go unanswered first. */
  silentProbes?: number;
}) {
  let clock = 0;
  let probes = 0;
  const systemctl = vi.fn(async (args: readonly string[]) =>
    args[0] === 'show' ? options.show : options.startFails ? undefined : '',
  );
  const value: StartServiceDeps = {
    systemctl,
    answers: async () => probes++ >= (options.silentProbes ?? 0),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  return {
    value,
    started: () => systemctl.mock.calls.some(([args]) => args[0] === 'start'),
  };
}

const ENABLED = 'LoadState=loaded\nUnitFileState=enabled\n';

describe('startEventsService', () => {
  it('starts an enabled service and waits for its socket', async () => {
    const d = deps({ show: ENABLED, silentProbes: 3 });
    expect(await startEventsService(SOCKET, d.value)).toBe('started');
    expect(d.started()).toBe(true);
  });

  it.each([
    ['LoadState=loaded\nUnitFileState=disabled\n', 'disabled'],
    ['LoadState=masked\nUnitFileState=masked\n', 'masked'],
    ['LoadState=not-found\nUnitFileState=\n', 'no-service'],
    [undefined, 'no-service'],
  ])('leaves %j alone', async (show, expected) => {
    const d = deps({ show });
    expect(await startEventsService(SOCKET, d.value)).toBe(expected);
    expect(d.started()).toBe(false);
  });

  it('gives up when nothing answers in time', async () => {
    const d = deps({ show: ENABLED, silentProbes: Infinity });
    expect(await startEventsService(SOCKET, d.value)).toBe('no-answer');
  });

  it('reports a start systemd refused', async () => {
    const d = deps({ show: ENABLED, startFails: true });
    expect(await startEventsService(SOCKET, d.value)).toBe('no-answer');
  });
});

describe('lcars events ensure', () => {
  async function ensure(d: ReturnType<typeof deps>, env = {}) {
    const lines: string[] = [];
    const code = await executeEventsEnsureCommand(
      {
        env: { XDG_RUNTIME_DIR: '/run/user/1000', ...env },
        stdout: (line) => lines.push(line),
        stderr: (line) => lines.push(line),
      },
      d.value,
    );
    return { code, text: lines.join('\n') };
  }

  it('does nothing when the agent answers', async () => {
    const d = deps({ show: ENABLED });
    expect(await ensure(d)).toMatchObject({ code: 0 });
    expect(d.started()).toBe(false);
  });

  it('starts a stopped service', async () => {
    const d = deps({ show: ENABLED, silentProbes: 1 });
    expect(await ensure(d)).toMatchObject({ code: 0 });
    expect(d.started()).toBe(true);
  });

  it.each([{ LCARS_RUN_ID: 'r1' }, { LCARS_EVENTS_SOCKET: '/tmp/x.sock' }])(
    'starts nothing with %j',
    async (env) => {
      const d = deps({ show: ENABLED, silentProbes: Infinity });
      expect(await ensure(d, env)).toMatchObject({ code: 1 });
      expect(d.started()).toBe(false);
    },
  );
});
