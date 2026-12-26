import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LCARS_TOOLS, offeredTools, runLcarsCommand } from './lcars-tools';
import { callLcarsTool } from './mcp-server';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
  vi.unstubAllGlobals();
});

function argv(name: string, input: Record<string, unknown>): string[] {
  const tool = LCARS_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.argv(tool.input.parse(input));
}

describe('LCARS_TOOLS', () => {
  it.each([
    [
      'watch',
      {
        key: 'github:pr:o/r#1',
        kinds: ['review', 'merged'],
        until: 'merged',
        excludeSelf: true,
        deliver: 'idle',
      },
      'watch --json --kinds=review,merged --until=merged --exclude-self --deliver=idle -- github:pr:o/r#1',
    ],
    ['list_watches', {}, 'watches --json'],
    ['unwatch', { id: 'abc' }, 'unwatch --json -- abc'],
    [
      'publish_artifact',
      { title: 'T', files: ['/a/b.csv'], watch: false },
      'artifact publish outline --json --title T --no-watch -- /a/b.csv',
    ],
    [
      'register_artifact',
      { target: 'https://x.test/1', title: 'T', provider: 'x1c' },
      'artifact register --json --title T --provider x1c -- https://x.test/1',
    ],
    [
      'get_artifact_feedback',
      { artifact: 'doc', since: 'c' },
      'artifact feedback --since c -- doc',
    ],
    [
      'publish_blob',
      { prefix: 'a/b', files: ['/a/b.tar'] },
      'artifact publish garage --json --prefix a/b -- /a/b.tar',
    ],
    ['set_session_title', { title: null }, 'session title --clear'],
    ['get_work_owner', { reference: 'o/r#1' }, 'work owner --json o/r#1'],
  ])('%s runs its lcars command', (name, input, expected) => {
    expect(argv(name, input).join(' ')).toBe(expected);
  });

  it('refuses a relative path and an unknown field', () => {
    expect(() =>
      argv('publish_artifact', { title: 'T', files: ['report.md'] }),
    ).toThrow('absolute path');
    expect(() => argv('list_watches', { session: 'other' })).toThrow();
    // An rclone config can name commands for rclone to run.
    expect(() =>
      argv('publish_blob', {
        prefix: 'a',
        files: ['/a'],
        rcloneConfig: '/tmp/x',
      }),
    ).toThrow();
  });

  it('refuses text the command would read as a flag', () => {
    expect(() => argv('set_session_title', { title: '--clear' })).toThrow(
      'must not start with',
    );
  });

  it('says how to name an issue when given a URL', () => {
    expect(() =>
      argv('get_work_owner', { reference: 'https://github.com/o/r/issues/1' }),
    ).toThrow('must be owner/repo#123');
  });
});

describe('callLcarsTool', () => {
  const env = { HOME: '/home/u' };
  const meta = { threadId: 'thread-1' };

  it('runs nothing when the caller is unknown', async () => {
    const run = vi.fn();
    const result = await callLcarsTool('codex', ['watches'], undefined, {
      env,
      parentPid: 1,
      run,
    });
    expect(result.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('returns a warning with a success and flags a nonzero exit', async () => {
    const call = (exitCode: number) =>
      callLcarsTool('codex', ['watches'], meta, {
        env,
        parentPid: 1,
        run: async () => ({ exitCode, stdout: 'out', stderr: 'warned' }),
      });
    expect(await call(0)).toEqual({
      content: [{ type: 'text', text: 'out\nwarned' }],
    });
    expect((await call(1)).isError).toBe(true);
  });

  it("writes the calling session's status through the real command", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-mcp-'));
    roots.push(home);
    const result = await callLcarsTool(
      'codex',
      argv('set_session_status', { status: 'testing' }),
      meta,
      { env: { HOME: home }, parentPid: 1 },
    );
    expect(result.isError).toBeUndefined();
    const file = path.join(
      home,
      '.local/state/agent-lcars/session-status/thread-1.json',
    );
    expect(fs.readFileSync(file, 'utf8')).toContain('testing');
  });
});

describe('runLcarsCommand', () => {
  it('drops the help text of a refused command', async () => {
    const outcome = await runLcarsCommand(['watch', '--bogus'], {});
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('--bogus');
    expect(outcome.stderr).not.toContain('Usage:');
  });
});

describe('offeredTools in a dispatched run', () => {
  const WORK_RUN = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
  const ISSUE_RUN = 'o/r#1/r1';
  const SUBSCRIPTION = '5f0c2a9e7b1d4c3a8e6f0b2d4c6a8e0f';
  /** One valid call per tool; a new tool must add its own. */
  const CALLS: Record<string, Record<string, unknown>> = {
    watch: { key: 'github:run:o/r/42' },
    list_watches: {},
    unwatch: { id: SUBSCRIPTION },
    publish_artifact: { title: 'T', summary: 'text' },
    publish_blob: { prefix: 'a', files: ['/a/b.tar'] },
    register_artifact: {
      target: 'https://x.test/1',
      title: 'T',
      provider: 'x1c',
    },
    get_artifact_feedback: { artifact: 'doc' },
    list_artifacts: {},
    set_session_title: { title: 'T' },
    set_session_status: { status: 'testing' },
    get_work_owner: { reference: 'o/r#1' },
  };

  /** What the runner gives every run, and nothing a workstation has. */
  function runEnv(runId: string): NodeJS.ProcessEnv {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-mcp-run-'));
    roots.push(home);
    return {
      HOME: home,
      CODEX_THREAD_ID: 'thread-1',
      LCARS_RUN_ID: runId,
      LCARS_RUN_TOKEN: 'run-token',
      LCARS_CONSOLE_URL: 'https://lcars.test',
    };
  }
  const offered = (env: NodeJS.ProcessEnv) =>
    offeredTools(env).map(({ name }) => name);

  /** A Console that accepts only this run's token, on the run's own routes,
   *  and lets only native Work watch events. */
  function stubConsole(runId: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const reply = (body: unknown, status = 200) =>
          Response.json(body, { status });
        if (
          url.origin !== 'https://lcars.test' ||
          request.headers.get('authorization') !== 'Bearer run-token'
        )
          return reply({ message: 'refused' }, 401);
        const api = url.pathname.replace('/api/work/v1', '');
        if (api === `/runs/${encodeURIComponent(runId)}/artifacts`)
          return reply(
            request.method === 'GET'
              ? { artifacts: [] }
              : { artifact: { id: 'a' }, canWatch: false },
          );
        if (!api.startsWith('/events/subscriptions') || runId !== WORK_RUN)
          return reply({ message: 'refused' }, 403);
        if (request.method === 'GET') return reply({ subscriptions: [] });
        if (request.method === 'DELETE')
          return reply({ id: SUBSCRIPTION, deleted: true });
        return reply(
          {
            id: SUBSCRIPTION,
            key: 'github:run:o/r/42',
            source: 'github:run',
            target: { type: 'work', workId: WORK_RUN.slice(5, -3) },
            createdAt: '2026-11-25T12:00:00.000Z',
          },
          201,
        );
      }),
    );
  }

  it('has a call for every tool', () => {
    expect(Object.keys(CALLS).sort()).toEqual(
      LCARS_TOOLS.map(({ name }) => name).sort(),
    );
  });

  it.each([WORK_RUN, ISSUE_RUN])(
    'offers %s only tools that work with its token alone',
    async (runId) => {
      const env = runEnv(runId);
      stubConsole(runId);
      const failures: Record<string, string> = {};
      for (const { name } of offeredTools(env)) {
        const outcome = await runLcarsCommand(argv(name, CALLS[name]!), env);
        if (outcome.exitCode !== 0) failures[name] = outcome.stderr;
      }
      expect(failures).toEqual({});
    },
  );

  it('offers watches to native Work and never the owner query', () => {
    const always = [
      'register_artifact',
      'list_artifacts',
      'set_session_title',
      'set_session_status',
    ];
    expect(offered(runEnv(ISSUE_RUN))).toEqual(always);
    expect(offered(runEnv(WORK_RUN))).toEqual([
      'watch',
      'list_watches',
      'unwatch',
      ...always,
    ]);
  });

  it('adds publishing when the job was granted its credential', () => {
    const env = runEnv(ISSUE_RUN);
    env['OUTLINE_AGENT_API_KEY'] = 'key';
    env['LCARS_JOB_SECRET_FILES_DIR'] = env['HOME'];
    expect(offered(env)).toContain('publish_artifact');
    expect(offered(env)).toContain('get_artifact_feedback');
    expect(offered(env)).not.toContain('publish_blob');
    fs.writeFileSync(path.join(env['HOME']!, 'garage-rclone'), '');
    expect(offered(env)).toContain('publish_blob');
  });

  it('offers every tool outside a run', () => {
    expect(offeredTools({})).toBe(LCARS_TOOLS);
  });
});
