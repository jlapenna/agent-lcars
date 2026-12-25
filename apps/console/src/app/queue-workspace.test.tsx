import { MantineProvider } from '@mantine/core';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../lib/action-items';
import type { BoardCard } from './board-card';
import { readDecisionSnoozes, snoozeDecision } from './decision-snooze-actions';
import {
  type InboxCard,
  inboxCardSignature,
  type NativeDecisionCard,
  type SessionAttentionCard,
} from './inbox-card';
import {
  parseQueueFilter,
  parseQueueSort,
  queueSelectionHref,
  QueueWorkspace,
} from './queue-workspace';
import { sendSessionMessageAction } from './sessions/session-message-actions';

let mockSearch = 'repo=agent%2Flcars';
// Identity-stable per value, matching the real hook: useSearchParams only
// returns a new object when the URL actually changes, and the workspace's
// resync effect keys off that identity.
let cachedParams: [string, URLSearchParams] | undefined;
const mockReplace = vi.fn();
// Test run selection without waiting for the Markdown chunk.
vi.mock('./lazy-console-markdown', () => ({
  LazyConsoleMarkdown: ({ children }: { children: string }) => (
    <p>{children}</p>
  ),
}));
vi.mock('./decision-snooze-actions', () => ({
  readDecisionSnoozes: vi.fn().mockResolvedValue({ ok: true, entries: {} }),
  snoozeDecision: vi.fn().mockResolvedValue({ ok: true, entries: {} }),
  unsnoozeDecision: vi.fn().mockResolvedValue({ ok: true, entries: {} }),
}));
vi.mock('./sessions/session-message-actions', () => ({
  sendSessionMessageAction: vi
    .fn()
    .mockResolvedValue({ ok: true, messages: [] }),
  readSessionMessagesAction: vi.fn().mockResolvedValue([]),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => {
    if (!cachedParams || cachedParams[0] !== mockSearch) {
      cachedParams = [mockSearch, new URLSearchParams(mockSearch)];
    }
    return cachedParams[1];
  },
  useRouter: () => ({ replace: mockReplace, refresh: vi.fn() }),
}));

afterEach(() => {
  mockSearch = 'repo=agent%2Flcars';
  cachedParams = undefined;
  mockReplace.mockReset();
  vi.restoreAllMocks();
});
vi.mock('./action-item-card', () => ({
  ActionItemCard: ({
    item,
    trajectory,
  }: {
    item: ActionItem;
    trajectory?: ReactNode;
  }) => (
    <div data-testid="selected-detail">
      Detail #{item.number}
      {trajectory}
    </div>
  ),
}));
vi.mock('./item-overflow-menu', () => ({
  ItemOverflowMenu: ({ item }: { item: ActionItem }) => (
    <button aria-label={`More actions for #${item.number}`}>More</button>
  ),
}));
vi.mock('./quick-task-button', () => ({
  QuickTaskButton: () => <button>Quick task</button>,
}));
vi.mock('./refresh-button', () => ({
  RefreshButton: () => <button>Refresh</button>,
}));

function makeItem(overrides: Partial<ActionItem> = {}): ActionItem {
  return {
    kind: 'issue',
    repo: { owner: 'agent', name: 'lcars' },
    number: 249,
    title: 'Responsive Inbox',
    url: 'https://github.com/agent/lcars/issues/249',
    updatedAt: '2026-07-30T00:00:00Z',
    actionTypes: ['needs-human'],
    labels: [],
    assigneeLogins: [],
    ...overrides,
  };
}

function makeCard(overrides: Partial<ActionItem> = {}): BoardCard {
  return { item: makeItem(overrides) };
}

describe('GitHub snooze interruption', () => {
  it('ignores action order but resurfaces activity, classification, and CI changes', () => {
    const initial = makeCard({ actionTypes: ['needs-human', 'ci-failed'] });
    const signature = inboxCardSignature(initial);
    expect(
      inboxCardSignature(
        makeCard({ actionTypes: ['ci-failed', 'needs-human'] }),
      ),
    ).toBe(signature);
    for (const update of [
      { updatedAt: '2026-07-30T01:00:00Z' },
      { actionTypes: ['needs-human'] as ActionItem['actionTypes'] },
      { ciRunning: true },
    ])
      expect(
        inboxCardSignature({
          ...initial,
          item: { ...initial.item, ...update },
        }),
      ).not.toBe(signature);
  });
});

function renderWorkspace(
  cards: BoardCard[],
  selectedItemKey?: string,
  selectedCard?: BoardCard,
): ReturnType<typeof render> {
  return render(
    <MantineProvider>
      <QueueWorkspace
        cards={cards}
        selectedCard={selectedCard}
        selectedItemKey={selectedItemKey}
        watchedRepos={[{ owner: 'agent', name: 'lcars' }]}
      />
    </MantineProvider>,
  );
}

it('reloads recent messages when the same session parks on a new run', async () => {
  const fetchPreview = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ messages: [{ role: 'assistant', text: 'First park' }] }),
    )
    .mockResolvedValueOnce(
      Response.json({ messages: [{ role: 'assistant', text: 'Second park' }] }),
    );
  const cardForRun = (decisionRunId: string) => ({
    ...makeCard({ decisionRunId }),
    trajectorySessionId: 'resumed-session',
  });
  const first = cardForRun('first-run');
  const view = renderWorkspace([first], 'agent/lcars#249', first);
  expect(await screen.findByText('First park')).toBeInTheDocument();

  const second = cardForRun('second-run');
  view.rerender(
    <MantineProvider>
      <QueueWorkspace
        cards={[second]}
        selectedCard={second}
        selectedItemKey="agent/lcars#249"
        watchedRepos={[{ owner: 'agent', name: 'lcars' }]}
      />
    </MantineProvider>,
  );
  expect(await screen.findByText('Second park')).toBeInTheDocument();
  expect(fetchPreview.mock.calls.map(([url]) => url)).toEqual([
    '/api/sessions/resumed-session/transcript?view=recent-messages&runId=first-run',
    '/api/sessions/resumed-session/transcript?view=recent-messages&runId=second-run',
  ]);
  expect(screen.queryByText('First park')).toBeNull();
});

it('retries an unavailable preview when the same session publishes its archive', async () => {
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({
        messages: [{ role: 'assistant', text: 'Archived outcome' }],
      }),
    );
  const card = {
    ...makeCard({ decisionRunId: 'same-run' }),
    trajectorySessionId: 'same-session',
  };
  const selected = 'agent/lcars#249';
  const view = renderWorkspace([card], selected, card);
  expect(
    await screen.findByText('Recent messages are unavailable.'),
  ).toBeVisible();
  const ready = { ...card, trajectorySnapshotId: 'new-archive' };
  view.rerender(
    <MantineProvider>
      <QueueWorkspace
        cards={[ready]}
        selectedCard={ready}
        selectedItemKey={selected}
        watchedRepos={[{ owner: 'agent', name: 'lcars' }]}
      />
    </MantineProvider>,
  );
  expect(await screen.findByText('Archived outcome')).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
});

describe('queueSelectionHref', () => {
  it('adds an encoded item while preserving the repo filter', () => {
    expect(
      queueSelectionHref(
        'repo=agent-lcars%2Fconsole',
        'agent-lcars/console#249',
      ),
    ).toBe(
      '/inbox?repo=agent-lcars%2Fconsole&item=agent-lcars%2Fconsole%23249',
    );
  });

  it('removes only item when returning to the Inbox', () => {
    expect(
      queueSelectionHref(
        'repo=agent-lcars%2Fconsole&item=agent-lcars%2Fconsole%23249',
      ),
    ).toBe('/inbox?repo=agent-lcars%2Fconsole');
  });

  it('returns the root route when no filters remain', () => {
    expect(queueSelectionHref('item=agent-lcars%2Fconsole%23249')).toBe(
      '/inbox',
    );
  });
});

const nativeCard: NativeDecisionCard = {
  kind: 'decision',
  queued: true,
  canReply: true,
  work: {
    id: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G',
    anchor: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
    state: 'parked',
    createdAt: '2026-10-09T00:00:00Z',
    updatedAt: '2026-10-09T00:30:00Z',
    origin: { principal: 'user:maintainer', channel: 'console' },
    spec: {
      title: 'Choose storage',
      description: 'Persist the result',
      pipeline: 'claude',
      target: { repo: 'owner/repo' },
    },
    runs: [
      {
        runId: 'r1',
        state: 'finished',
        pipeline: 'claude',
        createdAt: '2026-10-09T00:00:00Z',
        updatedAt: '2026-10-09T00:30:00Z',
        result: {
          ok: true,
          summary: 'park',
          message: 'Which storage should I use?',
        },
      },
    ],
  },
};

describe('QueueWorkspace native Reply refresh', () => {
  it('does not offer snooze on a bookmarked item after its decision was answered', () => {
    const selected: NativeDecisionCard = {
      ...nativeCard,
      queued: false,
      canReply: false,
      work: { ...nativeCard.work, state: 'done' },
    };
    renderWorkspace([], selected.work.id, selected);
    expect(screen.getByRole('link', { name: 'Choose storage' })).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Snooze decision' }),
    ).toBeNull();
  });
  it.each([true, false])(
    'retains admission when another decision remains=%s',
    async (another) => {
      const reply = vi.fn().mockResolvedValue([null, { resumed: false }]);
      const workspace = (cards: InboxCard[]) => (
        <MantineProvider>
          <QueueWorkspace
            cards={cards}
            watchedRepos={[]}
            replyToWorkItem={reply}
          />
        </MantineProvider>
      );
      const view = render(workspace([nativeCard]));
      fireEvent.change(
        screen.getByRole('textbox', { name: 'Reply to the agent' }),
        { target: { value: 'Use Firestore.' } },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Reply', exact: true }),
      );
      await waitFor(() =>
        expect(
          screen.getByTestId('native-reply-confirmation'),
        ).toHaveTextContent('fresh session'),
      );
      view.rerender(workspace(another ? [makeCard()] : []));
      await waitFor(() =>
        expect(screen.queryByTestId('native-decision-detail')).toBeNull(),
      );
      expect(screen.getByTestId('native-reply-confirmation')).toHaveTextContent(
        'Choose storage',
      );
      expect(screen.getByTestId('native-reply-confirmation')).toHaveTextContent(
        'Reply admitted',
      );
    },
  );
  it('submits a reply from an explicitly selected automatic event wait', async () => {
    const reply = vi.fn().mockResolvedValue([null, { resumed: false }]);
    const waitingCard: NativeDecisionCard = {
      ...nativeCard,
      queued: false,
      waitingOnEvent: {
        key: 'github:owner/repo#123',
        kind: 'pr.merged',
        subscriptionId: 'subscription-1',
      },
    };
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[makeCard()]}
          selectedCard={waitingCard}
          selectedItemKey={waitingCard.work.id}
          watchedRepos={[]}
          replyToWorkItem={reply}
        />
      </MantineProvider>,
    );

    fireEvent.change(
      screen.getByRole('textbox', { name: 'Reply to the agent' }),
      { target: { value: 'Continue without waiting.' } },
    );
    const submit = screen.getByRole('button', { name: 'Reply', exact: true });
    expect(submit).toBeEnabled();
    expect(screen.queryByText(/Your pending reply is preserved/)).toBeNull();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(reply).toHaveBeenCalledWith({
        id: waitingCard.work.anchor.workId,
        text: 'Continue without waiting.',
      }),
    );
    expect(
      await screen.findByTestId('native-reply-confirmation'),
    ).toBeVisible();
  });

  it('retains a draft and focus when live props remove or reorder the default decision', () => {
    const workspace = (cards: InboxCard[]) => (
      <MantineProvider>
        <QueueWorkspace
          cards={cards}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>
    );
    const view = render(workspace([nativeCard]));
    const input = screen.getByRole('textbox', { name: 'Reply to the agent' });
    input.focus();
    fireEvent.change(input, { target: { value: 'Keep my draft here' } });
    view.rerender(workspace([makeCard()]));
    expect(
      screen.queryByRole('button', { name: 'Snooze decision' }),
    ).toBeNull();
    expect(screen.queryByText(/Human needed ·/)).toBeNull();
    expect(screen.queryByText('Which storage should I use?')).toBeNull();
    expect(input).toHaveValue('Keep my draft here');
    expect(input).toHaveFocus();
    expect(
      screen.getByRole('button', { name: 'Reply', exact: true }),
    ).toBeDisabled();
    expect(screen.getByText(/Your pending reply is preserved/)).toBeVisible();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByTestId('native-decision-detail')).toBeNull();
    expect(screen.getByTestId('selected-detail')).toHaveTextContent(
      'Detail #249',
    );
  });

  it('keeps refused replies editable without an admitted confirmation', async () => {
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[nativeCard]}
          watchedRepos={[]}
          replyToWorkItem={vi
            .fn()
            .mockResolvedValue([{ message: 'run-live' }, undefined])}
        />
      </MantineProvider>,
    );
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Reply to the agent' }),
      { target: { value: 'Keep this draft' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply', exact: true }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('run-live'),
    );
    expect(
      screen.getByRole('textbox', { name: 'Reply to the agent' }),
    ).toHaveValue('Keep this draft');
    expect(screen.queryByTestId('native-reply-confirmation')).toBeNull();
  });
});

describe('QueueWorkspace', () => {
  it('leaves mobile Inbox identity to the shared console header', () => {
    renderWorkspace([makeCard()]);

    expect(
      screen.getByRole('heading', { level: 2, name: 'Decision inbox' }),
    ).toBeTruthy();
    expect(screen.queryByTestId('inbox-mobile-command-deck')).toBeNull();
  });

  it('keeps a stale agent filter visible and clearable', () => {
    // No decision belongs to codex any more (a live refresh, a bookmark).
    mockSearch = 'agent=codex';
    renderWorkspace([makeCard({ labels: ['agent:claude'] })]);

    const select = screen.getByRole('combobox', { name: 'Agent' });
    expect(select).toHaveValue('codex');
    expect(screen.queryByTestId('queue-row-249')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all agents' }));
    expect(select).toHaveValue('');
    expect(screen.getByTestId('queue-row-249')).toBeTruthy();
  });

  it('narrows to the activity window, defaulting to all and syncing the URL', () => {
    vi.useFakeTimers({ now: new Date('2026-07-30T03:00:00Z') });
    try {
      const replaceState = vi.spyOn(window.history, 'replaceState');
      renderWorkspace([
        makeCard({ updatedAt: '2026-07-30T02:30:00Z' }),
        makeCard({
          number: 250,
          title: 'An older decision',
          updatedAt: '2026-07-28T00:00:00Z',
        }),
      ]);
      const windowGroup = screen.getByRole('radiogroup', { name: 'Window' });
      expect(
        within(windowGroup).getByRole('radio', { name: 'all' }),
      ).toBeChecked();
      expect(screen.getByText('An older decision')).toBeTruthy();

      fireEvent.click(within(windowGroup).getByRole('radio', { name: '1h' }));
      expect(screen.queryByText('An older decision')).toBeNull();
      expect(screen.getByTestId('queue-row-249')).toBeTruthy();
      expect(replaceState).toHaveBeenLastCalledWith(
        null,
        '',
        expect.stringContaining('window=1h'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('says what an empty activity window hides and offers to show all', () => {
    vi.useFakeTimers({ now: new Date('2026-07-30T03:00:00Z') });
    try {
      mockSearch = 'window=1h';
      renderWorkspace([makeCard({ updatedAt: '2026-07-28T00:00:00Z' })]);
      expect(
        screen.getByText('No decisions with activity in the last 1h.'),
      ).toBeTruthy();
      fireEvent.click(
        screen.getByRole('button', { name: 'Show all activity' }),
      );
      expect(screen.getByTestId('queue-row-249')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a running CI state secondary to the one actionable row reason', () => {
    renderWorkspace([makeCard({ ciRunning: true })]);

    expect(screen.getByText('Human needed')).toBeTruthy();
    expect(screen.getByRole('status', { name: 'CI running' })).toBeTruthy();
    expect(screen.queryByText('CI running', { exact: true })).toBeNull();
  });

  // The shared header owns the visible Inbox identity. The detail-only deck
  // keeps its back affordance terse rather than repeating that title.
  it('never repeats "Inbox" in the mobile detail-view back affordance either', () => {
    renderWorkspace([makeCard()], 'agent/lcars#249');

    expect(screen.getByTestId('selected-detail')).toBeTruthy();
    expect(screen.queryByText('Inbox', { exact: true })).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Back to Inbox list' }),
    ).toBeTruthy();
  });

  it('selects the first visible item locally and emits URL-backed row links', () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);

    expect(screen.getByTestId('selected-detail')).toHaveTextContent(
      'Detail #249',
    );
    expect(
      screen.getByRole('link', { name: /Review the next item/ }),
    ).toHaveAttribute(
      'href',
      '/inbox?repo=agent%2Flcars&item=agent%2Flcars%23250',
    );
  });

  it('breaks a priority tie with the oldest decision first', () => {
    renderWorkspace([
      makeCard({ number: 260, updatedAt: '2026-07-30T05:00:00Z' }),
      makeCard({ number: 261, updatedAt: '2026-07-29T05:00:00Z' }),
    ]);
    // Both need a human; the one waiting longer leads, as on the Bridge.
    expect(screen.getByTestId('selected-detail')).toHaveTextContent(
      'Detail #261',
    );
  });

  it('renders a recoverable state for an explicit stale selection', () => {
    renderWorkspace([makeCard()], 'agent/lcars#999');

    expect(
      screen.getByRole('heading', { name: 'Item unavailable' }),
    ).toBeTruthy();
    expect(screen.queryByTestId('selected-detail')).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to Inbox' })).toHaveAttribute(
      'href',
      '/inbox?repo=agent%2Flcars',
    );
  });

  it('keeps an explicit selection available when it no longer matches the filter', () => {
    mockSearch = 'reason=review-requested&item=agent%2Flcars%23249';
    renderWorkspace([makeCard()], 'agent/lcars#249');

    expect(screen.getByTestId('selected-detail')).toHaveTextContent(
      'Detail #249',
    );
    expect(
      screen.queryByRole('heading', { name: 'Item unavailable' }),
    ).toBeNull();
    expect(
      screen.getByText('No “Review requested” items right now.'),
    ).toBeTruthy();
  });

  it('renders a loaded explicit selection that no longer belongs to the queue', () => {
    renderWorkspace(
      [makeCard()],
      'agent/lcars#999',
      makeCard({
        number: 999,
        title: 'Completed decision',
        actionTypes: [],
      }),
    );

    expect(screen.getByTestId('selected-detail')).toHaveTextContent(
      'Detail #999',
    );
    expect(
      screen.queryByRole('heading', { name: 'Item unavailable' }),
    ).toBeNull();
    expect(screen.queryByTestId('queue-row-999')).toBeNull();
  });

  it('filters the Inbox without adding another navigation layer', async () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu).getAllByRole('menuitem', { hidden: true }),
    ).toHaveLength(13);
    expect(
      within(menu).getByRole('menuitem', {
        name: 'Pending decisions',
        hidden: true,
      }),
    ).toHaveAttribute('aria-current', 'true');
    expect(
      within(menu).getByRole('menuitem', {
        name: 'Ready for agent',
        hidden: true,
      }),
    ).toBeTruthy();
    fireEvent.click(
      within(menu).getByRole('menuitem', {
        name: 'Review requested',
        hidden: true,
      }),
    );

    expect(screen.queryByText('Responsive Inbox')).toBeNull();
    expect(screen.getByText('Review the next item')).toBeTruthy();
  });

  it('initializes filter and sort from the URL and marks the active controls', async () => {
    mockSearch = 'reason=review-requested&sort=newest';
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);

    expect(screen.queryByText('Responsive Inbox')).toBeNull();
    expect(screen.getByText('Review the next item')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu).getByRole('menuitem', {
        name: 'Review requested',
        hidden: true,
      }),
    ).toHaveAttribute('aria-current', 'true');
    expect(
      within(menu).getByRole('menuitem', {
        name: 'Newest update',
        hidden: true,
      }),
    ).toHaveAttribute('aria-current', 'true');
  });

  it('writes filter changes to the URL and offers a reset from the empty state', async () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    renderWorkspace([makeCard()]);

    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort' }));
    const menu = await screen.findByRole('menu');
    fireEvent.click(
      within(menu).getByRole('menuitem', { name: 'Run failed', hidden: true }),
    );

    expect(replaceState).toHaveBeenCalledWith(
      null,
      '',
      expect.stringContaining('reason=run-failed'),
    );
    expect(screen.getByText('No “Run failed” items right now.')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'Show pending decisions' }),
    );
    expect(screen.getByText('Responsive Inbox')).toBeTruthy();
    const lastUrl = replaceState.mock.calls.at(-1)?.[2] as string;
    expect(lastUrl).not.toContain('reason=');
  });
});

describe('URL resync', () => {
  it('re-reads filter/sort when the query changes after mount (back/forward)', () => {
    const view = renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);
    expect(screen.getByText('Responsive Inbox')).toBeTruthy();

    mockSearch = 'reason=review-requested';
    view.rerender(
      <MantineProvider>
        <QueueWorkspace
          cards={[
            makeCard(),
            makeCard({
              number: 250,
              title: 'Review the next item',
              actionTypes: ['review-requested'],
            }),
          ]}
          watchedRepos={[{ owner: 'agent', name: 'lcars' }]}
        />
      </MantineProvider>,
    );

    expect(screen.queryByText('Responsive Inbox')).toBeNull();
    expect(screen.getByText('Review the next item')).toBeTruthy();
  });
});

describe('inbox search', () => {
  it('narrows rows by title, number, author, or label and syncs the URL', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
        author: 'octocat',
      }),
    ]);

    const input = screen.getByRole('textbox', { name: 'Search the Inbox' });
    fireEvent.change(input, { target: { value: 'octo' } });

    expect(screen.queryByText('Responsive Inbox')).toBeNull();
    expect(screen.getByText('Review the next item')).toBeTruthy();
    expect(replaceState).toHaveBeenCalledWith(
      null,
      '',
      expect.stringContaining('q=octo'),
    );

    fireEvent.change(input, { target: { value: '#249' } });
    expect(screen.getByText('Responsive Inbox')).toBeTruthy();
    expect(screen.queryByText('Review the next item')).toBeNull();
  });

  it.each(['Clear search text', 'Clear search'])(
    'returns focus to the search field after using %s',
    (buttonName) => {
      renderWorkspace([makeCard()]);

      const input = screen.getByRole('textbox', { name: 'Search the Inbox' });
      fireEvent.change(input, { target: { value: 'zzz-no-match' } });
      expect(screen.getByText('No matches for “zzz-no-match”.')).toBeTruthy();

      const button = screen.getByRole('button', { name: buttonName });
      button.focus();
      fireEvent.click(button);
      expect(input).toHaveFocus();
      expect(input).toHaveValue('');
      expect(screen.getByText('Responsive Inbox')).toBeTruthy();
    },
  );

  it('initializes from ?q= so a shared URL lands on the same view', () => {
    mockSearch = 'q=next';
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);
    expect(screen.queryByText('Responsive Inbox')).toBeNull();
    expect(screen.getByText('Review the next item')).toBeTruthy();
  });
});

describe('inbox keyboard navigation', () => {
  it('j/k move the selection through visible rows without pushing history', () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);

    fireEvent.keyDown(window, { key: 'j' });
    expect(mockReplace).toHaveBeenCalledWith(
      '/inbox?repo=agent%2Flcars&item=agent%2Flcars%23250',
      { scroll: false },
    );
  });

  it('key-repeat advances past the still-pending selection', () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
      makeCard({
        number: 251,
        title: 'Third row',
        // Same rank as row 2 so priority sort preserves input order and
        // the assertion below is unambiguous: a stale-selection recompute
        // would produce #250 twice, the fix advances to #251.
        actionTypes: ['review-requested'],
      }),
    ]);

    // Two rapid presses before any selectedItemKey update lands: the
    // second must target row 3, not recompute row 2 from the stale
    // rendered selection.
    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'j' });
    expect(mockReplace).toHaveBeenCalledTimes(2);
    expect(mockReplace.mock.calls[1][0]).toContain(
      encodeURIComponent('agent/lcars#251'),
    );
  });

  it('k at the top and j at the bottom stay put', () => {
    renderWorkspace([makeCard()]);
    fireEvent.keyDown(window, { key: 'k' });
    fireEvent.keyDown(window, { key: 'j' });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('slash focuses the search input', () => {
    renderWorkspace([makeCard()]);
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(
      screen.getByRole('textbox', { name: 'Search the Inbox' }),
    );
  });

  it('ignores j/k while typing in the search field', () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);
    const input = screen.getByRole('textbox', { name: 'Search the Inbox' });
    input.focus();
    fireEvent.keyDown(input, { key: 'j' });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('ignores shortcuts while a non-text control has focus', () => {
    renderWorkspace([
      makeCard(),
      makeCard({
        number: 250,
        title: 'Review the next item',
        actionTypes: ['review-requested'],
      }),
    ]);
    const control = screen.getByRole('button', { name: 'Filter and sort' });
    control.focus();

    fireEvent.keyDown(control, { key: 'j' });
    fireEvent.keyDown(control, { key: '/' });

    expect(mockReplace).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(control);
  });
});

describe('parseQueueFilter / parseQueueSort', () => {
  it('accepts known values and falls back on defaults for junk', () => {
    expect(parseQueueFilter('run-failed')).toBe('run-failed');
    expect(parseQueueFilter('nonsense')).toBe('decisions');
    expect(parseQueueFilter(null)).toBe('decisions');
    expect(parseQueueSort('newest')).toBe('newest');
    expect(parseQueueSort('nonsense')).toBe('priority');
    expect(parseQueueSort(null)).toBe('priority');
  });
});

describe('QueueWorkspace native reports', () => {
  const report: NativeDecisionCard = {
    ...nativeCard,
    kind: 'report',
    work: {
      ...nativeCard.work,
      state: 'done',
      runs: nativeCard.work.runs.map((run) => ({
        ...run,
        result: { ok: true, summary: 'report', message: 'Findings' },
      })),
    },
  };

  it.each([
    ['row', 'Dismiss Choose storage'],
    ['detail', 'Dismiss report'],
  ])(
    'dismisses a report from the %s past its Inbox window without asking how long',
    async (_surface, name) => {
      vi.mocked(snoozeDecision).mockClear();
      mockSearch = 'reason=report-ready';
      render(
        <MantineProvider>
          <QueueWorkspace
            cards={[report]}
            watchedRepos={[]}
            replyToWorkItem={vi.fn()}
          />
        </MantineProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name }));
      await waitFor(() =>
        expect(snoozeDecision).toHaveBeenCalledWith({
          anchor: report.work.id,
          signature: inboxCardSignature(report),
          minutes: 10_080,
        }),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('keeps a days-old report out of the decision SLA and the oldest-decision jump', () => {
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[report]}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(screen.queryByText(/over SLA/u)).toBeNull();
    expect(screen.queryByText(/^settled/u)).toBeNull();
    expect(screen.queryByRole('link', { name: /oldest/iu })).toBeNull();
    expect(screen.getByText('0 decisions')).toBeTruthy();
    expect(screen.getByText('1 completed report')).toBeTruthy();
  });

  it('defaults to decisions and opens completed reports only on request', () => {
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[makeCard(), report]}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(screen.getByText('1 decision')).toBeTruthy();
    expect(screen.getByText('1 completed report')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Dismiss Choose storage' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '1 completed report' }));
    expect(
      screen.getByRole('button', { name: 'Dismiss Choose storage' }),
    ).toBeTruthy();
    expect(screen.queryByTestId('queue-row-249')).toBeNull();
    expect(window.location.search).toContain('reason=report-ready');
    fireEvent.click(screen.getByRole('button', { name: 'Back to decisions' }));
    expect(
      screen.queryByRole('button', { name: 'Dismiss Choose storage' }),
    ).toBeNull();
    expect(screen.getByText('1 decision')).toBeTruthy();
  });

  it('opens a report permalink while the list defaults to pending decisions', () => {
    mockSearch = `item=${encodeURIComponent(report.work.id)}`;
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[report]}
          selectedItemKey={report.work.id}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(screen.getByRole('button', { name: 'Dismiss report' })).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Dismiss Choose storage' }),
    ).toBeNull();
  });

  it('drops a dismissed report that has aged out of the Inbox from Snoozed', async () => {
    const future = '2099-01-01T00:00:00.000Z';
    vi.mocked(readDecisionSnoozes).mockResolvedValueOnce({
      ok: true,
      entries: {
        [report.work.id]: {
          signature: 'r1|2026-10-09T00:30:00Z|report',
          snoozedAt: '2026-10-09T01:00:00.000Z',
          expiresAt: future,
        },
      },
    });
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={[]}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(readDecisionSnoozes).toHaveBeenCalled());
    expect(screen.queryByText(/Snoozed \(/u)).toBeNull();
  });
});

describe('QueueWorkspace local sessions that need their operator', () => {
  const waiting: SessionAttentionCard = {
    session: {
      sessionId: 's1',
      liveness: 'idle',
      agent: 'codex',
      host: 'pike',
      title: 'Fix the importer',
      status: 'Tests are green',
      branch: 'fix/importer',
      turns: 4,
      totalTokens: 0,
      startedAt: '2026-10-09T00:00:00Z',
      lastActivityAt: '2026-10-09T00:30:00Z',
      repo: { owner: 'agent', name: 'lcars' },
    },
    host: 'pike',
    attention: 'waiting',
    since: '2026-10-09T00:30:00Z',
    detail: <p>Server preview</p>,
  };
  const blocked: SessionAttentionCard = {
    ...waiting,
    session: { ...waiting.session, sessionId: 's2', title: 'Rotate the key' },
    attention: 'blocked',
    since: '2026-10-09T00:40:00Z',
  };
  const renderCards = (cards: InboxCard[], selectedItemKey?: string) =>
    render(
      <MantineProvider>
        <QueueWorkspace
          cards={cards}
          selectedItemKey={selectedItemKey}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>,
    );

  it('lists them among pending decisions, a dialog before a finished turn', () => {
    mockSearch = '';
    renderCards([waiting, blocked, makeCard({ actionTypes: ['run-failed'] })]);
    const rows = [...document.querySelectorAll('.decision-row')].map((row) =>
      row.getAttribute('data-testid'),
    );
    expect(rows).toEqual([
      'queue-row-session-s2',
      'queue-row-session-s1',
      'queue-row-249',
    ]);
  });

  it('shows the preview with Open session, and Reply for a waiting session only', async () => {
    mockSearch = '';
    const first = renderCards([waiting], 'session:s1');
    const detail = screen.getByTestId('session-attention-s1');
    expect(within(detail).getByText('Server preview')).toBeTruthy();
    expect(
      within(detail).getByRole('link', { name: 'Open session' }),
    ).toHaveAttribute('href', '/sessions/s1');
    expect(detail).toHaveTextContent('finished a turn on pike');
    // No pane to open, no button.
    expect(
      within(detail).queryByRole('link', { name: /Open live/ }),
    ).toBeNull();
    // The reply is a dialog, never a field in the preview.
    expect(within(detail).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: 'Reply' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      "pike types this into the session's terminal as its next turn.",
    );
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Rebase onto main.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(sendSessionMessageAction).toHaveBeenCalledWith({
        sessionId: 's1',
        messageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        text: 'Rebase onto main.',
      }),
    );
    expect(await within(detail).findByRole('status')).toHaveTextContent(
      'Sent to pike.',
    );
    first.unmount();

    // A dialog takes a choice, not text: it is answered in its terminal.
    renderCards([blocked], 'session:s2');
    expect(
      within(screen.getByTestId('session-attention-s2')).queryByRole('button', {
        name: 'Reply',
      }),
    ).toBeNull();
  });

  it('offers Open live as a button when the session has a pane to open', () => {
    mockSearch = '';
    const liveViewUrl = 'https://ovis.example/?pane=t36&view=chat';
    renderCards([{ ...blocked, liveViewUrl }], 'session:s2');
    const link = within(screen.getByTestId('session-attention-s2')).getByRole(
      'link',
      { name: 'Open live ↗' },
    );
    expect(link).toHaveAttribute('href', liveViewUrl);
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('keeps a reply with its session when a live update reorders or removes the default decision', async () => {
    mockSearch = '';
    const workspace = (cards: InboxCard[]) => (
      <MantineProvider>
        <QueueWorkspace
          cards={cards}
          watchedRepos={[]}
          replyToWorkItem={vi.fn()}
        />
      </MantineProvider>
    );
    // Nothing is selected: the waiting session is the default decision.
    const view = render(workspace([waiting]));
    fireEvent.click(
      within(screen.getByTestId('session-attention-s1')).getByRole('button', {
        name: 'Reply',
      }),
    );
    const typed = 'Rebase onto main.';
    fireEvent.change(
      within(await screen.findByRole('dialog')).getByRole('textbox'),
      { target: { value: typed } },
    );
    // Another session now sorts first, then the first one stops waiting,
    // then it leaves the Inbox.
    for (const cards of [
      [waiting, blocked],
      [{ ...waiting, attention: 'blocked' as const }, blocked],
      [blocked],
    ]) {
      view.rerender(workspace(cards));
      expect(screen.getByTestId('session-attention-s1')).toBeTruthy();
      expect(screen.queryByTestId('session-attention-s2')).toBeNull();
      expect(
        within(screen.getByRole('dialog')).getByRole('textbox'),
      ).toHaveValue(typed);
    }
    expect(screen.getByRole('status')).toHaveTextContent(
      'The selected item left the queue. Your pending reply is preserved.',
    );
    // It is sent to the session it was written for, under one id.
    vi.mocked(sendSessionMessageAction).mockClear();
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }),
    );
    await waitFor(() =>
      expect(sendSessionMessageAction).toHaveBeenCalledWith({
        sessionId: 's1',
        messageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        text: typed,
      }),
    );
    // Sent: the Inbox moves on to what waits now.
    expect(await screen.findByTestId('session-attention-s2')).toBeTruthy();
    expect(screen.queryByTestId('session-attention-s1')).toBeNull();
  });

  it('narrows by reason, by harness as the agent, and by host or branch', () => {
    mockSearch = 'reason=session-blocked';
    const blockedOnly = renderCards([waiting, blocked]);
    expect(screen.getByTestId('queue-row-session-s2')).toBeTruthy();
    expect(screen.queryByTestId('queue-row-session-s1')).toBeNull();
    blockedOnly.unmount();

    mockSearch = 'agent=claude';
    const otherAgent = renderCards([waiting]);
    expect(screen.queryByTestId('queue-row-session-s1')).toBeNull();
    otherAgent.unmount();

    mockSearch = 'agent=codex&q=fix%2Fimporter';
    renderCards([waiting]);
    expect(screen.getByTestId('queue-row-session-s1')).toBeTruthy();
  });

  it('snoozes one wait and brings the session back for its next one', async () => {
    mockSearch = '';
    const snoozed = {
      ok: true as const,
      entries: {
        'session:s1': {
          signature: inboxCardSignature(waiting),
          snoozedAt: '2026-10-09T01:00:00.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      },
    };
    vi.mocked(readDecisionSnoozes).mockResolvedValueOnce(snoozed);
    const first = renderCards([waiting]);
    await screen.findByText('Snoozed (1)');
    expect(screen.queryByTestId('queue-row-session-s1')).toBeNull();
    first.unmount();

    vi.mocked(readDecisionSnoozes).mockResolvedValueOnce(snoozed);
    renderCards([{ ...waiting, since: '2026-10-09T02:00:00Z' }]);
    await waitFor(() => expect(readDecisionSnoozes).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('queue-row-session-s1')).toBeTruthy();
    expect(screen.queryByText(/Snoozed \(/u)).toBeNull();
  });

  it('asks how long when Snooze is pressed, with the session as the anchor', async () => {
    mockSearch = '';
    renderCards([waiting]);
    fireEvent.click(
      screen.getByRole('button', { name: 'Snooze Fix the importer' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '15 minutes' }));
    await waitFor(() =>
      expect(snoozeDecision).toHaveBeenCalledWith({
        anchor: 'session:s1',
        signature: 'waiting|2026-10-09T00:30:00Z',
        minutes: 15,
      }),
    );
  });

  it('drops a snooze whose session no longer waits', async () => {
    mockSearch = '';
    vi.mocked(readDecisionSnoozes).mockResolvedValueOnce({
      ok: true,
      entries: {
        'session:s1': {
          signature: inboxCardSignature(waiting),
          snoozedAt: '2026-10-09T01:00:00.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      },
    });
    renderCards([]);
    await waitFor(() => expect(readDecisionSnoozes).toHaveBeenCalled());
    expect(screen.queryByText(/Snoozed \(/u)).toBeNull();
  });
});
