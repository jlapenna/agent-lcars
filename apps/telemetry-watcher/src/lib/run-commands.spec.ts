import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import {
  defaultArtifactCommandDeps,
  executeArtifactCommand,
} from './artifact/artifact-command';
import {
  defaultSessionEventsCommandDeps,
  executeSessionEventsCommand,
} from './session-events-command';
import { executeSessionTitleAnnotationCommand } from './session-title-annotation-command';
import { defaultWorkCommandDeps, executeWorkCommand } from './work-command';

const WORK_RUN = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
const ISSUE_RUN = 'o/r#1/r1';
const SUBSCRIPTION = '5f0c2a9e7b1d4c3a8e6f0b2d4c6a8e0f';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
  vi.unstubAllGlobals();
});

/** What the runner gives every run, and nothing a workstation has. */
function runEnv(runId: string): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-run-'));
  roots.push(home);
  return {
    HOME: home,
    CODEX_THREAD_ID: 'thread-1',
    LCARS_RUN_ID: runId,
    LCARS_RUN_TOKEN: 'run-token',
    LCARS_CONSOLE_URL: 'https://lcars.test',
  };
}

/** A Console that accepts only this run's token, on the run's own routes, and
 *  lets only native Work watch events. */
function stubConsole(runId: string): void {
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
        return reply(
          { defined: false, code: 'UNAUTHORIZED', message: 'refused' },
          401,
        );
      const api = url.pathname.replace('/api/work/v1', '');
      if (api === `/runs/${encodeURIComponent(runId)}/artifacts`)
        return reply(
          request.method === 'GET'
            ? { artifacts: [] }
            : { artifact: { id: 'a' }, canWatch: false },
        );
      if (!api.startsWith('/events/subscriptions') || runId !== WORK_RUN)
        return reply(
          { defined: false, code: 'FORBIDDEN', message: 'refused' },
          403,
        );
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

/** Runs one command as the CLI does, and returns what it said if it failed. */
async function failure(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const errors: string[] = [];
  const io = {
    stdout: () => undefined,
    stderr: (line: string) => void errors.push(line),
  };
  let ok: boolean;
  if (argv[0] === 'artifact') {
    const deps = { ...defaultArtifactCommandDeps(env), ...io };
    ok = (await executeArtifactCommand(argv.slice(1), deps)) === 0;
  } else if (argv[0] === 'work') {
    const deps = { ...defaultWorkCommandDeps(env), ...io };
    ok = (await executeWorkCommand(argv.slice(1), deps)).ok;
  } else if (argv[0] === 'session') {
    const homeDirectory = env['HOME'];
    ok = executeSessionTitleAnnotationCommand(argv, { env, homeDirectory }).ok;
  } else {
    const deps = { ...defaultSessionEventsCommandDeps(env), ...io };
    ok = (await executeSessionEventsCommand(argv, deps)) === 0;
  }
  return ok ? undefined : errors.join('\n') || 'failed';
}

const ANY_RUN = [
  ['session', 'title', 'T'],
  ['session', 'status', 'testing'],
  [
    ...['artifact', 'register', 'https://x.test/1'],
    ...['--title', 'T', '--provider', 'x1c'],
  ],
  ['artifact', 'list'],
];
const NATIVE_WORK = [
  ['watch', 'github:run:o/r/42'],
  ['watches'],
  ['unwatch', SUBSCRIPTION],
];

it.each([
  ...ANY_RUN.flatMap((argv) => [
    { runId: WORK_RUN, argv },
    { runId: ISSUE_RUN, argv },
  ]),
  ...NATIVE_WORK.map((argv) => ({ runId: WORK_RUN, argv })),
])("$runId needs only its own token for '$argv'", async ({ runId, argv }) => {
  stubConsole(runId);
  expect(await failure(argv, runEnv(runId))).toBeUndefined();
});

it('says why an ordinary run cannot ask who owns an issue', async () => {
  // The Console resolves no principal for it.
  vi.stubGlobal('fetch', async () =>
    Response.json(
      { defined: false, code: 'UNAUTHORIZED', message: 'refused' },
      { status: 401 },
    ),
  );
  expect(
    await failure(['work', 'owner', 'o/r#1'], runEnv(ISSUE_RUN)),
  ).toContain('the run already owns the work it was dispatched for');
});

it("keeps an administrative job's own refusal", async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json(
      { defined: false, code: 'FORBIDDEN', message: 'not yours' },
      { status: 403 },
    ),
  );
  expect(await failure(['work', 'owner', 'o/r#1'], runEnv(WORK_RUN))).toBe(
    'error: not yours',
  );
});

it.each([
  ['work', 'list'],
  ['work', 'job', 'get', 'a'.repeat(64)],
])("identifies its run to the operator API for '%s %s'", async (...argv) => {
  const sent: (string | null)[][] = [];
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const { headers } = new Request(input, init);
      sent.push([headers.get('authorization'), headers.get('x-lcars-run-id')]);
      return Response.json({ items: [] });
    },
  );
  const env = runEnv(WORK_RUN);
  expect(await failure(argv, env)).toBeUndefined();
  expect(sent).toEqual([[`Bearer ${env['LCARS_RUN_TOKEN']}`, WORK_RUN]]);
});
