import { createHash } from 'node:crypto';

import {
  formatQuickTaskMarker,
  parseTerminalQuickTaskBody,
  quickTaskDigest as contractQuickTaskDigest,
} from '@agent-lcars/dispatch-contracts';
import { MemoryStore, Orchestrator } from '@agent-lcars/orchestrator';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest';

import {
  configureTestWatchedRepos,
  TEST_HOME_REPOSITORY,
} from '../test-support/watched-repos';
import {
  ActionError,
  approveAndMergePr,
  approveAndRebasePr,
  assignPipeline,
  clearNeedsHumanLabel,
  closeIssue,
  dispatchUnstickPrs,
  GithubReauthRequiredError,
  postComment,
  retriggerIssue,
  retryPostedComment,
  updateIssueContent,
  updatePrBranch,
} from './backend-actions';
import { withConsoleReplyMarker } from './console-reply-marker';
import { type DispatchTokenProvider, REPO_HEADER } from './github-app-tokens';
import { createGithubUserClient, getGithubClient } from './github-client';
import { recordOperatorComment } from './operator-comment-observability';
import { describeRefusedOperatorToken } from './operator-token-check';
import { drainOutbox } from './orchestrator-dispatch';
import { handleReconcile } from './orchestrator-routes';
import { createOrchestratorRuntime } from './orchestrator-runtime';

const { refreshCurrentGithubAnchorProjection } = vi.hoisted(() => ({
  refreshCurrentGithubAnchorProjection: vi.fn(),
}));

vi.mock('./github-anchor-refresh', () => ({
  refreshCurrentGithubAnchorProjection,
}));

const DEFAULT_REPO = { owner: 'supersprinklesracing', name: 'sprinkles' };
const DISPATCH_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_REPO_KEY = `${DEFAULT_REPO.owner}/${DEFAULT_REPO.name}`;

function testWork(pipeline: 'claude' | 'codex' | 'opencode') {
  return {
    origin: { principal: 'github:test-fixture', channel: 'github' as const },
    spec: {
      title: 'Fixture issue',
      description: 'Fixture issue body.',
      pipeline,
      target: { repo: DEFAULT_REPO_KEY },
    },
  };
}

vi.mock('./github-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./github-client')>();
  return {
    ...actual,
    createGithubUserClient: vi.fn(),
    getGithubClient: vi.fn(),
    getWatchedRepos: vi.fn(() => [DEFAULT_REPO]),
  };
});

vi.mock('./operator-comment-observability', () => ({
  recordOperatorComment: vi.fn(),
}));

vi.mock('./operator-token-check', () => ({
  describeRefusedOperatorToken: vi.fn(async () => undefined),
}));

vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: vi.fn(),
}));

beforeEach(() => {
  configureTestWatchedRepos([TEST_HOME_REPOSITORY, DEFAULT_REPO]);
  (createOrchestratorRuntime as Mock).mockReset();
  (recordOperatorComment as Mock).mockClear();
  refreshCurrentGithubAnchorProjection.mockReset();
});

afterEach(() => configureTestWatchedRepos([TEST_HOME_REPOSITORY]));

/** Builds a fresh orchestrator runtime the same shape
 * `orchestrator-runtime.ts`'s `createOrchestratorRuntime` does - a
 * `MemoryStore`, an `Orchestrator` over it, and `drain` composed from
 * `drainOutbox` with a fake `fetch` (see orchestrator-routes.test.ts's
 * identical fixture) - then installs it as the mocked runtime backend-
 * actions.ts's retriggerIssue reads via
 * `createOrchestratorRuntime()`. */
function fixtureOrchestratorRuntime(now = '2026-08-15T12:00:00.000Z') {
  const clock = { now: () => now };
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, clock);
  const calls: { url: string }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push({ url });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  // Trivial fixed-token stub (`AmbientTokenProvider` itself was retired in
  // #1284 - see github-app-tokens.ts).
  const tokens: DispatchTokenProvider = {
    tokenFor: async () => 'gh-test-token-0123456789',
  };
  // `now` pins `drainOutbox`'s own clock to the same fixed instant the
  // orchestrator's `clock` uses for entry `createdAt` -- otherwise the
  // default (real wall-clock) `now` would make every entry here look
  // days/weeks stale against this fixture's frozen 2026-08-15 timestamp,
  // spuriously tripping the anchor-closed check (`isStaleReport` in
  // orchestrator-dispatch.ts) that a handful of these tests never intend
  // to exercise.
  const drain = (limit = 10) =>
    drainOutbox({
      limit,
      store,
      orchestrator,
      tokens,
      fetchImpl,
      now: () => clock.now(),
    });
  const runtime = { store, orchestrator, drain };
  (createOrchestratorRuntime as Mock).mockReturnValue(runtime);
  return { store, orchestrator, calls, runtime };
}

describe('closeIssue', () => {
  function mockOctokit() {
    const update = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { update } },
    });
    return { update };
  }

  it('closes the given issue on the console repo', async () => {
    const { update } = mockOctokit();
    fixtureOrchestratorRuntime();

    await closeIssue(DEFAULT_REPO, 2709);

    expect(update).toHaveBeenCalledWith({
      owner: 'supersprinklesracing',
      repo: 'sprinkles',
      issue_number: 2709,
      state: 'closed',
    });
    expect(refreshCurrentGithubAnchorProjection).toHaveBeenCalledWith({
      repo: DEFAULT_REPO_KEY,
      issue: 2709,
    });
  });

  it('closes without sweeping unrelated expired leases (#2227)', async () => {
    mockOctokit();
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await closeIssue(DEFAULT_REPO, 2709);

    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('propagates a GitHub API error and never sweeps the orchestrator', async () => {
    (getGithubClient as Mock).mockReturnValue({
      rest: {
        issues: {
          update: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('Not Found'), { status: 404 }),
            ),
        },
      },
    });
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await expect(closeIssue(DEFAULT_REPO, 2709)).rejects.toThrow('Not Found');
    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('still resolves the close when the orchestrator runtime cannot be constructed', async () => {
    const { update } = mockOctokit();
    (createOrchestratorRuntime as Mock).mockImplementation(() => {
      throw new Error('orchestrator unavailable');
    });

    await expect(closeIssue(DEFAULT_REPO, 2709)).resolves.toBeUndefined();
    expect(update).toHaveBeenCalled();
  });
});

describe('updateIssueContent', () => {
  it('updates the trimmed title and verbatim body without notifying reconciliation', async () => {
    const get = vi.fn().mockResolvedValue({
      data: { title: 'Old title', body: 'Old body' },
    });
    const update = vi.fn().mockResolvedValue({});
    const createWorkflowDispatch = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { get, update }, actions: { createWorkflowDispatch } },
    });

    await updateIssueContent(DEFAULT_REPO, 2709, {
      title: '  Sharper title  ',
      body: 'Body with intentional trailing space ',
    });

    expect(update).toHaveBeenCalledWith({
      owner: 'supersprinklesracing',
      repo: 'sprinkles',
      issue_number: 2709,
      title: 'Sharper title',
      body: 'Body with intentional trailing space ',
    });
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it('hides and rehashes a Quick Task marker when editing its content', async () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const hash = (input: string) =>
      createHash('sha256').update(input).digest('hex');
    const original = {
      repository: 'supersprinklesracing/sprinkles',
      pipeline: 'claude',
      title: 'Original quick task',
      description: 'Original description',
    };
    const originalDigest = contractQuickTaskDigest(original, hash);
    const get = vi.fn().mockResolvedValue({
      data: {
        title: original.title,
        body: `${original.description}\n\n${formatQuickTaskMarker({ requestId, digest: originalDigest })}`,
      },
    });
    const update = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { get, update } },
    });

    await updateIssueContent(DEFAULT_REPO, 2709, {
      title: 'Edited quick task',
      body: 'Edited description',
    });

    const persisted = update.mock.calls[0][0].body as string;
    expect(parseTerminalQuickTaskBody(persisted)).toEqual({
      requestId,
      digest: contractQuickTaskDigest(
        {
          ...original,
          title: 'Edited quick task',
          description: 'Edited description',
        },
        hash,
      ),
      description: 'Edited description',
    });
  });

  it('refuses to add a Quick Task marker to an ordinary issue', async () => {
    const get = vi.fn().mockResolvedValue({
      data: { title: 'Ordinary issue', body: 'Ordinary body' },
    });
    const update = vi.fn();
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { get, update } },
    });

    await expect(
      updateIssueContent(DEFAULT_REPO, 2709, {
        title: 'Ordinary issue',
        body: formatQuickTaskMarker({
          requestId: '11111111-1111-4111-8111-111111111111',
          digest: 'a'.repeat(64),
        }),
      }),
    ).rejects.toThrow('cannot be added');
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects an empty title before calling GitHub', async () => {
    const update = vi.fn();
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { update } },
    });

    await expect(
      updateIssueContent(DEFAULT_REPO, 2709, { title: '  ', body: '' }),
    ).rejects.toThrow('Issue title is required');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('updatePrBranch', () => {
  it('updates the PR branch with the latest base branch changes and never notifies', async () => {
    const updateBranch = vi.fn().mockResolvedValue({});
    const createWorkflowDispatch = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { pulls: { updateBranch }, actions: { createWorkflowDispatch } },
    });

    await updatePrBranch(DEFAULT_REPO, 2709);

    expect(updateBranch).toHaveBeenCalledWith({
      owner: 'supersprinklesracing',
      repo: 'sprinkles',
      pull_number: 2709,
    });
    // A branch update doesn't write any fact the dispatch ledger tracks -
    // no reconcile ping should ever follow it.
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it('propagates a GitHub API error', async () => {
    (getGithubClient as Mock).mockReturnValue({
      rest: {
        pulls: {
          updateBranch: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('Merge conflict'), { status: 422 }),
            ),
        },
      },
    });

    await expect(updatePrBranch(DEFAULT_REPO, 2709)).rejects.toThrow(
      'Merge conflict',
    );
  });
});

describe('clearNeedsHumanLabel', () => {
  function mockOctokit() {
    const removeLabel = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { removeLabel } },
    });
    return { removeLabel };
  }

  it('removes the needs-human status label from the given issue', async () => {
    const { removeLabel } = mockOctokit();
    fixtureOrchestratorRuntime();

    await clearNeedsHumanLabel(DEFAULT_REPO, 2709);

    expect(removeLabel).toHaveBeenCalledWith({
      owner: 'supersprinklesracing',
      repo: 'sprinkles',
      issue_number: 2709,
      name: 'status:needs-human',
    });
  });

  it('clears the park label without sweeping unrelated expired leases (#2227)', async () => {
    mockOctokit();
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await clearNeedsHumanLabel(DEFAULT_REPO, 2709);

    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('swallows a 404 (label was already absent) and does not sweep', async () => {
    (getGithubClient as Mock).mockReturnValue({
      rest: {
        issues: {
          removeLabel: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('Not Found'), { status: 404 }),
            ),
        },
      },
    });
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await expect(
      clearNeedsHumanLabel(DEFAULT_REPO, 2709),
    ).resolves.toBeUndefined();
    // The label write never happened - nothing changed for the orchestrator
    // to catch up on.
    expect(sweepSpy).not.toHaveBeenCalled();
  });
});

const OPERATOR = { login: 'jlapenna', githubToken: 'operator-token' };

describe('postComment (direct Work admission)', () => {
  function mockOctokit(
    currentLabels = ['agent:codex'],
    kind: 'issue' | 'pr' = 'issue',
  ) {
    // clearNeedsHumanLabel's own sweep-the-orchestrator follow-up (#1183)
    // fires on every successful removeLabel below - give it somewhere real
    // to land instead of a bare unmocked createOrchestratorRuntime().
    fixtureOrchestratorRuntime();
    const createComment = vi.fn().mockResolvedValue({
      data: {
        id: 123,
        html_url: 'https://github.com/o/r/issues/1#issuecomment-1',
      },
    });
    // The posted reply as GitHub returns it: marked by postComment, so a
    // retry must hand the agent the text without the hidden marker.
    const getComment = vi.fn().mockResolvedValue({
      data: {
        body: withConsoleReplyMarker('Please investigate'),
        issue_url: `https://api.github.com/repos/${DEFAULT_REPO_KEY}/issues/2709`,
      },
    });
    const removeLabel = vi.fn().mockResolvedValue({});
    const setLabels = vi.fn().mockResolvedValue({});
    const addLabels = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({
      data: {
        // `state` matters only to the assign-on-reply path below, which
        // refuses anything but an open issue; the other cases ignore it.
        state: 'open',
        title: 'Fixture issue',
        body: 'Fixture issue body.',
        labels: currentLabels,
        ...(kind === 'pr'
          ? { pull_request: { url: 'https://github.test/pr' } }
          : {}),
      },
    });
    // The comment is the operator's own write; every other call stays on
    // the App client. Splitting the mocks proves which identity posts it.
    const operatorAddLabels = vi.fn().mockResolvedValue({});
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment, addLabels: operatorAddLabels } },
    });
    (getGithubClient as Mock).mockReturnValue({
      rest: {
        issues: { getComment, get, removeLabel, setLabels, addLabels },
      },
    });
    return {
      createComment,
      getComment,
      get,
      removeLabel,
      setLabels,
      addLabels,
      operatorAddLabels,
    };
  }

  it('rejects a blank body without calling GitHub', async () => {
    const { createComment } = mockOctokit();

    await expect(
      postComment(DEFAULT_REPO, 2709, '   ', OPERATOR),
    ).rejects.toThrow('Comment body is required');
    expect(createComment).not.toHaveBeenCalled();
  });

  it('posts the comment as the signed-in operator, not the GitHub App', async () => {
    const { createComment } = mockOctokit();

    await postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR);

    expect(createGithubUserClient).toHaveBeenCalledWith('operator-token');
    expect(createComment).toHaveBeenCalledOnce();
    expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith('posted');
  });

  it('asks for a fresh sign-in when the operator has no GitHub token', async () => {
    const { createComment } = mockOctokit();

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', {
        login: 'jlapenna',
        githubToken: '',
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/sign in again/),
    });
    expect(createComment).not.toHaveBeenCalled();
    expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith(
      'missing_token',
    );
  });

  it('asks for a fresh sign-in when GitHub rejects the operator token', async () => {
    const { createComment } = mockOctokit();
    createComment.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 }),
    );

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/sign in again/),
    });
    expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith(
      'rejected_token',
      {},
    );
  });

  it('reports a refused or missing operator token as repairable by re-authorization', async () => {
    const { createComment } = mockOctokit();
    createComment.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 }),
    );

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR),
    ).rejects.toBeInstanceOf(GithubReauthRequiredError);
    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', {
        login: 'jlapenna',
        githubToken: '',
      }),
    ).rejects.toBeInstanceOf(GithubReauthRequiredError);
  });

  it('records how old a refused token was and why GitHub refused it', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-12T06:00:00Z') });
    try {
      const { createComment } = mockOctokit();
      createComment.mockRejectedValue(
        Object.assign(new Error('Bad credentials'), {
          status: 401,
          response: { data: { message: 'Bad credentials' } },
        }),
      );

      await expect(
        postComment(DEFAULT_REPO, 2709, 'Use option 2', {
          ...OPERATOR,
          githubTokenIssuedAt: Date.parse('2026-11-12T05:00:00Z'),
        }),
      ).rejects.toBeInstanceOf(GithubReauthRequiredError);
      expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith(
        'rejected_token',
        { tokenAgeSeconds: 3600, githubMessage: 'Bad credentials' },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('records whether GitHub still lists the token it refused', async () => {
    const { createComment } = mockOctokit();
    createComment.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), {
        status: 401,
        response: {
          data: { message: 'Bad credentials' },
          headers: { 'x-github-request-id': 'ABCD:1234' },
        },
      }),
    );
    vi.mocked(describeRefusedOperatorToken).mockResolvedValueOnce({
      tokenRecord: 'present',
      tokenRecordCreatedAt: '2026-11-11T19:00:52Z',
      tokenRecordExpiresAt: null,
    });

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR),
    ).rejects.toBeInstanceOf(GithubReauthRequiredError);

    expect(describeRefusedOperatorToken).toHaveBeenCalledExactlyOnceWith(
      OPERATOR.githubToken,
    );
    expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith(
      'rejected_token',
      {
        githubMessage: 'Bad credentials',
        githubRequestId: 'ABCD:1234',
        tokenRecord: 'present',
        tokenRecordCreatedAt: '2026-11-11T19:00:52Z',
        tokenRecordExpiresAt: null,
      },
    );
  });

  it('records other GitHub write failures without hiding them', async () => {
    const { createComment } = mockOctokit();
    createComment.mockRejectedValue(
      Object.assign(new Error('Server Error'), { status: 502 }),
    );

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR),
    ).rejects.toThrow('Server Error');
    expect(recordOperatorComment).toHaveBeenCalledExactlyOnceWith('failed');
  });

  it('posts plain text when no agent label is present', async () => {
    const { createComment } = mockOctokit();

    await postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR);

    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: withConsoleReplyMarker('Use option 2') }),
    );
  });

  it('admits reply mode only when the canonical assignment is explicit', async () => {
    const { createComment } = mockOctokit();
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-reply',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(DEFAULT_REPO, 2709, 'Use option 2', OPERATOR, 'codex');

    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: withConsoleReplyMarker('Use option 2') }),
    );
    const runs = await store.listRuns(taskId);
    expect(runs.at(-1)?.params).toEqual({
      mode: 'reply',
      reply: 'Use option 2',
      replyChannel: 'console',
      replyPrincipal: 'github:jlapenna',
    });
  });

  it.each([true, false])(
    'starts a new conversation on an admitted issue (handoff=%s)',
    async (handoff) => {
      mockOctokit(handoff ? [] : ['agent:codex']);
      const { orchestrator, store } = fixtureOrchestratorRuntime();
      const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
      const seeded = await orchestrator.request({
        taskId,
        requestId: 'seed',
        pipeline: 'codex',
        params: { mode: 'implement' },
        work: testWork('codex'),
      });
      if ('refused' in seeded) throw new Error('seed request was refused');
      await orchestrator.report(seeded.run.runId, { ok: true });
      await postComment(DEFAULT_REPO, 2709, 'Start over', OPERATOR, 'codex', {
        handoff,
        resume: false,
      });
      expect((await store.listRuns(taskId)).at(-1)?.params).toMatchObject({
        mode: 'reply',
        reply: 'Start over',
        replyResumeRequested: 'false',
      });
    },
  );

  it('admits a reply when the current assignment is a canonical review label', async () => {
    const { removeLabel } = mockOctokit(['review:codex'], 'pr');
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-review-reply',
      pipeline: 'codex',
      params: { mode: 'review' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(
      DEFAULT_REPO,
      2709,
      'Please address this',
      OPERATOR,
      'codex',
    );

    expect((await store.listRuns(taskId)).at(-1)?.params).toEqual({
      mode: 'reply',
      reply: 'Please address this',
      replyChannel: 'console',
      replyPrincipal: 'github:jlapenna',
      pullRequestWork: 'true',
    });
    expect(removeLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'status:needs-human' }),
    );
  });

  // jlapenna/homelab#855: `derivePrimaryAction` prescribes `reply` for every
  // needs-human item, including ones carrying no agent:* label at all. That
  // reply used to post a comment, dispatch nobody, and still report success,
  // so the queue kept prescribing the same dead end.
  it('assigns and dispatches when the maintainer picks an agent for an unassigned issue', async () => {
    const { createComment, setLabels, removeLabel } = mockOctokit([
      'type:security',
      'status:needs-human',
    ]);
    const { store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      "You don't need a human for this",
      OPERATOR,
      'claude',
    );

    expect(result.dispatched).toBe(true);
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: withConsoleReplyMarker("You don't need a human for this"),
      }),
    );
    expect((await store.listRuns(taskId)).at(-1)?.params).toEqual({
      mode: 'implement',
    });
    expect(setLabels).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.arrayContaining(['type:security', 'agent:claude']),
      }),
    );
    // The handoff is done, so the item must stop asking for a human.
    expect(removeLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'status:needs-human' }),
    );
  });

  it('preserves the posted reply and admitted dispatch when assignment labeling fails', async () => {
    const { createComment, setLabels } = mockOctokit(['status:needs-human']);
    const { store } = fixtureOrchestratorRuntime();
    setLabels.mockRejectedValueOnce(new Error('GitHub unavailable'));

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Please investigate', OPERATOR, 'claude'),
    ).resolves.toEqual({
      url: expect.any(String),
      dispatched: true,
      dispatchWarning: 'assignment-update-failed',
    });
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(
      (await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 })).at(-1),
    ).toMatchObject({ pipeline: 'claude', params: { mode: 'implement' } });
  });

  it('preserves the posted reply when reading dispatch state fails', async () => {
    const { createComment, get } = mockOctokit(['status:needs-human']);
    fixtureOrchestratorRuntime();
    get.mockRejectedValueOnce(new Error('GitHub unavailable'));

    await expect(
      postComment(DEFAULT_REPO, 2709, 'Please investigate', OPERATOR, 'claude'),
    ).resolves.toEqual({
      url: expect.any(String),
      dispatched: false,
      dispatchWarning: 'dispatch-failed',
      retryCommentId: 123,
    });
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it.each(['issue', 'pr'] as const)(
    'retries the posted %s reply without creating another comment',
    async (kind) => {
      const { createComment, get } = mockOctokit(
        [kind === 'pr' ? 'review:codex' : 'agent:codex'],
        kind,
      );
      const { orchestrator, store } = fixtureOrchestratorRuntime();
      const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
      const seeded = await orchestrator.request({
        taskId,
        requestId: 'seed-retry',
        pipeline: 'codex',
        params: { mode: 'implement' },
        work: testWork('codex'),
      });
      if ('refused' in seeded) throw new Error('seed request was refused');
      await orchestrator.report(seeded.run.runId, { ok: true });
      get.mockRejectedValueOnce(new Error('GitHub unavailable'));
      const posted = await postComment(
        DEFAULT_REPO,
        2709,
        'Please investigate',
        OPERATOR,
        'codex',
      );
      expect(posted).toMatchObject({ dispatched: false, retryCommentId: 123 });
      await expect(
        retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex'),
      ).resolves.toEqual({ dispatched: true });
      expect(createComment).toHaveBeenCalledTimes(1);
      const runs = await store.listRuns(taskId);
      expect(runs).toHaveLength(2);
      expect(runs.at(-1)).toMatchObject({
        pipeline: 'codex',
        params: {
          mode: 'reply',
          reply: 'Please investigate',
          replyPrincipal: 'github:jlapenna',
          replyChannel: 'console',
        },
      });
      // A repeated click while that dispatch is active cannot admit a second run.
      await expect(
        retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex'),
      ).resolves.toMatchObject({
        dispatched: false,
        dispatchWarning: 'dispatch-failed',
      });
      expect(await store.listRuns(taskId)).toHaveLength(2);
      expect(createComment).toHaveBeenCalledTimes(1);
    },
  );

  it('recovers first assignment after a failed dispatch without reposting the reply', async () => {
    const { createComment, get } = mockOctokit(['status:needs-human']);
    const { store } = fixtureOrchestratorRuntime();
    get.mockRejectedValueOnce(new Error('GitHub unavailable'));
    await postComment(
      DEFAULT_REPO,
      2709,
      'Please investigate',
      OPERATOR,
      'codex',
    );
    await expect(
      retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex'),
    ).resolves.toEqual({ dispatched: true });
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(
      (await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 })).at(-1),
    ).toMatchObject({ pipeline: 'codex', params: { mode: 'implement' } });
  });

  it('rejects a retry of a comment from another task', async () => {
    const { createComment, getComment, get } = mockOctokit();
    getComment.mockResolvedValue({
      data: {
        body: 'Other reply',
        issue_url: `https://api.github.com/repos/${DEFAULT_REPO_KEY}/issues/999`,
      },
    });
    await expect(
      retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex'),
    ).rejects.toThrow('another task');
    expect(createComment).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('does not retry into a removed assignment', async () => {
    const { createComment } = mockOctokit([]);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-removed',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });
    await expect(
      retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex'),
    ).resolves.toEqual({ dispatched: false });
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(createComment).not.toHaveBeenCalled();
  });

  it('reports dispatched: false for a comment on an unassigned issue', async () => {
    mockOctokit(['status:needs-human']);

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'just a note',
      OPERATOR,
    );

    expect(result.dispatched).toBe(false);
  });

  it('never assigns a pull request from a reply', async () => {
    const { setLabels } = mockOctokit([], 'pr');

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'a note',
      OPERATOR,
      'claude',
    );

    expect(result.dispatched).toBe(false);
    expect(setLabels).not.toHaveBeenCalled();
  });

  it('assigns an unlabeled pull request when the reply explicitly hands it off', async () => {
    const { setLabels } = mockOctokit(['status:needs-human'], 'pr');
    const { store } = fixtureOrchestratorRuntime();

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'Fix the failing E2E checks',
      OPERATOR,
      'claude',
      { handoff: true },
    );

    expect(result.dispatched).toBe(true);
    expect(setLabels).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.arrayContaining(['agent:claude']),
      }),
    );
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toEqual([
      expect.objectContaining({
        pipeline: 'claude',
        params: { mode: 'implement', pullRequestWork: 'true' },
      }),
    ]);
  });

  it('hands a reviewed, unlabeled pull request to its admitted agent with the stored Work', async () => {
    const { addLabels, removeLabel } = mockOctokit(
      ['status:needs-human'],
      'pr',
    );
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const review = await orchestrator.request({
      taskId,
      requestId: 'seed-review',
      pipeline: 'claude',
      params: { mode: 'review' },
      work: testWork('claude'),
    });
    if ('refused' in review) throw new Error('seed request was refused');
    await orchestrator.report(review.run.runId, { ok: true });

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'Fix the failing E2E checks',
      OPERATOR,
      'claude',
      { handoff: true },
    );

    expect(result).toMatchObject({ dispatched: true });
    expect(result.dispatchWarning).toBeUndefined();
    const runs = await store.listRuns(taskId);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({
      pipeline: 'claude',
      params: { mode: 'reply', reply: 'Fix the failing E2E checks' },
    });
    expect((await store.readTask(taskId))?.task.work).toEqual(
      testWork('claude'),
    );
    expect(addLabels).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 2709, labels: ['agent:claude'] }),
    );
    expect(removeLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'status:needs-human' }),
    );
  });

  it('applies a different agent label as the operator to request a provider handoff', async () => {
    const { addLabels, operatorAddLabels, removeLabel } = mockOctokit(
      ['status:needs-human'],
      'pr',
    );
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const review = await orchestrator.request({
      taskId,
      requestId: 'seed-review',
      pipeline: 'claude',
      params: { mode: 'review' },
      work: testWork('claude'),
    });
    if ('refused' in review) throw new Error('seed request was refused');
    await orchestrator.report(review.run.runId, { ok: true });

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'Fix it',
      OPERATOR,
      'codex',
      { handoff: true },
    );

    expect(result).toMatchObject({
      dispatched: false,
      dispatchWarning: 'provider-handoff-requested',
    });
    // The label webhook, not this action, admits the handoff.
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(operatorAddLabels).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 2709, labels: ['agent:codex'] }),
    );
    expect(addLabels).not.toHaveBeenCalled();
    expect(removeLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'status:needs-human' }),
    );
  });

  it('reports a failed operator label write without offering a retry', async () => {
    const { operatorAddLabels, removeLabel } = mockOctokit(
      ['status:needs-human'],
      'pr',
    );
    operatorAddLabels.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const review = await orchestrator.request({
      taskId,
      requestId: 'seed-review',
      pipeline: 'claude',
      params: { mode: 'review' },
      work: testWork('claude'),
    });
    if ('refused' in review) throw new Error('seed request was refused');
    await orchestrator.report(review.run.runId, { ok: true });

    const result = await postComment(
      DEFAULT_REPO,
      2709,
      'Fix it',
      OPERATOR,
      'codex',
      { handoff: true },
    );

    expect(result).toMatchObject({
      dispatched: false,
      dispatchWarning: 'provider-handoff-failed',
    });
    expect(result.retryCommentId).toBeUndefined();
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('keeps a retried hand-off to a different agent a plain comment', async () => {
    const { addLabels, operatorAddLabels } = mockOctokit([], 'pr');
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const review = await orchestrator.request({
      taskId,
      requestId: 'seed-review',
      pipeline: 'claude',
      params: { mode: 'review' },
      work: testWork('claude'),
    });
    if ('refused' in review) throw new Error('seed request was refused');
    await orchestrator.report(review.run.runId, { ok: true });

    await expect(
      retryPostedComment(DEFAULT_REPO, 2709, 123, 'jlapenna', 'codex', {
        handoff: true,
      }),
    ).resolves.toEqual({
      dispatched: false,
      dispatchWarning: 'admitted-pipeline-mismatch',
    });
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(operatorAddLabels).not.toHaveBeenCalled();
    expect(addLabels).not.toHaveBeenCalled();
  });

  it('leaves needs-human on a plain comment with no assignment', async () => {
    const { removeLabel } = mockOctokit();

    await postComment(DEFAULT_REPO, 2709, 'hi', OPERATOR);

    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('replies on the effective provider after an admitted label handoff', async () => {
    mockOctokit(['agent:opencode']);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const first = await orchestrator.request({
      taskId,
      requestId: 'original',
      pipeline: 'codex',
      work: testWork('codex'),
    });
    if ('refused' in first || first.run === undefined)
      throw new Error('seed refused');
    await orchestrator.report(first.run.runId, { ok: true });
    const handoff = await orchestrator.request({
      taskId,
      requestId: 'handoff',
      pipeline: 'opencode',
      labelProviderRequest: {
        requestedAt: '2026-08-15T12:01:00.000Z',
        actor: 'jlapenna',
        allowProviderChange: true,
      },
    });
    if ('refused' in handoff || handoff.run === undefined)
      throw new Error('handoff refused');
    await orchestrator.report(handoff.run.runId, { ok: true });
    await expect(
      postComment(
        DEFAULT_REPO,
        2709,
        'Continue the work',
        OPERATOR,
        'opencode',
      ),
    ).resolves.toMatchObject({ dispatched: true });
    expect((await store.listRuns(taskId)).at(-1)).toMatchObject({
      pipeline: 'opencode',
      params: { mode: 'reply' },
    });
    expect((await store.readTask(taskId))?.task.work).toMatchObject({
      spec: { pipeline: 'codex' },
    });
  });

  it('treats a stale client assignment removed after render as a plain comment', async () => {
    const { createComment, removeLabel } = mockOctokit([]);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-stale-assignment',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(
      DEFAULT_REPO,
      2709,
      'A human-only note',
      OPERATOR,
      'codex',
    );

    expect(createComment).toHaveBeenCalledOnce();
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('does not trust a crafted pipeline that differs from the current assignment', async () => {
    const { removeLabel } = mockOctokit(['agent:claude']);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-crafted-assignment',
      pipeline: 'claude',
      params: { mode: 'implement' },
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(
      DEFAULT_REPO,
      2709,
      'A human-only note',
      OPERATOR,
      'codex',
    );

    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('does not revive immutable Work after the explicit assignment changes pipeline', async () => {
    const { createComment, removeLabel } = mockOctokit(['agent:claude']);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-rejected-label-change',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(
      DEFAULT_REPO,
      2709,
      'A human-only note',
      OPERATOR,
      'claude',
    );

    expect(createComment).toHaveBeenCalledOnce();
    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('does not dispatch or clear needs-human when Task outlives its assignment label', async () => {
    const { removeLabel } = mockOctokit();
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-unassigned-comment',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(DEFAULT_REPO, 2709, 'A human-only note', OPERATOR);

    expect(await store.listRuns(taskId)).toHaveLength(1);
    expect(removeLabel).not.toHaveBeenCalled();
  });

  it('clears needs-human after an explicitly assigned reply starts a run', async () => {
    const { removeLabel } = mockOctokit();
    const { orchestrator } = fixtureOrchestratorRuntime();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-needs-human-reply',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(DEFAULT_REPO, 2709, 'hi', OPERATOR, 'codex');

    expect(removeLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'status:needs-human' }),
    );
  });

  // #1993: the reply-dispatch branch re-reads the anchor's current labels
  // for other reasons already (`selectedReplyPipeline`'s re-check above);
  // `crossRepo` rides along on that same read.
  it('sets params.crossRepo on a reply dispatch when the anchor carries agent-option:cross-repo', async () => {
    mockOctokit(['agent:codex', 'agent-option:cross-repo']);
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-cross-repo-reply',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await postComment(DEFAULT_REPO, 2709, 'hi', OPERATOR, 'codex');

    expect((await store.listRuns(taskId)).at(-1)).toMatchObject({
      params: { mode: 'reply', crossRepo: 'true' },
    });
  });

  it('preserves the admitted reply when needs-human projection refresh fails', async () => {
    const { createComment } = mockOctokit();
    const { orchestrator } = fixtureOrchestratorRuntime();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-refresh-failure-reply',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });
    refreshCurrentGithubAnchorProjection.mockRejectedValueOnce(
      new Error('projection unavailable'),
    );

    await expect(
      postComment(DEFAULT_REPO, 2709, 'hi', OPERATOR, 'codex'),
    ).resolves.toEqual({
      url: expect.any(String),
      dispatched: true,
      dispatchWarning: 'projection-refresh-failed',
    });
    expect(createComment).toHaveBeenCalledTimes(1);
  });

  it('posting an unassigned comment does not sweep the orchestrator', async () => {
    (getGithubClient as Mock).mockReturnValue({
      rest: {
        issues: {
          createComment: vi.fn().mockResolvedValue({
            data: {
              html_url: 'https://github.com/o/r/issues/1#issuecomment-1',
            },
          }),
          // Plain comments never clear this handoff label, so creating one is
          // inert from the orchestrator's perspective.
          removeLabel: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('Not Found'), { status: 404 }),
            ),
        },
      },
    });
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await postComment(DEFAULT_REPO, 2709, 'hi', OPERATOR);

    expect(sweepSpy).not.toHaveBeenCalled();
  });
});

describe('confirmed pull request approval', () => {
  const head = 'a'.repeat(40);
  const newerHead = 'b'.repeat(40);
  const pr = {
    node_id: 'PR_kwAB',
    head: { sha: head },
    user: { login: 'agent-lcars[bot]' },
    state: 'open',
    draft: false,
    merged: false,
  };
  const pull = {
    owner: DEFAULT_REPO.owner,
    repo: DEFAULT_REPO.name,
    pull_number: 42,
  };

  function mockOctokit() {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 77 } });
    const dismissReview = vi.fn().mockResolvedValue({});
    const merge = vi.fn().mockResolvedValue({ data: { merged: true } });
    const get = vi.fn().mockResolvedValue({ data: pr });
    const listReviews = vi.fn();
    const paginate = vi.fn().mockResolvedValue([]);
    const updateBranch = vi.fn().mockResolvedValue({});
    const graphql = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { pulls: { get, merge, updateBranch, listReviews } },
      graphql,
      paginate,
    });
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { pulls: { createReview, dismissReview } },
    });
    return {
      createReview,
      dismissReview,
      merge,
      get,
      updateBranch,
      graphql,
      listReviews,
      paginate,
    };
  }

  const mergePr = () => approveAndMergePr(DEFAULT_REPO, 42, head, OPERATOR);
  const updatePr = () => approveAndRebasePr(DEFAULT_REPO, 42, head, OPERATOR);
  const reject = (status: number, data: object) =>
    Object.assign(new Error('Octokit request failed'), {
      status,
      response: { data },
    });

  it('approves as the operator and squash-merges the confirmed head', async () => {
    const { createReview, merge } = mockOctokit();

    await mergePr();

    expect(createGithubUserClient).toHaveBeenCalledWith(OPERATOR.githubToken);
    expect(createReview).toHaveBeenCalledExactlyOnceWith({
      ...pull,
      commit_id: head,
      event: 'APPROVE',
    });
    expect(merge).toHaveBeenCalledExactlyOnceWith({
      ...pull,
      sha: head,
      merge_method: 'squash',
    });
    expect(createReview).toHaveBeenCalledBefore(merge);
  });

  it('binds approval, squash arming and the asynchronous update to the confirmed head', async () => {
    const { createReview, graphql, updateBranch } = mockOctokit();

    await expect(updatePr()).resolves.toBeUndefined();

    expect(createReview).toHaveBeenCalledExactlyOnceWith({
      ...pull,
      commit_id: head,
      event: 'APPROVE',
    });
    expect(graphql).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('mergeMethod: SQUASH, expectedHeadOid: $head'),
      {
        pullRequestId: pr.node_id,
        head,
        headers: { [REPO_HEADER]: DEFAULT_REPO_KEY },
      },
    );
    expect(updateBranch).toHaveBeenCalledExactlyOnceWith({
      ...pull,
      expected_head_sha: head,
    });
    expect(createReview).toHaveBeenCalledBefore(graphql);
    expect(graphql).toHaveBeenCalledBefore(updateBranch);
  });

  it('refreshes a legacy projection and requires a new confirmation without writing to GitHub', async () => {
    const { get, createReview, merge } = mockOctokit();

    await expect(
      approveAndMergePr(DEFAULT_REPO, 42, undefined, OPERATOR),
    ).rejects.toThrow('Reopen the confirmation');
    expect(
      refreshCurrentGithubAnchorProjection,
    ).toHaveBeenCalledExactlyOnceWith({
      repo: DEFAULT_REPO_KEY,
      issue: 42,
    });
    expect(get).not.toHaveBeenCalled();
    expect(createReview).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it.each([
    ['merge', mergePr],
    ['update', updatePr],
  ])(
    'refuses %s when the confirmed head changed before approval',
    async (_name, act) => {
      const { get, createReview, merge, updateBranch, graphql } = mockOctokit();
      get.mockResolvedValue({ data: { ...pr, head: { sha: newerHead } } });

      await expect(act()).rejects.toThrow('head changed');

      expect(createReview).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
      expect(updateBranch).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
    },
  );

  it.each([mergePr, updatePr])(
    'refuses self-approval without using either identity to write',
    async (act) => {
      const { get, createReview, merge, updateBranch, graphql } = mockOctokit();
      get.mockResolvedValue({ data: { ...pr, user: { login: 'JLAPENNA' } } });

      await expect(act()).rejects.toThrow('someone else to approve');

      expect(createReview).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
      expect(updateBranch).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
    },
  );

  it('requires reauthorization for a refused operator token without falling back', async () => {
    const { createReview, merge } = mockOctokit();
    createReview.mockRejectedValue(reject(401, { message: 'Bad credentials' }));

    await expect(mergePr()).rejects.toBeInstanceOf(GithubReauthRequiredError);
    expect(merge).not.toHaveBeenCalled();
  });

  it('surfaces nested GitHub validation reasons without exposing credentials or raw fields', async () => {
    const { createReview, updateBranch, graphql } = mockOctokit();
    createReview.mockRejectedValue(
      reject(422, {
        message: 'Unprocessable Entity',
        errors: [
          { message: 'A review is already pending.', value: 'private field' },
          { message: `Token ${OPERATOR.githubToken} ghp_never_show` },
          { field: 'commit_id', code: 'invalid', value: 'private value' },
        ],
      }),
    );

    await expect(updatePr()).rejects.toThrow(
      'Unprocessable Entity A review is already pending. Token [redacted] [redacted] commit_id invalid',
    );
    expect(updateBranch).not.toHaveBeenCalled();
    expect(graphql).not.toHaveBeenCalled();
  });

  it('acknowledges an already merged PR without claiming a new approval', async () => {
    const { get, createReview, merge } = mockOctokit();
    get.mockResolvedValue({ data: { ...pr, merged: true } });

    await expect(mergePr()).resolves.toMatch(/already merged/);

    expect(createReview).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it.each([
    ['moved', { data: { ...pr, head: { sha: newerHead } } }],
    ['cannot be read', new Error('GitHub unavailable')],
  ])(
    'withdraws the approval when the head %s right after it',
    async (_name, readBack) => {
      const { get, dismissReview, merge, graphql, paginate } = mockOctokit();
      get.mockResolvedValueOnce({ data: pr });
      if (readBack instanceof Error) get.mockRejectedValueOnce(readBack);
      else get.mockResolvedValueOnce(readBack);
      paginate.mockResolvedValueOnce([
        {
          user: { login: OPERATOR.login },
          state: 'DISMISSED',
          commit_id: head,
        },
      ]);

      await expect(mergePr()).rejects.toThrow('withdrawn');

      expect(dismissReview).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...pull, review_id: 77 }),
      );
      expect(merge).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
    },
  );

  it('recognizes a concurrent merge only after GitHub readback', async () => {
    const { get, merge } = mockOctokit();
    get
      .mockResolvedValueOnce({ data: pr })
      .mockResolvedValueOnce({ data: pr })
      .mockResolvedValueOnce({ data: { ...pr, merged: true } });
    merge.mockRejectedValue(reject(422, { message: 'Unprocessable Entity' }));

    await expect(mergePr()).resolves.toMatch(/already merged/);

    expect(get).toHaveBeenCalledTimes(3);
  });

  it('recognizes a merge from an existing squash arm while updating the branch', async () => {
    const { get, graphql, updateBranch } = mockOctokit();
    get
      .mockResolvedValueOnce({
        data: { ...pr, auto_merge: { merge_method: 'squash' } },
      })
      .mockResolvedValueOnce({ data: pr })
      .mockResolvedValueOnce({ data: { ...pr, merged: true } });
    updateBranch.mockRejectedValue(
      reject(422, { message: 'Unprocessable Entity' }),
    );

    await expect(updatePr()).resolves.toMatch(/already merged/);

    expect(graphql).not.toHaveBeenCalled();
    expect(updateBranch).toHaveBeenCalledExactlyOnceWith({
      ...pull,
      expected_head_sha: head,
    });
  });

  it('reports a recorded approval and stale head when squash arming loses the race', async () => {
    const { get, graphql, updateBranch } = mockOctokit();
    get
      .mockResolvedValueOnce({ data: pr })
      .mockResolvedValueOnce({ data: pr })
      .mockResolvedValueOnce({ data: { ...pr, head: { sha: newerHead } } });
    graphql.mockRejectedValue(reject(422, { message: 'Unprocessable Entity' }));

    await expect(updatePr()).resolves.toMatch(
      /Approval recorded.*head changed/,
    );

    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('reports approval and enabled auto-merge when the branch update is rejected', async () => {
    const { updateBranch } = mockOctokit();
    updateBranch.mockRejectedValue(
      reject(422, {
        message: 'Unprocessable Entity',
        errors: [{ message: 'Branch has conflicts.' }],
      }),
    );

    await expect(updatePr()).resolves.toMatch(
      /Approval recorded.*Squash auto-merge was enabled.*Branch has conflicts/,
    );
  });

  it('recognizes only an attributable exact-head approval after a lost response', async () => {
    const { createReview, listReviews, paginate, merge } = mockOctokit();
    createReview.mockRejectedValue(new Error('Socket lost'));
    paginate.mockResolvedValueOnce([
      { user: { login: OPERATOR.login }, state: 'APPROVED', commit_id: head },
      { user: { login: OPERATOR.login }, state: 'COMMENTED', commit_id: head },
    ]);

    await expect(mergePr()).resolves.toMatch(/Approval recorded/);
    expect(paginate).toHaveBeenCalledExactlyOnceWith(listReviews, {
      ...pull,
      headers: { [REPO_HEADER]: DEFAULT_REPO_KEY },
    });

    paginate.mockResolvedValueOnce([
      {
        user: { login: OPERATOR.login },
        state: 'APPROVED',
        commit_id: newerHead,
      },
    ]);
    await expect(mergePr()).rejects.toThrow('GitHub could not confirm');
    expect(merge).not.toHaveBeenCalled();
  });

  it('merges without sweeping unrelated expired leases (#2227)', async () => {
    mockOctokit();
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await mergePr();

    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('acknowledges exact merge effects while a maintenance pass is held, then delivers durable work once', async () => {
    const { createReview, merge } = mockOctokit();
    const {
      orchestrator,
      store,
      calls,
      runtime: deps,
    } = fixtureOrchestratorRuntime();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'unrelated-durable-maintenance',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed refused');
    const drain = deps.drain;
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    deps.drain = async (limit: number) => {
      entered();
      await held;
      return drain(limit);
    };
    const maintenance = handleReconcile(deps);
    await started;
    try {
      await mergePr();
      expect(createReview).toHaveBeenCalledOnce();
      expect(merge).toHaveBeenCalledOnce();
      expect(refreshCurrentGithubAnchorProjection).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(0);
      expect(await store.readRun(seeded.run.runId)).toMatchObject({
        state: 'pending',
      });
    } finally {
      release();
    }
    expect((await maintenance).status).toBe(200);
    expect(calls.map(({ url }) => url)).toEqual([
      'https://api.github.com/repos/supersprinklesracing/sprinkles/issues/2709/reactions',
      'https://api.github.com/repos/supersprinklesracing/sprinkles/issues/2709/assignees',
    ]);
    expect(await store.readRun(seeded.run.runId)).toMatchObject({
      queue: { state: 'queued' },
    });
    await handleReconcile(deps);
    expect(calls).toHaveLength(2);
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toHaveLength(1);
  });

  it('acknowledges a merge despite failed unrelated maintenance and retries its durable queue later', async () => {
    const { merge } = mockOctokit();
    const { orchestrator, store, runtime } = fixtureOrchestratorRuntime();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'maintenance-failure-retry',
      pipeline: 'codex',
      params: { mode: 'implement' },
      work: testWork('codex'),
    });
    if ('refused' in seeded) throw new Error('seed refused');
    const sweep = vi
      .spyOn(orchestrator, 'sweepExpired')
      .mockRejectedValueOnce(new Error('unrelated store unavailable'));
    expect((await handleReconcile(runtime)).status).toBe(500);
    await expect(mergePr()).resolves.toBeUndefined();
    expect(merge).toHaveBeenCalledOnce();
    expect(await store.readRun(seeded.run.runId)).toMatchObject({
      state: 'pending',
    });
    sweep.mockRestore();
    expect((await handleReconcile(runtime)).status).toBe(200);
    expect(await store.readRun(seeded.run.runId)).toMatchObject({
      queue: { state: 'queued' },
    });
    expect((await handleReconcile(runtime)).body['dispatched']).toEqual([]);
  });

  it('waits for authoritative presentation refresh and reports a refresh warning', async () => {
    const { merge } = mockOctokit();
    let release!: () => void;
    refreshCurrentGithubAnchorProjection.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let acknowledged = false;
    const mutation = mergePr().then(() => {
      acknowledged = true;
    });
    await vi.waitFor(() =>
      expect(refreshCurrentGithubAnchorProjection).toHaveBeenCalledOnce(),
    );
    expect(merge).toHaveBeenCalledOnce();
    expect(acknowledged).toBe(false);
    release();
    await mutation;
    expect(acknowledged).toBe(true);
    refreshCurrentGithubAnchorProjection.mockRejectedValueOnce(
      new Error('projection unavailable'),
    );
    await expect(mergePr()).resolves.toBe(
      'Pull request merged. The Inbox could not refresh yet.',
    );
  });

  it('reports a genuine merge refusal after approval without sweeping', async () => {
    const { merge } = mockOctokit();
    merge.mockRejectedValue(
      reject(405, { message: 'Pull Request is not mergeable' }),
    );
    const { orchestrator } = fixtureOrchestratorRuntime();
    const sweepSpy = vi.spyOn(orchestrator, 'sweepExpired');

    await expect(mergePr()).resolves.toMatch(
      /Approval recorded.*Pull Request is not mergeable/,
    );
    expect(sweepSpy).not.toHaveBeenCalled();
  });

  it('still resolves the merge when the orchestrator runtime cannot be constructed', async () => {
    const { merge } = mockOctokit();
    (createOrchestratorRuntime as Mock).mockImplementation(() => {
      throw new Error('orchestrator unavailable');
    });

    await expect(mergePr()).resolves.toBeUndefined();
    expect(merge).toHaveBeenCalled();
  });
});

describe('dispatchUnstickPrs', () => {
  it('creates an App-authored audit anchor, posts the context as the operator, and admits the runbook', async () => {
    const listForRepo = vi.fn().mockResolvedValue({ data: [] });
    const create = vi.fn().mockResolvedValue({
      data: {
        number: 88,
        title: 'playbook: unstick stuck PRs (2026-08-31)',
        body: 'Unstick the queue.',
      },
    });
    const createComment = vi.fn().mockResolvedValue({ data: {} });
    // The anchor is a system container on the App, which keeps it in the
    // queue; only the operator's own words go up under their identity.
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { listForRepo, create } },
    });
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment } },
    });
    const { store } = fixtureOrchestratorRuntime();

    await dispatchUnstickPrs('  PR #123 stuck  ', DEFAULT_REPO, OPERATOR);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['automation:unstick-prs'] }),
    );
    expect(create.mock.calls[0]?.[0].body).not.toContain('PR #123 stuck');
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 88,
        body: withConsoleReplyMarker('Context: PR #123 stuck'),
      }),
    );
    const runs = await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 88 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.params).toEqual(
      expect.objectContaining({
        mode: 'implement',
        runbook: 'unsticking-stuck-prs',
        context: 'PR #123 stuck',
      }),
    );
  });

  it('creates the anchor without an operator comment when no context was given', async () => {
    const listForRepo = vi.fn().mockResolvedValue({ data: [] });
    const create = vi.fn().mockResolvedValue({
      data: { number: 88, title: 'Unstick', body: 'Unstick the queue.' },
    });
    const createComment = vi.fn();
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { listForRepo, create } },
    });
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment } },
    });
    fixtureOrchestratorRuntime();

    await dispatchUnstickPrs('   ', DEFAULT_REPO, OPERATOR);

    expect(create).toHaveBeenCalledOnce();
    expect(createComment).not.toHaveBeenCalled();
  });

  it('re-dispatches an open audit anchor with a marked operator comment', async () => {
    const listForRepo = vi.fn().mockResolvedValue({
      data: [{ number: 88, title: 'Unstick', body: 'Existing anchor' }],
    });
    const createComment = vi.fn().mockResolvedValue({ data: {} });
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { listForRepo } },
    });
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment } },
    });
    fixtureOrchestratorRuntime();

    await dispatchUnstickPrs(undefined, DEFAULT_REPO, OPERATOR);

    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 88,
        body: withConsoleReplyMarker(
          'Re-dispatched from Agent LCARS. Context: (none)',
        ),
      }),
    );
  });

  it('asks for a fresh sign-in before any side effect without an operator token', async () => {
    (createGithubUserClient as Mock).mockClear();
    const listForRepo = vi.fn();
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { listForRepo } },
    });
    const { store } = fixtureOrchestratorRuntime();

    await expect(
      dispatchUnstickPrs('stuck', DEFAULT_REPO, {
        login: 'jlapenna',
        githubToken: '',
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/sign in again/),
    });
    expect(listForRepo).not.toHaveBeenCalled();
    expect(createGithubUserClient).not.toHaveBeenCalled();
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 88 }),
    ).toHaveLength(0);
  });

  it('admits nothing when GitHub rejects the operator token', async () => {
    const listForRepo = vi.fn().mockResolvedValue({
      data: [{ number: 88, title: 'Unstick', body: 'Existing anchor' }],
    });
    const createComment = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('Bad credentials'), { status: 401 }),
      );
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { listForRepo } },
    });
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment } },
    });
    const { store } = fixtureOrchestratorRuntime();

    await expect(
      dispatchUnstickPrs('stuck', DEFAULT_REPO, OPERATOR),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 88 }),
    ).toHaveLength(0);
  });
});

describe('retriggerIssue (orchestrator dispatch, #1183)', () => {
  // retriggerIssue no longer checks GitHub labels at all - the orchestrator
  // is the one dispatch entry point, and its `request()` is keyed by the
  // clicked item's own cross-repository TaskId. `getGithubClient()` is still
  // needed for clearNeedsHumanLabel's label removal and an optional
  // steering-note comment.
  function mockOctokit() {
    const removeLabel = vi.fn().mockResolvedValue({});
    const createComment = vi.fn().mockResolvedValue({});
    // Read by the `work` derivation below when the task has no `work` yet
    // (every test in this block, unless it seeds one) - a default so the
    // existing tests, which don't care about `work`, don't have to stub it.
    const get = vi.fn().mockResolvedValue({
      data: { title: 'Issue title', body: 'Issue body' },
    });
    // A steering note is the operator's own write; label and issue reads
    // stay on the App client.
    (createGithubUserClient as Mock).mockReturnValue({
      rest: { issues: { createComment } },
    });
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { removeLabel, get } },
    });
    return { removeLabel, createComment, get };
  }

  it('requires an authoritative pipeline when the task has no prior run', async () => {
    const { calls } = fixtureOrchestratorRuntime();
    mockOctokit();

    await expect(
      retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, OPERATOR),
    ).rejects.toThrow('No authoritative Work is recorded for this task');
    expect(calls.some((call) => call.url.includes('/actions/workflows/'))).toBe(
      false,
    );
  });

  it('claims a Console retry on an open PR before urgent new issue work', async () => {
    const now = '2026-01-01T00:00:00.000Z';
    const { orchestrator, store } = fixtureOrchestratorRuntime(now);
    mockOctokit();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 42 };
    const work = testWork('claude');
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed-pr',
      pipeline: 'claude',
      work,
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });
    await store.applyGithubAnchorProjectionRefresh({
      anchor: taskId,
      generation: await store.beginGithubAnchorProjectionRefresh(taskId),
      projection: {
        anchor: taskId,
        kind: 'pr',
        state: 'open',
        title: work.spec.title,
        body: work.spec.description,
        url: 'https://example.org/pull/42',
        labels: [],
        assigneeLogins: [],
        sourceUpdatedAt: now,
        observedAt: now,
      },
    });
    const issue = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 41 },
      requestId: 'urgent-issue',
      pipeline: 'claude',
      priority: 'urgent',
      work: { ...work, spec: { ...work.spec, priority: 'urgent' } },
    });
    if ('refused' in issue) throw new Error('issue request was refused');
    expect(issue.run.priority).toBe('urgent');

    await retriggerIssue(DEFAULT_REPO, taskId.issue, DISPATCH_ID, OPERATOR);

    const claimed = await store.claimQueuedRun({
      pipelines: ['claude'],
      now,
      claimedBy: 'test-executor',
      claimedBySubject: 'executor@example.org',
      tokenHash: 'test-token-hash',
    });
    expect(claimed?.task).toEqual(taskId);
  });

  it("reads the task's immutable Work instead of defaulting", async () => {
    const { store, orchestrator, calls } = fixtureOrchestratorRuntime();
    mockOctokit();
    const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
    const seeded = await orchestrator.request({
      taskId,
      requestId: 'seed',
      pipeline: 'opencode',
      work: testWork('opencode'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    // Settle the seeded run so the task's lock is free for retriggerIssue's
    // own request below - only the pipeline history should matter here.
    await orchestrator.report(seeded.run.runId, { ok: true });

    await retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, OPERATOR);
    expect(calls.some((call) => call.url.includes('/actions/workflows/'))).toBe(
      false,
    );
    expect((await store.listRuns(taskId)).length).toBe(2);
  });

  it('refuses with a structured 409 when a run is already active for the task', async () => {
    const { orchestrator } = fixtureOrchestratorRuntime();
    mockOctokit();
    await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'already-live',
      pipeline: 'claude',
      work: testWork('claude'),
    });

    await expect(
      retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, OPERATOR),
    ).rejects.toThrow(
      new ActionError('A run is already active for this task', 409),
    );
  });

  it('posts the steering note and still dispatches when the note carries no mention', async () => {
    const { calls, orchestrator, store } = fixtureOrchestratorRuntime();
    const { createComment } = mockOctokit();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-note',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await retriggerIssue(
      DEFAULT_REPO,
      2709,
      DISPATCH_ID,
      OPERATOR,
      'try a different approach',
      { resume: false },
    );
    expect((await store.listRuns(seeded.run.task)).at(-1)?.params).toEqual({
      mode: 'implement',
      replyResumeRequested: 'false',
    });

    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: withConsoleReplyMarker('try a different approach'),
      }),
    );
    expect(calls.some((call) => call.url.includes('/actions/workflows/'))).toBe(
      false,
    );
  });

  it('still dispatches directly when a steering note contains a GitHub reply trigger', async () => {
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const { createComment } = mockOctokit();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-mention',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    const result = await retriggerIssue(
      DEFAULT_REPO,
      2709,
      DISPATCH_ID,
      OPERATOR,
      'This is working now.\n\n@agent',
    );

    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: withConsoleReplyMarker('This is working now.\n\n@agent'),
      }),
    );
    expect(result).toBeUndefined();
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toHaveLength(2);
  });

  it('posts the steering note as the signed-in operator', async () => {
    const { orchestrator } = fixtureOrchestratorRuntime();
    const { createComment } = mockOctokit();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-operator-note',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, OPERATOR, 'retry');

    expect(createGithubUserClient).toHaveBeenCalledWith('operator-token');
    expect(createComment).toHaveBeenCalledOnce();
  });

  it('asks for a fresh sign-in before any side effect when a note has no operator token', async () => {
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const { createComment, removeLabel } = mockOctokit();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-no-token',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await expect(
      retriggerIssue(
        DEFAULT_REPO,
        2709,
        DISPATCH_ID,
        { login: 'jlapenna', githubToken: '' },
        'retry',
      ),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/sign in again/),
    });
    expect(removeLabel).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toHaveLength(1);
  });

  it('leaves needs-human and admission untouched when GitHub rejects the note token', async () => {
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    const { createComment, removeLabel } = mockOctokit();
    createComment.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 }),
    );
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-stale-token',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await expect(
      retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, OPERATOR, 'retry'),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(removeLabel).not.toHaveBeenCalled();
    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toHaveLength(1);
  });

  it('retries without a note even when the session has no operator token', async () => {
    const { orchestrator, store } = fixtureOrchestratorRuntime();
    mockOctokit();
    const seeded = await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'seed-no-note',
      pipeline: 'claude',
      work: testWork('claude'),
    });
    if ('refused' in seeded) throw new Error('seed request was refused');
    await orchestrator.report(seeded.run.runId, { ok: true });

    await retriggerIssue(DEFAULT_REPO, 2709, DISPATCH_ID, {
      login: 'jlapenna',
      githubToken: '',
    });

    expect(
      await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 }),
    ).toHaveLength(2);
  });

  it('400s on a malformed caller ID before ever touching the orchestrator', async () => {
    const { orchestrator } = fixtureOrchestratorRuntime();
    const requestSpy = vi.spyOn(orchestrator, 'request');

    await expect(
      retriggerIssue(DEFAULT_REPO, 2709, 'not-a-uuid', OPERATOR),
    ).rejects.toThrow('A valid dispatch caller ID is required');
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'normal'],
    ['normal', 'normal'],
    ['urgent', 'urgent'],
    ['background', 'background'],
  ] as const)(
    'retries durable priority %s as %s without changing Work or re-reading GitHub',
    async (priority, expectedPriority) => {
      const { orchestrator, store } = fixtureOrchestratorRuntime();
      mockOctokit();
      const taskId = { repo: DEFAULT_REPO_KEY, issue: 2709 };
      const seeded = await orchestrator.request({
        taskId,
        requestId: 'seed',
        pipeline: 'claude',
        work: {
          origin: { principal: 'github:someone-else', channel: 'github' },
          spec: {
            title: 'Seed title',
            description: 'Seed body',
            pipeline: 'claude',
            ...(priority === undefined ? {} : { priority }),
            target: { repo: 'supersprinklesracing/sprinkles' },
          },
        },
      });
      if ('refused' in seeded) throw new Error('seed request was refused');
      // Settle the seeded run so the task's lock is free for retriggerIssue's
      // own request below - only the pre-existing `work` should matter here.
      await orchestrator.report(seeded.run.runId, { ok: true });
      const { get } = mockOctokit();
      const durableWork = structuredClone(
        (await store.readTask(taskId))!.task.work,
      );
      const requestSpy = vi.spyOn(orchestrator, 'request');

      await retriggerIssue(
        DEFAULT_REPO,
        2709,
        DISPATCH_ID,
        OPERATOR,
        undefined,
      );

      expect(get).not.toHaveBeenCalled();
      expect(requestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          work: {
            origin: { principal: 'github:someone-else', channel: 'github' },
            spec: {
              title: 'Seed title',
              description: 'Seed body',
              pipeline: 'claude',
              priority: expectedPriority,
              target: { repo: 'supersprinklesracing/sprinkles' },
            },
          },
        }),
      );
      expect((await store.readTask(taskId))!.task.work).toEqual(durableWork);
      expect(await store.readActiveRun(taskId)).toMatchObject({
        priority: expectedPriority,
      });
    },
  );
});

describe('assignPipeline', () => {
  function mockOctokit(
    labels: string[],
    overrides: Record<string, unknown> = {},
  ) {
    const runtime = fixtureOrchestratorRuntime();
    const get = vi.fn().mockResolvedValue({
      data: {
        state: 'open',
        pull_request: undefined,
        labels,
        title: 'Fixture issue',
        body: 'Fixture issue body.',
        ...overrides,
      },
    });
    const setLabels = vi.fn().mockResolvedValue({});
    (getGithubClient as Mock).mockReturnValue({
      rest: { issues: { get, setLabels } },
    });
    return { get, setLabels, ...runtime };
  }

  it('409s before reading or relabeling GitHub when immutable Work already exists', async () => {
    const { get, orchestrator, setLabels } = mockOctokit(['type:bug']);
    await orchestrator.request({
      taskId: { repo: DEFAULT_REPO_KEY, issue: 2709 },
      requestId: 'already-admitted',
      pipeline: 'claude',
      work: testWork('claude'),
    });

    await expect(
      assignPipeline(DEFAULT_REPO, 2709, 'codex', 'jlapenna'),
    ).rejects.toThrow(
      new ActionError(
        'Issue already has immutable Work; retry its admitted pipeline instead',
        409,
      ),
    );
    expect(get).not.toHaveBeenCalled();
    expect(setLabels).not.toHaveBeenCalled();
  });

  it('adds the target pipeline label to an unclaimed issue', async () => {
    const { setLabels, store } = mockOctokit(['type:bug']);

    await assignPipeline(DEFAULT_REPO, 2709, 'claude', 'jlapenna');

    expect(setLabels).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['type:bug', 'agent:claude'] }),
    );
    const runs = await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      pipeline: 'claude',
      params: { mode: 'implement' },
    });
    expect(
      (await store.readTask({ repo: DEFAULT_REPO_KEY, issue: 2709 }))?.task
        .work,
    ).toMatchObject({
      origin: { principal: 'github:jlapenna', channel: 'github' },
    });
  });

  // #1993: `agent-option:cross-repo` is re-read at the same dispatch
  // boundary as every other label-derived decision here.
  it('sets params.crossRepo when the anchor carries agent-option:cross-repo', async () => {
    const { store } = mockOctokit(['type:bug', 'agent-option:cross-repo']);

    await assignPipeline(DEFAULT_REPO, 2709, 'claude', 'jlapenna');

    const runs = await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 });
    expect(runs[0]).toMatchObject({
      pipeline: 'claude',
      params: { mode: 'implement', crossRepo: 'true' },
    });
  });

  it('leaves params.crossRepo unset without the label', async () => {
    const { store } = mockOctokit(['type:bug']);

    await assignPipeline(DEFAULT_REPO, 2709, 'claude', 'jlapenna');

    const runs = await store.listRuns({ repo: DEFAULT_REPO_KEY, issue: 2709 });
    expect(runs[0]?.params).toEqual({ mode: 'implement' });
  });

  // The primary production path for this action: assigning straight from a
  // status:ready-for-agent Inbox item. Leaving that label in place would
  // have action-items.ts keep classifying the now-dispatched issue as
  // ready-for-agent even though it already carries an agent label (#859
  // review).
  it('clears status:ready-for-agent as part of the same label write', async () => {
    const { setLabels } = mockOctokit(['status:ready-for-agent', 'type:bug']);

    await assignPipeline(DEFAULT_REPO, 2709, 'codex', 'jlapenna');

    expect(setLabels).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['type:bug', 'agent:codex'] }),
    );
  });

  it('400s when the issue already has an agent assignment', async () => {
    mockOctokit(['agent:claude']);

    await expect(
      assignPipeline(DEFAULT_REPO, 2709, 'codex', 'jlapenna'),
    ).rejects.toThrow('Issue already has an agent assignment');
  });

  it('400s for a closed issue', async () => {
    mockOctokit([], { state: 'closed' });

    await expect(
      assignPipeline(DEFAULT_REPO, 2709, 'claude', 'jlapenna'),
    ).rejects.toThrow('Only open issues can be assigned to an agent');
  });

  it('400s for a pull request', async () => {
    mockOctokit([], { pull_request: {} });

    await expect(
      assignPipeline(DEFAULT_REPO, 2709, 'claude', 'jlapenna'),
    ).rejects.toThrow('Only open issues can be assigned to an agent');
  });
});
