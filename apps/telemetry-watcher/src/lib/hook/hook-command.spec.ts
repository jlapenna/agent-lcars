import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import {
  isNewerHookWrite,
  type SessionEventV1,
  sessionWriteForEvent,
} from '@agent-lcars/telemetry';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultHookCommandDependencies,
  executeHookCommand,
  type HookCommandDependencies,
  opencodeSnapshotDirectory,
} from './hook-command';
import {
  hadSubagentOutside,
  readHookSessionState,
  readSessionScope,
} from './hook-state';
import { spoolPath } from './spool';

const FIXTURE = path.join(
  __dirname,
  '../../../../../libs/telemetry/src/lib/fixtures/normal-session.jsonl',
);
const SESSION_ID = 'session-normal-1';
const STATE_DIR = '.local/state/agent-lcars';

it('reads the complete stdin payload through the default hook dependencies', async () => {
  const payload = Buffer.from('{"session_id":"owned-µ"}');
  const stdin = Object.assign(
    Readable.from([
      payload.subarray(0, payload.length - 3),
      payload.subarray(payload.length - 3),
    ]),
    { isTTY: false },
  );
  const stream = vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(stdin as typeof process.stdin);
  try {
    expect(await defaultHookCommandDependencies().readStdin()).toBe(
      payload.toString(),
    );
  } finally {
    stream.mockRestore();
  }
});

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-hook-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, '.config/agent-lcars'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config/agent-lcars/config.json'),
    JSON.stringify({ repos: ['jlapenna/*'] }),
  );
  return home;
}

function payload(
  hookEventName: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hook_event_name: hookEventName,
    session_id: SESSION_ID,
    transcript_path: FIXTURE,
    cwd: '/home/dev/project',
    permission_mode: 'bypassPermissions',
    prompt: 'never read',
    ...overrides,
  });
}

function deps(
  home: string,
  stdin: string,
  overrides: Partial<HookCommandDependencies> = {},
): HookCommandDependencies {
  return {
    env: {},
    homeDirectory: home,
    now: () => new Date('2026-10-10T12:00:00.000Z'),
    readStdin: () => stdin,
    readTranscriptLines: (filePath) =>
      fs.readFileSync(filePath, 'utf8').split('\n'),
    fileExists: (filePath) => fs.existsSync(filePath),
    findCodexRollout: () => undefined,
    resolveGitRepo: async () => ({ owner: 'jlapenna', name: 'agent-lcars' }),
    resolveGitBranch: async () => 'feat/hooks',
    isInsideGitCheckout: () => true,
    runFlusher: vi.fn(async () => undefined),
    spawnFlusher: vi.fn(),
    randomId: () => 'evt-fixed',
    hostname: () => 'laforge.lan',
    stderr: vi.fn(),
    ...overrides,
  };
}

function spooledEvents(home: string): SessionEventV1[] {
  const file = spoolPath(path.join(home, STATE_DIR));
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionEventV1);
}

it('ships only a summary of a settled Pi session', async () => {
  const home = tempHome();
  const file = path.join(path.dirname(FIXTURE), 'pi-session.jsonl');
  const d = deps(
    home,
    payload('Stop', { session_id: 'pi-probe', transcript_path: file }),
  );
  expect((await executeHookCommand(['pi'], d)).action).toBe('spooled');
  const [event] = spooledEvents(home);
  expect(event).toMatchObject({
    agent: 'pi',
    sessionId: 'pi-probe',
    kind: 'stop',
    summary: { turns: 2, model: 'default' },
  });
  expect(JSON.stringify(event)).not.toContain('local reply');
});

describe('lcars hook claude', () => {
  it('spools native bridge identity with host-observed checkout corroboration', async () => {
    const home = tempHome();
    const d = deps(home, payload('PostToolUse'), {
      readTranscriptLines: () => [
        JSON.stringify({
          type: 'bridge-session',
          sessionId: SESSION_ID,
          bridgeSessionId: 'cse_actual',
        }),
        ...fs.readFileSync(FIXTURE, 'utf8').split('\n'),
      ],
      resolveGithubActor: async () => 'jlapenna',
      resolvePublicationCheckouts: async () => [
        { branch: 'fix/actual', head: 'a'.repeat(40) },
      ],
    });
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.summary?.deliverables).toMatchObject({
      claudeSessionId: 'session_actual',
      publicationCheckouts: [
        {
          repo: { owner: 'jlapenna', name: 'agent-lcars' },
          githubActor: 'jlapenna',
          branch: 'fix/actual',
          head: 'a'.repeat(40),
          observedAt: '2026-10-10T12:00:00.000Z',
        },
      ],
    });
  });
  it('reduces the transcript, enriches it, and spools a summary-only event', async () => {
    const home = tempHome();
    const d = deps(home, payload('PostToolUse'), {
      env: { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' },
    });
    const result = await executeHookCommand(['claude'], d);
    expect(result.action).toBe('spooled');
    expect(d.spawnFlusher).toHaveBeenCalledOnce();
    const [event] = spooledEvents(home);
    expect(event).toMatchObject({
      version: 1,
      seq: 1,
      host: 'laforge',
      agent: 'claude-code',
      sessionId: SESSION_ID,
      kind: 'tool',
      runtime: { name: 'claude-code', hookEvent: 'PostToolUse' },
    });
    expect(event.summary).toMatchObject({
      turns: 3,
      toolCallCounts: { Bash: 2, Edit: 1 },
      branch: 'feat/hooks',
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      host: 'laforge',
      deliverables: { prNumbers: [42] },
    });
    expect(JSON.stringify(event)).not.toContain('never read');
    expect(JSON.stringify(event)).not.toContain('flaky login test and open');
    expect(
      readHookSessionState(path.join(home, STATE_DIR), SESSION_ID),
    ).toMatchObject({
      seq: 1,
      lastKind: 'tool',
      // Local state only: the sharer follows it under standing consent.
      transcriptPath: FIXTURE,
    });
    expect(JSON.stringify(event)).not.toContain(FIXTURE);
  });

  it('carries authenticated GitHub actor through the spool and session writer', async () => {
    const home = tempHome();
    const d = deps(home, payload('PostToolUse'), {
      resolveGithubActor: async () => 'jlapenna',
    });
    await executeHookCommand(['claude'], d);
    const write = sessionWriteForEvent(
      spooledEvents(home)[0],
      undefined,
      '2026-10-10T12:00:00.000Z',
    );
    expect(write?.doc).toMatchObject({
      githubActor: 'jlapenna',
      branch: 'feat/hooks',
    });
    expect(write?.clearFields).not.toContain('githubActor');
  });

  it.each([undefined, 'failure'])(
    'leaves actor unknown when the authenticated read is unavailable: %s',
    async (failure) => {
      const home = tempHome();
      const d = deps(home, payload('PostToolUse'), {
        resolveGithubActor: async () => {
          if (failure) throw new Error('offline');
          return undefined;
        },
      });
      await executeHookCommand(['claude'], d);
      const write = sessionWriteForEvent(
        spooledEvents(home)[0],
        undefined,
        '2026-10-10T12:00:00.000Z',
      );
      expect(write?.doc).not.toHaveProperty('githubActor');
      expect(write?.clearFields).toContain('githubActor');
    },
  );

  it('does not qualify a transcript branch when live git resolution fails', async () => {
    const home = tempHome();
    const resolveGithubActor = vi.fn(async () => 'jlapenna');
    const d = deps(home, payload('PostToolUse'), {
      resolveGitBranch: async () => undefined,
      resolveGithubActor,
    });
    await executeHookCommand(['claude'], d);
    expect(spooledEvents(home)[0].summary).not.toHaveProperty('branch');
    expect(spooledEvents(home)[0].summary).not.toHaveProperty('githubActor');
    expect(resolveGithubActor).not.toHaveBeenCalled();
  });

  it('resolves the repository against the allowlist so it is stored canonically', async () => {
    const home = tempHome();
    const resolveGitRepo = vi.fn(async () => ({
      owner: 'jlapenna',
      name: 'agent-lcars',
    }));
    const d = deps(home, payload('PostToolUse'), { resolveGitRepo });
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    expect(resolveGitRepo).toHaveBeenCalledWith('/home/dev/project', [
      'jlapenna/*',
    ]);
  });

  describe('where a session worked, for standing transcript consent', () => {
    const scope = (home: string) =>
      readSessionScope(path.join(home, STATE_DIR), SESSION_ID);
    const LISTED = { owner: 'jlapenna', name: 'agent-lcars' };
    const UNLISTED = { owner: 'someone', name: 'private' };
    const START = { source: 'startup' };
    const run = (
      home: string,
      event: string,
      overrides: Record<string, unknown> = {},
      repo = LISTED,
    ) =>
      executeHookCommand(
        ['claude'],
        deps(home, payload(event, overrides), {
          resolveGitRepo: async () => repo,
        }),
      );

    it('records each repository from the session start on, throttled events included', async () => {
      const home = tempHome();
      await run(home, 'SessionStart', { source: 'startup' });
      expect(scope(home)).toEqual({
        leftScope: false,
        repos: ['jlapenna/agent-lcars'],
      });
      await run(home, 'PostToolUse');
      const throttled = await run(
        home,
        'PostToolUse',
        {},
        { owner: 'jlapenna', name: 'homelab' },
      );
      expect(throttled.action).toBe('throttled');
      expect(scope(home)).toEqual({
        leftScope: false,
        repos: ['jlapenna/agent-lcars', 'jlapenna/homelab'],
      });
    });

    it('marks a session seen in an unlisted checkout, for good', async () => {
      const home = tempHome();
      await run(home, 'SessionStart', START);
      const unlisted = await run(home, 'PostToolUse', {}, UNLISTED);
      // Its liveness may ship; its transcript is out of scope from here on.
      expect(unlisted.action).toBe('throttled');
      await run(home, 'PostToolUse');
      expect(scope(home)?.leftScope).toBe(true);
    });

    it('marks a session that starts in an unlisted checkout, from its first event', async () => {
      const home = tempHome();
      await run(home, 'SessionStart', START, UNLISTED);
      expect(scope(home)).toEqual({ leftScope: true, repos: [] });
      await run(home, 'PostToolUse');
      expect(scope(home)).toEqual({ leftScope: true, repos: [] });
    });

    it('marks a session whose beginning it did not see', async () => {
      const home = tempHome();
      await run(home, 'PostToolUse');
      expect(scope(home)).toEqual({ leftScope: true, repos: [] });
    });

    it('starts a record without a named source only when the transcript is empty', async () => {
      const home = tempHome();
      // The fixture transcript already holds history.
      await run(home, 'SessionStart');
      expect(scope(home)).toEqual({ leftScope: true, repos: [] });
      const fresh = tempHome();
      await run(fresh, 'SessionStart', {
        transcript_path: path.join(fresh, 'not-written-yet.jsonl'),
      });
      expect(scope(fresh)).toEqual({
        leftScope: false,
        repos: ['jlapenna/agent-lcars'],
      });
      const unnamed = tempHome();
      await run(unnamed, 'SessionStart', { transcript_path: undefined });
      expect(scope(unnamed)).toEqual({ leftScope: true, repos: [] });
    });

    it.each(['resume', 'fork', 'compact'])(
      'marks a session that starts from earlier history (%s)',
      async (source) => {
        const home = tempHome();
        await run(home, 'SessionStart', { source });
        expect(scope(home)).toEqual({ leftScope: true, repos: [] });
      },
    );

    it('marks a session for an event the hook otherwise ignores', async () => {
      const home = tempHome();
      await run(home, 'SessionStart', START);
      const ignored = await run(home, 'Notification', {}, UNLISTED);
      expect(ignored.action).toBe('ignored');
      expect(scope(home)?.leftScope).toBe(true);
    });

    it('marks a session for an event that names no directory', async () => {
      const home = tempHome();
      await run(home, 'SessionStart', START);
      await run(home, 'PostToolUse', { cwd: undefined });
      expect(scope(home)?.leftScope).toBe(true);
    });

    it('requires every workspace root of an event to be listed', async () => {
      const home = tempHome();
      const roots = ['/home/dev/project', '/home/dev/private'];
      const resolveGitRepo = vi.fn(async (directory: string) =>
        directory === roots[0] ? LISTED : UNLISTED,
      );
      await executeHookCommand(
        ['claude'],
        deps(
          home,
          payload('SessionStart', {
            ...START,
            cwd: undefined,
            workspacePaths: roots,
          }),
          { resolveGitRepo },
        ),
      );
      expect(resolveGitRepo).toHaveBeenCalledTimes(2);
      expect(scope(home)).toEqual({ leftScope: true, repos: [] });
    });

    it("counts a subagent's checkout against its parent, even when its event is skipped", async () => {
      const home = tempHome();
      await run(home, 'SessionStart', START);
      // A subagent event this hook skips: no child transcript to verify.
      const skipped = await run(
        home,
        'Stop',
        { agent_id: 'a070d6e9a0f98', cwd: '/tmp/scratch-clone' },
        { owner: 'someone', name: 'scratch' },
      );
      expect(skipped.action).toBe('skipped-subagent');
      expect(scope(home)).toEqual({
        leftScope: true,
        repos: ['jlapenna/agent-lcars'],
      });
    });
  });

  it('reports nothing from a host that lists no repository and no workspace', async () => {
    const home = tempHome();
    fs.writeFileSync(
      path.join(home, '.config/agent-lcars/config.json'),
      JSON.stringify({ repos: [] }),
    );
    const d = deps(home, payload('PostToolUse'), {
      resolveGitRepo: async () => ({ owner: 'someone', name: 'private' }),
    });
    expect((await executeHookCommand(['claude'], d)).action).toBe(
      'skipped-unlisted',
    );
    expect(spooledEvents(home)).toEqual([]);
    // No session state: only the local mark that keeps standing transcript
    // consent from ever sharing it.
    expect(fs.readdirSync(path.join(home, STATE_DIR, 'hook-sessions'))).toEqual(
      [`${SESSION_ID}.left-scope`],
    );
    expect(d.spawnFlusher).not.toHaveBeenCalled();
  });

  describe('a session outside every checkout', () => {
    function workspaceHome(workspaces: string[]): string {
      const home = tempHome();
      fs.writeFileSync(
        path.join(home, '.config/agent-lcars/config.json'),
        JSON.stringify({ repos: ['jlapenna/*'], workspaces }),
      );
      return home;
    }
    const outsideGit = {
      resolveGitRepo: async () => undefined,
      resolveGitBranch: async () => undefined,
      isInsideGitCheckout: () => false,
    };

    it('ships without a repo when its cwd is under a workspace root', async () => {
      const home = workspaceHome(['~/p']);
      const cwd = path.join(home, 'p');
      // The fixture's lines carry `gitBranch: main`; a checkout the session
      // visited must not surface through the transcript either.
      const d = deps(home, payload('PostToolUse', { cwd }), {
        ...outsideGit,
        readTranscriptLines: () => [
          ...fs.readFileSync(FIXTURE, 'utf8').split('\n'),
          JSON.stringify({
            type: 'system',
            sessionId: SESSION_ID,
            timestamp: '2026-07-10T10:00:09.000Z',
            worktreeSession: { worktreePath: '/home/dev/p/private-wt' },
          }),
        ],
      });
      expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
      const [event] = spooledEvents(home);
      expect(event.summary?.cwd).toBe(cwd);
      expect(event.summary?.repo).toBeUndefined();
      expect(event.summary?.branch).toBeUndefined();
      expect(event.summary?.worktree).toBeUndefined();
      expect(event.summary?.deliverables.branch).toBeUndefined();
    });

    it('never reverts a session that shipped under a repository, but keeps reporting it alive (#3805)', async () => {
      const home = workspaceHome(['~/p']);
      const inRepo = deps(
        home,
        payload('Stop', { cwd: path.join(home, 'p/agent-lcars') }),
      );
      expect((await executeHookCommand(['claude'], inRepo)).action).toBe(
        'spooled',
      );
      const atRoot = deps(
        home,
        payload('Stop', { cwd: path.join(home, 'p') }),
        outsideGit,
      );
      expect((await executeHookCommand(['claude'], atRoot)).action).toBe(
        'spooled',
      );
      // The workspace-root event carries no summary: the flusher applies it
      // on top of the stored doc, so its repository evidence stays intact
      // while its liveness advances.
      const events = spooledEvents(home);
      expect(events.map((e) => [e.kind, e.summary?.repo])).toEqual([
        ['stop', { owner: 'jlapenna', name: 'agent-lcars' }],
        ['stop', undefined],
      ]);
      expect(events[1]).not.toHaveProperty('summary');
      // A throttled event keeps the marker too.
      const throttled = deps(home, payload('PostToolUse'));
      expect((await executeHookCommand(['claude'], throttled)).action).toBe(
        'throttled',
      );
      const promptAtRoot = deps(
        home,
        payload('UserPromptSubmit', { cwd: path.join(home, 'p') }),
        outsideGit,
      );
      expect((await executeHookCommand(['claude'], promptAtRoot)).action).toBe(
        'spooled',
      );
      const last = spooledEvents(home).at(-1);
      expect(last?.kind).toBe('prompt');
      expect(last).not.toHaveProperty('summary');
    });

    it('carries the fresh terminal observation on a liveness-only start', async () => {
      const home = workspaceHome(['~/p']);
      await executeHookCommand(
        ['claude'],
        deps(home, payload('Stop', { cwd: path.join(home, 'p/agent-lcars') })),
      );
      const start = (
        resolveHerdrPane: () => ReturnType<
          NonNullable<HookCommandDependencies['resolveHerdrPane']>
        >,
      ) =>
        executeHookCommand(
          ['claude'],
          deps(home, payload('SessionStart', { cwd: path.join(home, 'p') }), {
            ...outsideGit,
            resolveHerdrPane,
          }),
        );
      await start(async () => ({ status: 'found', paneId: 't9' }));
      await start(async () => ({ status: 'none' }));
      await start(async () => ({ status: 'unknown' }));
      const events = spooledEvents(home).slice(1);
      expect(events.map((e) => e.herdrPane)).toEqual([
        { paneId: 't9' },
        {},
        undefined,
      ]);
      for (const e of events) expect(e).not.toHaveProperty('summary');
    });

    it('ships only PR evidence from allowlisted repositories', async () => {
      const home = workspaceHome(['~/p']);
      const at = '2026-10-10T11:59:00.000Z';
      const created = (callId: string, url: string) => [
        {
          type: 'response_item',
          timestamp: at,
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: callId,
            arguments: JSON.stringify({ cmd: 'gh pr create' }),
          },
        },
        {
          type: 'response_item',
          timestamp: at,
          payload: {
            type: 'function_call_output',
            call_id: callId,
            output: url,
          },
        },
      ];
      const transcript = path.join(home, 'rollout.jsonl');
      fs.writeFileSync(
        transcript,
        [
          {
            type: 'session_meta',
            timestamp: at,
            payload: { id: SESSION_ID, cwd: path.join(home, 'p') },
          },
          ...created(
            'listed',
            'https://github.com/jlapenna/agent-lcars/pull/8',
          ),
          ...created('unlisted', 'https://github.com/someone/private/pull/7'),
          {
            type: 'response_item',
            timestamp: at,
            payload: {
              type: 'function_call_output',
              call_id: 'mention',
              output: `[main ${'a'.repeat(40)}] secret commit`,
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join('\n'),
      );
      const d = deps(
        home,
        payload('PostToolUse', {
          cwd: path.join(home, 'p'),
          transcript_path: transcript,
        }),
        outsideGit,
      );
      expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
      const deliverables = spooledEvents(home)[0].summary?.deliverables;
      expect(deliverables?.qualifiedPRs).toEqual([
        { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 8 },
      ]);
      expect(deliverables?.publicationCandidates ?? []).not.toContainEqual(
        expect.objectContaining({ number: 7 }),
      );
      expect(deliverables?.prNumbers).toEqual([]);
      expect(deliverables?.commitShas).toEqual([]);
    });

    function expectIntroductionOnly(home: string) {
      const events = spooledEvents(home);
      expect(events.map((event) => event.introduces)).toEqual([true]);
      // No directory, repository, title or usage.
      for (const field of ['cwd', 'repo', 'title', 'model', 'lastToolCall'])
        expect(events[0].summary).not.toHaveProperty(field);
      expect(events[0].summary?.turns).toBe(0);
    }

    it.each([
      ['no workspace is configured', [], 'p'],
      ['the cwd is a sibling sharing the root prefix', ['~/p'], 'p2'],
      ['the root is relative', ['p'], 'p'],
    ])('only introduces it when %s', async (_case, workspaces, dir) => {
      const home = workspaceHome(workspaces);
      const d = deps(
        home,
        payload('PostToolUse', { cwd: path.join(home, dir) }),
        outsideGit,
      );
      expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
      expectIntroductionOnly(home);
    });

    it('only introduces a session in an unresolvable checkout under a workspace root', async () => {
      const home = workspaceHome(['~']);
      const d = deps(
        home,
        payload('PostToolUse', { cwd: path.join(home, 'p/local-only') }),
        { resolveGitRepo: async () => undefined },
      );
      expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
      expectIntroductionOnly(home);
    });

    it('only introduces a session in an unlisted repository under a workspace root', async () => {
      const home = workspaceHome(['~']);
      const d = deps(
        home,
        payload('PostToolUse', { cwd: path.join(home, 'p/private') }),
        { resolveGitRepo: async () => ({ owner: 'someone', name: 'private' }) },
      );
      expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
      expectIntroductionOnly(home);
    });
  });

  it('skips subagent payloads and unknown events', async () => {
    const home = tempHome();
    expect(
      (
        await executeHookCommand(
          ['claude'],
          deps(home, payload('Stop', { agent_id: 'sub-1' })),
        )
      ).action,
    ).toBe('skipped-subagent');
    expect(
      fs.readFileSync(path.join(home, STATE_DIR, 'hook.log'), 'utf8'),
    ).toContain('skipped-subagent parent=session- child=sub-1 event=Stop');
    expect(
      (await executeHookCommand(['claude'], deps(home, payload('PreCompact'))))
        .action,
    ).toBe('ignored');
    expect(
      (await executeHookCommand(['claude'], deps(home, 'not json'))).action,
    ).toBe('ignored');
    expect(spooledEvents(home)).toEqual([]);
  });

  it('throttles tool events but always ships lifecycle events, with increasing seq', async () => {
    const home = tempHome();
    await executeHookCommand(['claude'], deps(home, payload('PostToolUse')));
    expect(
      (await executeHookCommand(['claude'], deps(home, payload('PostToolUse'))))
        .action,
    ).toBe('throttled');
    expect(
      (await executeHookCommand(['claude'], deps(home, payload('Stop'))))
        .action,
    ).toBe('spooled');
    const later = deps(home, payload('PostToolUse'), {
      now: () => new Date('2026-10-10T12:00:20.000Z'),
    });
    expect((await executeHookCommand(['claude'], later)).action).toBe(
      'spooled',
    );
    expect(spooledEvents(home).map((e) => [e.kind, e.seq])).toEqual([
      ['tool', 1],
      ['stop', 2],
      ['tool', 3],
    ]);
  });

  it('ships a start event with a zero summary when the transcript does not exist yet', async () => {
    const home = tempHome();
    const d = deps(
      home,
      payload('SessionStart', {
        transcript_path: '/nope.jsonl',
        source: 'startup',
      }),
    );
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.kind).toBe('start');
    expect(event.summary).toMatchObject({
      turns: 0,
      cwd: '/home/dev/project',
      host: 'laforge',
    });
  });

  it('ships an end event without a summary when the transcript is gone', async () => {
    const home = tempHome();
    const d = deps(
      home,
      payload('SessionEnd', {
        transcript_path: '/nope.jsonl',
        reason: 'other',
      }),
    );
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.kind).toBe('end');
    expect(event.summary).toBeUndefined();
  });

  it('joins declared title and status overlays', async () => {
    const home = tempHome();
    const stateDir = path.join(home, STATE_DIR);
    fs.mkdirSync(path.join(stateDir, 'session-metadata'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'session-status'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'session-metadata', `${SESSION_ID}.json`),
      JSON.stringify({
        version: 1,
        sessionId: SESSION_ID,
        updatedAt: '2026-10-10T11:00:00.000Z',
        title: 'Declared title',
      }),
    );
    fs.writeFileSync(
      path.join(stateDir, 'session-status', `${SESSION_ID}.json`),
      JSON.stringify({
        version: 1,
        sessionId: SESSION_ID,
        updatedAt: '2026-10-10T11:30:00.000Z',
        status: 'waiting on CI',
      }),
    );
    await executeHookCommand(['claude'], deps(home, payload('Stop')));
    const [event] = spooledEvents(home);
    expect(event.summary).toMatchObject({
      title: 'Declared title',
      status: 'waiting on CI',
      statusUpdatedAt: '2026-10-10T11:30:00.000Z',
    });
  });

  it('records nothing once the runner has fenced hooks before finalize', async () => {
    const home = tempHome();
    const stateDir = path.join(home, STATE_DIR);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'hook-fence'), '');
    const d = deps(home, payload('Stop'));
    expect(await executeHookCommand(['claude'], d)).toEqual({
      action: 'ignored',
      detail: 'fenced',
    });
    expect(spooledEvents(home)).toEqual([]);
    expect(d.spawnFlusher).not.toHaveBeenCalled();
  });

  it('bypasses the allowlist and attaches runner context on a QueueExecutor runner', async () => {
    const home = tempHome();
    const d = deps(home, payload('PostToolUse'), {
      env: {
        LCARS_RUN_ID: 'run-9',
        INTENT_ID: 'intent-9',
        NUM: '77',
        LCARS_REPO: 'supersprinklesracing/www',
      },
      resolveGitRepo: async () => undefined,
    });
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    expect(spooledEvents(home)[0].runner).toEqual({
      runId: 'run-9',
      intentId: 'intent-9',
      issueNumber: 77,
      repo: { owner: 'supersprinklesracing', name: 'www' },
    });
  });

  it('keeps spool-only events without starting a writer process', async () => {
    const home = tempHome();
    const d = deps(home, payload('Stop'));
    expect((await executeHookCommand(['claude'], d)).action).toBe('spooled');
    expect(spooledEvents(home).map((event) => event.kind)).toEqual(['stop']);
    expect(d.spawnFlusher).not.toHaveBeenCalled();
    expect(d.runFlusher).not.toHaveBeenCalled();
  });

  it('--inline runs the flusher in the foreground instead of spawning it', async () => {
    const home = tempHome();
    const d = deps(home, payload('Stop'));
    expect((await executeHookCommand(['claude', '--inline'], d)).action).toBe(
      'spooled',
    );
    expect(d.spawnFlusher).not.toHaveBeenCalled();
    expect(d.runFlusher).toHaveBeenCalledOnce();
    expect(spooledEvents(home).map((e) => e.kind)).toEqual(['stop']);
  });

  it('collects Claude SubagentStop from its verified subagents/agent-*.jsonl transcript while skipping mid-turn child hooks', async () => {
    const home = tempHome();
    const parentId = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';
    const agentId = 'a070d6e9a0f980508';
    const childSessionId = `${parentId}--subagent--${agentId}`;
    const projectDir = path.join(home, '.claude/projects/proj');
    const parentTranscript = path.join(projectDir, `${parentId}.jsonl`);
    const childTranscript = path.join(
      projectDir,
      parentId,
      'subagents',
      `agent-${agentId}.jsonl`,
    );
    fs.mkdirSync(path.dirname(childTranscript), { recursive: true });
    fs.writeFileSync(parentTranscript, '');
    fs.writeFileSync(
      childTranscript,
      [
        JSON.stringify({
          type: 'user',
          sessionId: parentId,
          agentId,
          isSidechain: true,
          uuid: 'sub-u1',
          timestamp: '2026-11-15T10:00:00.000Z',
          cwd: '/home/dev/project',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Check caller assumptions' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: parentId,
          agentId,
          isSidechain: true,
          uuid: 'sub-a1',
          timestamp: '2026-11-15T10:00:03.000Z',
          message: {
            id: 'msg-sub-1',
            model: 'claude-sonnet-5-5',
            role: 'assistant',
            content: [{ type: 'text', text: 'Verified.' }],
            usage: {
              input_tokens: 15,
              output_tokens: 30,
              cache_creation_input_tokens: 400,
              cache_read_input_tokens: 1200,
            },
          },
        }),
      ].join('\n'),
    );

    // Mid-turn PostToolUse inside a subagent never produces a child doc; with
    // no parent state it ships nothing at all.
    const midTurn = deps(
      home,
      payload('PostToolUse', {
        session_id: parentId,
        agent_id: agentId,
        transcript_path: parentTranscript,
      }),
    );
    expect((await executeHookCommand(['claude'], midTurn)).action).toBe(
      'skipped-subagent',
    );
    expect(spooledEvents(home)).toEqual([]);

    // SubagentStop collects the verified child session under its distinct ID,
    // including when Claude supplies parent transcript_path without agent_transcript_path.
    const stop = deps(
      home,
      payload('SubagentStop', {
        session_id: parentId,
        agent_id: agentId,
        transcript_path: parentTranscript,
      }),
    );
    expect((await executeHookCommand(['claude'], stop)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event).toMatchObject({
      sessionId: childSessionId,
      kind: 'stop',
      agent: 'claude-code',
      summary: {
        sessionId: childSessionId,
        model: 'claude-sonnet-5-5',
        turns: 1,
        tokens: {
          inputTokens: 15,
          outputTokens: 30,
          cacheCreationTokens: 400,
          cacheReadTokens: 1200,
        },
      },
    });

    // Pointing agent_transcript_path at the parent transcript fails closed.
    const unverified = deps(
      home,
      payload('SubagentStop', {
        session_id: parentId,
        agent_id: agentId,
        transcript_path: parentTranscript,
        agent_transcript_path: parentTranscript,
      }),
    );
    expect(await executeHookCommand(['claude'], unverified)).toEqual({
      action: 'skipped-subagent',
      detail: 'unverified child transcript',
    });
  });

  describe('a subagent tool call keeps its parent live', () => {
    const at = (time: string) => () => new Date(`2026-10-10T${time}.000Z`);
    const subagentTool = (home: string, time: string) => {
      const readTranscriptLines = vi.fn(() => [] as string[]);
      return {
        readTranscriptLines,
        run: () =>
          executeHookCommand(
            ['claude'],
            deps(home, payload('PostToolUse', { agent_id: 'a070d6e9a0f98' }), {
              now: at(time),
              readTranscriptLines,
            }),
          ),
      };
    };

    it('ships a liveness-only event for the parent that the flusher applies on top of its doc', async () => {
      const home = tempHome();
      await executeHookCommand(
        ['claude'],
        deps(home, payload('Stop'), { now: at('12:00:00') }),
      );
      const call = subagentTool(home, '12:30:00');
      expect((await call.run()).action).toBe('spooled');
      expect(call.readTranscriptLines).not.toHaveBeenCalled();

      const [parentStop, liveness] = spooledEvents(home);
      expect(liveness).toMatchObject({
        sessionId: SESSION_ID,
        kind: 'tool',
        seq: 2,
        runtime: { hookEvent: 'PostToolUse' },
      });
      expect(liveness).not.toHaveProperty('summary');
      expect(
        readHookSessionState(
          path.join(home, STATE_DIR),
          `${SESSION_ID}--subagent--a070d6e9a0f98`,
        ),
      ).toBeUndefined();

      const stored = sessionWriteForEvent(
        parentStop,
        undefined,
        parentStop.occurredAt,
      );
      const write = sessionWriteForEvent(
        liveness,
        stored?.doc,
        liveness.occurredAt,
      );
      expect(write?.doc).toMatchObject({
        sessionId: SESSION_ID,
        liveness: 'live',
        lastActivityAt: '2026-10-10T12:30:00.000Z',
        tokens: stored?.doc.tokens,
        deliverables: stored?.doc.deliverables,
        repo: stored?.doc.repo,
      });
    });

    it("never takes the parent's own throttle window", async () => {
      const home = tempHome();
      const parentTool = (time: string) =>
        executeHookCommand(
          ['claude'],
          deps(home, payload('PostToolUse'), { now: at(time) }),
        ).then((r) => r.action);
      const child = (time: string) =>
        subagentTool(home, time)
          .run()
          .then((r) => r.action);
      // A background subagent calls tools between the parent's own calls.
      expect(await parentTool('12:00:00')).toBe('spooled');
      expect(await child('12:00:10')).toBe('throttled');
      expect(await parentTool('12:00:15')).toBe('spooled');
      expect(await child('12:01:20')).toBe('spooled');
      expect(await parentTool('12:01:30')).toBe('spooled');
      expect(await child('12:01:40')).toBe('throttled');
      expect(await parentTool('12:01:45')).toBe('spooled');
      expect(await child('12:02:30')).toBe('throttled');
      expect(await child('12:02:50')).toBe('spooled');
      expect(spooledEvents(home).map((e) => [e.seq, !!e.summary])).toEqual([
        [1, true],
        [2, true],
        [3, false],
        [4, true],
        [5, true],
        [6, false],
      ]);
    });

    it('skips an ended parent', async () => {
      const home = tempHome();
      await executeHookCommand(
        ['claude'],
        deps(home, payload('SessionEnd'), { now: at('12:00:00') }),
      );
      expect(await subagentTool(home, '12:30:00').run()).toEqual({
        action: 'skipped-subagent',
        detail: 'parent ended',
      });
      expect(spooledEvents(home)).toHaveLength(1);
    });

    it("admits on the parent's hook state, not the subagent's checkout", async () => {
      const home = tempHome();
      await executeHookCommand(
        ['claude'],
        deps(home, payload('Stop'), { now: at('12:00:00') }),
      );
      const resolveGitRepo = vi.fn(async () => ({
        owner: 'someone',
        name: 'scratch',
      }));
      const result = await executeHookCommand(
        ['claude'],
        deps(
          home,
          payload('PostToolUse', {
            agent_id: 'a070d6e9a0f98',
            cwd: '/tmp/scratch-clone',
          }),
          { now: at('12:30:00'), resolveGitRepo },
        ),
      );
      expect(result.action).toBe('spooled');
      // The checkout is resolved only to record that the parent's
      // transcript now holds work outside its own repository.
      expect(
        readSessionScope(path.join(home, STATE_DIR), SESSION_ID)?.leftScope,
      ).toBe(true);
    });

    it('never starts a summary-less parent that has no hook state', async () => {
      const home = tempHome();
      expect(await subagentTool(home, '12:00:00').run()).toEqual({
        action: 'skipped-subagent',
        detail: 'no parent state',
      });
      expect(spooledEvents(home)).toEqual([]);
      expect(
        readHookSessionState(path.join(home, STATE_DIR), SESSION_ID),
      ).toBeUndefined();
    });

    it("leaves a workspace parent's scope as it was", async () => {
      const home = tempHome();
      fs.writeFileSync(
        path.join(home, '.config/agent-lcars/config.json'),
        JSON.stringify({ repos: ['jlapenna/*'], workspaces: ['~/p'] }),
      );
      await executeHookCommand(
        ['claude'],
        deps(home, payload('Stop', { cwd: path.join(home, 'p') }), {
          now: at('12:00:00'),
          resolveGitRepo: async () => undefined,
          isInsideGitCheckout: () => false,
        }),
      );
      expect((await subagentTool(home, '12:30:00').run()).action).toBe(
        'spooled',
      );
      expect(
        readHookSessionState(path.join(home, STATE_DIR), SESSION_ID),
      ).not.toHaveProperty('repoScoped');
    });
  });
});

describe('lcars hook codex', () => {
  const CODEX_FIXTURE = path.join(
    __dirname,
    '../../../../../libs/telemetry/src/lib/fixtures/codex-session.jsonl',
  );
  const CODEX_SESSION = 'codex-session-1';

  function codexPayload(
    hookEventName: string,
    overrides: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      hook_event_name: hookEventName,
      session_id: CODEX_SESSION,
      transcript_path: CODEX_FIXTURE,
      cwd: '/home/developer/p/members',
      model: 'gpt-6.1-sol',
      turn_id: 'turn-1',
      ...overrides,
    });
  }

  it('reduces a Codex rollout with the codex adapter', async () => {
    const home = tempHome();
    const d = deps(home, codexPayload('Stop'));
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event).toMatchObject({
      agent: 'codex',
      kind: 'stop',
      runtime: { name: 'codex', hookEvent: 'Stop' },
    });
    expect(event.summary).toMatchObject({
      agent: 'codex',
      sessionId: CODEX_SESSION,
      host: 'laforge',
    });
    expect(event.summary?.turns).toBeGreaterThan(0);
  });

  it('falls back to locating the rollout when the payload has no transcript path', async () => {
    const home = tempHome();
    const d = deps(
      home,
      codexPayload('PostToolUse', { transcript_path: null }),
      {
        findCodexRollout: (codexHome, sessionId) =>
          codexHome === path.join(home, '.codex') && sessionId === CODEX_SESSION
            ? CODEX_FIXTURE
            : undefined,
      },
    );
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    expect(spooledEvents(home)[0].summary?.turns).toBeGreaterThan(0);
  });

  it('treats Interrupt as a stop and carries the payload model when nothing else has one', async () => {
    const home = tempHome();
    const d = deps(
      home,
      codexPayload('Interrupt', { transcript_path: '/nope.jsonl' }),
    );
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.kind).toBe('stop');
    expect(event.summary).toMatchObject({
      turns: 0,
      model: 'gpt-6.1-sol',
      agent: 'codex',
    });
  });
});

it('reads the compact transcript beside the full one Antigravity names', async () => {
  const home = tempHome();
  const sessionId = '84a714ed-e6f4-4f95-9175-54368953f80f';
  const logs = path.join(
    home,
    `.gemini/antigravity-cli/brain/${sessionId}/.system_generated/logs`,
  );
  fs.mkdirSync(logs, { recursive: true });
  const lines = [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'say ok' },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      input_tokens: 3,
      output_tokens: 2,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"true"' } }],
    },
  ].map((line, step_index) => JSON.stringify({ step_index, ...line }));
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl'])
    fs.writeFileSync(path.join(logs, name), lines.join('\n'));
  const d = deps(
    home,
    JSON.stringify({
      conversationId: sessionId,
      workspacePaths: ['/home/dev/project'],
      transcriptPath: path.join(logs, 'transcript_full.jsonl'),
    }),
  );
  expect((await executeHookCommand(['agy', 'Stop'], d)).action).toBe('spooled');
  expect(spooledEvents(home)[0].summary).toMatchObject({
    sessionId,
    turns: 1,
    toolCallCounts: { run_command: 1 },
    tokens: { inputTokens: 3, outputTokens: 2 },
  });
});

describe('lcars hook opencode', () => {
  const OPENCODE_FIXTURE = path.join(
    __dirname,
    '../../../../../libs/telemetry/src/lib/fixtures/opencode-export.json',
  );
  const OPENCODE_SESSION = 'ses_opencode_1';

  function opencodePayload(
    hookEventName: string,
    overrides: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      hook_event_name: hookEventName,
      session_id: OPENCODE_SESSION,
      transcript_path: OPENCODE_FIXTURE,
      cwd: '/home/runner/_work/agent-lcars/agent-lcars',
      ...overrides,
    });
  }

  it('reduces the plugin snapshot with the opencode adapter', async () => {
    const home = tempHome();
    const d = deps(home, opencodePayload('Stop'));
    expect((await executeHookCommand(['opencode'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event).toMatchObject({
      agent: 'opencode',
      sessionId: OPENCODE_SESSION,
      kind: 'stop',
      runtime: { name: 'opencode', hookEvent: 'Stop' },
    });
    expect(event.summary).toMatchObject({
      agent: 'opencode',
      sessionId: OPENCODE_SESSION,
      host: 'laforge',
    });
    expect(event.summary?.turns).toBeGreaterThan(0);
  });

  it('deletes the plugin snapshot after reading it, whatever the outcome', async () => {
    for (const cwd of ['/home/runner/_work/agent-lcars/agent-lcars', '']) {
      const home = tempHome();
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-opencode-'));
      const snapshot = path.join(scratch, 'export.json');
      fs.copyFileSync(OPENCODE_FIXTURE, snapshot);
      const d = deps(
        home,
        opencodePayload('Stop', { transcript_path: snapshot, cwd }),
        // From an unlisted repo the transcript is never read.
        cwd ? {} : { resolveGitRepo: async () => undefined },
      );
      const result = await executeHookCommand(['opencode'], d);
      expect(result.action).toBe('spooled');
      expect(spooledEvents(home)[0].introduces).toBe(cwd ? undefined : true);
      expect(fs.existsSync(scratch)).toBe(false);
    }
  });

  it('only ever treats the plugin snapshot shape as deletable', () => {
    const root = '/tmp';
    const payload = (transcript: unknown) =>
      JSON.stringify({ transcript_path: transcript });
    expect(
      opencodeSnapshotDirectory(
        payload('/tmp/lcars-opencode-AbC123/export.json'),
        root,
      ),
    ).toBe('/tmp/lcars-opencode-AbC123');
    for (const unsafe of [
      '/tmp/lcars-opencode-AbC123/other.json',
      '/tmp/lcars-opencode-AbC123/../../etc/export.json',
      '/var/lcars-opencode-AbC123/export.json',
      '/tmp/nested/lcars-opencode-AbC123/export.json',
      '/tmp/lcars-opencode-/export.json',
      42,
    ]) {
      expect(opencodeSnapshotDirectory(payload(unsafe), root)).toBeUndefined();
    }
    expect(opencodeSnapshotDirectory('not json', root)).toBeUndefined();
  });

  it('skips child sessions the plugin reports with a parent id', async () => {
    const home = tempHome();
    const d = deps(home, opencodePayload('Stop', { agent_id: 'ses_parent' }));
    expect((await executeHookCommand(['opencode'], d)).action).not.toBe(
      'spooled',
    );
    expect(spooledEvents(home)).toEqual([]);
  });
});

describe('lcars hook flush', () => {
  it('runs the flusher bundle for the flush subcommand', async () => {
    const home = tempHome();
    const d = deps(home, '');
    expect((await executeHookCommand(['flush'], d)).action).toBe('flushed');
    expect(d.runFlusher).toHaveBeenCalledOnce();
  });

  it('prints usage for anything else, to stderr only', async () => {
    const home = tempHome();
    const d = deps(home, '');
    expect((await executeHookCommand(['bogus'], d)).action).toBe('usage');
    expect(d.stderr).toHaveBeenCalledOnce();
  });
});

describe('Codex child publication ownership (#2669)', () => {
  const childId = '01a13376-2c94-7bc3-a67a-53d940003daa';
  const parentId = '01a11f2d-166d-7651-9a36-7bc92635eceb';
  const childFixture = path.join(
    __dirname,
    'fixtures/codex-child-publication.jsonl',
  );
  type Row = {
    type: string;
    timestamp: string;
    payload: Record<string, unknown>;
  };
  const rows = (): Row[] =>
    fs
      .readFileSync(childFixture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Row);
  function childDeps(
    home: string,
    input = rows(),
    event = 'PostToolUse',
    overrides: Record<string, unknown> = {},
  ) {
    const transcript = path.join(home, 'child.jsonl');
    const parentTranscript = path.join(home, 'parent.jsonl');
    fs.writeFileSync(
      transcript,
      input.map((row) => JSON.stringify(row)).join('\n'),
    );
    fs.writeFileSync(
      parentTranscript,
      JSON.stringify({ type: 'session_meta', payload: { id: parentId } }),
    );
    return deps(
      home,
      payload(event, {
        session_id: parentId,
        agent_id: childId,
        transcript_path: parentTranscript,
        ...(event === 'SubagentStop' && { agent_transcript_path: transcript }),
        ...overrides,
      }),
      {
        findCodexRollout: (_codexHome, sessionId) =>
          sessionId === childId ? transcript : undefined,
      },
    );
  }

  it('retains the real delayed child publication once with only child thread usage', async () => {
    const home = tempHome();
    const input = rows();
    input.splice(
      2,
      0,
      {
        ...input[3],
        payload: { ...input[3].payload, thread_id: parentId },
      },
      {
        type: 'event_msg',
        timestamp: input[0].timestamp,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 900000,
              cached_input_tokens: 0,
              output_tokens: 800000,
            },
          },
        },
      },
      {
        type: 'response_item',
        timestamp: input[0].timestamp,
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'inherited-create',
          arguments: JSON.stringify({ cmd: 'gh pr create' }),
        },
      },
      {
        type: 'response_item',
        timestamp: input[0].timestamp,
        payload: {
          type: 'function_call_output',
          call_id: 'inherited-create',
          output: 'https://github.com/jlapenna/agent-lcars/pull/2282',
        },
      },
    );
    // Legacy counters in the suffix are not evidence of child-owned usage.
    input.push({
      type: 'event_msg',
      timestamp: input.at(-1)!.timestamp,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 9000000,
            cached_input_tokens: 0,
            output_tokens: 8000000,
          },
        },
      },
    });
    const d = childDeps(home, input);
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.sessionId).toBe(childId);
    expect(event.summary?.sessionId).toBe(childId);
    expect(event.summary?.tokens).toEqual({
      inputTokens: 1087,
      outputTokens: 46,
      cacheCreationTokens: 0,
      cacheReadTokens: 62208,
    });
    expect(event.summary?.deliverables.qualifiedPRs).toEqual([
      { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 2666 },
    ]);
    expect(event.summary?.deliverables.prNumbers).not.toContain(2282);
    expect(event.summary?.totalCostUsd).toBeUndefined();
    expect(
      readHookSessionState(path.join(home, STATE_DIR), parentId),
    ).toBeUndefined();
    const write = sessionWriteForEvent(event, undefined, event.occurredAt);
    expect(write?.doc.sessionId).toBe(childId);
    expect(write?.doc.tokens).toEqual(event.summary?.tokens);
    expect(write?.doc.deliverables.qualifiedPRs).toEqual(
      event.summary?.deliverables.qualifiedPRs,
    );
    expect(isNewerHookWrite(write?.doc.observer, write?.doc.observer)).toBe(
      false,
    );
    await executeHookCommand(['codex'], d);
    const latest = spooledEvents(home).at(-1)!;
    const replacement = sessionWriteForEvent(
      latest,
      write?.doc,
      latest.occurredAt,
    );
    expect(replacement?.doc.deliverables.qualifiedPRs).toHaveLength(1);
    expect(replacement?.doc.tokens).toEqual(write?.doc.tokens);
  });

  it('attributes nested forks across replayed ancestor headers', async () => {
    const home = tempHome();
    const input = rows();
    const parentHeader = input.findIndex(
      (row) => row.type === 'session_meta' && row.payload.id === parentId,
    );
    expect(parentHeader).toBeGreaterThan(0);
    input[parentHeader].payload.forked_from_id = 'grandparent';
    input.splice(parentHeader + 1, 0, {
      type: 'session_meta',
      timestamp: input[parentHeader].timestamp,
      payload: { id: 'grandparent' },
    });
    await executeHookCommand(['codex'], childDeps(home, input, 'SubagentStop'));
    expect(spooledEvents(home)[0]?.sessionId).toBe(childId);
  });

  it('collects the documented parent-session SubagentStop from its exact child transcript', async () => {
    const home = tempHome();
    const d = childDeps(home, rows(), 'SubagentStop');
    d.findCodexRollout = vi.fn(() => undefined);
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    expect(spooledEvents(home)[0]).toMatchObject({
      sessionId: childId,
      kind: 'stop',
    });
    expect(d.findCodexRollout).not.toHaveBeenCalled();
    expect(
      readHookSessionState(path.join(home, STATE_DIR), parentId),
    ).toBeUndefined();
  });

  it('collects an independent child before its first thread-settings event', async () => {
    const home = tempHome();
    // Genuine independent children 01a13cec-1233/54ff have exact thread_spawn
    // parents, no forked_from_id, and owned usage before thread settings.
    // Reuse the existing publication fixture as a synthetic contract check.
    const input = rows();
    delete input[0].payload.forked_from_id;
    input.splice(1, 2);
    const d = childDeps(home, input, 'SubagentStop');
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.summary?.tokens).toEqual({
      inputTokens: 1087,
      outputTokens: 46,
      cacheCreationTokens: 0,
      cacheReadTokens: 62208,
    });
    expect(event.summary?.deliverables.qualifiedPRs).toEqual([
      { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 2666 },
    ]);
    expect(
      readHookSessionState(path.join(home, STATE_DIR), parentId),
    ).toBeUndefined();
  });

  it('retains actual independent-child metadata and explicit thread usage', async () => {
    const home = tempHome();
    // Selected metadata/first usage from the real 2026-10-15 child rollout;
    // no parent history, provider calls, or publication output is fabricated.
    const input = fs
      .readFileSync(
        path.join(__dirname, 'fixtures/codex-independent-child.jsonl'),
        'utf8',
      )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Row);
    const actualChildId = '01a13cec-1233-7f43-90d4-83a6746e3b71';
    const d = childDeps(home, input, 'SubagentStop', {
      agent_id: actualChildId,
    });
    expect((await executeHookCommand(['codex'], d)).action).toBe('spooled');
    const [event] = spooledEvents(home);
    expect(event.sessionId).toBe(actualChildId);
    expect(event.summary?.tokens).toEqual({
      inputTokens: 13960,
      outputTokens: 49,
      cacheCreationTokens: 0,
      cacheReadTokens: 12032,
    });
    const write = sessionWriteForEvent(event, undefined, event.occurredAt);
    expect(write?.doc.sessionId).toBe(actualChildId);
    expect(write?.doc.tokens).toEqual(event.summary?.tokens);
    expect(write?.doc.totalCostUsd).toBeUndefined();
    expect(
      readHookSessionState(path.join(home, STATE_DIR), parentId),
    ).toBeUndefined();
  });

  it.each(['parent history', 'foreign usage', 'unknown fork'])(
    'refuses an independent child with %s',
    async (defect) => {
      const home = tempHome();
      const input = rows();
      delete input[0].payload.forked_from_id;
      if (defect !== 'parent history') input.splice(1, 2);
      if (defect === 'foreign usage') input[1].payload.thread_id = parentId;
      if (defect === 'unknown fork') input[0].payload.forked_from_id = null;
      const d = childDeps(home, input, 'SubagentStop');
      expect((await executeHookCommand(['codex'], d)).action).toBe(
        'skipped-subagent',
      );
      expect(spooledEvents(home)).toEqual([]);
      expect(d.spawnFlusher).not.toHaveBeenCalled();
    },
  );

  it.each(
    ['independent', 'forked'].flatMap((kind) =>
      [parentId, undefined].flatMap((threadId) =>
        ['before usage', 'after usage', 'after publication'].map(
          (position) => ({
            kind,
            threadId,
            position,
          }),
        ),
      ),
    ),
  )(
    'refuses mixed $kind usage ($threadId) $position',
    async ({ kind, threadId, position }) => {
      const home = tempHome();
      const input = rows();
      if (kind === 'independent') {
        delete input[0].payload.forked_from_id;
        input.splice(1, 2);
      }
      const usageIndex = input.findIndex(
        (row) => row.type === 'token_usage_record',
      );
      const mixedUsage = structuredClone(input[usageIndex]);
      if (threadId) mixedUsage.payload.thread_id = threadId;
      else delete mixedUsage.payload.thread_id;
      input.splice(
        position === 'before usage'
          ? usageIndex
          : position === 'after usage'
            ? usageIndex + 1
            : input.length,
        0,
        mixedUsage,
      );
      const d = childDeps(home, input, 'SubagentStop');
      expect((await executeHookCommand(['codex'], d)).action).toBe(
        'skipped-subagent',
      );
      expect(spooledEvents(home)).toEqual([]);
      expect(
        readHookSessionState(path.join(home, STATE_DIR), childId),
      ).toBeUndefined();
      expect(
        readHookSessionState(path.join(home, STATE_DIR), parentId),
      ).toBeUndefined();
      expect(d.spawnFlusher).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['independent', parentId],
    ['independent', undefined],
    ['forked', parentId],
    ['forked', undefined],
  ])(
    'refuses a mixed %s child stream after an ambiguous/foreign thread boundary (%s)',
    async (kind, foreignThreadId) => {
      const home = tempHome();
      const input = rows();
      if (kind === 'independent') {
        delete input[0].payload.forked_from_id;
        input.splice(1, 2);
      }
      input.splice(kind === 'independent' ? 2 : 4, 0, {
        type: 'event_msg',
        timestamp: input[0].timestamp,
        payload: {
          type: 'thread_settings_applied',
          ...(foreignThreadId && { thread_id: foreignThreadId }),
        },
      });
      const d = childDeps(home, input, 'SubagentStop');
      expect((await executeHookCommand(['codex'], d)).action).toBe(
        'skipped-subagent',
      );
      expect(spooledEvents(home)).toEqual([]);
      expect(
        readHookSessionState(path.join(home, STATE_DIR), childId),
      ).toBeUndefined();
      expect(d.spawnFlusher).not.toHaveBeenCalled();
    },
  );

  it.each([
    'wrong parent',
    'unsafe child',
    'same child and parent',
    'parent transcript',
    'missing child lookup',
  ])('refuses documented child payload with %s', async (defect) => {
    const home = tempHome();
    const overrides: Record<string, unknown> = {};
    if (defect === 'wrong parent') overrides.session_id = 'another-parent';
    if (defect === 'unsafe child') overrides.agent_id = '../child';
    if (defect === 'same child and parent') overrides.agent_id = parentId;
    if (defect === 'parent transcript')
      overrides.agent_transcript_path = path.join(home, 'parent.jsonl');
    const d = childDeps(home, rows(), 'SubagentStop', overrides);
    if (defect === 'missing child lookup') {
      d.readStdin = () =>
        payload('PostToolUse', {
          session_id: parentId,
          agent_id: childId,
          transcript_path: path.join(home, 'parent.jsonl'),
        });
      d.findCodexRollout = () => undefined;
    }
    expect((await executeHookCommand(['codex'], d)).action).toBe(
      'skipped-subagent',
    );
    expect(spooledEvents(home)).toEqual([]);
    expect(
      readHookSessionState(path.join(home, STATE_DIR), parentId),
    ).toBeUndefined();
  });

  it.each([
    'mismatched child',
    'same parent',
    'mismatched fork',
    'missing boundary',
    'foreign boundary',
    'missing usage',
    'foreign usage',
    'invalid usage',
    'foreign metadata',
  ])('does not create a child record with %s', async (defect) => {
    const input = rows();
    if (defect === 'mismatched child') input[0].payload.id = parentId;
    if (defect === 'same parent')
      input[0].payload.source = {
        subagent: { thread_spawn: { parent_thread_id: childId } },
      };
    if (defect === 'mismatched fork')
      input[0].payload.forked_from_id = 'another-parent';
    if (defect === 'missing boundary') input.splice(2, 1);
    if (defect === 'foreign boundary') input[2].payload.thread_id = parentId;
    if (defect === 'missing usage') input.splice(3, 1);
    if (defect === 'foreign usage') input[3].payload.thread_id = parentId;
    if (defect === 'invalid usage')
      input[3].payload.thread_token_usage = {
        input_tokens: 1,
        output_tokens: 2,
        cached_input_tokens: 3,
      };
    if (defect === 'foreign metadata')
      input.push({
        type: 'session_meta',
        timestamp: input.at(-1)!.timestamp,
        payload: { id: parentId },
      });
    const home = tempHome();
    const d = childDeps(home, input);
    expect((await executeHookCommand(['codex'], d)).action).toBe(
      'skipped-subagent',
    );
    expect(spooledEvents(home)).toEqual([]);
    expect(
      readHookSessionState(path.join(home, STATE_DIR), childId),
    ).toBeUndefined();
    expect(d.spawnFlusher).not.toHaveBeenCalled();
  });

  it.each(['failed', 'edit', 'replayed poll'])(
    'keeps the unchanged publication guard for %s child output',
    async (outcome) => {
      const input = rows();
      if (outcome === 'failed') {
        const output = input[7].payload.output as {
          type: string;
          text: string;
        }[];
        for (const block of output)
          block.text = block.text.replace('"exit_code":0', '"exit_code":1');
      }
      if (outcome === 'edit')
        input[4].payload.input = (input[4].payload.input as string).replace(
          'gh pr create',
          'gh pr edit',
        );
      if (outcome === 'replayed poll') {
        input.splice(6, 0, { ...input[6], payload: { ...input[6].payload } });
      }
      const home = tempHome();
      await executeHookCommand(['codex'], childDeps(home, input));
      expect(
        spooledEvents(home)[0].summary?.deliverables.qualifiedPRs,
      ).toBeUndefined();
      expect(spooledEvents(home)[0].summary?.tokens.outputTokens).toBe(46);
    },
  );
});

describe('lcars hook herdr pane', () => {
  const stateDirectory = (home: string) => path.join(home, STATE_DIR);

  it('reports the terminal it runs in and reuses the answer on later events', async () => {
    const home = tempHome();
    const resolveHerdrPane = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't36',
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), { resolveHerdrPane }),
    );
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { resolveHerdrPane }),
    );

    const events = spooledEvents(home);
    expect(events.map((event) => event.summary?.herdrPaneId)).toEqual([
      't36',
      't36',
    ]);
    expect(resolveHerdrPane).toHaveBeenCalledTimes(1);
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({ herdrPaneId: 't36', herdrPaneResolved: true });
  });

  it('remembers the terminal foreground process for the delivery agent', async () => {
    const home = tempHome();
    const foreground = { pid: 800, start: 'boot/1234' };
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => ({
          status: 'found',
          paneId: 't36',
          foreground,
        }),
      }),
    );
    // A throttled or later event keeps it.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), {
        resolveHerdrPane: async () => ({ status: 'unknown' }),
      }),
    );
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({ herdrPaneId: 't36', herdrForeground: foreground });
    // The process is local state for this host; it is never reported.
    expect(
      spooledEvents(home).every(
        (event) => !JSON.stringify(event).includes('boot/1234'),
      ),
    ).toBe(true);

    // A new start in a terminal whose process is not the session's drops it.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => ({ status: 'found', paneId: 't40' }),
      }),
    );
    const state = readHookSessionState(stateDirectory(home), SESSION_ID);
    expect(state?.herdrPaneId).toBe('t40');
    expect(state?.herdrForeground).toBeUndefined();
  });

  it('re-resolves on non-start events when HC_TERMINAL_ID changes after resume', async () => {
    const home = tempHome();
    const oldFg = { pid: 947884, start: 'boot/100' };
    const newFg = { pid: 3032185, start: 'boot/200' };
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        env: { HC_TERMINAL_ID: 't15q' },
        resolveHerdrPane: async () => ({
          status: 'found',
          paneId: 't15q',
          foreground: oldFg,
        }),
      }),
    );

    const resolveAfterResume = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't16n',
      foreground: newFg,
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), {
        env: { HC_TERMINAL_ID: 't16n' },
        resolveHerdrPane: resolveAfterResume,
      }),
    );

    expect(resolveAfterResume).toHaveBeenCalledTimes(1);
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({
      herdrPaneId: 't16n',
      herdrForeground: newFg,
      herdrPaneResolved: true,
    });
  });

  it('re-resolves on non-start events when the recorded foreground process has exited', async () => {
    const home = tempHome();
    const oldFg = { pid: 947884, start: 'boot/100' };
    const newFg = { pid: 3032185, start: 'boot/200' };
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => ({
          status: 'found',
          paneId: 't15q',
          foreground: oldFg,
        }),
      }),
    );

    const resolveWhileAlive = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't99',
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), {
        processStart: (pid) => (pid === oldFg.pid ? oldFg.start : undefined),
        resolveHerdrPane: resolveWhileAlive,
      }),
    );
    expect(resolveWhileAlive).not.toHaveBeenCalled();

    const resolveAfterExit = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't16n',
      foreground: newFg,
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), {
        processStart: () => undefined,
        resolveHerdrPane: resolveAfterExit,
      }),
    );
    expect(resolveAfterExit).toHaveBeenCalledTimes(1);
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({
      herdrPaneId: 't16n',
      herdrForeground: newFg,
      herdrPaneResolved: true,
    });
  });

  it('asks again when the session starts again, and drops a pane it has left', async () => {
    const home = tempHome();
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => ({ status: 'found', paneId: 't36' }),
      }),
    );
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => ({ status: 'none' }),
      }),
    );

    const [first, second] = spooledEvents(home);
    expect(first.summary?.herdrPaneId).toBe('t36');
    expect(second.summary?.herdrPaneId).toBeUndefined();
    const write = sessionWriteForEvent(second, undefined, second.occurredAt);
    expect(write?.clearFields).toContain('herdrPaneId');
    const state = readHookSessionState(stateDirectory(home), SESSION_ID);
    expect(state?.herdrPaneId).toBeUndefined();
    expect(state?.herdrPaneResolved).toBe(true);
  });

  it('keeps the known pane, backs off, and asks again when herdr-core cannot answer', async () => {
    const home = tempHome();
    const at = (minute: number) => ({
      now: () => new Date(Date.UTC(2026, 9, 10, 12, minute)),
    });
    const unanswered = vi.fn(async () => ({ status: 'unknown' as const }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { ...at(0), resolveHerdrPane: unanswered }),
    );
    // Too soon after the failure: this event does not ask.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { ...at(1), resolveHerdrPane: unanswered }),
    );
    expect(unanswered).toHaveBeenCalledTimes(1);
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({ herdrPaneCheckedAt: '2026-10-10T12:00:00.000Z' });

    const answered = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't36',
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { ...at(6), resolveHerdrPane: answered }),
    );
    // A session start that cannot be answered keeps what was known.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        ...at(7),
        resolveHerdrPane: async () => {
          throw new Error('herdr-core timed out');
        },
      }),
    );

    expect(
      spooledEvents(home).map((event) => event.summary?.herdrPaneId),
    ).toEqual([undefined, undefined, 't36', 't36']);
    expect(answered).toHaveBeenCalledTimes(1);
  });

  it('asks again after a session start that herdr-core could not answer', async () => {
    const home = tempHome();
    const at = (minute: number) => ({
      now: () => new Date(Date.UTC(2026, 9, 10, 12, minute)),
    });
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        ...at(0),
        resolveHerdrPane: async () => ({ status: 'found', paneId: 't36' }),
      }),
    );
    // Resumed, possibly in another terminal, while herdr-core is down.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        ...at(10),
        resolveHerdrPane: async () => ({ status: 'unknown' }),
      }),
    );
    const afterFailure = readHookSessionState(stateDirectory(home), SESSION_ID);
    expect(afterFailure?.herdrPaneId).toBe('t36');
    expect(afterFailure?.herdrPaneResolved).toBeUndefined();
    expect(afterFailure?.herdrPaneCheckedAt).toBe('2026-10-10T12:10:00.000Z');

    const moved = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't2j',
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { ...at(12), resolveHerdrPane: moved }),
    );
    expect(moved).not.toHaveBeenCalled();
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), { ...at(16), resolveHerdrPane: moved }),
    );
    expect(moved).toHaveBeenCalledTimes(1);

    expect(
      spooledEvents(home).map((event) => event.summary?.herdrPaneId),
    ).toEqual(['t36', 't36', 't36', 't2j']);
    expect(
      readHookSessionState(stateDirectory(home), SESSION_ID),
    ).toMatchObject({ herdrPaneId: 't2j', herdrPaneResolved: true });
  });

  it('does not unsettle an answer another event recorded while it was asking', async () => {
    const home = tempHome();
    // This event reads the state, finds no answer and asks. Before its own
    // failed answer comes back, a second event of the session resolves t36.
    await executeHookCommand(
      ['claude'],
      deps(home, payload('Stop'), {
        resolveHerdrPane: async () => {
          await executeHookCommand(
            ['claude'],
            deps(home, payload('Stop'), {
              resolveHerdrPane: async () => ({
                status: 'found',
                paneId: 't36',
              }),
            }),
          );
          return { status: 'unknown' };
        },
      }),
    );

    const state = readHookSessionState(stateDirectory(home), SESSION_ID);
    expect(state).toMatchObject({
      herdrPaneId: 't36',
      herdrPaneResolved: true,
    });
    expect(state?.herdrPaneCheckedAt).toBeUndefined();
  });

  it('asks before taking the session lock, so a slow answer blocks no other event', async () => {
    const home = tempHome();
    const lock = path.join(
      stateDirectory(home),
      'hook-sessions',
      `${SESSION_ID}.lock`,
    );
    let lockedWhileAsking: boolean | undefined;
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        resolveHerdrPane: async () => {
          lockedWhileAsking = fs.existsSync(lock);
          return { status: 'found', paneId: 't36' };
        },
      }),
    );
    expect(lockedWhileAsking).toBe(false);
    expect(spooledEvents(home)[0].summary?.herdrPaneId).toBe('t36');
  });

  it('never looks for a terminal on a dispatched runner', async () => {
    const home = tempHome();
    const resolveHerdrPane = vi.fn(async () => ({
      status: 'found' as const,
      paneId: 't36',
    }));
    await executeHookCommand(
      ['claude'],
      deps(home, payload('SessionStart'), {
        env: { LCARS_RUN_ID: 'run-9', LCARS_REPO: 'jlapenna/agent-lcars' },
        resolveHerdrPane,
      }),
    );
    expect(resolveHerdrPane).not.toHaveBeenCalled();
    expect(spooledEvents(home)[0].summary?.herdrPaneId).toBeUndefined();
  });
});

describe('blocked sessions and failed stops', () => {
  const at = (time: string) => () => new Date(`2026-10-10T${time}.000Z`);
  const SECRET = 'rm -rf the-secret-directory';
  async function run(
    home: string,
    time: string,
    event: string,
    overrides: Record<string, unknown> = {},
    runtime = 'claude',
    owner = 'jlapenna',
  ) {
    return executeHookCommand(
      [runtime],
      deps(
        home,
        payload(event, { tool_input: { command: SECRET }, ...overrides }),
        {
          now: at(time),
          resolveGitRepo: async () => ({ owner, name: 'agent-lcars' }),
        },
      ),
    );
  }
  const kinds = (home: string) => spooledEvents(home).map((e) => e.kind);

  it.each([
    [
      'PermissionRequest',
      { tool_name: 'Bash' },
      'permission',
      `Bash: ${SECRET}`,
    ],
    [
      'PermissionRequest',
      {
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Which?' }] },
      },
      'question',
      'Which?',
    ],
    ['Elicitation', { message: 'Your name?' }, 'question', 'Your name?'],
  ])('ships %s as a summary-less block', async (event, extra, reason, ask) => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:00:05', event, extra);
    const last = spooledEvents(home).at(-1);
    expect(last?.kind).toBe('blocked');
    expect(last?.blocked).toEqual({ reason, ask });
    expect(last?.summary).toBeUndefined();
    // The text goes only into the event: not the hook state or the log.
    const kept = path.join(home, STATE_DIR);
    expect(
      JSON.stringify(readHookSessionState(kept, SESSION_ID)) +
        fs.readFileSync(path.join(kept, 'hook.log'), 'utf8'),
    ).not.toContain(ask);
    // A finished tool call's input still stays on the host.
    await run(home, '12:01:00', 'PostToolUse');
    expect(JSON.stringify(spooledEvents(home).at(-1))).not.toContain('secret');
  });

  describe('a Codex question that does not stop it', () => {
    const QUESTION = {
      tool_name: 'request_user_input_async',
      tool_input: { questions: [{ title: 'Up?', options: ['Up', 'Down'] }] },
    };
    const codex = (
      home: string,
      time: string,
      event: string,
      extra: Record<string, unknown> = {},
      owner = 'jlapenna',
    ) => run(home, time, event, extra, 'codex', owner);
    const last = (home: string) => spooledEvents(home).at(-1);
    const open = (home: string) =>
      readHookSessionState(path.join(home, STATE_DIR), SESSION_ID)
        ?.openQuestionAt;

    it('stays open while Codex works on and ends its turn, until the next message', async () => {
      const home = tempHome();
      await codex(home, '12:00:00', 'UserPromptSubmit');
      // Within the throttle window of the last event.
      await codex(home, '12:00:03', 'PostToolUse', QUESTION);
      expect(last(home)).toMatchObject({
        kind: 'tool',
        blocked: { reason: 'question', ask: 'Up?\nOptions: Up · Down' },
      });
      expect(last(home)?.summary).toBeDefined();
      expect((await codex(home, '12:00:05', 'PostToolUse')).action).toBe(
        'throttled',
      );
      await codex(home, '12:00:30', 'PostToolUse');
      await codex(home, '12:00:31', 'Stop');
      for (const event of spooledEvents(home).slice(-2))
        expect(event.blocked).toEqual({
          reason: 'question',
          since: '2026-10-10T12:00:03.000Z',
          standing: true,
        });
      expect(kinds(home)).toEqual(['prompt', 'tool', 'tool', 'stop']);
      const kept = path.join(home, STATE_DIR);
      expect(
        JSON.stringify(readHookSessionState(kept, SESSION_ID)) +
          fs.readFileSync(path.join(kept, 'hook.log'), 'utf8'),
      ).not.toContain('Up?');
      await codex(home, '12:01:00', 'UserPromptSubmit');
      expect(last(home)?.blocked).toBeUndefined();
      await codex(home, '12:01:30', 'PostToolUse');
      expect(last(home)?.blocked).toBeUndefined();
    });

    it.each(['Interrupt', 'SessionEnd'])('is closed by %s', async (event) => {
      const home = tempHome();
      await codex(home, '12:00:00', 'UserPromptSubmit');
      await codex(home, '12:00:03', 'PostToolUse', QUESTION);
      expect(open(home)).toBeDefined();
      await codex(home, '12:00:20', event, { tool_name: 'Bash' });
      expect(open(home)).toBeUndefined();
      expect(last(home)?.blocked?.standing).toBeUndefined();
    });

    it.each([
      ['asked before', '12:00:03', '12:00:10'],
      ['asked beside', '12:00:11', '12:00:10'],
    ])(
      'waits behind an approval it was %s',
      async (_order, asked, requested) => {
        const home = tempHome();
        await codex(home, '12:00:00', 'UserPromptSubmit');
        const steps: [string, string, Record<string, unknown>][] = [
          [asked, 'PostToolUse', QUESTION],
          [requested, 'PermissionRequest', { tool_name: 'Bash' }],
        ];
        for (const step of steps.sort(([a], [b]) => a.localeCompare(b)))
          await codex(home, ...step);
        expect(last(home)).toMatchObject({
          kind: 'blocked',
          blocked: { reason: 'permission' },
        });
        await codex(home, '12:00:30', 'PostToolUse', { tool_name: 'Bash' });
        expect(last(home)).toMatchObject({
          kind: 'tool',
          blocked: {
            reason: 'question',
            since: `2026-10-10T${asked}.000Z`,
            standing: true,
          },
        });
      },
    );

    it('is closed by an answer sent from outside the allowlist', async () => {
      const home = tempHome();
      await codex(home, '12:00:00', 'UserPromptSubmit');
      await codex(home, '12:00:03', 'PostToolUse', QUESTION);
      await codex(home, '12:00:20', 'PostToolUse', {}, 'someone');
      expect(open(home)).toBeDefined();
      await codex(home, '12:00:30', 'UserPromptSubmit', {}, 'someone');
      expect(open(home)).toBeUndefined();
      await codex(home, '12:01:00', 'PostToolUse');
      expect(last(home)?.blocked).toBeUndefined();
    });

    it('is dropped when its answer was recorded first', async () => {
      const home = tempHome();
      await codex(home, '12:00:05', 'UserPromptSubmit');
      await codex(home, '12:00:03', 'PostToolUse', QUESTION);
      expect(open(home)).toBeUndefined();
    });

    it('counts when the stop that followed it was recorded first', async () => {
      const home = tempHome();
      await codex(home, '12:00:00', 'UserPromptSubmit');
      await codex(home, '12:00:05', 'Stop');
      await codex(home, '12:00:03', 'PostToolUse', QUESTION);
      expect(last(home)?.blocked?.reason).toBe('question');
    });

    it('is not shipped from outside the allowlist or by a subagent', async () => {
      const home = tempHome();
      await codex(home, '12:00:00', 'UserPromptSubmit');
      await codex(home, '12:00:03', 'PostToolUse', QUESTION, 'someone');
      await codex(home, '12:00:04', 'PostToolUse', {
        ...QUESTION,
        agent_id: 'child-1',
      });
      expect(open(home)).toBeUndefined();
      expect(JSON.stringify(spooledEvents(home))).not.toContain('Up?');
    });

    it('is not a block of a dispatched run', async () => {
      const home = tempHome();
      const env = { LCARS_RUN_ID: 'run-9', LCARS_REPO: 'jlapenna/agent-lcars' };
      for (const [event, extra] of [
        ['UserPromptSubmit', {}],
        ['PostToolUse', QUESTION],
      ] as const)
        await executeHookCommand(
          ['codex'],
          deps(home, payload(event, extra), { env }),
        );
      expect(open(home)).toBeUndefined();
      expect(JSON.stringify(spooledEvents(home))).not.toContain('Up?');
    });
  });

  it.each([
    ['jlapenna', `Bash: ${SECRET}`],
    ['someone', undefined],
  ])(
    'ships what a subagent asks from a checkout of %s only when it is listed',
    async (owner, ask) => {
      const home = tempHome();
      await run(home, '12:00:00', 'UserPromptSubmit');
      await run(
        home,
        '12:00:05',
        'PermissionRequest',
        { tool_name: 'Bash', agent_id: 'child-a' },
        'claude',
        owner,
      );
      expect(spooledEvents(home).at(-1)?.blocked).toEqual({
        reason: 'permission',
        ...(ask && { ask }),
      });
      // Kept through the answer, the session's own events and a throttled one.
      await run(home, '12:00:06', 'ElicitationResult');
      await run(home, '12:00:07', 'UserPromptSubmit');
      await run(home, '12:00:08', 'PostToolUse');
      expect(hadSubagentOutside(path.join(home, STATE_DIR), SESSION_ID)).toBe(
        !ask,
      );
    },
  );

  it.each([
    ['a listed checkout', 'jlapenna', '/child', 'bash: git push'],
    ['an unlisted checkout', 'someone', '/child', undefined],
    ['an unknown directory', 'jlapenna', undefined, undefined],
  ])(
    'treats what an OpenCode subagent asks from %s by its own directory',
    async (_, childOwner, cwd, ask) => {
      const home = tempHome();
      const report = (time: string, event: string, extra: object) =>
        executeHookCommand(
          ['opencode'],
          deps(
            home,
            JSON.stringify({
              hook_event_name: event,
              session_id: SESSION_ID,
              cwd: '/root',
              ...extra,
            }),
            {
              now: at(time),
              resolveGitRepo: async (directory) => ({
                owner: directory === '/child' ? childOwner : 'jlapenna',
                name: 'agent-lcars',
              }),
            },
          ),
        );
      const state = () =>
        readHookSessionState(path.join(home, STATE_DIR), SESSION_ID);
      await report('12:00:00', 'UserPromptSubmit', {
        transcript_path: path.join(
          __dirname,
          '../../../../../libs/telemetry/src/lib/fixtures/opencode-export.json',
        ),
      });
      await report('12:00:05', 'PermissionRequest', {
        agent_id: 'ses_child',
        cwd,
        tool_name: 'bash',
        tool_input: { command: 'git push' },
      });
      expect(spooledEvents(home).at(-1)).toMatchObject({ kind: 'blocked' });
      expect(spooledEvents(home).at(-1)?.blocked).toEqual({
        reason: 'permission',
        ...(ask && { ask }),
      });
      expect(hadSubagentOutside(path.join(home, STATE_DIR), SESSION_ID)).toBe(
        !ask,
      );
      // The session itself never left the allowlist, and its answer clears.
      expect(state()?.outsideAt).toBeUndefined();
      await report('12:00:09', 'ElicitationResult', {});
      expect(kinds(home)).toEqual(['prompt', 'blocked', 'heartbeat']);
      expect(state()?.blocked).toBeUndefined();
    },
  );

  it('never starts a session from a block', async () => {
    const home = tempHome();
    expect((await run(home, '12:00:00', 'PermissionRequest')).action).toBe(
      'ignored',
    );
    expect(spooledEvents(home)).toEqual([]);
  });

  it('reports no prompt or failure from an unlisted checkout the session moved to', async () => {
    const home = tempHome();
    const state = () =>
      readHookSessionState(path.join(home, STATE_DIR), SESSION_ID);
    await run(home, '12:00:00', 'UserPromptSubmit');
    for (const [second, event] of [
      ['01', 'PermissionRequest'],
      ['02', 'Elicitation'],
      ['04', 'ElicitationResult'],
    ] as const)
      expect(
        (await run(home, `12:00:${second}`, event, {}, 'claude', 'someone'))
          .action,
      ).toBe('skipped-unlisted');
    expect(kinds(home)).toEqual(['prompt']);
    expect(state()?.outsideAt).toBe('2026-10-10T12:00:04.000Z');
    // Its subagents' prompts are the parent's, so they are not reported either.
    // None of them shows the session came back, nor does an earlier event of
    // its own that is recorded late.
    const child = { agent_id: 'child-a' };
    await run(home, '12:00:05', 'ElicitationResult', child);
    await run(home, '12:00:06', 'PermissionRequest', child);
    expect(kinds(home)).toEqual(['prompt']);
    await run(home, '12:00:03', 'ElicitationResult');
    await run(home, '12:00:03', 'PostToolUse');
    expect(state()?.outsideAt).toBeDefined();
    await run(home, '12:00:07', 'PermissionRequest', child);
    expect(kinds(home)).not.toContain('blocked');
    await run(home, '12:00:08', 'PermissionRequest');
    expect(kinds(home).at(-1)).toBe('blocked');
    expect(state()?.outsideAt).toBeUndefined();
  });

  it('keeps a session alive from an unlisted checkout, and says nothing about it', async () => {
    const home = tempHome();
    const state = () =>
      readHookSessionState(path.join(home, STATE_DIR), SESSION_ID);
    await run(home, '12:00:00', 'UserPromptSubmit');
    const secret = { cwd: '/home/someone/private-checkout', prompt: 'secret' };
    for (const [at, event, extra] of [
      ['12:01:00', 'PostToolUse', secret],
      ['12:02:00', 'UserPromptSubmit', secret],
      ['12:03:00', 'StopFailure', { ...secret, error: 'rate_limit' }],
      ['12:04:00', 'Stop', secret],
      ['12:05:00', 'SessionEnd', secret],
    ] as const)
      expect(
        (await run(home, at, event, extra, 'claude', 'someone')).action,
      ).toBe('spooled');
    expect(kinds(home)).toEqual([
      'prompt',
      'tool',
      'prompt',
      'stop',
      'stop',
      'end',
    ]);
    for (const event of spooledEvents(home).slice(1)) {
      expect(event.introduces).toBe(event.kind === 'end' ? undefined : true);
      expect(event.summary?.turns ?? 0).toBe(0);
      expect(event.blocked).toBeUndefined();
      expect(event.stopFailure).toBeUndefined();
      expect(JSON.stringify(event)).not.toMatch(/private|someone|secret/u);
    }
    expect(state()?.outsideAt).toBe('2026-10-10T12:05:00.000Z');
  });

  it('keeps the end when a failure from an unlisted checkout is recorded after it', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:01:00', 'SessionEnd', {}, 'claude', 'someone');
    await run(
      home,
      '12:01:00',
      'StopFailure',
      { error: 'rate_limit' },
      'claude',
      'someone',
    );
    expect(kinds(home).at(-1)).toBe('end');
    expect(kinds(home)).not.toContain('stop');
    for (const event of spooledEvents(home))
      expect(event.stopFailure).toBeUndefined();
  });

  it.each(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'] as const)(
    'introduces a session that starts in an unlisted checkout by its %s, and says nothing else',
    async (event) => {
      const home = tempHome();
      const secret = {
        cwd: '/home/someone/private-checkout',
        prompt: 'secret',
        model: 'secret-model',
      };
      await run(home, '12:00:00', event, secret, 'claude', 'someone');
      await run(home, '12:01:00', 'Stop', secret, 'claude', 'someone');
      const [first, second, ...rest] = spooledEvents(home);
      expect(rest).toEqual([]);
      expect(first.introduces).toBe(true);
      expect(first.summary).toEqual({
        sessionId: SESSION_ID,
        source: 'cli',
        agent: 'claude-code',
        host: 'laforge',
        startedAt: '2026-10-10T12:00:00.000Z',
        lastActivityAt: '2026-10-10T12:00:00.000Z',
        turns: 0,
        toolCallCounts: {},
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        },
        deliverables: { prNumbers: [], commitShas: [] },
      });
      // The first may never arrive, so the next introduces the session too.
      expect(second.introduces).toBe(true);
      expect(second.summary).toEqual({
        ...first.summary,
        startedAt: '2026-10-10T12:01:00.000Z',
        lastActivityAt: '2026-10-10T12:01:00.000Z',
      });
      expect(JSON.stringify([first, second])).not.toMatch(
        /private|someone|secret/u,
      );
      expect(
        readHookSessionState(path.join(home, STATE_DIR), SESSION_ID)?.outsideAt,
      ).toBe('2026-10-10T12:01:00.000Z');
    },
  );

  it('registers a session that started outside when its first event never arrives', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'SessionStart', {}, 'claude', 'someone');
    // The spool drops its oldest events when it is full.
    fs.rmSync(spoolPath(path.join(home, STATE_DIR)));
    await run(home, '12:01:00', 'UserPromptSubmit', {}, 'claude', 'someone');
    const [later] = spooledEvents(home);
    expect(
      sessionWriteForEvent(later, undefined, later.occurredAt)?.doc,
    ).toMatchObject({
      sessionId: SESSION_ID,
      source: 'cli',
      host: 'laforge',
      liveness: 'live',
    });
  });

  it('introduces no session by an end, a block or a subagent from an unlisted checkout', async () => {
    const home = tempHome();
    for (const [event, extra] of [
      ['SessionEnd', {}],
      ['PermissionRequest', {}],
      ['PostToolUse', { agent_id: 'child-a' }],
    ] as const)
      await run(home, '12:00:00', event, extra, 'claude', 'someone');
    expect(spooledEvents(home)).toEqual([]);
  });

  it('drops a failure recorded after the next prompt', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:00:05', 'UserPromptSubmit');
    await run(home, '12:00:04', 'StopFailure', { error: 'rate_limit' });
    expect(kinds(home)).toEqual(['prompt', 'prompt']);
    await run(home, '12:00:06', 'StopFailure', { error: 'rate_limit' });
    expect(kinds(home)).toEqual(['prompt', 'prompt', 'stop-failed']);
  });

  it('clears a block with the approved tool inside the throttle window', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'PostToolUse');
    await run(home, '12:00:02', 'PermissionRequest');
    // A parallel tool that started before the prompt finishes after it.
    await run(home, '12:00:03', 'PostToolUse', { duration_ms: 2_500 });
    expect(kinds(home)).toEqual(['tool', 'blocked']);
    await run(home, '12:00:06', 'PostToolUse', { duration_ms: 500 });
    expect(kinds(home)).toEqual(['tool', 'blocked', 'tool']);
    expect(
      readHookSessionState(path.join(home, STATE_DIR), SESSION_ID)?.blocked,
    ).toBeUndefined();
  });

  it('drops a block that was already answered when its hook ran', async () => {
    const home = tempHome();
    await run(home, '12:00:05', 'Stop');
    await run(home, '12:00:04', 'PermissionRequest');
    expect(kinds(home)).toEqual(['stop']);
  });

  it("reports a subagent's block for its parent until that subagent's tool runs", async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:00:05', 'PermissionRequest', { agent_id: 'child-a' });
    await run(home, '12:00:06', 'PostToolUse', { agent_id: 'child-b' });
    await run(home, '12:00:07', 'PostToolUse');
    expect(kinds(home)).toEqual(['prompt', 'blocked']);
    await run(home, '12:00:08', 'PostToolUse', { agent_id: 'child-a' });
    expect(spooledEvents(home).map((e) => [e.kind, e.sessionId])).toEqual([
      ['prompt', SESSION_ID],
      ['blocked', SESSION_ID],
      ['tool', SESSION_ID],
    ]);
  });

  it('gives a Codex subagent block to the thread that shows it', async () => {
    const home = tempHome();
    const base = { transcript_path: null };
    await run(home, '12:00:00', 'UserPromptSubmit', base, 'codex');
    const child = { ...base, agent_id: 'child-thread' };
    await run(home, '12:00:05', 'PermissionRequest', child, 'codex');
    await run(home, '12:00:08', 'PostToolUse', child, 'codex');
    expect(spooledEvents(home).map((e) => [e.kind, e.sessionId])).toEqual([
      ['prompt', SESSION_ID],
      ['blocked', SESSION_ID],
      ['tool', SESSION_ID],
    ]);
  });

  it('records a failed turn with its reason and summary, once', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'StopFailure', {
      error: 'rate_limit',
      error_details: SECRET,
    });
    await run(home, '12:00:01', 'Stop');
    const [failed, ...rest] = spooledEvents(home);
    expect(failed).toMatchObject({
      kind: 'stop-failed',
      stopFailure: { reason: 'rate_limit' },
      summary: { sessionId: SESSION_ID },
    });
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(rest).toEqual([]);
  });

  it('drops a prompt recorded after its own answer', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:00:06', 'ElicitationResult');
    await run(home, '12:00:07', 'PostToolUse', { duration_ms: 500 });
    await run(home, '12:00:05', 'Elicitation');
    expect(kinds(home)).toEqual(['prompt']);
    // The approved tool began after the prompt it ran for.
    await run(home, '12:00:30', 'PostToolUse', { duration_ms: 2_000 });
    await run(home, '12:00:27', 'PermissionRequest');
    expect(kinds(home)).toEqual(['prompt', 'tool']);
    await run(home, '12:00:29', 'PermissionRequest');
    expect(kinds(home)).toEqual(['prompt', 'tool', 'blocked']);
  });

  it('adds a failure recorded after the end to the end', async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'UserPromptSubmit');
    await run(home, '12:00:02', 'SessionEnd');
    await run(home, '12:00:02', 'StopFailure', { error: 'model_not_found' });
    expect(kinds(home)).toEqual(['prompt', 'end', 'end']);
    expect(spooledEvents(home).at(-1)?.stopFailure).toEqual({
      reason: 'model_not_found',
    });
  });

  describe('an end whose failed-turn hook was killed', () => {
    const line = (type: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type,
        sessionId: SESSION_ID,
        isSidechain: false,
        timestamp: '2026-12-25T12:00:01.000Z',
        ...extra,
      });
    const apiError = line('assistant', {
      isApiErrorMessage: true,
      error: 'model_not_found',
      message: { role: 'assistant', content: [{ type: 'text', text: SECRET }] },
    });
    const user = line('user', { message: { role: 'user', content: 'hi' } });
    const endWith = async (lines: string[], before?: [string, object]) => {
      const home = tempHome();
      const transcript = path.join(home, `${SESSION_ID}.jsonl`);
      fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
      await run(home, '12:00:00', 'UserPromptSubmit');
      if (before) await run(home, '12:00:01', before[0], { ...before[1] });
      await run(home, '12:00:02', 'SessionEnd', {
        transcript_path: transcript,
      });
      const end = spooledEvents(home).at(-1);
      expect(end?.kind).toBe('end');
      expect(JSON.stringify(end?.stopFailure ?? {})).not.toContain('secret');
      return end?.stopFailure;
    };

    it('carries the error the transcript ends with', async () => {
      expect(await endWith([user, apiError, line('last-prompt')])).toEqual({
        reason: 'model_not_found',
      });
    });

    it('carries none when a later message followed the error', async () => {
      expect(await endWith([user, apiError, user])).toBeUndefined();
    });

    it('carries none when the hook recorded the failure', async () => {
      expect(
        await endWith(
          [user, apiError],
          ['StopFailure', { error: 'model_not_found' }],
        ),
      ).toBeUndefined();
    });

    it('ignores an error quoted inside a message', async () => {
      const quoted = line('user', {
        message: { role: 'user', content: apiError },
      });
      expect(await endWith([quoted])).toBeUndefined();
    });
  });

  it("reads Antigravity's failed stop from its termination reason", async () => {
    const home = tempHome();
    await run(home, '12:00:00', 'Stop', { terminationReason: 'ERROR' }, 'agy');
    await run(
      home,
      '12:01:00',
      'Stop',
      { terminationReason: 'NO_TOOL_CALL' },
      'agy',
    );
    expect(kinds(home)).toEqual(['stop-failed', 'stop']);
  });

  it("uses a plugin's own event time, within reason", async () => {
    const home = tempHome();
    await run(home, '12:00:10', 'Stop', {
      occurred_at: '2026-10-10T12:00:08.000Z',
    });
    await run(home, '12:00:20', 'UserPromptSubmit', {
      occurred_at: '2027-01-01T00:00:00.000Z',
    });
    expect(spooledEvents(home).map((e) => e.occurredAt)).toEqual([
      '2026-10-10T12:00:08.000Z',
      '2026-10-10T12:00:20.000Z',
    ]);
  });
});

describe('Antigravity context', () => {
  const agyPayload = (toolResponse?: string) =>
    JSON.stringify({
      conversationId: SESSION_ID,
      workspacePaths: ['/home/dev/project'],
      ...(toolResponse && {
        tool_name: 'outline_create_document',
        tool_response: toolResponse,
      }),
    });

  it('holds a tool nudge for the next model request and delivers it once', async () => {
    const home = tempHome();
    const stdout = vi.fn();
    const spawnDetachedRegister = vi.fn();
    const run = (event: string, stdin: string) =>
      executeHookCommand(
        ['agy', event],
        deps(home, stdin, { stdout, spawnDetachedRegister }),
      );
    const id = '0190a7c2-1111-7000-8000-000000000001';

    await run(
      'PostToolUse',
      agyPayload(
        JSON.stringify({
          id,
          title: 'Plan',
          url: 'https://outline.lan.jlapenna.net/doc/plan-abc',
        }),
      ),
    );
    // Antigravity discards PostToolUse output that carries context.
    expect(stdout).not.toHaveBeenCalled();
    expect(spawnDetachedRegister).toHaveBeenCalledOnce();

    await run('PreInvocation', agyPayload());
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0])).toEqual({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: expect.stringContaining(`outline:doc:${id}`),
          },
        },
      ],
    });

    await run('PreInvocation', agyPayload());
    expect(stdout).toHaveBeenCalledTimes(1);
  });
});
