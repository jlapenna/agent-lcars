import { describe, expect, it, vi } from 'vitest';

import { executeWorkCommand, type WorkCommandDeps } from './work-command';

function deps(
  routes: Record<string, (init: RequestInit & { url: string }) => unknown>,
): WorkCommandDeps & { calls: string[]; out: string[]; err: string[] } {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let sleeps = 0;
  return {
    calls,
    out,
    err,
    origin: 'https://lcars.test',
    token: async () => 'tok',
    now: () => new Date('2026-08-26T10:00:00.000Z'),
    sleep: vi.fn(async () => {
      // Bound a broken watch loop so regression failures remain diagnosable.
      if (++sleeps > 3) throw new Error('unexpected additional watch sleep');
    }),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const key = `${init?.method ?? 'GET'} ${new URL(url).pathname}`;
      calls.push(key);
      expect(new Headers(init?.headers).get('authorization')).toBe(
        'Bearer tok',
      );
      expect(new Headers(init?.headers).has('cookie')).toBe(false);
      const route =
        routes[key] ?? routes[key.replace(/\/[0-9A-Z]{26}/u, '/{id}')];
      if (!route) return new Response('nf', { status: 404 });
      return new Response(JSON.stringify(route({ ...init, url })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  };
}
const item = (state: string) => ({
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state,
  spec: {
    title: 't',
    description: 'd',
    pipeline: 'claude',
    target: { repo: 'o/r' },
  },
  origin: { principal: 'user:x', channel: 'api' },
  createdAt: 't',
  updatedAt: 't',
  runs: [],
  sessions: [],
});

describe('lcars work', () => {
  describe('owner', () => {
    const owner = {
      anchor: { repo: 'jlapenna/agent-lcars', issue: 2502 },
      observedAt: '2026-08-26T10:00:00.000Z',
      verdict: 'fleet-run',
      complete: true,
      warnings: [],
      task: {
        state: 'running',
        pipeline: 'claude',
        runCount: 2,
        activeRunId: 'jlapenna/agent-lcars#2502/r2',
        updatedAt: '2026-08-26T09:59:00.000Z',
        run: {
          runId: 'jlapenna/agent-lcars#2502/r2',
          state: 'running',
          pipeline: 'claude',
          priority: 'normal',
          createdAt: '2026-08-26T09:00:00.000Z',
          updatedAt: '2026-08-26T09:59:00.000Z',
          queue: { state: 'claimed', claimedBy: 'lcars-direct-1' },
        },
        runSessions: [
          {
            sessionId: 'worker-1',
            runId: 'jlapenna/agent-lcars#2502/r2',
            startedAt: '2026-08-26T09:01:00.000Z',
            lastActivityAt: '2026-08-26T09:58:00.000Z',
          },
        ],
      },
      cliSessions: [
        {
          sessionId: 'cli-1',
          agent: 'claude-code',
          liveness: 'idle',
          host: 'laforge',
          branch: 'feat/issue-owner-query-2502',
          pr: { number: 2560, url: 'https://github.com/x/pull/2560' },
          startedAt: '2026-08-26T08:00:00.000Z',
          lastActivityAt: '2026-08-26T09:30:00.000Z',
        },
      ],
    };

    it('reads the anchor once and prints the verdict with its evidence', async () => {
      let query = '';
      const d = deps({
        'GET /api/work/v1/anchors/github/owner': (init) => {
          query = new URL(init.url).search;
          return owner;
        },
      });
      expect(
        await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d),
      ).toEqual({ ok: true });
      expect(d.calls).toEqual(['GET /api/work/v1/anchors/github/owner']);
      expect(new URLSearchParams(query).get('repo')).toBe(
        'jlapenna/agent-lcars',
      );
      expect(new URLSearchParams(query).get('issue')).toBe('2502');
      expect(d.out).toEqual([
        'jlapenna/agent-lcars#2502  fleet-run',
        '  task     running  claude  runs 2  updated 2026-08-26T09:59:00.000Z',
        '  live run jlapenna/agent-lcars#2502/r2  running  claude  claimed by lcars-direct-1  updated 2026-08-26T09:59:00.000Z',
        '  worker   worker-1  last activity 2026-08-26T09:58:00.000Z',
        '  session  cli-1  idle  claude-code  laforge  branch feat/issue-owner-query-2502  PR #2560  last activity 2026-08-26T09:30:00.000Z',
      ]);
    });

    it('prints JSON for scripts and names an anchor Console never saw', async () => {
      const none = {
        ...owner,
        verdict: 'none',
        task: undefined,
        cliSessions: [],
      };
      const d = deps({ 'GET /api/work/v1/anchors/github/owner': () => none });
      expect(
        await executeWorkCommand(
          ['owner', '--json', 'jlapenna/agent-lcars#2502'],
          d,
        ),
      ).toEqual({ ok: true });
      expect(JSON.parse(d.out[0] ?? '')).toMatchObject({ verdict: 'none' });

      const human = deps({
        'GET /api/work/v1/anchors/github/owner': () => none,
      });
      await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], human);
      expect(human.out).toEqual([
        'jlapenna/agent-lcars#2502  none',
        '  task     none (Console has never dispatched this anchor)',
        '  session  none referencing this anchor',
      ]);
    });

    // #3706: "reviewed" must mean a review object exists on the PR head, and
    // a stopped PR task needs a command an operator can run.
    it('prints the PR head review state and how to redispatch a stopped task', async () => {
      const d = deps({
        'GET /api/work/v1/anchors/github/owner': () => ({
          ...owner,
          verdict: 'none',
          task: {
            ...owner.task,
            state: 'failed',
            activeRunId: undefined,
            runSessions: [],
          },
          cliSessions: [],
          pullRequest: {
            head: '77c5c50c0123456789abcdef0123456789abcdef',
            state: 'OPEN',
            reviewDecision: 'CHANGES_REQUESTED',
            lcarsVerdict: 'none',
            approvedBy: [],
            complete: true,
          },
        }),
      });
      expect(
        await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d),
      ).toEqual({ ok: true });
      expect(d.out.slice(-2)).toEqual([
        '  review   head 77c5c50c0123  OPEN  CHANGES_REQUESTED  no LCARS review on this head',
        '  next     lcars work redispatch jlapenna/agent-lcars#2502 --mode review --request-id <new key>',
      ]);
    });

    it.each(['MERGED', 'CLOSED'])(
      'suggests no redispatch for a %s pull request',
      async (state) => {
        const d = deps({
          'GET /api/work/v1/anchors/github/owner': () => ({
            ...owner,
            verdict: 'none',
            task: { ...owner.task, state: 'failed', activeRunId: undefined },
            cliSessions: [],
            pullRequest: {
              head: '77c5c50c0123456789abcdef0123456789abcdef',
              state,
              reviewDecision: null,
              lcarsVerdict: 'none',
              approvedBy: [],
              complete: true,
            },
          }),
        });
        await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d);
        expect(d.out.some((line) => line.startsWith('  next'))).toBe(false);
      },
    );

    it('leaves the mode open when the review read failed', async () => {
      const d = deps({
        'GET /api/work/v1/anchors/github/owner': () => ({
          ...owner,
          verdict: 'none',
          task: { ...owner.task, state: 'parked', activeRunId: undefined },
          cliSessions: [],
          warnings: [
            'pull request review state unavailable: PR remediation GraphQL read failed (502)',
          ],
        }),
      });
      await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d);
      expect(d.out.at(-1)).toBe(
        '  next     lcars work redispatch jlapenna/agent-lcars#2502 --mode <implement|review> --request-id <new key>',
      );
    });

    it('names the LCARS verdict and approvers, and no next step while running', async () => {
      const d = deps({
        'GET /api/work/v1/anchors/github/owner': () => ({
          ...owner,
          pullRequest: {
            head: '77c5c50c0123456789abcdef0123456789abcdef',
            state: 'OPEN',
            reviewDecision: 'APPROVED',
            lcarsVerdict: 'passed',
            approvedBy: ['agent-lcars-reviewer[bot]'],
            complete: false,
          },
        }),
      });
      await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d);
      expect(d.out.at(-1)).toBe(
        '  review   head 77c5c50c0123  OPEN  APPROVED  LCARS passed  approved by agent-lcars-reviewer[bot]  (older reviews not read)',
      );
    });

    it('exits 1 with the warning when session telemetry was unavailable', async () => {
      const d = deps({
        'GET /api/work/v1/anchors/github/owner': () => ({
          ...owner,
          verdict: 'none',
          task: undefined,
          cliSessions: [],
          complete: false,
          warnings: [
            'CLI sessions unavailable (agent-telemetry store failed).',
          ],
        }),
      });
      expect(
        await executeWorkCommand(['owner', 'jlapenna/agent-lcars#2502'], d),
      ).toEqual({ ok: false });
      expect(d.out[0]).toBe('jlapenna/agent-lcars#2502  none  (incomplete)');
      expect(d.err).toEqual([
        'warning: CLI sessions unavailable (agent-telemetry store failed).',
      ]);
    });

    it.each([
      [[]],
      [['jlapenna/agent-lcars']],
      [['2502']],
      [['jlapenna/agent-lcars#0']],
      [['jlapenna/agent-lcars#2502', 'extra']],
      [['jlapenna/agent-lcars#2502', '--watch']],
    ])('rejects %j before authenticating', async (args) => {
      const d = deps({});
      d.token = vi.fn(async () => {
        throw new Error('Must not request credentials');
      });
      expect((await executeWorkCommand(['owner', ...args], d)).ok).toBe(false);
      expect(d.calls).toEqual([]);
      expect(d.token).not.toHaveBeenCalled();
    });
  });

  it.each([true, false])(
    'exports a bounded metrics snapshot and fails closed when complete=%s',
    async (complete) => {
      const prometheus = `# TYPE lcars_product_snapshot_complete gauge\nlcars_product_snapshot_complete ${complete ? 1 : 0}\n`;
      const d = deps({
        'GET /api/work/v1/metrics/lifecycle': () => ({
          observedAt: '2026-08-26T10:00:00.000Z',
          windowSeconds: 3600,
          complete,
          prometheus,
        }),
      });
      expect(await executeWorkCommand(['metrics'], d)).toEqual({
        ok: complete,
      });
      expect(d.calls).toEqual(['GET /api/work/v1/metrics/lifecycle']);
      expect(d.out).toEqual([prometheus.trimEnd()]);
      expect(d.err.length).toBe(complete ? 0 : 1);
    },
  );
  it('lists outstanding outbox entries and retires one with a reason', async () => {
    const entry = {
      entryId: 'outcome/supersprinklesracing/www#196/r2',
      kind: 'report-outcome',
      state: 'pending',
      runId: 'supersprinklesracing/www#196/r2',
      attempts: 116,
      deliveryFailures: 116,
      createdAt: '2026-11-26T15:00:00.000Z',
      firstFailedAt: '2026-11-26T15:00:01.000Z',
    };
    const listing = deps({
      'GET /api/work/v1/outbox': () => ({ entries: [entry], truncated: false }),
    });
    expect(await executeWorkCommand(['outbox'], listing)).toEqual({ ok: true });
    expect(listing.out[0]).toContain(entry.entryId);
    expect(listing.out[0]).toContain('failures=116');

    const path = `/api/work/v1/outbox/${encodeURIComponent(entry.entryId)}/retire`;
    const retire = deps({
      [`POST ${path}`]: () => ({ entryId: entry.entryId, state: 'failed' }),
    });
    expect(
      await executeWorkCommand(
        [
          'outbox',
          'retire',
          entry.entryId,
          '--reason',
          'comment refused (403)',
        ],
        retire,
      ),
    ).toEqual({ ok: true });
    expect(retire.calls).toEqual([`POST ${path}`]);
    expect(retire.out).toEqual([`${entry.entryId} failed`]);

    const noReason = deps({});
    expect(
      (await executeWorkCommand(['outbox', 'retire', entry.entryId], noReason))
        .ok,
    ).toBe(false);
    expect(noReason.calls).toEqual([]);
  });

  it('supports JSON metrics and rejects unrecognized flags before authentication', async () => {
    const snapshot = {
      observedAt: '2026-08-26T10:00:00.000Z',
      windowSeconds: 3600,
      complete: true,
      prometheus: 'lcars_product_snapshot_complete 1\n',
    };
    const d = deps({ 'GET /api/work/v1/metrics/lifecycle': () => snapshot });
    expect(await executeWorkCommand(['metrics', '--json'], d)).toEqual({
      ok: true,
    });
    expect(JSON.parse(d.out[0] ?? '')).toEqual(snapshot);
    const invalid = deps({});
    invalid.token = vi.fn(async () => {
      throw new Error('Must not request credentials');
    });
    expect(
      (await executeWorkCommand(['metrics', '--unsafe'], invalid)).ok,
    ).toBe(false);
    expect(invalid.calls).toEqual([]);
    expect(invalid.token).not.toHaveBeenCalled();
  });
  it('sends explicit ordered alternatives and supports disabling them per redispatch', async () => {
    const d = deps({
      'PUT /api/work/v1/items/{id}': (init) => {
        expect(JSON.parse(String(init.body)).spec.fallbackPipelines).toEqual([
          'opencode',
          'codex',
        ]);
        return item('running');
      },
      'POST /api/work/v1/items/{id}/redispatch': (init) => {
        expect(JSON.parse(String(init.body)).fallbackPipelines).toEqual([]);
        return item('running');
      },
    });
    expect(
      await executeWorkCommand(
        [
          'create',
          '--repo',
          'o/r',
          '--pipeline',
          'claude',
          '--title',
          't',
          '--description',
          'd',
          '--fallback-pipelines',
          'opencode,codex',
        ],
        d,
      ),
    ).toEqual({ ok: true });
    expect(
      await executeWorkCommand(
        ['redispatch', item('running').id, '--fallback-pipelines', 'none'],
        d,
      ),
    ).toEqual({ ok: true });
  });
  // #3706: a GitHub issue or PR task has no ULID; its anchor is its id.
  it('redispatches an admitted GitHub anchor through the dispatch route', async () => {
    const d = deps({
      'POST /api/work/v1/dispatches/github/redispatch': (init) => {
        expect(JSON.parse(String(init.body))).toEqual({
          anchor: { repo: 'jlapenna/homelab', issue: 3949 },
          mode: 'review',
          requestId: 'operator-3949-1',
          fallbackPipelines: ['claude'],
        });
        return {
          outcome: 'accepted',
          runId: 'jlapenna/homelab#3949/r11',
          dispatched: true,
        };
      },
    });
    expect(
      await executeWorkCommand(
        [
          'redispatch',
          'jlapenna/homelab#3949',
          '--mode',
          'review',
          '--request-id',
          'operator-3949-1',
          '--fallback-pipelines',
          'claude',
        ],
        d,
      ),
    ).toEqual({ ok: true });
    expect(d.calls).toEqual(['POST /api/work/v1/dispatches/github/redispatch']);
    expect(JSON.parse(d.out[0] ?? '')).toMatchObject({
      outcome: 'accepted',
      runId: 'jlapenna/homelab#3949/r11',
    });
  });
  // #3710: an unclaimed attempt on a GitHub anchor has no ULID either.
  it("cancels a GitHub anchor's unclaimed attempt through the dispatch route", async () => {
    const d = deps({
      'POST /api/work/v1/dispatches/github/cancel': (init) => {
        expect(JSON.parse(String(init.body))).toEqual({
          anchor: { repo: 'jlapenna/agent-lcars', issue: 3700 },
          runId: 'jlapenna/agent-lcars#3700/r3',
        });
        return { outcome: 'canceled', runId: 'jlapenna/agent-lcars#3700/r3' };
      },
    });
    expect(
      await executeWorkCommand(
        [
          'cancel',
          'jlapenna/agent-lcars#3700',
          '--run',
          'jlapenna/agent-lcars#3700/r3',
        ],
        d,
      ),
    ).toEqual({ ok: true });
    expect(d.calls).toEqual(['POST /api/work/v1/dispatches/github/cancel']);
    expect(JSON.parse(d.out[0] ?? '')).toEqual({
      outcome: 'canceled',
      runId: 'jlapenna/agent-lcars#3700/r3',
    });
  });
  it('cancels the active attempt when no run is named', async () => {
    const d = deps({
      'POST /api/work/v1/dispatches/github/cancel': (init) => {
        expect(JSON.parse(String(init.body))).toEqual({
          anchor: { repo: 'jlapenna/agent-lcars', issue: 3700 },
        });
        return { outcome: 'canceled', runId: 'jlapenna/agent-lcars#3700/r3' };
      },
    });
    expect(
      await executeWorkCommand(['cancel', 'jlapenna/agent-lcars#3700'], d),
    ).toEqual({ ok: true });
  });
  it.each([
    [['redispatch', 'jlapenna/homelab#3949', '--request-id', 'k']],
    [['redispatch', 'jlapenna/homelab#3949', '--mode', 'review']],
    [
      [
        'redispatch',
        'jlapenna/homelab#3949',
        '--mode',
        'reply',
        '--request-id',
        'k',
      ],
    ],
  ])(
    'refuses an incomplete GitHub redispatch %j without a request',
    async (argv) => {
      const d = deps({});
      expect(await executeWorkCommand(argv, d)).toMatchObject({ ok: false });
      expect(d.calls).toEqual([]);
    },
  );
  it.each(['codex,codex', 'unknown'])(
    'rejects invalid fallback choices %s without a request',
    async (choices) => {
      const d = deps({});
      expect(
        await executeWorkCommand(
          ['redispatch', item('running').id, '--fallback-pipelines', choices],
          d,
        ),
      ).toEqual({ ok: false });
      expect(d.calls).toEqual([]);
    },
  );
  describe('reply', () => {
    const id = item('parked').id;
    const replyUrl = `POST /api/work/v1/items/${id}/reply`;
    // A whole 65,536-character GitHub comment must reach the server unclipped.
    const longReply = 'Continue with the selected design.'.padEnd(65_536, '.');

    it.each([true, false])(
      'sends a bounded authenticated reply and prints the admitted run (resumed=%s)',
      async (resumed) => {
        const d = deps({
          [replyUrl]: (init) => {
            expect(JSON.parse(String(init.body))).toEqual({
              text: longReply,
              pipeline: 'codex',
              requestId: 'operator-turn-2',
              resume: false,
            });
            return {
              ...item('running'),
              admittedRunId: 'r2',
              resumed,
              runs: [
                {
                  runId: 'r3',
                  state: 'running',
                  pipeline: 'codex',
                  createdAt: 't',
                  updatedAt: 't',
                },
              ],
            };
          },
        });
        expect(
          await executeWorkCommand(
            [
              'reply',
              id,
              '--text',
              longReply,
              '--pipeline',
              'codex',
              '--request-id',
              'operator-turn-2',
              '--fresh',
            ],
            d,
          ),
        ).toEqual({ ok: true });
        expect(d.calls).toEqual([replyUrl]);
        expect(d.out).toEqual([
          `admitted r2  ${resumed ? 'resume requested' : 'fresh session requested'}  request "operator-turn-2"`,
        ]);
        expect(d.err.join('\n')).toContain('reuse --request-id');
      },
    );

    it('reads a real UTF-8 file and generates a retry key before HTTP', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lcars-reply-'));
      try {
        const file = join(dir, 'reply.txt');
        const text = 'Continue.\nKeep the Unicode: 🖖';
        writeFileSync(file, text);
        const d = deps({
          [replyUrl]: (init) => {
            const body = JSON.parse(String(init.body));
            expect(body.text).toBe(text);
            expect(body.requestId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/u);
            expect(body).not.toHaveProperty('pipeline');
            expect(body).not.toHaveProperty('resume');
            expect(d.err.join('\n')).toContain(body.requestId);
            return { ...item('running'), admittedRunId: 'r2', resumed: true };
          },
        });
        expect(
          await executeWorkCommand(['reply', id, '--text-file', file], d),
        ).toEqual({ ok: true });
      } finally {
        rmSync(dir, { recursive: true });
      }
    });

    it.each([
      ['reply', id],
      ['reply', 'bad-id', '--text', 'hi'],
      ['reply', id, '--text', ''],
      ['reply', id, '--text', 'x'.repeat(WORK_PARAM_TEXT_MAX_BYTES)],
      ['reply', id, '--text', 'hi', '--text-file', '/unused'],
      ['reply', id, '--text', 'hi', '--pipeline', 'invalid'],
      ['reply', id, '--text', 'hi', '--request-id', ''],
      ['reply', id, '--text', 'hi', '--request-id', 'x'.repeat(129)],
      ['reply', id, '--text', 'hi', '--text', 'changed'],
      ['reply', id, '--text', 'hi', '--unknown'],
      ['reply', id, '--text'],
      ['reply', id, 'extra', '--text', 'hi'],
    ])('rejects invalid input before HTTP (case %$)', async (...args) => {
      const d = deps({});
      expect((await executeWorkCommand(args, d)).ok).toBe(false);
      expect(d.calls).toEqual([]);
      expect(d.out).toEqual([]);
      expect(d.err.length).toBeGreaterThan(0);
    });

    it('rejects oversized files, non-files and invalid UTF-8 without sending a request', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lcars-reply-bounds-'));
      try {
        const file = join(dir, 'reply.txt');
        for (const bytes of [
          Buffer.alloc(WORK_PARAM_TEXT_MAX_BYTES + 1, 120),
          Buffer.from([0xff]),
        ]) {
          writeFileSync(file, bytes);
          const d = deps({});
          expect(
            (await executeWorkCommand(['reply', id, '--text-file', file], d))
              .ok,
          ).toBe(false);
          expect(d.calls).toEqual([]);
        }
        const d = deps({});
        expect(
          (await executeWorkCommand(['reply', id, '--text-file', dir], d)).ok,
        ).toBe(false);
        expect(d.calls).toEqual([]);
        expect(d.err.join('\n')).toContain('regular file');
      } finally {
        rmSync(dir, { recursive: true });
      }
    });

    it.each([
      [401, 'UNAUTHORIZED', 'unauthorized'],
      [403, 'FORBIDDEN', 'pipeline not permitted'],
      [409, 'CONFLICT', 'task-busy'],
    ])(
      'fails HTTP %s without cookie fallback or retry',
      async (status, code, message) => {
        const d = deps({});
        d.fetchImpl = vi.fn(async (_input, init) => {
          expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer tok',
          );
          expect(new Headers(init?.headers).has('cookie')).toBe(false);
          return Response.json(
            { defined: true, code, message },
            { status: Number(status) },
          );
        });
        expect(
          await executeWorkCommand(
            ['reply', id, '--text', 'hi', '--request-id', 'retry-me'],
            d,
          ),
        ).toEqual({ ok: false });
        expect(d.fetchImpl).toHaveBeenCalledTimes(1);
        expect(d.err.join('\n')).toContain(message);
        expect(d.err.join('\n')).toContain(
          Number(status) === 409
            ? 'check work status'
            : 'check the bearer identity',
        );
        expect(d.out).toEqual([]);
      },
    );

    it('retains the generated request identity when the response is lost', async () => {
      const d = deps({
        [replyUrl]: (init) => {
          const body = JSON.parse(String(init.body));
          expect(d.err.join('\n')).toContain(body.requestId);
          throw new Error('connection lost');
        },
      });
      expect(
        (await executeWorkCommand(['reply', id, '--text', 'hi'], d)).ok,
      ).toBe(false);
      expect(d.err.join('\n')).toContain('connection lost');
      expect(d.calls).toEqual([replyUrl]);
      expect(d.out).toEqual([]);
    });
  });
  it.each(['urgent', 'normal', 'background', undefined])(
    'create sends validated priority %s',
    async (priority) => {
      const d = deps({
        'PUT /api/work/v1/items/{id}': ({ body }) => {
          expect(JSON.parse(body as string).spec.priority).toBe(
            priority ?? 'normal',
          );
          return item('running');
        },
      });
      const args = [
        'create',
        '--repo',
        'o/r',
        '--pipeline',
        'claude',
        '--title',
        't',
        '--description',
        'd',
      ];
      if (priority) args.push('--priority', priority);
      expect(await executeWorkCommand(args, d)).toEqual({ ok: true });
      expect(d.calls).toHaveLength(1);
    },
  );
  it('create sends --start-at and shows the item as scheduled', async () => {
    const startAt = '2099-12-28T09:47:00-08:00';
    const d = deps({
      'PUT /api/work/v1/items/{id}': ({ body }) => {
        expect(JSON.parse(body as string).startAt).toBe(startAt);
        return { ...item('running'), runs: [{ startAt }] };
      },
    });
    const lines: string[] = [];
    d.stdout = (text) => lines.push(text);
    expect(
      await executeWorkCommand(
        [
          'create',
          '--repo',
          'o/r',
          '--pipeline',
          'claude',
          '--title',
          't',
          '--description',
          'd',
          '--start-at',
          startAt,
        ],
        d,
      ),
    ).toEqual({ ok: true });
    expect(lines[0]).toMatch(/ scheduled .*\(starts Dec 2\d, 2099, /u);
  });
  it.each([
    ['--start-at'],
    ['--start-at=2099-12-28T09:47:00Z'],
    ['--start-at', 'tomorrow'],
    ['--start-at', '2099-12-28T09:47:00'],
    ['--priority', 'invalid'],
    ['--priority'],
    ['--priority', '--title', 't'],
  ])(
    'rejects an invalid option before credentials or HTTP: %j',
    async (...flags) => {
      const d = deps({});
      d.token = vi.fn(async () => 'tok');
      const result = await executeWorkCommand(
        [
          'create',
          '--repo',
          'o/r',
          '--pipeline',
          'claude',
          '--title',
          't',
          '--description',
          'd',
          ...flags,
        ],
        d,
      );
      expect(result.ok).toBe(false);
      expect(result.usage).toContain('urgent|normal|background');
      expect(d.token).not.toHaveBeenCalled();
      expect(d.calls).toEqual([]);
    },
  );
  it('create PUTs a client-generated ULID and prints it', async () => {
    const d = deps({ 'PUT /api/work/v1/items/{id}': () => item('running') });
    const r = await executeWorkCommand(
      [
        'create',
        '--repo',
        'o/r',
        '--pipeline',
        'claude',
        '--title',
        't',
        '--description',
        'd',
      ],
      d,
    );
    expect(r.ok).toBe(true);
    expect(d.calls[0]).toMatch(
      /^PUT \/api\/work\/v1\/items\/[0-9A-HJKMNP-TV-Z]{26}$/u,
    );
    expect(d.out.join('\n')).toMatch(/running/);
  });
  it('shows the current draft hold and owner separately from historical runs', async () => {
    const id = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const d = deps({
      [`GET /api/work/v1/items/${id}`]: () => ({
        ...item('parked'),
        delivery: {
          runId: `work:${id}/r1`,
          repo: 'o/r',
          number: 7,
          baseRef: 'main',
          head: 'a'.repeat(40),
          state: 'waiting',
          observedAt: '2026-12-31T09:00:00.000Z',
          hold: { kind: 'draft', releasePrincipal: 'user:requester' },
        },
      }),
    });
    expect((await executeWorkCommand(['status', id], d)).ok).toBe(true);
    expect(d.out.join('\n')).toContain('draft:held');
    expect(d.out.join('\n')).toContain(
      'unlanded; release owner user:requester',
    );
  });

  it('creates and explicitly releases a requested draft without a GitHub mutation', async () => {
    let created: unknown;
    let released: unknown;
    const id = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const head = 'a'.repeat(40);
    const d = deps({
      'PUT /api/work/v1/items/{id}': (init) => {
        created = JSON.parse(String(init.body)).spec;
        return item('running');
      },
      [`POST /api/work/v1/items/${id}/release-draft`]: (init) => {
        released = JSON.parse(String(init.body));
        return item('running');
      },
    });
    expect(
      (
        await executeWorkCommand(
          [
            'create',
            '--repo',
            'o/r',
            '--pipeline',
            'claude',
            '--title',
            't',
            '--description',
            'd',
            '--deliverable',
            'draft-pull-request',
          ],
          d,
        )
      ).ok,
    ).toBe(true);
    expect(created).toMatchObject({ deliverable: 'draft-pull-request' });
    expect(
      (await executeWorkCommand(['release-draft', id, '--head', head], d)).ok,
    ).toBe(true);
    expect(released).toEqual({ head });
    expect(
      (await executeWorkCommand(['release-draft', id, '--head', 'short'], d))
        .ok,
    ).toBe(false);
    expect(d.calls).toHaveLength(2);
  });

  it('create --deliverable report opts the item into a report result', async () => {
    let spec: unknown;
    const d = deps({
      'PUT /api/work/v1/items/{id}': (init) => {
        spec = JSON.parse(String(init.body)).spec;
        return item('running');
      },
    });
    const create = [
      'create',
      '--repo',
      'o/r',
      '--pipeline',
      'claude',
      '--title',
      't',
      '--description',
      'd',
    ];
    expect(
      (await executeWorkCommand([...create, '--deliverable', 'report'], d)).ok,
    ).toBe(true);
    expect(spec).toMatchObject({ deliverable: 'report' });
    const refused = await executeWorkCommand(
      [...create, '--deliverable', 'pr'],
      d,
    );
    expect(refused.ok).toBe(false);
    expect(d.calls).toHaveLength(1);
  });
  it.each(['done', 'parked', 'failed', 'canceled'])(
    'status --watch stops when running work becomes %s',
    async (state) => {
      let n = 0;
      const d = deps({
        'GET /api/work/v1/items/{id}': () =>
          item(n++ === 0 ? 'running' : state),
      });
      const r = await executeWorkCommand(
        ['status', item(state).id, '--watch'],
        d,
      );
      expect(r).toEqual({ ok: state !== 'failed' });
      expect(d.calls).toEqual(
        Array(2).fill(`GET /api/work/v1/items/${item(state).id}`),
      );
      expect(d.sleep).toHaveBeenCalledExactlyOnceWith(15_000);
      expect(d.out).toHaveLength(2);
      expect(d.out.at(-1)).toContain(state);
      expect(d.err).toEqual([]);
    },
  );
  it.each(['done', 'parked', 'failed', 'canceled'])(
    'status --watch stops immediately for initially %s work',
    async (state) => {
      const d = deps({ 'GET /api/work/v1/items/{id}': () => item(state) });
      const r = await executeWorkCommand(
        ['status', item(state).id, '--watch'],
        d,
      );
      expect(r).toEqual({ ok: state !== 'failed' });
      expect(d.calls).toEqual([`GET /api/work/v1/items/${item(state).id}`]);
      expect(d.sleep).not.toHaveBeenCalled();
      expect(d.out).toHaveLength(1);
      expect(d.out[0]).toContain(state);
    },
  );
  it('reports failed status without watch as unsuccessful', async () => {
    const d = deps({ 'GET /api/work/v1/items/{id}': () => item('failed') });
    expect(await executeWorkCommand(['status', item('failed').id], d)).toEqual({
      ok: false,
    });
    expect(d.calls).toHaveLength(1);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(d.out[0]).toContain('failed');
  });
  it('keeps watching a lost run awaiting retry and the replacement run', async () => {
    let n = 0;
    const d = deps({
      'GET /api/work/v1/items/{id}': () => ({
        ...item(n < 2 ? 'running' : 'done'),
        runs: [
          {
            runId: n === 0 ? 'r1' : 'r2',
            state: ['lost', 'running', 'finished'][n++],
            pipeline: 'claude',
            createdAt: 't',
            updatedAt: 't',
          },
        ],
      }),
    });
    expect(
      await executeWorkCommand(['status', item('running').id, '--watch'], d),
    ).toEqual({ ok: true });
    expect(d.calls).toEqual(
      Array(3).fill(`GET /api/work/v1/items/${item('running').id}`),
    );
    expect(d.sleep).toHaveBeenCalledTimes(2);
    expect(d.sleep).toHaveBeenNthCalledWith(1, 15_000);
    expect(d.sleep).toHaveBeenNthCalledWith(2, 15_000);
    expect(d.out.at(-1)).toContain('done');
  });
  it.each(['running', 'done', 'parked', 'failed', 'canceled'])(
    'list accepts the %s state filter and sends it to the API',
    async (state) => {
      const d = deps({
        'GET /api/work/v1/items': ({ url }) => {
          expect(new URL(url).searchParams.get('state')).toBe(state);
          return { items: [item(state)] };
        },
      });
      expect(await executeWorkCommand(['list', '--state', state], d)).toEqual({
        ok: true,
      });
      expect(d.calls).toEqual(['GET /api/work/v1/items']);
      expect(d.out[0]).toContain(state);
    },
  );
  it.each([['--state', 'lost'], ['--state'], ['--state', '--repo', 'o/r']])(
    'rejects an invalid or missing list state before HTTP: %j',
    async (...args) => {
      const d = deps({});
      const r = await executeWorkCommand(['list', ...args], d);
      expect(r.ok).toBe(false);
      expect(r.usage).toContain('running|done|parked|failed|canceled');
      expect(d.calls).toEqual([]);
      expect(d.err).toHaveLength(1);
    },
  );
  it('prints usage for an unknown subcommand', async () => {
    const d = deps({});
    const r = await executeWorkCommand(['bogus'], d);
    expect(r.ok).toBe(false);
    expect(r.usage).toMatch(/usage: work/);
    // Usage is a CLI error and belongs on stderr, not stdout.
    expect(d.err.join('\n')).toMatch(/usage: work/);
    expect(d.out).toEqual([]);
  });
  it('treats a flag with no value (the next token is another flag) as absent', async () => {
    const d = deps({ 'PUT /api/work/v1/items/{id}': () => item('running') });
    const r = await executeWorkCommand(
      [
        'create',
        '--repo',
        'o/r',
        '--pipeline',
        'claude',
        '--title',
        '--description',
        'd',
      ],
      d,
    );
    expect(r.ok).toBe(false);
    expect(r.usage).toMatch(/usage: work/);
    expect(d.calls).toEqual([]);
  });
  it('routes a request failure to stderr as an error: line', async () => {
    const d = deps({
      'PUT /api/work/v1/items/{id}': () => {
        throw new Error('boom');
      },
    });
    const r = await executeWorkCommand(
      [
        'create',
        '--repo',
        'o/r',
        '--pipeline',
        'claude',
        '--title',
        't',
        '--description',
        'd',
      ],
      d,
    );
    expect(r.ok).toBe(false);
    expect(d.err.join('\n')).toMatch(/^error: /);
    expect(d.out).toEqual([]);
  });
});
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WORK_PARAM_TEXT_MAX_BYTES } from '@agent-lcars/dispatch-contracts';

describe('canceled CLI delivery presentation', () => {
  it.each(['waiting'] as const)(
    'canceled CLI commands retain canceled state with %s history',
    async (deliveryState) => {
      const value = {
        ...item('canceled'),
        runs: [
          {
            runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
            state: 'finished',
            pipeline: 'claude',
            createdAt: 't',
            updatedAt: 't',
            delivery: {
              runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
              repo: 'o/r',
              number: 12,
              baseRef: 'main',
              head: 'a'.repeat(40),
              state: deliveryState,
              observedAt: 't',
            },
          },
        ],
      };
      const d = deps({
        'POST /api/work/v1/items/{id}/cancel': () => value,
        'GET /api/work/v1/items/{id}': () => value,
        'GET /api/work/v1/items': ({ url }) => {
          expect(new URL(url).searchParams.get('state')).toBe('canceled');
          return { items: [value] };
        },
      });
      for (const args of [
        ['cancel', value.id],
        ['status', value.id],
        ['status', value.id, '--watch'],
        ['list', '--state', 'canceled'],
      ])
        expect(await executeWorkCommand(args, d)).toEqual({ ok: true });
      expect(d.out).toHaveLength(4);
      for (const output of d.out) {
        expect(output).toContain('canceled');
        expect(output).not.toContain('delivery:');
      }
      expect(d.sleep).not.toHaveBeenCalled();
    },
  );
  it('keeps a pending delivery label while the authoritative item is running', async () => {
    const value = {
      ...item('running'),
      runs: [{ delivery: { state: 'waiting' } }],
    };
    const d = deps({ 'GET /api/work/v1/items/{id}': () => value });
    expect(await executeWorkCommand(['status', value.id], d)).toEqual({
      ok: true,
    });
    expect(d.out[0]).toContain('delivery:waiting');
  });
});

describe('repository job CLI', () => {
  it.each([undefined, 'dev-personal'])(
    'uses normal Work authentication and preserves invocation data and receipt with profile %s',
    async (profile) => {
      const receipt = {
        id: 'a'.repeat(64),
        workId: 'work-1',
        skipped: false,
        outcome: 'accepted',
      };
      const d = deps({
        'POST /api/work/v1/jobs/invoke': (init) => {
          expect(JSON.parse(String(init.body))).toEqual({
            repository: 'octo/repo',
            name: 'audit',
            requestId: 'event-1',
            parameters: { target: '42' },
            ...(profile === undefined ? {} : { profile }),
          });
          expect(init.redirect).toBe('error');
          return receipt;
        },
        [`GET /api/work/v1/jobs/occurrences/${receipt.id}`]: () => ({
          ...receipt,
          successful: true,
        }),
      });
      expect(
        await executeWorkCommand(
          [
            'job',
            'invoke',
            '--repo',
            'octo/repo',
            '--name',
            'audit',
            '--request-id',
            'event-1',
            '--parameters',
            '{"target":"42"}',
            ...(profile === undefined ? [] : ['--profile', profile]),
          ],
          d,
        ),
      ).toEqual({ ok: true });
      expect(JSON.parse(d.out[0]!)).toEqual(receipt);
      expect(await executeWorkCommand(['job', 'get', receipt.id], d)).toEqual({
        ok: true,
      });
      expect(JSON.parse(d.out[1]!).successful).toBe(true);
    },
  );
  it('does not invent an idempotency key for an event caller', async () => {
    const d = deps({});
    expect(
      (
        await executeWorkCommand(
          ['job', 'invoke', '--repo', 'octo/repo', '--name', 'audit'],
          d,
        )
      ).ok,
    ).toBe(false);
    expect(d.calls).toEqual([]);
  });
});

describe('lcars first-class tracker operations', () => {
  const ref = {
    tracker: 'linear',
    organizationId: '11111111-1111-4111-8111-111111111111',
    issueId: '44444444-4444-4444-8444-444444444444',
  };
  const source = {
    issue: {
      reference: ref,
      identifier: 'ENG-42',
      title: 'Search',
      description: 'Fix',
      state: 'open',
      updatedAt: '2026-11-04T10:00:00Z',
      url: 'https://linear.app/example/issue/ENG-42',
      labels: [],
      assignees: [],
    },
    repo: 'owner/repo',
    observedAt: '2026-11-04T10:00:00Z',
  };
  it('looks up a Linear source then dispatches its typed identity with an explicit retry key', async () => {
    const d = deps({
      'GET /api/work/v1/issues/source': ({ url }) => {
        expect(new URL(url).searchParams.get('issue')).toBe('ENG-42');
        return source;
      },
      'POST /api/work/v1/issues/dispatch': ({ body }) => {
        expect(JSON.parse(String(body))).toEqual({
          issue: ref,
          repo: 'owner/repo',
          pipeline: 'codex',
          requestId: 'retry-key',
        });
        return { runId: 'run', location: '/work/id' };
      },
    });
    expect(
      (
        await executeWorkCommand(
          [
            'dispatch',
            'linear:ENG-42',
            '--pipeline',
            'codex',
            '--request-id',
            'retry-key',
          ],
          d,
        )
      ).ok,
    ).toBe(true);
    expect(d.calls).toHaveLength(2);
  });
  it('reads source comments with only this run token and forwards pagination', async () => {
    const stdout = vi.fn();
    const token = vi.fn(async () => {
      throw new Error('operator identity must not be used');
    });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toContain(
        '/runs/work%3A01J5Z3K9QX8F0N2B4V6C8D1E3G%2Fr1/issue-source?cursor=next-page',
      );
      expect(new Headers(init?.headers).get('authorization')).toBe(
        'Bearer run-only-token',
      );
      return Response.json({
        issue: source.issue,
        admittedIssue: source.issue,
        comments: [],
        nextCursor: 'another-page',
      });
    });
    const d = {
      ...deps({}),
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      runToken: 'run-only-token',
      token,
      fetchImpl,
      stdout,
    };
    expect(
      (await executeWorkCommand(['source', '--cursor', 'next-page'], d)).ok,
    ).toBe(true);
    expect(token).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({
      nextCursor: 'another-page',
    });
  });
});

describe('work review (brokered review publication)', () => {
  const runId = 'jlapenna/agent-lcars#42/r1';
  const run = (fetchImpl: typeof fetch) => ({
    ...deps({}),
    runId,
    runToken: 'run-only-token',
    token: vi.fn(async () => {
      throw new Error('operator identity must not be used');
    }),
    fetchImpl,
    stdout: vi.fn(),
  });

  it.each([
    [
      'submit',
      (dir: string) => [
        'review',
        'submit',
        '--commit',
        'a'.repeat(40),
        '--event',
        'REQUEST_CHANGES',
        '--body-file',
        join(dir, 'body.md'),
        '--comments-file',
        join(dir, 'comments.json'),
      ],
      'review',
      {
        commit_id: 'a'.repeat(40),
        event: 'REQUEST_CHANGES',
        body: 'Blocking defect.',
        comments: [{ path: 'a.ts', line: 3, side: 'RIGHT', body: 'Fix' }],
      },
    ],
    [
      'park',
      (dir: string) => ['review', 'park', '--body-file', join(dir, 'body.md')],
      'review-park',
      { body: 'Blocking defect.' },
    ],
    [
      'resolve-threads',
      () => ['review', 'resolve-threads', 'PRRT_1', 'PRRT_2'],
      'review-threads/resolve',
      { threadIds: ['PRRT_1', 'PRRT_2'] },
    ],
  ])(
    'posts %s to the run-token Console route',
    async (_, argv, route, payload) => {
      const dir = mkdtempSync(join(tmpdir(), 'lcars-review-'));
      try {
        writeFileSync(join(dir, 'body.md'), 'Blocking defect.');
        writeFileSync(
          join(dir, 'comments.json'),
          JSON.stringify([
            { path: 'a.ts', line: 3, side: 'RIGHT', body: 'Fix' },
          ]),
        );
        const fetchImpl = vi.fn<typeof fetch>(async () =>
          Response.json({ ok: true }),
        );
        const d = run(fetchImpl);
        expect((await executeWorkCommand(argv(dir), d)).ok).toBe(true);
        const [url, init] = fetchImpl.mock.calls[0]!;
        expect(String(url)).toBe(
          `${d.origin}/api/work/v1/runs/${encodeURIComponent(runId)}/${route}`,
        );
        expect(new Headers(init?.headers).get('authorization')).toBe(
          'Bearer run-only-token',
        );
        expect(JSON.parse(String(init?.body))).toEqual(payload);
        expect(d.token).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('refuses outside a review run and an unknown verdict', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(
      (
        await executeWorkCommand(
          [
            'review',
            'submit',
            '--commit',
            'a',
            '--event',
            'COMMENT',
            '--body-file',
            'x',
          ],
          run(fetchImpl),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await executeWorkCommand(['review', 'resolve-threads', 'PRRT_1'], {
          ...run(fetchImpl),
          runToken: undefined,
        })
      ).ok,
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('uses the active run credential for inbox reads and explicit acknowledgments', async () => {
  const runId = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
  const d = deps({
    'POST /api/work/v1/interactions': ({ body }) => JSON.parse(String(body)),
  });
  expect((await executeWorkCommand(['inbox'], d)).ok).toBe(false);
  d.runId = runId;
  d.runToken = 'tok';
  d.token = async () => {
    throw new Error('Unexpected operator credential');
  };
  for (const args of [['inbox'], ['inbox', '--ack', 'csv']])
    expect((await executeWorkCommand(args, d)).ok).toBe(true);
  expect(d.out.map((line) => JSON.parse(line))).toEqual([
    { op: 'inbox', runId },
    { op: 'inbox', runId, ack: 'csv' },
  ]);
});

it('uses the operator Work routes for workflow inspection and cancellation', async () => {
  const id = item('running').id;
  const d = deps({
    'GET /api/work/v1/workflows': () => ({ workflows: [] }),
    'GET /api/work/v1/workflows/{id}': () => ({ id }),
    'POST /api/work/v1/workflows/{id}/cancel': () => ({
      id,
      state: 'canceled',
    }),
  });
  for (const args of [['list'], ['get', id], ['cancel', id]]) {
    expect(await executeWorkCommand(['workflow', ...args], d)).toEqual({
      ok: true,
    });
  }
  expect(d.out.map((line) => JSON.parse(line))).toEqual([
    { workflows: [] },
    { id },
    { id, state: 'canceled' },
  ]);
  expect(
    (await executeWorkCommand(['workflow', 'cancel', 'bad-id'], d)).ok,
  ).toBe(false);
  expect(d.calls).toHaveLength(3);
});

it('compiles a reusable repair template before PUT and rejects invalid edits locally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcars-workflow-'));
  try {
    const id = item('running').id;
    const file = join(dir, 'plan.json');
    const draft = {
      template: 'repairs-v1',
      title: 'Repair',
      repo: 'example/app',
      checks: [{ key: 'api', description: 'Fix the API.' }],
      verify: 'Check the API.',
      report: 'Report findings.',
    };
    writeFileSync(file, JSON.stringify(draft));
    const d = deps({
      'PUT /api/work/v1/workflows/{id}': ({ body }) => JSON.parse(String(body)),
    });
    const args = ['workflow', 'create', id, file];
    expect(await executeWorkCommand(args, d)).toEqual({ ok: true });
    expect(JSON.parse(d.out[0]!)).toMatchObject({
      plan: {
        steps: [
          { key: 'fix-api' },
          { key: 'verify-api', when: 'merged' },
          { key: 'report', when: 'settled' },
        ],
      },
    });
    writeFileSync(file, JSON.stringify({ ...draft, checks: [] }));
    expect((await executeWorkCommand(args, d)).ok).toBe(false);
    expect(d.calls).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
