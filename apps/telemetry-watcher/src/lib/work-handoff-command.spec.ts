import { describe, expect, it, vi } from 'vitest';

import { defaultWorkCommandDeps, executeWorkCommand } from './work-command';
import type { WorkCommandDeps } from './work-command-deps';

const SESSION = '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d';
const SHA = 'a'.repeat(40);
const WORK = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const GITHUB = { kind: 'github', repo: 'acme/widget', issue: 12 };

type Route = (body: unknown) => unknown;

function harness(
  routes: Record<
    string,
    Route | { status: number; code: string; data?: unknown; defined?: boolean }
  > = {},
  over: Partial<WorkCommandDeps> = {},
) {
  const calls: { key: string; body: unknown }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const git = vi.fn(async (args: string[]) => {
    if (args[0] === 'ls-remote') return `${SHA}\trefs/heads/fix/importer`;
    if (args[0] === 'remote') return 'git@github.com:Acme/Widget.git\n';
    return args.includes('--abbrev-ref') ? 'fix/importer' : SHA;
  });
  const deps: WorkCommandDeps = {
    origin: 'https://lcars.test',
    token: async () => 'tok',
    now: () => new Date('2026-08-26T10:00:00.000Z'),
    sleep: async () => undefined,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    session: () => ({ id: SESSION }),
    git,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' || input instanceof URL
          ? input.toString()
          : input.url,
      );
      const key = `${init?.method ?? 'GET'} ${url.pathname}`;
      const body =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ key, body });
      const route = routes[key];
      if (route === undefined) return new Response('nf', { status: 404 });
      if (typeof route !== 'function')
        return new Response(
          JSON.stringify({
            defined: route.defined ?? route.code !== 'UNAUTHORIZED',
            code: route.code,
            message: route.code,
            ...(route.data !== undefined && { data: route.data }),
          }),
          {
            status: route.status,
            headers: { 'content-type': 'application/json' },
          },
        );
      return new Response(JSON.stringify(route(body)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
    ...over,
  };
  return { deps, calls, out, err, git };
}

const recorded = (body: unknown) => ({
  handoff: {
    ...(body as object),
    host: 'pike',
    agent: 'claude-code',
    by: 'user:operator',
    at: '2026-08-26T10:00:00.000Z',
    liveness: 'live',
    standing: true,
  },
});
const PUT = 'PUT /api/work/v1/handoffs';
const RELEASE = 'POST /api/work/v1/handoffs/release';

describe('lcars work handoff', () => {
  it('records the pushed branch and commit for the session it runs in', async () => {
    const h = harness({ [PUT]: recorded });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: true });
    expect(h.calls).toEqual([
      {
        key: PUT,
        body: {
          anchor: GITHUB,
          to: 'fleet',
          sessionId: SESSION,
          branch: 'fix/importer',
          sha: SHA,
        },
      },
    ]);
    expect(h.git).toHaveBeenCalledWith([
      'ls-remote',
      'origin',
      'refs/heads/fix/importer',
    ]);
    expect(h.out).toEqual([
      `handed acme/widget#12 to the fleet: session ${SESSION} on pike, branch fix/importer at aaaaaaaaaaaa`,
    ]);
  });

  it.each([
    [
      'origin holds another commit',
      async (args: string[]) =>
        args[0] === 'ls-remote'
          ? `${'b'.repeat(40)}\trefs/heads/fix/importer`
          : args.includes('--abbrev-ref')
            ? 'fix/importer'
            : SHA,
      'origin does not hold aaaaaaaaaaaa for fix/importer (it holds bbbbbbbbbbbb): push, then run this again',
    ],
    [
      'the branch was never pushed',
      async (args: string[]) =>
        args[0] === 'ls-remote'
          ? ''
          : args.includes('--abbrev-ref')
            ? 'fix/importer'
            : SHA,
      'origin does not hold aaaaaaaaaaaa for fix/importer: push, then run this again',
    ],
    [
      'the checkout is detached',
      async (args: string[]) => (args.includes('--abbrev-ref') ? 'HEAD' : SHA),
      'the checkout is not on a branch: switch to the branch you pushed, or pass --no-branch',
    ],
    [
      'there is no checkout',
      async () => {
        throw new Error('not a git repository');
      },
      'not in a git checkout: run this from the checkout you are handing off, or pass --no-branch',
    ],
  ])('records nothing when %s', async (_name, git, message) => {
    const h = harness({ [PUT]: recorded }, { git });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.calls).toEqual([]);
    expect(h.err).toEqual([`error: ${message}`]);
  });

  it('hands off work that has no branch without reading git', async () => {
    const h = harness({ [PUT]: recorded });
    expect(
      await executeWorkCommand(['handoff', WORK, '--no-branch'], h.deps),
    ).toEqual({ ok: true });
    expect(h.git).not.toHaveBeenCalled();
    expect(h.calls[0]?.body).toEqual({
      anchor: { kind: 'work', id: WORK },
      to: 'fleet',
      sessionId: SESSION,
    });
    expect(h.out).toEqual([
      `handed ${WORK} to the fleet: session ${SESSION} on pike`,
    ]);
  });

  it('names only the session when Console left its host out', async () => {
    const h = harness({
      [PUT]: (body) => {
        const { handoff } = recorded(body);
        const {
          host: _host,
          branch: _branch,
          sha: _sha,
          ...rest
        } = handoff as Record<string, unknown>;
        return { handoff: rest };
      },
    });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: true });
    expect(h.out).toEqual([
      `handed acme/widget#12 to the fleet: session ${SESSION}`,
    ]);
  });

  it('refuses to speak for no session', async () => {
    const h = harness({ [PUT]: recorded }, { session: () => 'unset' });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.calls).toEqual([]);
    expect(h.err[0]).toContain('inside the session it speaks for');
  });

  it.each([
    ['https://github.com/octo/fork.git', 'another repository'],
    ['https://example.test/acme/widget.git', 'another host'],
    [new Error('no such remote'), 'no readable origin'],
  ])(
    'records the commit without its branch when origin is %s (%s)',
    async (origin, _why) => {
      const h = harness({ [PUT]: recorded });
      h.git.mockImplementation(async (args: string[]) => {
        if (args[0] === 'ls-remote') return `${SHA}\trefs/heads/fix/importer`;
        if (args[0] === 'remote') {
          if (origin instanceof Error) throw origin;
          return origin;
        }
        return args.includes('--abbrev-ref') ? 'fix/importer' : SHA;
      });
      expect(
        await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
      ).toEqual({ ok: true });
      expect(h.calls).toEqual([
        {
          key: PUT,
          body: { anchor: GITHUB, to: 'fleet', sessionId: SESSION, sha: SHA },
        },
      ]);
      expect(h.err).toEqual([
        "note: this checkout's origin is not acme/widget, so the commit is recorded without its branch",
      ]);
    },
  );

  it('keeps the branch of native Work, whose anchor names no repository', async () => {
    const h = harness({ [PUT]: recorded });
    expect(await executeWorkCommand(['handoff', WORK], h.deps)).toEqual({
      ok: true,
    });
    expect(h.calls[0]?.body).toMatchObject({
      branch: 'fix/importer',
      sha: SHA,
    });
    expect(h.git).not.toHaveBeenCalledWith(['remote', 'get-url', 'origin']);
  });

  it('takes the anchor from the session that holds it only with --replace', async () => {
    const OTHER = '11111111-2222-4333-8444-555555555555';
    const held = {
      [PUT]: {
        status: 409,
        code: 'CONFLICT',
        data: { reason: 'held', sessionId: OTHER },
      },
    };
    for (const sub of ['handoff', 'takeover']) {
      const h = harness(held);
      expect(await executeWorkCommand([sub, 'acme/widget#12'], h.deps)).toEqual(
        { ok: false },
      );
      expect(h.err).toEqual([
        `error: session ${OTHER} took acme/widget#12 over and still holds it: pass --replace to take it from that session`,
      ]);
      expect(h.calls[0]?.body).not.toHaveProperty('replace');
    }
    const h = harness({ [PUT]: recorded });
    await executeWorkCommand(
      ['handoff', 'acme/widget#12', '--replace'],
      h.deps,
    );
    await executeWorkCommand(
      ['takeover', 'acme/widget#12', '--replace'],
      h.deps,
    );
    expect(
      h.calls.filter(({ key }) => key === PUT).map(({ body }) => body),
    ).toEqual([
      expect.objectContaining({ to: 'fleet', replace: true }),
      expect.objectContaining({ to: 'session', replace: true }),
    ]);
  });

  it.each([
    [404, 'NOT_FOUND', 'Console has not admitted acme/widget#12'],
    [400, 'BAD_REQUEST', `Console does not see ${SESSION} as a live local`],
    [403, 'FORBIDDEN', 'a repository-bound identity cannot hand work off'],
    [401, 'UNAUTHORIZED', 'this identity may not hand off acme/widget#12'],
    [
      409,
      'CONFLICT',
      'the handoff record for acme/widget#12 changed while this ran',
      { reason: 'changed' },
    ],
    // A refusal this CLI does not know is passed on, not guessed at.
    [
      409,
      'CONFLICT',
      'Console refused the handoff of acme/widget#12: CONFLICT',
    ],
  ])('explains a %i refusal', async (status, code, message, data?: object) => {
    const h = harness({ [PUT]: { status, code, data } });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toContain(message);
    expect(h.out).toEqual([]);
  });

  it('does not blame the session for a request Console could not read', async () => {
    const h = harness({
      [PUT]: { status: 400, code: 'BAD_REQUEST', defined: false },
    });
    expect(
      await executeWorkCommand(['handoff', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.err).toEqual([
      'error: Console could not read the request: BAD_REQUEST',
    ]);
  });

  it.each([
    [['handoff']],
    [['handoff', 'acme/widget']],
    [['handoff', 'acme/widget#12', 'extra']],
    [['handoff', 'acme/widget#12', '--json']],
    [['takeover', 'acme/widget#12', '--no-branch']],
    [['release', 'acme/widget#12', '--json']],
    [['release', 'acme/widget#12', '--replace']],
    [['handoff', 'acme/widget#12', '--force']],
    [['release']],
  ])('prints usage for %j', async (argv) => {
    const h = harness({ [PUT]: recorded, [RELEASE]: () => ({}) });
    const result = await executeWorkCommand(argv, h.deps);
    expect(result.ok).toBe(false);
    expect(result.usage).toContain('work handoff <owner/repo#n|id>');
    expect(h.calls).toEqual([]);
  });
});

describe('lcars work takeover', () => {
  const run = {
    runId: 'acme/widget#12/r2',
    state: 'finished',
    pipeline: 'claude',
    createdAt: 't',
    updatedAt: 't',
    result: {
      ok: true,
      summary: 'park',
      ref: 'https://github.com/acme/widget/pull/14',
      message: 'Which importer?\nThe old one or the new one.',
    },
    delivery: {
      runId: 'acme/widget#12/r2',
      repo: 'acme/widget',
      number: 14,
      baseRef: 'main',
      head: SHA,
      state: 'waiting',
      observedAt: '2026-08-26T09:00:00.000Z',
    },
    issue: { title: 'Fix the importer' },
  };
  const owner = {
    anchor: { repo: 'acme/widget', issue: 12 },
    observedAt: 't',
    verdict: 'interactive-session',
    complete: true,
    warnings: [],
    task: {
      state: 'parked',
      pipeline: 'claude',
      runCount: 2,
      updatedAt: 't',
      run,
      runSessions: [
        {
          sessionId: 'worker-1',
          runId: run.runId,
          startedAt: 't',
          lastActivityAt: 't',
        },
      ],
    },
    cliSessions: [],
    pullRequest: {
      head: SHA,
      state: 'OPEN',
      reviewDecision: null,
      lcarsVerdict: 'none',
      approvedBy: [],
      complete: true,
    },
  };
  const OWNER = 'GET /api/work/v1/anchors/github/owner';

  it('records the takeover without reading git, then prints the brief', async () => {
    const h = harness({ [PUT]: recorded, [OWNER]: () => owner });
    expect(
      await executeWorkCommand(['takeover', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: true });
    expect(h.git).not.toHaveBeenCalled();
    expect(h.calls.map(({ key }) => key)).toEqual([PUT, OWNER]);
    expect(h.calls[0]?.body).toEqual({
      anchor: GITHUB,
      to: 'session',
      sessionId: SESSION,
    });
    expect(h.out).toEqual([
      `took over acme/widget#12: session ${SESSION} on pike`,
      '  title    Fix the importer',
      '  state    parked  claude  runs 2',
      '  last run acme/widget#12/r2  finished  claude  result ok (park)',
      '  ref      https://github.com/acme/widget/pull/14',
      `  delivery acme/widget#14  waiting  head ${SHA}  base main`,
      '           https://github.com/acme/widget/pull/14',
      '  message',
      '    Which importer?',
      '    The old one or the new one.',
      `  pull request  OPEN  head ${SHA}  review none`,
      '  github   https://github.com/acme/widget/issues/12',
      '  console  https://lcars.test/task/acme/widget/12',
      '  worker   https://lcars.test/sessions/worker-1',
    ]);
  });

  it('prints the record and the Work as data with --json', async () => {
    const h = harness({ [PUT]: recorded, [OWNER]: () => owner });
    await executeWorkCommand(['takeover', 'acme/widget#12', '--json'], h.deps);
    expect(h.out).toHaveLength(1);
    expect(JSON.parse(h.out[0] ?? '')).toMatchObject({
      handoff: { to: 'session', sessionId: SESSION, host: 'pike' },
      work: { verdict: 'interactive-session', task: { state: 'parked' } },
    });
  });

  it('briefs native Work from its own read', async () => {
    const item = {
      id: WORK,
      state: 'failed',
      spec: {
        title: 'Rebuild the index',
        description: 'd',
        pipeline: 'codex',
        target: { repo: 'acme/widget' },
      },
      origin: { principal: 'user:x', channel: 'api' },
      createdAt: 't',
      updatedAt: 't',
      runs: [
        {
          runId: `work:${WORK}/r1`,
          state: 'finished',
          pipeline: 'codex',
          createdAt: 't',
          updatedAt: 't',
          result: { ok: false, summary: 'runner-failed' },
        },
      ],
      sessions: [
        {
          sessionId: 'worker-9',
          runId: `work:${WORK}/r1`,
          startedAt: 't',
          lastActivityAt: 't',
        },
        {
          sessionId: 'older',
          runId: `work:${WORK}/r0`,
          startedAt: 't',
          lastActivityAt: 't',
        },
      ],
    };
    const h = harness({
      [PUT]: recorded,
      [`GET /api/work/v1/items/${WORK}`]: () => item,
    });
    expect(await executeWorkCommand(['takeover', WORK], h.deps)).toEqual({
      ok: true,
    });
    expect(h.out).toEqual([
      `took over ${WORK}: session ${SESSION} on pike`,
      '  title    Rebuild the index',
      '  state    failed  codex  runs 1',
      `  last run work:${WORK}/r1  finished  codex  result not ok (runner-failed)`,
      `  console  https://lcars.test/work/${WORK}`,
      '  worker   https://lcars.test/sessions/worker-9',
    ]);
  });

  it('says a live run cannot be taken over', async () => {
    const h = harness({
      [PUT]: { status: 409, code: 'CONFLICT', data: { reason: 'running' } },
    });
    expect(
      await executeWorkCommand(['takeover', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.err).toEqual([
      'error: a run is live on acme/widget#12: wait for it to park or finish, or cancel it, then take it over',
    ]);
  });

  it('reports the takeover when its brief cannot be read', async () => {
    const h = harness({ [PUT]: recorded });
    expect(
      await executeWorkCommand(['takeover', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.out).toEqual([
      `took over acme/widget#12: session ${SESSION} on pike`,
    ]);
    expect(h.err[0]).toContain('took it over, but could not read its brief');
  });
});

describe('lcars work release', () => {
  it('removes the record and says when there was none', async () => {
    let released = true;
    const h = harness(
      { [RELEASE]: () => ({ released }) },
      { session: () => 'unset' },
    );
    expect(
      await executeWorkCommand(['release', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: true });
    released = false;
    await executeWorkCommand(['release', WORK], h.deps);
    expect(h.calls).toEqual([
      { key: RELEASE, body: { anchor: GITHUB } },
      { key: RELEASE, body: { anchor: { kind: 'work', id: WORK } } },
    ]);
    expect(h.out).toEqual([
      'released acme/widget#12',
      `no handoff record for ${WORK}`,
    ]);
  });

  it('refuses, unless forced, in a shell whose session id cannot be used', async () => {
    // Such a shell is inside some session: sending no session would remove
    // another session's record without being asked to.
    const h = harness(
      { [RELEASE]: () => ({ released: true }) },
      { session: () => 'unsafe' },
    );
    expect(
      await executeWorkCommand(['release', 'acme/widget#12'], h.deps),
    ).toEqual({ ok: false });
    expect(h.calls).toEqual([]);
    expect(h.err).toEqual([
      "error: this shell's session id is set but unusable, so lcars cannot tell whose record for acme/widget#12 this is: fix it, or pass --force to remove the record whoever holds it",
    ]);
    expect(
      await executeWorkCommand(
        ['release', 'acme/widget#12', '--force'],
        h.deps,
      ),
    ).toEqual({ ok: true });
    expect(h.calls).toEqual([{ key: RELEASE, body: { anchor: GITHUB } }]);
    // Handing off and taking over need a session they can name.
    for (const sub of ['handoff', 'takeover']) {
      const refused = harness({ [PUT]: recorded }, { session: () => 'unsafe' });
      expect(
        await executeWorkCommand([sub, 'acme/widget#12'], refused.deps),
      ).toEqual({ ok: false });
      expect(refused.calls).toEqual([]);
    }
  });

  it('sends no release when an empty session override masks a valid Codex thread', async () => {
    const h = harness({ [RELEASE]: () => ({ released: true }) });
    const result = await executeWorkCommand(['release', 'acme/widget#12'], {
      ...defaultWorkCommandDeps({
        LCARS_SESSION_ID: '',
        CODEX_THREAD_ID: SESSION,
      }),
      origin: h.deps.origin,
      token: h.deps.token,
      fetchImpl: h.deps.fetchImpl,
      stdout: h.deps.stdout,
      stderr: h.deps.stderr,
    });

    expect(h.calls).toEqual([]);
    expect(result).toEqual({ ok: false });
    expect(h.err[0]).toContain('session id is set but unusable');
  });

  it('removes only its own session’s record unless forced', async () => {
    const OTHER = '11111111-2222-4333-8444-555555555555';
    const h = harness({ [RELEASE]: () => ({ released: true }) });
    await executeWorkCommand(['release', 'acme/widget#12'], h.deps);
    await executeWorkCommand(['release', 'acme/widget#12', '--force'], h.deps);
    expect(h.calls).toEqual([
      { key: RELEASE, body: { anchor: GITHUB, sessionId: SESSION } },
      { key: RELEASE, body: { anchor: GITHUB } },
    ]);
    const refused = harness({
      [RELEASE]: {
        status: 409,
        code: 'CONFLICT',
        data: { reason: 'held', sessionId: OTHER },
      },
    });
    expect(
      await executeWorkCommand(['release', 'acme/widget#12'], refused.deps),
    ).toEqual({ ok: false });
    expect(refused.err).toEqual([
      `error: the record for acme/widget#12 is session ${OTHER}'s, not this one's: pass --force to remove it anyway`,
    ]);
    expect(refused.out).toEqual([]);
  });
});
