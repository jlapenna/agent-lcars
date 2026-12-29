import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../lib/action-items';
import { localAgentCommand } from '../lib/local-agent-prompt';
import type { PrimaryAction } from '../lib/primary-action';
import { ActionItemCard } from './action-item-card';
import {
  answerGithubDecision,
  refreshGithubSignIn,
  replyToItem,
} from './actions';
import { renderCardMarkdown } from './render-card-markdown';

// actions.ts is 'use server' and pulls in auth/firestore/GitHub client -
// out of scope here, matching the pattern in action-items-board.test.tsx.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('./actions', () => ({
  answerGithubDecision: vi.fn(),
  mergePr: vi.fn(),
  approveAndRebase: vi.fn(),
  replyToItem: vi.fn(),
  dispatchUnstickPrs: vi.fn(),
  refreshGithubSignIn: vi.fn(),
}));
vi.mock('./retrigger-button', () => ({
  // #1183: RetriggerButton no longer takes a `pipeline` prop - the
  // orchestrator resolves the dispatch pipeline itself from the task's own
  // run history (see backend-actions.ts's retriggerIssue).
  RetriggerButton: () => <div data-testid="retrigger-button" />,
}));
// react-markdown/remark-gfm are ESM-only (unified ecosystem) - stubbed here
// rather than added to the jest.config esmModules allowlist, matching the
// existing pattern in artifact-viewer.test.tsx.
vi.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => (
    <div data-testid="markdown-stub">{children}</div>
  ),
}));
vi.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

function makeItem(overrides: Partial<ActionItem> = {}): ActionItem {
  return {
    kind: 'issue',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    number: 1,
    title: 'Fix the thing',
    url: 'https://github.com/supersprinklesracing/sprinkles/issues/1',
    updatedAt: '2026-07-07T00:00:00Z',
    actionTypes: [],
    labels: [],
    assigneeLogins: [],
    ...overrides,
  };
}

function renderCard(
  item: ActionItem,
  primaryAction?: PrimaryAction,
  multiRepo?: boolean,
) {
  render(
    <MantineProvider>
      <ActionItemCard
        {...renderCardMarkdown({ item, primaryAction })}
        multiRepo={multiRepo}
      />
    </MantineProvider>,
  );
}

describe('ActionItemCard', () => {
  it('posts the selected option as the operator reply in one click', async () => {
    vi.mocked(answerGithubDecision).mockResolvedValueOnce({
      ok: true,
      note: 'Reply admitted',
    });
    const item = makeItem({
      actionTypes: ['needs-human'],
      humanDecision: {
        ask: 'Choose a retention policy.',
        runId: 'supersprinklesracing/sprinkles#1/r1',
        choices: [
          { kind: 'option', label: 'Keep 30 days' },
          { kind: 'option', label: 'Keep 90 days' },
        ],
      },
      lastCommentBody: 'The run finished.',
    });
    renderCard(item);
    const selected = screen.getByRole('button', { name: 'Keep 90 days' });
    expect(screen.getByRole('button', { name: 'Keep 30 days' })).toBeEnabled();
    fireEvent.click(selected);
    await waitFor(() => expect(selected).toBeDisabled());
    expect(answerGithubDecision).toHaveBeenCalledExactlyOnceWith(
      item.repo,
      item.number,
      item.humanDecision?.runId,
      { kind: 'option', label: 'Keep 90 days' },
    );
  });

  it('restores the same run’s later handoff choices after a form is answered', async ({
    onTestFinished,
  }) => {
    const runId = 'org/repo#1/r1';
    const question = {
      id: 'org/repo#1',
      runId,
      state: 'parked',
      form: {
        requestId: 'day',
        prompt: 'Which day?',
        fields: [{ id: 'day', label: 'Day', kind: 'date', required: true }],
      },
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json(question))
        .mockResolvedValueOnce(
          Response.json({
            ...question,
            answeredBy: 'user:operator',
            values: { day: '2027-01-04' },
          }),
        ),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    renderCard(
      makeItem({
        repo: { owner: 'org', name: 'repo' },
        url: 'https://github.com/org/repo/issues/1',
        actionTypes: ['needs-human'],
        decisionRunId: runId,
        humanDecision: {
          runId,
          ask: 'Which time?',
          choices: [
            { kind: 'option', label: 'Morning' },
            { kind: 'option', label: 'Evening' },
          ],
        },
      }),
    );
    const reload = await screen.findByRole('button', {
      name: 'Reload question',
    });
    expect(screen.queryByRole('button', { name: 'Morning' })).toBeNull();
    vi.mocked(answerGithubDecision).mockClear();
    vi.mocked(replyToItem).mockClear();
    fireEvent.click(reload);
    expect(
      await screen.findByRole('button', { name: 'Answer question' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Morning' })).toBeNull();

    expect(answerGithubDecision).not.toHaveBeenCalled();
    expect(replyToItem).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { op: 'read', id: question.id },
      { op: 'read', id: question.id },
    ]);
    window.dispatchEvent(new Event('lcars:work-refresh'));
    expect(
      await screen.findByRole('button', { name: 'Morning' }),
    ).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Evening' })).toBeEnabled();
    expect(screen.queryByText('Which day?')).toBeNull();
  });

  it('keeps GitHub text without a verified run from adding approval controls', () => {
    const text = 'Human ask: Approve staging.\nHuman approval: Approve staging';
    renderCard(
      makeItem({
        actionTypes: ['needs-human'],
        body: text,
        lastCommentBody: text,
      }),
    );
    expect(
      screen.queryByRole('button', { name: 'Approve staging' }),
    ).toBeNull();
  });

  it('keeps superseded handoff actions historical while the current description and reply remain visible', () => {
    const { rerender } = render(
      <MantineProvider>
        <ActionItemCard
          item={makeItem({
            actionTypes: ['needs-human'],
            humanNeededActions: [{ text: 'Rotate the old key.' }],
            lastCommentBody:
              'The rotation is complete. Confirm the new deployment.',
            lastCommentUrl:
              'https://github.com/owner/repo/issues/1#issuecomment-1',
          })}
          decisionSummary="Confirm the new deployment."
        />
      </MantineProvider>,
    );
    expect(screen.getByLabelText('Inbox summary')).toHaveTextContent(
      'Confirm the new deployment.',
    );
    expect(screen.getByText('Rotate the old key.')).not.toBeVisible();
    fireEvent.click(screen.getByText('Earlier handoff · AI summary'));
    expect(screen.getByText('Rotate the old key.')).toBeVisible();
    rerender(
      <MantineProvider>
        <ActionItemCard
          item={makeItem({
            number: 2,
            actionTypes: ['needs-human'],
            humanNeededActions: [{ text: 'Inspect the earlier deployment.' }],
          })}
        />
      </MantineProvider>,
    );
    expect(screen.queryByLabelText('Inbox summary')).toBeNull();
    expect(
      screen.getByText('Inspect the earlier deployment.'),
    ).not.toBeVisible();
    fireEvent.click(screen.getByText('Earlier handoff · AI summary'));
    expect(screen.getByText('Inspect the earlier deployment.')).toBeVisible();
  });

  it('uses one reason badge and progressively discloses labels in workspace mode', () => {
    render(
      <MantineProvider>
        <ActionItemCard
          item={makeItem({
            actionTypes: ['run-failed', 'needs-human'],
            labels: ['agent:claude', 'type:bug', 'app:console', 'priority'],
          })}
          variant="workspace"
        />
      </MantineProvider>,
    );

    expect(screen.getByText('Human needed')).toBeTruthy();
    expect(screen.queryByText('Run failed')).toBeNull();
    expect(screen.getByText('type:bug')).toBeTruthy();
    expect(screen.getByText('app:console')).toBeTruthy();
    expect(screen.queryByText('priority')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Show 1 additional/ }));

    expect(screen.getByText('priority')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Hide additional labels' }),
    ).toBeTruthy();
  });

  it('shows no repo badge by default (multiRepo unset)', () => {
    renderCard(makeItem());
    expect(screen.queryByTestId('repo-badge')).toBeNull();
  });

  it('shows the repo badge when multiRepo is true', () => {
    renderCard(
      makeItem({ repo: { owner: 'org-a', name: 'repo-a' } }),
      undefined,
      true,
    );
    const badge = screen.getByTestId('repo-badge');
    expect(badge.textContent).toBe('org-a/repo-a');
  });

  it('shows the configured alias instead of owner/name', () => {
    renderCard(
      makeItem({
        repo: { owner: 'org-a', name: 'repo-a', alias: 'Repo A' },
      }),
      undefined,
      true,
    );
    const badge = screen.getByTestId('repo-badge');
    expect(badge.textContent).toBe('Repo A');
  });

  it('keeps the header row wrapping instead of squeezing the title next to badges', () => {
    renderCard(
      makeItem({
        title: 'A title that should stay readable next to several badges',
        actionTypes: [
          'needs-human',
          'run-failed',
          'review-requested',
          'post-deploy-action',
        ],
      }),
    );

    const title = screen.getByRole('link', {
      name: /A title that should stay readable next to several badges/,
    });
    // The header Group must not force the title and badge row onto a
    // single non-wrapping line - that's what squeezes the title down to a
    // sliver when several action-type badges are present (#2745).
    const headerRow = title.closest('[class*="Group-root"]');
    expect(headerRow?.getAttribute('style')).not.toContain(
      '--group-wrap: nowrap',
    );

    for (const label of [
      'Human needed',
      'Run failed',
      'Review requested',
      'Post-deploy action',
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('keeps Approve & Merge clickable when blocked only on the pending approval this button submits (#2751)', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        draft: false,
        mergeableState: 'blocked',
      }),
      { kind: 'approve-merge' },
    );

    const button = screen.getByRole('button', {
      name: 'Approve & Merge',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByText(/Blocked/)).toBeNull();
  });

  it('disables Approve & Merge on real merge conflicts', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        draft: false,
        mergeableState: 'dirty',
      }),
      { kind: 'approve-merge' },
    );

    const button = screen.getByRole('button', {
      name: 'Approve & Merge',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Merge conflicts/)).toBeTruthy();
  });

  it('disables Approve & Merge while required checks are still running', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        draft: false,
        mergeableState: 'blocked',
        ciRunning: true,
      }),
      { kind: 'approve-merge' },
    );

    const button = screen.getByRole('button', {
      name: 'Approve & Merge',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('offers Approve & Rebase (not Approve & Merge) when the PR is behind base', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        draft: false,
        mergeableState: 'behind',
      }),
      { kind: 'approve-rebase' },
    );

    const button = screen.getByRole('button', {
      name: 'Approve & Rebase',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(
      screen.queryByRole('button', { name: 'Approve & Merge' }),
    ).toBeNull();
  });

  it('disables Approve & Rebase on a draft', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        draft: true,
        mergeableState: 'behind',
      }),
      { kind: 'approve-rebase' },
    );

    const button = screen.getByRole('button', {
      name: 'Approve & Rebase',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('shows the unresolved review-thread count badge when threads remain open', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        mergeableState: 'blocked',
        unresolvedReviewThreadCount: 3,
      }),
    );

    expect(screen.getByText('3 unresolved review threads')).toBeTruthy();
  });

  it('omits the thread-count badge for a PR whose warning is a behind base', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
        mergeableState: 'behind',
      }),
      { kind: 'approve-rebase' },
    );

    expect(screen.queryByText(/unresolved review thread/)).toBeNull();
  });

  it('shows the unresolved review-thread badge in workspace mode too', () => {
    render(
      <MantineProvider>
        <ActionItemCard
          item={makeItem({
            kind: 'pr',
            actionTypes: ['needs-human'],
            mergeableState: 'blocked',
            unresolvedReviewThreadCount: 1,
          })}
          variant="workspace"
        />
      </MantineProvider>,
    );

    expect(screen.getByText('1 unresolved review thread')).toBeTruthy();
  });

  it('offers a per-card Unstick button on a PR with a failed run', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        number: 42,
        title: 'Add the widget',
        actionTypes: ['run-failed'],
      }),
    );

    expect(screen.getByRole('button', { name: 'Unstick' })).toBeTruthy();
  });

  it('omits the Unstick button when the PR has no failed run', () => {
    renderCard(
      makeItem({
        kind: 'pr',
        actionTypes: ['review-requested'],
      }),
    );

    expect(screen.queryByRole('button', { name: 'Unstick' })).toBeNull();
  });

  it('omits the Unstick button on issues even with run-failed set', () => {
    renderCard(
      makeItem({
        kind: 'issue',
        actionTypes: ['run-failed'],
      }),
    );

    expect(screen.queryByRole('button', { name: 'Unstick' })).toBeNull();
  });

  describe('retrigger + reply pipeline routing (#3012)', () => {
    it('offers Retrigger for a claude-labeled issue', () => {
      renderCard(makeItem({ kind: 'issue', labels: ['agent:claude'] }));

      expect(screen.getByTestId('retrigger-button')).toBeTruthy();
    });

    it('offers Retrigger for an opencode-only issue', () => {
      renderCard(makeItem({ kind: 'issue', labels: ['agent:opencode'] }));

      expect(screen.getByTestId('retrigger-button')).toBeTruthy();
    });

    it('omits Retrigger when an issue carries contradictory agent labels', () => {
      renderCard(
        makeItem({
          kind: 'issue',
          labels: ['agent:claude', 'agent:opencode'],
        }),
      );

      expect(screen.queryByTestId('retrigger-button')).toBeNull();
    });

    it('omits Retrigger for an issue with neither pipeline label', () => {
      renderCard(makeItem({ kind: 'issue', labels: ['status:needs-human'] }));

      expect(screen.queryByTestId('retrigger-button')).toBeNull();
    });

    it('omits Retrigger for a PR even with the claude label (issues only)', () => {
      renderCard(makeItem({ kind: 'pr', labels: ['agent:claude'] }));

      expect(screen.queryByTestId('retrigger-button')).toBeNull();
    });

    it('names the assigned opencode agent before posting', () => {
      renderCard(
        makeItem({ labels: ['agent:opencode'] }),
        { kind: 'reply' }, // opens the reply input
      );

      expect(
        screen.getByRole('button', { name: 'Post and hand off to opencode' }),
      ).toBeDisabled();
    });

    it('offers an unlabeled PR to an agent and marks the choice as a hand-off', async () => {
      vi.mocked(replyToItem).mockResolvedValue({ ok: true });
      const item = makeItem({ kind: 'pr', labels: [] });
      renderCard(item, { kind: 'reply' });

      fireEvent.click(screen.getByText('@claude'));
      expect(
        screen.queryByRole('checkbox', { name: /Start a new session/ }),
      ).toBeNull();
      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        {
          target: { value: 'Fix the failing E2E checks' },
        },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to claude' }),
      );

      await waitFor(() => {
        expect(replyToItem).toHaveBeenCalledWith(
          item.repo,
          item.number,
          'Fix the failing E2E checks',
          'claude',
          { handoff: true },
        );
      });
    });

    it('uses a review label as the explicit direct-reply assignment', async () => {
      vi.mocked(replyToItem).mockResolvedValue({ ok: true });
      const item = makeItem({
        kind: 'pr',
        labels: ['review:codex'],
      });
      renderCard(item, { kind: 'reply' });

      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        {
          target: { value: 'Please address this' },
        },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to codex' }),
      );

      await waitFor(() => {
        expect(replyToItem).toHaveBeenCalledWith(
          item.repo,
          item.number,
          'Please address this',
          'codex',
          { handoff: false },
        );
      });
    });

    it('offers comment only when no agent is selected', () => {
      renderCard(makeItem({ labels: [] }), { kind: 'reply' });

      expect(
        screen.getByRole('button', { name: 'Post comment' }),
      ).toBeDisabled();
    });
  });

  // GitHub invalidates the operator's user token on its own schedule. The
  // card renews it and finishes the reply; it never asks for a sign-out
  // unless a fresh token is refused too.
  describe('reply refused for a stale GitHub token', () => {
    const REFUSED = {
      ok: false as const,
      message:
        'GitHub authorization failed. Sign out and sign in again, then retry.',
      reauth: true as const,
    };

    beforeEach(() => {
      window.sessionStorage.clear();
      vi.mocked(replyToItem).mockReset();
      vi.mocked(refreshGithubSignIn).mockReset().mockResolvedValue(undefined);
    });

    it('re-authorizes with GitHub and keeps the reply instead of showing the sign-out prompt', async () => {
      vi.mocked(replyToItem).mockResolvedValue(REFUSED);
      renderCard(makeItem({ kind: 'pr', labels: [] }), { kind: 'reply' });

      fireEvent.click(screen.getByText('@claude'));
      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        {
          target: { value: 'Fix the failing E2E checks' },
        },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to claude' }),
      );

      await waitFor(() => expect(refreshGithubSignIn).toHaveBeenCalledOnce());
      expect(screen.queryByText(/Sign out and sign in again/)).toBeNull();
      expect(
        (
          screen.getByRole('textbox', {
            name: 'GitHub comment',
          }) as HTMLInputElement
        ).value,
      ).toBe('Fix the failing E2E checks');
    });

    it('sends the refused reply, with its hand-off choice, once back from GitHub', async () => {
      vi.mocked(replyToItem).mockResolvedValueOnce(REFUSED);
      const item = makeItem({ kind: 'issue', labels: [] });
      const first = render(
        <MantineProvider>
          <ActionItemCard
            {...renderCardMarkdown({ item, primaryAction: { kind: 'reply' } })}
          />
        </MantineProvider>,
      );
      expect(
        screen.queryByRole('checkbox', { name: /Start a new session/ }),
      ).toBeNull();
      fireEvent.click(screen.getByText('@claude'));
      fireEvent.click(
        screen.getByRole('checkbox', { name: /Start a new session/ }),
      );
      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        {
          target: { value: 'Fix the failing E2E checks' },
        },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to claude' }),
      );
      await waitFor(() => expect(refreshGithubSignIn).toHaveBeenCalledOnce());

      // The round trip is a full navigation: the page loads again.
      first.unmount();
      vi.mocked(replyToItem).mockResolvedValue({
        ok: true,
        dispatched: true,
        note: 'Dispatched claude',
      });
      renderCard(item, { kind: 'reply' });

      await waitFor(() => expect(replyToItem).toHaveBeenCalledTimes(2));
      expect(replyToItem).toHaveBeenLastCalledWith(
        item.repo,
        item.number,
        'Fix the failing E2E checks',
        'claude',
        { handoff: true, resume: false },
      );
      // Sent exactly once: a later render of the same card finds nothing.
      renderCard(item, { kind: 'reply' });
      await waitFor(() =>
        expect(
          screen.getAllByRole('textbox', { name: 'GitHub comment' }),
        ).toHaveLength(2),
      );
      expect(replyToItem).toHaveBeenCalledTimes(2);
    });

    it('shows the sign-out prompt when a freshly issued token is refused too', async () => {
      vi.mocked(replyToItem).mockResolvedValue(REFUSED);
      const item = makeItem({ kind: 'pr', labels: [] });
      const first = render(
        <MantineProvider>
          <ActionItemCard
            {...renderCardMarkdown({ item, primaryAction: { kind: 'reply' } })}
          />
        </MantineProvider>,
      );
      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        {
          target: { value: 'Close this' },
        },
      );
      fireEvent.click(screen.getByRole('button', { name: 'Post comment' }));
      await waitFor(() => expect(refreshGithubSignIn).toHaveBeenCalledOnce());
      first.unmount();

      renderCard(item, { kind: 'reply' });

      expect(
        await screen.findByText(/Sign out and sign in again/),
      ).toBeTruthy();
      expect(refreshGithubSignIn).toHaveBeenCalledOnce();
      expect(
        (
          screen.getByRole('textbox', {
            name: 'GitHub comment',
          }) as HTMLInputElement
        ).value,
      ).toBe('Close this');
    });
  });

  describe('mute (#59)', () => {
    it('offers Snooze in the overflow menu when onToggleMute is passed, and calls it on click', async () => {
      const onToggleMute = vi.fn();
      render(
        <MantineProvider>
          <ActionItemCard item={makeItem()} onToggleMute={onToggleMute} />
        </MantineProvider>,
      );

      fireEvent.click(screen.getByRole('button', { name: /more actions/i }));
      fireEvent.click(await screen.findByText('Snooze'));

      expect(onToggleMute).toHaveBeenCalledTimes(1);
    });

    it('omits Snooze from the overflow menu when no onToggleMute is passed', async () => {
      renderCard(makeItem());

      fireEvent.click(screen.getByRole('button', { name: /more actions/i }));
      await screen.findByText('Close issue');

      expect(screen.queryByText('Snooze')).toBeNull();
    });
  });

  describe('silent-error diagnosis', () => {
    it('shows the silent-error badge and diagnosis text when both are set', () => {
      renderCard(
        makeItem({
          actionTypes: ['silent-error'],
          silentErrorDiagnosis:
            'GitHub reported success, but the session shows a failure signature or recorded essentially no work.',
        }),
      );

      expect(screen.getByText('Silent error')).toBeTruthy();
      expect(screen.getByTestId('silent-error-diagnosis')).toHaveTextContent(
        'GitHub reported success, but the session shows a failure signature or recorded essentially no work.',
      );
    });

    it('renders no diagnosis line when the item has none', () => {
      renderCard(makeItem({ actionTypes: [] }));

      expect(screen.queryByTestId('silent-error-diagnosis')).toBeNull();
    });
  });

  describe('last-comment preview', () => {
    it('renders the comment body through the markdown renderer (#171)', () => {
      renderCard(
        makeItem({
          lastCommentBody: '**bold** and a [link](https://example.com)',
          lastCommentUrl: 'https://github.com/o/r/issues/1#issuecomment-1',
        }),
      );

      expect(screen.getByTestId('markdown-stub').textContent).toBe(
        '**bold** and a [link](https://example.com)',
      );
    });

    it('renders nothing when the item has no last comment', () => {
      renderCard(makeItem());

      expect(screen.queryByTestId('markdown-stub')).toBeNull();
    });
  });

  // #949: the description preview reuses the same collapsible markdown
  // component as the last-comment preview above, so it needs its own
  // independent expand/collapse affordance instead of sharing state with it.
  describe('description preview', () => {
    it('renders the issue body through the markdown renderer', () => {
      renderCard(
        makeItem({
          body: '**bold** description with a [link](https://example.com)',
        }),
      );

      expect(screen.getByTestId('markdown-stub').textContent).toBe(
        '**bold** description with a [link](https://example.com)',
      );
    });

    it('renders nothing when the item has no description', () => {
      renderCard(makeItem({ body: '' }));

      expect(screen.queryByTestId('markdown-stub')).toBeNull();
    });

    it('renders both the description and the last comment independently', () => {
      const longBody = 'D'.repeat(500);
      const longComment = 'C'.repeat(500);
      renderCard(
        makeItem({
          body: longBody,
          lastCommentBody: longComment,
          lastCommentUrl: 'https://github.com/o/r/issues/1#issuecomment-1',
        }),
      );

      const stubs = screen.getAllByTestId('markdown-stub');
      expect(stubs.map((stub) => stub.textContent)).toEqual([
        longBody,
        longComment,
      ]);

      const [showDescription, showResponse] = screen.getAllByRole('button', {
        name: /Show full/,
      });
      expect(showDescription.textContent).toContain('Show full description');
      expect(showResponse.textContent).toContain('Show full response');

      // Expanding the description must not also expand the comment - each
      // preview owns its own collapsed/expanded state.
      fireEvent.click(showDescription);
      expect(screen.getByRole('button', { name: /Show less/ })).toBeTruthy();
      expect(
        screen.getByRole('button', { name: /Show full response/ }),
      ).toBeTruthy();
    });

    // #949 review: with both previews on the card, two "View on GitHub"
    // links with the same accessible name were indistinguishable to
    // assistive tech.
    it('gives the description and comment previews distinct accessible link names', () => {
      renderCard(
        makeItem({
          body: 'Some description text',
          lastCommentBody: 'Some comment text',
          lastCommentUrl: 'https://github.com/o/r/issues/1#issuecomment-1',
        }),
      );

      expect(
        screen.getByRole('link', { name: 'View description on GitHub ↗' }),
      ).toBeTruthy();
      expect(
        screen.getByRole('link', { name: 'View comment on GitHub ↗' }),
      ).toBeTruthy();
    });

    // #949 review: the Inbox detail pane reuses one ActionItemCard instance
    // across selections instead of remounting it per item (queue-workspace.tsx
    // renders it at a stable position with no `key`), so an expanded
    // description must not leak onto the next item selected.
    it('collapses on selecting a different item, even if the previous one was expanded', () => {
      const itemA = makeItem({ number: 1, body: 'D'.repeat(500) });
      const itemB = makeItem({ number: 2, body: 'E'.repeat(500) });

      const { rerender } = render(
        <MantineProvider>
          <ActionItemCard
            {...renderCardMarkdown({ item: itemA })}
            variant="workspace"
          />
        </MantineProvider>,
      );

      fireEvent.click(
        screen.getByRole('button', { name: /Show full description/ }),
      );
      expect(screen.getByRole('button', { name: /Show less/ })).toBeTruthy();

      rerender(
        <MantineProvider>
          <ActionItemCard
            {...renderCardMarkdown({ item: itemB })}
            variant="workspace"
          />
        </MantineProvider>,
      );

      expect(
        screen.getByRole('button', { name: /Show full description/ }),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Show less/ })).toBeNull();
    });
  });

  describe('local-agent prompt', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
      writeText.mockClear();
      Object.assign(navigator, { clipboard: { writeText } });
    });

    it('offers every supported pipeline and copies the chosen one’s prompt', async () => {
      const item = makeItem();
      renderCard(item);

      const group = screen.getByTestId('local-agent-prompt');
      expect(screen.getByText('Work locally:')).toBeTruthy();
      for (const name of ['Claude', 'Codex', 'OpenCode']) {
        expect(screen.getByRole('radio', { name })).toBeTruthy();
      }
      // Queried fresh each click, not saved from the first query: the
      // copy button's own label flips to "Prompt copied" after a click, so a
      // stale name-based query would miss it on the second round.
      const copyButton = () =>
        group.querySelector('button') as HTMLButtonElement;

      fireEvent.click(copyButton());
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          localAgentCommand('claude', item),
        ),
      );

      fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
      fireEvent.click(copyButton());
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          localAgentCommand('codex', item),
        ),
      );
    });

    it('renders nothing for a repo with no agent integration', () => {
      renderCard(
        makeItem({ repo: { owner: 'org-a', name: 'repo-a', agents: false } }),
      );
      expect(screen.queryByTestId('local-agent-prompt')).toBeNull();
    });
  });
});
