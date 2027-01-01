import { ORPCError } from '@orpc/client';
import { describe, expect, it, vi } from 'vitest';

import type { LocalCallResult, LocalRequest } from './events/local-protocol';
import type { StartServiceResult } from './events/start-service';
import {
  executeSessionEventsCommand,
  retiredSessionForm,
  sessionEventsUsage,
} from './session-events-command';

const VIEW = {
  id: '5f0c2a9e7b1d4c3a8e6f0b2d4c6a8e0f',
  key: 'lcars:session:other',
  source: 'lcars:session' as const,
  kinds: ['ended'],
  until: 'ended',
  target: { type: 'session' as const, sessionId: 's1', host: 'pike' },
  createdAt: '2026-11-25T12:00:00.000Z',
};

const ENV = {
  CLAUDE_CODE_SESSION_ID: 's1',
  XDG_RUNTIME_DIR: '/run/user/1000',
};

function run(
  argv: string[],
  answer: LocalCallResult = {
    ok: true,
    response: { ok: true, subscription: VIEW },
  },
  env: NodeJS.ProcessEnv = ENV,
) {
  const out: string[] = [];
  const err: string[] = [];
  const call = vi.fn(async (_socket: string, _request: LocalRequest) => answer);
  const exit = executeSessionEventsCommand(argv, {
    env,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    call,
    wait: async () => undefined,
  });
  return {
    exit,
    out: () => out.join('\n'),
    err: () => err.join('\n'),
    call,
  };
}

describe('lcars watch requests', () => {
  it('sends a validated subscription for the calling session', async () => {
    const r = run([
      'watch',
      'lcars:session:other',
      '--kinds',
      'ended, idle',
      '--until',
      'ended',
    ]);
    expect(await r.exit).toBe(0);
    expect(r.call).toHaveBeenCalledWith(
      '/run/user/1000/agent-lcars/events.sock',
      {
        version: 1,
        op: 'subscribe',
        sessionId: 's1',
        key: 'lcars:session:other',
        kinds: ['ended', 'idle'],
        until: 'ended',
      },
    );
    expect(r.out()).toContain(`Subscribed ${VIEW.id} to lcars:session:other`);
    expect(r.out()).toContain('Notices arrive in this terminal');
    expect(r.out()).toContain(`lcars unwatch ${VIEW.id}`);
  });

  it('applies watch defaults after decoding URI filters', async () => {
    const r = run([
      'watch',
      'lcars://github/pr/Example/Widget%2371?kinds=comment,closed&deliver=idle',
      '--exclude-self',
    ]);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      key: 'github:pr:example/widget#71',
      kinds: ['comment', 'closed'],
      until: 'closed',
      excludeSelf: true,
      deliver: 'idle',
    });
  });

  it('sends excluded actors, lowercased', async () => {
    const r = run([
      'watch',
      'github:pr:jlapenna/homelab#1',
      '--exclude-actors',
      'JLaPenna, agent-lcars[bot]',
    ]);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      excludeActors: ['agent-lcars[bot]', 'jlapenna'],
    });
  });

  it('normalizes a GitHub key and prints JSON on request', async () => {
    const r = run(['watch', 'github:pr:JLapenna/Homelab#3827', '--json']);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      key: 'github:pr:jlapenna/homelab#3827',
    });
    expect(JSON.parse(r.out())).toEqual(VIEW);
  });

  it.each([
    [['watch', 'nope'], 'not a key'],
    [['watch', 'lcars:session:x', '--kinds', 'merged'], 'has no kind merged'],
    [
      ['watch', 'lcars:session:x', '--kinds', 'idle', '--until', 'ended'],
      'is not covered by the subscribed kinds',
    ],
    [
      [
        'watch',
        'github:pr:jlapenna/homelab#1',
        '--exclude-actors',
        '@jlapenna',
      ],
      'plain logins',
    ],
  ])('refuses %j locally with exit 2', async (argv, message) => {
    const r = run(argv);
    expect(await r.exit).toBe(2);
    expect(r.err()).toContain(message);
    expect(r.call).not.toHaveBeenCalled();
  });

  it.each([
    [['watch']],
    [['watch', 'a', 'b']],
    [['watch', 'lcars:session:x', '--all']],
    [['watch', 'lcars:session:x', '--bogus']],
    [['watch', 'lcars:session:x', '--kinds', ',']],
    [['unwatch']],
    [['watches', 'extra']],
    [['other']],
  ])('prints usage for %j', async (argv) => {
    const r = run(argv);
    expect(await r.exit).toBe(2);
    expect(r.err()).toContain('Usage:');
    expect(r.call).not.toHaveBeenCalled();
  });

  it('needs a session id', async () => {
    const r = run(['watch', 'lcars:session:x'], undefined, {
      XDG_RUNTIME_DIR: '/run/user/1000',
    });
    expect(await r.exit).toBe(1);
    expect(r.err()).toContain('no session id');
  });

  it('explains an agent that is not running or not configured', async () => {
    const notRunning = run(['watch', 'lcars:session:x'], {
      ok: false,
      reason: 'not-running',
    });
    expect(await notRunning.exit).toBe(1);
    expect(notRunning.err()).toContain(
      'the LCARS events agent is not running on this host',
    );

    const notConfigured = run(['watch', 'lcars:session:x'], {
      ok: true,
      response: { ok: false, error: 'not-configured', message: 'x' },
    });
    expect(await notConfigured.exit).toBe(1);
    expect(notConfigured.err()).toContain('is not configured');
    expect(notConfigured.err()).toContain('events-key.json');
  });

  it('explains a session LCARS does not see on this host', async () => {
    const r = run(['watch', 'lcars:session:x'], {
      ok: true,
      response: {
        ok: false,
        error: 'forbidden',
        message:
          'session s1 is not a live session that LCARS telemetry reports on this host (403)',
      },
    });
    expect(await r.exit).toBe(1);
    expect(r.err()).toContain('session s1 is not a live session');
    expect(r.err()).toContain('lcars hook is installed');
    expect(r.call).toHaveBeenCalledTimes(10);
  });

  it('does not retry a permanent hook source denial', async () => {
    const message = 'Hook source example is not available to this subscriber';
    const r = run(['watch', 'hook:example'], {
      ok: true,
      response: { ok: false, error: 'forbidden', message },
    });
    expect(await r.exit).toBe(1);
    expect(r.err()).toContain(message);
    expect(r.call).toHaveBeenCalledOnce();
  });

  it('waits for the first report of a session that just started', async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        response: {
          ok: false,
          error: 'forbidden',
          message: 'Session s1 is not a live session reported by pike',
        },
      })
      .mockResolvedValue({
        ok: true,
        response: { ok: true, subscription: VIEW },
      });
    const wait = vi.fn(async () => undefined);
    const exit = await executeSessionEventsCommand(
      ['watch', 'lcars:session:x'],
      {
        env: { LCARS_SESSION_ID: 's1', XDG_RUNTIME_DIR: '/run/user/1000' },
        stdout: () => undefined,
        stderr: () => undefined,
        call,
        wait,
      },
    );
    expect(exit).toBe(0);
    expect(call).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledOnce();
  });
});

describe('lcars watch defaults', () => {
  function watch(
    argv: string[],
    selfLogin?: () => Promise<string | undefined>,
  ) {
    const err: string[] = [];
    const call = vi.fn(
      async (
        _socket: string,
        _request: LocalRequest,
      ): Promise<LocalCallResult> => ({
        ok: true,
        response: { ok: true, subscription: VIEW },
      }),
    );
    const exit = executeSessionEventsCommand(['watch', ...argv], {
      env: ENV,
      stdout: () => undefined,
      stderr: (line) => err.push(line),
      call,
      ...(selfLogin && { selfLogin }),
    });
    return { exit, call, err: () => err.join('\n') };
  }

  it('watches a pasted pull request URL for attention events until it closes', async () => {
    const r = watch(['https://github.com/JLapenna/Homelab/pull/3827/files']);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toEqual({
      version: 1,
      op: 'subscribe',
      sessionId: 's1',
      key: 'github:pr:jlapenna/homelab#3827',
      // Sent unexpanded so the router fits it to the delivering source.
      kinds: ['attention'],
      until: 'closed',
    });
  });

  it('requests idle-only delivery and rejects unknown delivery modes', async () => {
    const args = ['github:pr:jlapenna/homelab#1', '--deliver'];
    const idle = watch([...args, 'idle']);
    expect(await idle.exit).toBe(0);
    expect(idle.call.mock.calls[0][1]).toMatchObject({ deliver: 'idle' });
    const invalid = watch([...args, 'blocked']);
    expect(await invalid.exit).toBe(2);
    expect(invalid.call).not.toHaveBeenCalled();
  });

  it('ends a run watch on its terminal kind alone', async () => {
    const r = watch(['https://github.com/jlapenna/homelab/actions/runs/42']);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      key: 'github:run:jlapenna/homelab/42',
      kinds: ['attention'],
    });
    expect(r.call.mock.calls[0][1]).not.toHaveProperty('until');
  });

  it('takes outcome selectors in place of the preset', async () => {
    const r = watch([
      'github:pr:jlapenna/homelab#1',
      '--kinds',
      'review:changes_requested,checks-finished',
      '--until',
      'checks-finished:passed',
    ]);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      kinds: ['review:changes_requested', 'checks-finished'],
      until: 'checks-finished:passed',
    });
  });

  it('delivers every kind for --kinds all and still ends on close', async () => {
    const r = watch(['github:pr:jlapenna/homelab#1', '--kinds', 'all']);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).not.toHaveProperty('kinds');
    expect(r.call.mock.calls[0][1]).toMatchObject({ until: 'closed' });
  });

  it.each([
    ['github:pr:jlapenna/homelab#1', 'attention'],
    ['github:issue:jlapenna/homelab#1', 'attention'],
    ['github:issue:jlapenna/homelab#1', 'comment,closed'],
  ])('keeps the default close for %s with --kinds %s', async (key, kinds) => {
    const r = watch([key, '--kinds', kinds]);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({ until: 'closed' });
  });

  it('leaves a filter without close to its own lifetime', async () => {
    const r = watch(['github:pr:jlapenna/homelab#1', '--kinds', 'merged']);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({ kinds: ['merged'] });
    expect(r.call.mock.calls[0][1]).not.toHaveProperty('until');
  });

  it('refuses an outcome the kind does not have', async () => {
    const r = watch(['github:pr:jlapenna/homelab#1', '--kinds', 'review:lgtm']);
    expect(await r.exit).toBe(2);
    expect(r.err()).toContain(
      'review has no outcome lgtm; its outcomes are approved, changes_requested, commented',
    );
    expect(r.call).not.toHaveBeenCalled();
  });

  it('excludes the gh login for me', async () => {
    const r = watch(
      ['github:pr:jlapenna/homelab#1', '--exclude-actors', 'me,Renovate[bot]'],
      async () => 'JLaPenna',
    );
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toMatchObject({
      excludeActors: ['jlapenna', 'renovate[bot]'],
    });
  });

  it('refuses me when gh is not signed in', async () => {
    const r = watch(
      ['github:pr:jlapenna/homelab#1', '--exclude-actors', 'me'],
      async () => undefined,
    );
    expect(await r.exit).toBe(2);
    expect(r.err()).toContain('--exclude-actors me needs gh signed in');
    expect(r.call).not.toHaveBeenCalled();
  });
});

describe('lcars watches', () => {
  const listed: LocalCallResult = {
    ok: true,
    response: { ok: true, subscriptions: [VIEW] },
  };

  it("lists this session's subscriptions", async () => {
    const r = run(['watches'], listed);
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toEqual({
      version: 1,
      op: 'list',
      sessionId: 's1',
    });
    expect(r.out()).toBe(
      `${VIEW.id}  lcars:session:other  kinds=ended  until=ended  session=s1  since 2026-11-25T12:00:00.000Z`,
    );
  });

  it('lists the whole host with --all, without a session, as JSON', async () => {
    const r = run(['watches', '--all', '--json'], listed, {
      XDG_RUNTIME_DIR: '/run/user/1000',
    });
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toEqual({ version: 1, op: 'list' });
    expect(JSON.parse(r.out())).toEqual({ subscriptions: [VIEW] });
  });

  it('says when there are none', async () => {
    const r = run(['watches'], {
      ok: true,
      response: { ok: true, subscriptions: [] },
    });
    expect(await r.exit).toBe(0);
    expect(r.out()).toBe('No subscriptions.');
  });
});

describe('lcars unwatch', () => {
  it('removes one by id', async () => {
    const r = run(['unwatch', VIEW.id], {
      ok: true,
      response: { ok: true, deleted: VIEW.id },
    });
    expect(await r.exit).toBe(0);
    expect(r.call.mock.calls[0][1]).toEqual({
      version: 1,
      op: 'unsubscribe',
      id: VIEW.id,
    });
    expect(r.out()).toBe(`Unsubscribed ${VIEW.id}`);
  });

  it('reports when a subscription already ended via a terminal event', async () => {
    const r = run(['unwatch', VIEW.id], {
      ok: true,
      response: {
        ok: true,
        deleted: VIEW.id,
        alreadyEnded: {
          key: 'github:pr:jlapenna/homelab#3971',
          kind: 'merged',
          occurredAt: '2026-11-29T19:00:00.000Z',
        },
      },
    });
    expect(await r.exit).toBe(0);
    expect(r.out()).toBe(
      `Subscription ${VIEW.id} already ended (merged on github:pr:jlapenna/homelab#3971 at 2026-11-29T19:00:00.000Z).`,
    );
  });

  it('refuses a malformed id and reports a missing one', async () => {
    const bad = run(['unwatch', '../etc']);
    expect(await bad.exit).toBe(2);
    expect(bad.call).not.toHaveBeenCalled();

    const missing = run(['unwatch', VIEW.id, '--json'], {
      ok: true,
      response: {
        ok: false,
        error: 'not-found',
        message: 'no such subscription on this host',
      },
    });
    expect(await missing.exit).toBe(1);
    expect(missing.err()).toContain('no such subscription on this host');
  });
});

describe('retired lcars session forms', () => {
  it.each([
    ['subscribe', 'use lcars watch <key> --kinds all'],
    ['watch', 'use lcars watch ('],
    ['subscriptions', 'use lcars watches'],
    ['unsubscribe', 'use lcars unwatch'],
  ])('names the replacement for session %s', (subcommand, replacement) => {
    expect(retiredSessionForm(subcommand)).toContain(
      `lcars session ${subcommand} was retired; ${replacement}`,
    );
  });

  it('leaves the other session subcommands alone', () => {
    for (const subcommand of ['title', 'status', 'archive', '', 'toString'])
      expect(retiredSessionForm(subcommand)).toBeUndefined();
  });

  it('does not accept the old names as top-level commands', async () => {
    for (const argv of [['subscribe', 'lcars:session:x'], ['subscriptions']]) {
      const r = run(argv);
      expect(await r.exit).toBe(2);
      expect(r.call).not.toHaveBeenCalled();
    }
  });
});

describe('help', () => {
  it('explains keys, kinds, --until and what a notice looks like', async () => {
    const r = run(['watch', '--help']);
    expect(await r.exit).toBe(0);
    const help = r.out();
    expect(help).toBe(sessionEventsUsage());
    expect(help).toContain('lcars:session:<session-id>');
    expect(help).toContain('idle, ended; ends on ended');
    expect(help).toContain('github:pr:<owner>/<repo>#<number>');
    expect(help).toContain('--until <sel>');
    expect(help).toContain('lcars watch <key|url>');
    expect(help).toContain('review:approved|changes_requested|commented');
    expect(help).toContain(
      '[lcars-event] github:pr:jlapenna/homelab#3827 review by jlapenna',
    );
    expect(help).toContain('--deliver running|idle');
  });
});

describe('inside a dispatched run (#3570)', () => {
  const RUN_ENV = {
    // A run also carries a provider session id; the run token wins.
    CLAUDE_CODE_SESSION_ID: 's1',
    LCARS_RUN_ID: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
    LCARS_RUN_TOKEN: 'run-token-1',
    LCARS_CONSOLE_URL: 'https://lcars.test',
  };
  const WORK_VIEW = {
    ...VIEW,
    key: 'github:run:jlapenna/agent-lcars/42',
    source: 'github:run' as const,
    kinds: undefined,
    until: 'completed',
    target: { type: 'work' as const, workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
  };

  function inRun(argv: string[], status: number, body: unknown) {
    const out: string[] = [];
    const err: string[] = [];
    const call = vi.fn();
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const exit = executeSessionEventsCommand(argv, {
      env: RUN_ENV,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      call,
      fetch: fetchImpl as unknown as typeof fetch,
    });
    return {
      exit,
      out: () => out.join('\n'),
      err: () => err.join('\n'),
      call,
      request: async () => {
        const [input, init] = fetchImpl.mock.calls[0]!;
        const request = new Request(input, init);
        return {
          method: request.method,
          url: request.url,
          authorization: request.headers.get('authorization'),
          body: request.method === 'GET' ? undefined : await request.json(),
        };
      },
    };
  }

  it('subscribes the run’s Work through LCARS with the run token, not the delivery agent', async () => {
    const r = inRun(
      [
        'watch',
        'github:run:jlapenna/agent-lcars/42',
        '--kinds',
        'all',
        '--until',
        'completed',
      ],
      201,
      WORK_VIEW,
    );
    expect(await r.exit).toBe(0);
    expect(r.call).not.toHaveBeenCalled();
    expect(await r.request()).toEqual({
      method: 'POST',
      url: 'https://lcars.test/api/work/v1/events/subscriptions',
      authorization: 'Bearer run-token-1',
      body: {
        runId: RUN_ENV.LCARS_RUN_ID,
        key: 'github:run:jlapenna/agent-lcars/42',
        until: 'completed',
      },
    });
    expect(r.out()).toContain(
      `Subscribed ${VIEW.id} to github:run:jlapenna/agent-lcars/42 for Work 01J5Z3K9QX8F0N2B4V6C8D1E3G`,
    );
    expect(r.out()).toContain('end your turn with the waiting deliverable');
  });

  it('lists and removes the Work’s subscriptions', async () => {
    const listed = inRun(['watches'], 200, {
      subscriptions: [WORK_VIEW],
    });
    expect(await listed.exit).toBe(0);
    expect(await listed.request()).toMatchObject({
      method: 'GET',
      url: `https://lcars.test/api/work/v1/events/subscriptions?runId=${encodeURIComponent(RUN_ENV.LCARS_RUN_ID)}`,
    });
    expect(listed.out()).toContain('work=01J5Z3K9QX8F0N2B4V6C8D1E3G');

    const removed = inRun(['unwatch', VIEW.id], 200, {
      id: VIEW.id,
      deleted: true,
    });
    expect(await removed.exit).toBe(0);
    expect(await removed.request()).toMatchObject({
      method: 'DELETE',
      url: `https://lcars.test/api/work/v1/events/subscriptions/${VIEW.id}`,
      body: { runId: RUN_ENV.LCARS_RUN_ID },
    });
    expect(removed.out()).toBe(`Unsubscribed ${VIEW.id}`);
  });

  it('reports a refusal from LCARS', async () => {
    const forbidden = inRun(
      ['watch', 'lcars:session:x'],
      403,
      new ORPCError('FORBIDDEN', {
        message: 'A run may subscribe only its own Work',
      }).toJSON(),
    );
    expect(await forbidden.exit).toBe(1);
    expect(forbidden.err()).toContain('A run may subscribe only its own Work');

    const expired = inRun(
      ['watches'],
      401,
      new ORPCError('UNAUTHORIZED', {
        message: 'Invalid or expired run token',
      }).toJSON(),
    );
    expect(await expired.exit).toBe(1);
    expect(expired.err()).toContain('the run may have ended');
  });

  it('refuses --all in a run', async () => {
    const r = inRun(['watches', '--all'], 200, { subscriptions: [] });
    expect(await r.exit).toBe(2);
  });
});

describe('starting a stopped events agent', () => {
  const stopped: LocalCallResult = { ok: false, reason: 'not-running' };
  const listed: LocalCallResult = {
    ok: true,
    response: { ok: true, subscriptions: [] },
  };
  function watches(
    started: StartServiceResult,
    answers: LocalCallResult[],
    env: NodeJS.ProcessEnv = ENV,
  ) {
    const err: string[] = [];
    const call = vi.fn(async () => answers.shift() ?? stopped);
    const startService = vi.fn(async () => started);
    const exit = executeSessionEventsCommand(['watches'], {
      env,
      stdout: () => undefined,
      stderr: (line) => err.push(line),
      call,
      startService,
    });
    return { exit, err, call, startService };
  }

  it('starts the service and sends the request again', async () => {
    const r = watches('started', [stopped, listed]);
    expect(await r.exit).toBe(0);
    expect(r.call).toHaveBeenCalledTimes(2);
    expect(r.err.join()).toContain('Started the LCARS events agent');
  });

  it('says why it could not start and does not retry', async () => {
    const r = watches('masked', [stopped]);
    expect(await r.exit).toBe(1);
    expect(r.call).toHaveBeenCalledTimes(1);
    expect(r.err.join()).toContain('systemctl --user unmask');
  });

  it.each([
    ['the agent answered', [listed], ENV],
    [
      'the agent is slow',
      [{ ok: false, reason: 'timeout' } satisfies LocalCallResult],
      ENV,
    ],
    [
      'the socket is a custom one',
      [stopped],
      { ...ENV, LCARS_EVENTS_SOCKET: '/tmp/custom.sock' },
    ],
  ])('starts nothing when %s', async (_name, answers, env) => {
    const r = watches('started', [...answers], env);
    await r.exit;
    expect(r.startService).not.toHaveBeenCalled();
  });
});
