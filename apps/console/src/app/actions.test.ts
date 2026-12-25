import { revalidatePath } from 'next/cache';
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
  auth,
  githubAccessTokenFor,
  githubAccessTokenIssuedAtFor,
  signIn,
  withFreshGithubAccessToken,
} from '../auth';
import {
  ActionError,
  approveAndMergePr,
  approveAndRebasePr,
  clearNeedsHumanLabel,
  closeIssue as closeIssueLib,
  dispatchUnstickPrs as dispatchUnstickPrsLib,
  GithubReauthRequiredError,
  postComment,
  retriggerIssue as retriggerIssueLib,
  retryPostedComment,
  updateIssueContent as updateIssueContentLib,
  updatePrBranch,
} from '../lib/backend-actions';
import {
  configureTestWatchedRepos,
  TEST_HOME_REPOSITORY,
  TEST_SPRINKLES_REPOSITORY,
} from '../test-support/watched-repos';
import {
  approveAndRebase,
  clearHumanNeeded,
  closeIssue,
  continueGithubWork,
  dispatchUnstickPrs,
  mergePr,
  rebasePr,
  refreshGithubSignIn,
  replyToItem,
  retriggerIssue,
  retryReplyToItem,
  updateIssueContent,
} from './actions';

const { requestReply, context } = vi.hoisted(() => ({
  requestReply: vi.fn(),
  context: vi.fn(),
}));
vi.mock('../lib/work-reply', () => ({ requestReply }));
vi.mock('./work/context', () => ({ context }));

const DISPATCH_ID = '11111111-1111-4111-8111-111111111111';

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

// Mocked in full (rather than jest.requireActual) because the real module
// transitively pulls in @octokit/rest, which ships ESM Jest isn't
// configured to transform.
vi.mock('../lib/backend-actions', () => {
  class ActionError extends Error {
    constructor(
      message: string,
      public statusCode: number,
    ) {
      super(message);
      this.name = 'ActionError';
    }
  }
  class GithubReauthRequiredError extends ActionError {
    constructor() {
      super('GitHub authorization failed. Sign out and sign in again.', 401);
    }
  }
  return {
    ActionError,
    GithubReauthRequiredError,
    approveAndMergePr: vi.fn(),
    approveAndRebasePr: vi.fn(),
    clearNeedsHumanLabel: vi.fn(),
    closeIssue: vi.fn(),
    dispatchUnstickPrs: vi.fn(),
    postComment: vi.fn(),
    retryPostedComment: vi.fn(),
    retriggerIssue: vi.fn(),
    updateIssueContent: vi.fn(),
    updatePrBranch: vi.fn(),
  };
});

// Mocked in full (rather than jest.requireActual) because the real barrel
// re-exports app-auth.ts, which transitively pulls in next-auth/next-server
// and needs a `Request` global this test environment doesn't provide. The
// factory below reimplements createAdminAction's actual guard logic.
vi.mock('@/lib/auth-guards', () => ({
  createAdminAction:
    (authFn: () => Promise<{ user?: { isAdmin?: boolean } } | null>) =>
    async () => {
      const session = await authFn();
      if (!session?.user?.isAdmin) {
        throw new Error('Unauthorized');
      }
      return session;
    },
}));

vi.mock('../auth', () => ({
  auth: vi.fn(),
  githubAccessTokenFor: vi.fn(() => 'operator-token'),
  githubAccessTokenIssuedAtFor: vi.fn(),
  withFreshGithubAccessToken: vi.fn(async (session: unknown) => session),
  signIn: vi.fn(),
}));

const DEFAULT_REPO = {
  owner: 'supersprinklesracing',
  name: 'sprinkles',
  alias: 'sprinkles',
};

describe('agent-lcars Server Actions', () => {
  beforeEach(() => {
    configureTestWatchedRepos([
      TEST_HOME_REPOSITORY,
      TEST_SPRINKLES_REPOSITORY,
    ]);
    vi.clearAllMocks();
    (auth as Mock).mockResolvedValue({
      user: { id: 'admin-1', isAdmin: true, login: 'jlapenna' },
    });
  });

  afterEach(() => {
    configureTestWatchedRepos([TEST_HOME_REPOSITORY]);
  });

  describe('continue paused GitHub work', () => {
    const runId = 'supersprinklesracing/sprinkles#42/r3';
    beforeEach(() => {
      context.mockResolvedValue({
        runtime: {
          store: {
            readGithubAnchorProjection: vi.fn().mockResolvedValue({
              kind: 'pr',
              state: 'open',
              labels: ['status:needs-human'],
            }),
          },
        },
        principal: {
          principal: 'user:operator',
          scopes: new Set(['work.operator']),
          via: 'session',
        },
      });
    });
    it('sends reviewed text for the parked run without reposting the comment', async () => {
      requestReply.mockResolvedValue({ ok: true, resumed: true });
      const send = () =>
        continueGithubWork(DEFAULT_REPO, 42, runId, ' Keep data. ');
      expect(await send()).toMatchObject({ ok: true });
      await send();
      expect(requestReply).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          task: { repo: 'supersprinklesracing/sprinkles', issue: 42 },
          githubKind: 'pr',
          text: 'Keep data.',
          expectedParkedRunId: runId,
          channel: 'console',
          principal: 'user:operator',
          requestId: expect.any(String),
        }),
        expect.objectContaining({ kind: 'work-api-reply' }),
      );
      expect(requestReply.mock.calls[1]).toEqual(requestReply.mock.calls[0]);
      expect(postComment).not.toHaveBeenCalled();
    });
    it('refuses an unrelated run, empty answer or missing grant', async () => {
      expect(
        await continueGithubWork(DEFAULT_REPO, 41, runId, 'Go'),
      ).toMatchObject({ ok: false });
      expect(
        await continueGithubWork(DEFAULT_REPO, 42, runId, '   '),
      ).toMatchObject({ ok: false });
      context.mockResolvedValue({ principal: undefined });
      expect(
        await continueGithubWork(DEFAULT_REPO, 42, runId, 'Go'),
      ).toMatchObject({ ok: false });
      expect(requestReply).not.toHaveBeenCalled();
    });
    it.each([
      undefined,
      { state: 'closed', labels: ['status:needs-human'] },
      { state: 'open', labels: [] },
    ])('refuses a missing, closed or resolved anchor (%j)', async (anchor) => {
      context.mockResolvedValue({
        runtime: {
          store: {
            readGithubAnchorProjection: vi.fn().mockResolvedValue(anchor),
          },
        },
        principal: {
          principal: 'user:operator',
          scopes: new Set(['work.operator']),
          via: 'session',
        },
      });
      expect(
        await continueGithubWork(DEFAULT_REPO, 42, runId, 'Go'),
      ).toMatchObject({ ok: false });
      expect(requestReply).not.toHaveBeenCalled();
    });
    it('returns the admission refusal without posting or resolving', async () => {
      requestReply.mockResolvedValue({
        ok: false,
        message: 'This decision changed.',
      });
      expect(await continueGithubWork(DEFAULT_REPO, 42, runId, 'Stop')).toEqual(
        { ok: false, message: 'This decision changed.' },
      );
      expect(postComment).not.toHaveBeenCalled();
    });
  });

  // Server Actions must not `throw` for expected/user-facing errors: Next.js
  // redacts thrown Error messages to a generic digest in production builds,
  // so GitHub's real message has to come back as a normal return value. #2628
  describe('when the underlying GitHub call fails', () => {
    it('mergePr returns { ok: false, message } instead of throwing', async () => {
      (approveAndMergePr as Mock).mockRejectedValue(
        new ActionError('Pull Request has merge conflicts', 405),
      );

      await expect(mergePr(DEFAULT_REPO, 42)).resolves.toEqual({
        ok: false,
        message: 'Pull Request has merge conflicts',
      });
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('approveAndRebase returns { ok: false, message } instead of throwing', async () => {
      (approveAndRebasePr as Mock).mockRejectedValue(
        new ActionError('Update is not permitted', 403),
      );

      await expect(approveAndRebase(DEFAULT_REPO, 42)).resolves.toEqual({
        ok: false,
        message: 'Update is not permitted',
      });
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('replyToItem returns { ok: false, message } instead of throwing', async () => {
      (postComment as Mock).mockRejectedValue(
        new ActionError('Comment body is required', 400),
      );

      await expect(replyToItem(DEFAULT_REPO, 42, '')).resolves.toEqual({
        ok: false,
        message: 'Comment body is required',
      });
    });

    // GitHub invalidates the operator's user token on its own schedule. The
    // browser repairs that itself, so the failure has to say which kind it is.
    it.each([
      ['replyToItem', postComment, () => replyToItem(DEFAULT_REPO, 42, 'hi')],
      [
        'retriggerIssue',
        retriggerIssueLib,
        () => retriggerIssue(DEFAULT_REPO, 42, DISPATCH_ID, 'note'),
      ],
      [
        'dispatchUnstickPrs',
        dispatchUnstickPrsLib,
        () => dispatchUnstickPrs('context', DEFAULT_REPO),
      ],
    ] as const)(
      '%s marks a refused operator token as repairable by re-authorization',
      async (_name, lib, run) => {
        (lib as Mock).mockRejectedValue(new GithubReauthRequiredError());

        await expect(run()).resolves.toEqual({
          ok: false,
          message: 'GitHub authorization failed. Sign out and sign in again.',
          reauth: true,
        });
      },
    );

    it('does not offer re-authorization for an unrelated 401', async () => {
      (postComment as Mock).mockRejectedValue(
        new ActionError('Authenticated GitHub login is required', 401),
      );

      await expect(replyToItem(DEFAULT_REPO, 42, 'hi')).resolves.toEqual({
        ok: false,
        message: 'Authenticated GitHub login is required',
      });
    });

    it('retriggerIssue returns { ok: false, message } instead of throwing', async () => {
      (retriggerIssueLib as Mock).mockRejectedValue(
        new ActionError(
          'Issue does not carry the claude label; nothing to retrigger',
          400,
        ),
      );

      await expect(
        retriggerIssue(DEFAULT_REPO, 42, DISPATCH_ID),
      ).resolves.toEqual({
        ok: false,
        message: 'Issue does not carry the claude label; nothing to retrigger',
      });
    });

    it('rebasePr returns { ok: false, message } instead of throwing', async () => {
      (updatePrBranch as Mock).mockRejectedValue(
        new ActionError('Merge conflict', 422),
      );

      await expect(rebasePr(DEFAULT_REPO, 42)).resolves.toEqual({
        ok: false,
        message: 'Merge conflict',
      });
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('falls back to a generic message for a non-Error, non-GitHub rejection', async () => {
      (approveAndMergePr as Mock).mockRejectedValue('boom');

      await expect(mergePr(DEFAULT_REPO, 42)).resolves.toEqual({
        ok: false,
        message: 'Unexpected error',
      });
    });

    it('dispatchUnstickPrs returns { ok: false, message } instead of throwing', async () => {
      (dispatchUnstickPrsLib as Mock).mockRejectedValue(
        Object.assign(new Error('Forbidden'), {
          status: 403,
          response: { data: { message: 'Resource not accessible' } },
        }),
      );

      await expect(
        dispatchUnstickPrs(undefined, DEFAULT_REPO),
      ).resolves.toEqual({
        ok: false,
        message: 'Resource not accessible',
      });
    });

    it('closeIssue returns { ok: false, message } instead of throwing', async () => {
      (closeIssueLib as Mock).mockRejectedValue(
        new ActionError('Issue not found', 404),
      );

      await expect(closeIssue(DEFAULT_REPO, 2709)).resolves.toEqual({
        ok: false,
        message: 'Issue not found',
      });
    });

    it('updateIssueContent returns { ok: false, message } instead of throwing', async () => {
      (updateIssueContentLib as Mock).mockRejectedValue(
        new ActionError('Validation Failed', 422),
      );

      await expect(
        updateIssueContent(DEFAULT_REPO, 2709, {
          title: 'Updated title',
          body: 'Updated body',
        }),
      ).resolves.toEqual({
        ok: false,
        message: 'Validation Failed',
      });
    });

    it('clearHumanNeeded returns { ok: false, message } instead of throwing', async () => {
      (clearNeedsHumanLabel as Mock).mockRejectedValue(
        new ActionError('Unexpected error', 500),
      );

      await expect(clearHumanNeeded(DEFAULT_REPO, 2709)).resolves.toEqual({
        ok: false,
        message: 'Unexpected error',
      });
    });
  });

  describe('when the underlying call succeeds', () => {
    it('mergePr returns { ok: true } and revalidates', async () => {
      (approveAndMergePr as Mock).mockResolvedValue(undefined);

      await expect(mergePr(DEFAULT_REPO, 42)).resolves.toEqual({ ok: true });
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('rebasePr returns { ok: true } and revalidates', async () => {
      (updatePrBranch as Mock).mockResolvedValue(undefined);

      await expect(rebasePr(DEFAULT_REPO, 42)).resolves.toEqual({ ok: true });
      expect(updatePrBranch).toHaveBeenCalledWith(DEFAULT_REPO, 42);
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('approveAndRebase returns { ok: true } and revalidates', async () => {
      (approveAndRebasePr as Mock).mockResolvedValue(undefined);

      await expect(approveAndRebase(DEFAULT_REPO, 42)).resolves.toEqual({
        ok: true,
      });
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('replyToItem reports a comment that dispatched nobody, and revalidates', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: false,
      });

      await expect(replyToItem(DEFAULT_REPO, 42, 'hi')).resolves.toEqual({
        ok: true,
        dispatched: false,
        note: 'No agent assigned - posted as a comment only',
      });
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('reports a posted reply as success with a dispatch failure warning', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: false,
        dispatchWarning: 'dispatch-failed',
        retryCommentId: 123,
      });

      await expect(
        replyToItem(DEFAULT_REPO, 42, 'hi', 'claude', { resume: false }),
      ).resolves.toEqual({
        ok: true,
        dispatched: false,
        warning: true,
        retry: { commentId: 123, pipeline: 'claude', resume: false },
        note: 'Reply posted, but dispatch failed. Use Retry dispatch to send the posted reply without posting it again.',
      });
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('authenticates and retries the saved comment without posting', async () => {
      (retryPostedComment as Mock).mockResolvedValue({ dispatched: true });
      await expect(
        retryReplyToItem(DEFAULT_REPO, 42, 123, 'codex'),
      ).resolves.toEqual({ ok: true, note: 'Dispatched codex' });
      expect(retryPostedComment).toHaveBeenCalledWith(
        DEFAULT_REPO,
        42,
        123,
        'jlapenna',
        'codex',
        {},
      );
      expect(postComment).not.toHaveBeenCalled();
    });

    it('preserves the assignment failure warning after retry admission succeeds', async () => {
      (retryPostedComment as Mock).mockResolvedValue({
        dispatched: true,
        dispatchWarning: 'assignment-update-failed',
      });
      await expect(
        retryReplyToItem(DEFAULT_REPO, 42, 123, 'codex'),
      ).resolves.toEqual({
        ok: true,
        warning: true,
        note: 'Agent dispatched, but updating the GitHub assignment failed.',
      });
    });

    it('reports admitted dispatch when only GitHub assignment labeling fails', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: true,
        dispatchWarning: 'assignment-update-failed',
      });

      await expect(
        replyToItem(DEFAULT_REPO, 42, 'hi', 'claude'),
      ).resolves.toEqual({
        ok: true,
        dispatched: true,
        warning: true,
        note: 'Reply posted and agent dispatched, but updating the GitHub assignment failed.',
      });
    });

    it('replyToItem names the pipeline it dispatched', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: true,
      });

      await expect(
        replyToItem(DEFAULT_REPO, 42, 'hi', 'codex'),
      ).resolves.toEqual({
        ok: true,
        dispatched: true,
        note: 'Dispatched codex',
      });
    });

    it('replyToItem forwards the authenticated actor and explicit assignment', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: true,
      });

      await replyToItem(DEFAULT_REPO, 42, 'hi', 'codex');

      expect(postComment).toHaveBeenCalledWith(
        DEFAULT_REPO,
        42,
        'hi',
        { login: 'jlapenna', githubToken: 'operator-token' },
        'codex',
        {},
      );
    });

    it('replyToItem posts with the renewed operator token when the session token had expired', async () => {
      const renewed = { user: { login: 'jlapenna', isAdmin: true } };
      (withFreshGithubAccessToken as Mock).mockResolvedValueOnce(renewed);
      (githubAccessTokenFor as Mock).mockImplementationOnce(
        (session: unknown) =>
          session === renewed ? 'renewed-token' : 'expired-token',
      );
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: false,
      });

      await replyToItem(DEFAULT_REPO, 42, 'hi');

      expect((postComment as Mock).mock.calls[0]?.[3]).toEqual({
        login: 'jlapenna',
        githubToken: 'renewed-token',
      });
    });

    it('replyToItem forwards when the operator token was issued, for rejection telemetry', async () => {
      (githubAccessTokenIssuedAtFor as Mock).mockReturnValueOnce(
        1_700_000_000_000,
      );
      (postComment as Mock).mockResolvedValue({
        url: 'https://x',
        dispatched: false,
      });

      await replyToItem(DEFAULT_REPO, 42, 'hi');

      expect((postComment as Mock).mock.calls[0]?.[3]).toEqual({
        login: 'jlapenna',
        githubToken: 'operator-token',
        githubTokenIssuedAt: 1_700_000_000_000,
      });
    });

    it('replyToItem forwards a hand-off and explains a requested provider handoff', async () => {
      (postComment as Mock).mockResolvedValue({
        url: 'https://github.test/c',
        dispatched: false,
        dispatchWarning: 'provider-handoff-requested',
      });

      const result = await replyToItem(DEFAULT_REPO, 42, 'hi', 'codex', {
        handoff: true,
      });

      expect(postComment).toHaveBeenCalledWith(
        DEFAULT_REPO,
        42,
        'hi',
        { login: 'jlapenna', githubToken: 'operator-token' },
        'codex',
        { handoff: true },
      );
      expect(result).toMatchObject({
        ok: true,
        dispatched: false,
        warning: true,
        note: expect.stringContaining('codex label applied as you'),
      });
    });

    it('retriggerIssue forwards the note to retriggerIssueLib', async () => {
      (retriggerIssueLib as Mock).mockResolvedValue(undefined);

      await expect(
        retriggerIssue(DEFAULT_REPO, 42, DISPATCH_ID, 'try again', {
          resume: false,
        }),
      ).resolves.toEqual({
        ok: true,
      });
      expect(retriggerIssueLib).toHaveBeenCalledWith(
        DEFAULT_REPO,
        42,
        DISPATCH_ID,
        { login: 'jlapenna', githubToken: 'operator-token' },
        'try again',
        { resume: false },
      );
    });

    it('dispatchUnstickPrs returns { ok: true } and forwards the context', async () => {
      (dispatchUnstickPrsLib as Mock).mockResolvedValue(undefined);

      await expect(
        dispatchUnstickPrs('PR #123 stuck', DEFAULT_REPO),
      ).resolves.toEqual({
        ok: true,
      });
      expect(dispatchUnstickPrsLib).toHaveBeenCalledWith(
        'PR #123 stuck',
        DEFAULT_REPO,
        { login: 'jlapenna', githubToken: 'operator-token' },
      );
    });

    it('closeIssue returns { ok: true } and revalidates', async () => {
      (closeIssueLib as Mock).mockResolvedValue(undefined);

      await expect(closeIssue(DEFAULT_REPO, 2709)).resolves.toEqual({
        ok: true,
      });
      expect(closeIssueLib).toHaveBeenCalledWith(DEFAULT_REPO, 2709);
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('updateIssueContent returns { ok: true } and revalidates', async () => {
      (updateIssueContentLib as Mock).mockResolvedValue(undefined);
      const content = { title: 'Updated title', body: 'Updated body' };

      await expect(
        updateIssueContent(DEFAULT_REPO, 2709, content),
      ).resolves.toEqual({ ok: true });
      expect(updateIssueContentLib).toHaveBeenCalledWith(
        DEFAULT_REPO,
        2709,
        content,
      );
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });

    it('clearHumanNeeded returns { ok: true } and revalidates', async () => {
      (clearNeedsHumanLabel as Mock).mockResolvedValue(undefined);

      await expect(clearHumanNeeded(DEFAULT_REPO, 2709)).resolves.toEqual({
        ok: true,
      });
      expect(clearNeedsHumanLabel).toHaveBeenCalledWith(DEFAULT_REPO, 2709);
      expect(revalidatePath).toHaveBeenCalledWith('/');
    });
  });

  describe('refreshGithubSignIn', () => {
    it('re-authorizes with GitHub and returns to the page the operator was on', async () => {
      await refreshGithubSignIn('/inbox?item=jlapenna%2Fhomelab%2342');

      expect(signIn).toHaveBeenCalledWith('github', {
        redirectTo: '/inbox?item=jlapenna%2Fhomelab%2342',
      });
    });

    it.each([
      'https://evil.example/inbox',
      '//evil.example/inbox',
      '/\\evil.example',
      '/\t/evil.example',
      'inbox',
      '',
    ])('never returns the browser off this console (%j)', async (returnTo) => {
      await refreshGithubSignIn(returnTo);

      expect(signIn).toHaveBeenCalledWith('github', { redirectTo: '/' });
    });
  });

  describe('dispatchUnstickPrs repo scoping', () => {
    it('forwards a watched repo resolved against the config', async () => {
      (dispatchUnstickPrsLib as Mock).mockResolvedValue(undefined);

      await expect(
        dispatchUnstickPrs('stuck #42', {
          owner: DEFAULT_REPO.owner,
          name: DEFAULT_REPO.name,
        }),
      ).resolves.toEqual({ ok: true });
      expect(dispatchUnstickPrsLib).toHaveBeenCalledWith(
        'stuck #42',
        expect.objectContaining({
          owner: DEFAULT_REPO.owner,
          name: DEFAULT_REPO.name,
        }),
        { login: 'jlapenna', githubToken: 'operator-token' },
      );
    });
  });

  // Security-critical (see the resolveWatchedRepo doc comment in
  // github-client.ts): Server Action arguments are client-controlled at the
  // HTTP boundary regardless of their TS signature, so a client-supplied
  // repo outside the configured watched list must be rejected server-side
  // rather than trusted straight through to the GitHub client.
  describe('repo validation rejects an unwatched repo', () => {
    const UNWATCHED_REPO = { owner: 'someone-elses', name: 'private-repo' };

    it('mergePr rejects without calling approveAndMergePr', async () => {
      const result = await mergePr(UNWATCHED_REPO, 42);
      expect(result).toEqual({
        ok: false,
        message: 'someone-elses/private-repo is not a watched repo',
      });
      expect(approveAndMergePr).not.toHaveBeenCalled();
    });

    it('rebasePr rejects without calling updatePrBranch', async () => {
      const result = await rebasePr(UNWATCHED_REPO, 42);
      expect(result).toEqual({
        ok: false,
        message: 'someone-elses/private-repo is not a watched repo',
      });
      expect(updatePrBranch).not.toHaveBeenCalled();
    });

    it('approveAndRebase rejects without calling approveAndRebasePr', async () => {
      const result = await approveAndRebase(UNWATCHED_REPO, 42);
      expect(result).toEqual({
        ok: false,
        message: 'someone-elses/private-repo is not a watched repo',
      });
      expect(approveAndRebasePr).not.toHaveBeenCalled();
    });

    it('replyToItem rejects without calling postComment', async () => {
      const result = await replyToItem(UNWATCHED_REPO, 42, 'hi');
      expect(result.ok).toBe(false);
      expect(postComment).not.toHaveBeenCalled();
    });

    it('retriggerIssue rejects without calling retriggerIssueLib', async () => {
      const result = await retriggerIssue(UNWATCHED_REPO, 42, DISPATCH_ID);
      expect(result.ok).toBe(false);
      expect(retriggerIssueLib).not.toHaveBeenCalled();
    });

    it('dispatchUnstickPrs rejects without calling the lib', async () => {
      const result = await dispatchUnstickPrs('ctx', UNWATCHED_REPO);
      expect(result.ok).toBe(false);
      expect(dispatchUnstickPrsLib).not.toHaveBeenCalled();
    });

    it('closeIssue rejects without calling closeIssueLib', async () => {
      const result = await closeIssue(UNWATCHED_REPO, 2709);
      expect(result.ok).toBe(false);
      expect(closeIssueLib).not.toHaveBeenCalled();
    });

    it('updateIssueContent rejects without calling the lib', async () => {
      const result = await updateIssueContent(UNWATCHED_REPO, 2709, {
        title: 'Updated title',
        body: 'Updated body',
      });
      expect(result.ok).toBe(false);
      expect(updateIssueContentLib).not.toHaveBeenCalled();
    });

    it('clearHumanNeeded rejects without calling clearNeedsHumanLabel', async () => {
      const result = await clearHumanNeeded(UNWATCHED_REPO, 2709);
      expect(result.ok).toBe(false);
      expect(clearNeedsHumanLabel).not.toHaveBeenCalled();
    });
  });

  describe('when the caller is not an admin', () => {
    beforeEach(() => {
      (auth as Mock).mockResolvedValue({
        user: { id: 'not-admin', isAdmin: false },
      });
    });

    it('rejects (does not silently return a result)', async () => {
      await expect(mergePr(DEFAULT_REPO, 42)).rejects.toThrow();
      expect(approveAndMergePr).not.toHaveBeenCalled();
    });

    it('rejects approveAndRebase too (does not silently return a result)', async () => {
      await expect(approveAndRebase(DEFAULT_REPO, 42)).rejects.toThrow();
      expect(approveAndRebasePr).not.toHaveBeenCalled();
    });
  });
});
