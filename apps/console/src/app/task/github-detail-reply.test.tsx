import { MantineProvider } from '@mantine/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import {
  configureTestWatchedRepos,
  TEST_SPRINKLES_REPOSITORY,
} from '../../test-support/watched-repos';
import { replyToItem, retryReplyToItem } from '../actions';
import { Triage } from '../work/triage';
import { GithubDetailReply } from './github-detail-reply';

vi.mock('../actions', () => ({
  replyToItem: vi.fn(),
  retryReplyToItem: vi.fn(),
}));
const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace }),
}));
const item = {
  repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
  number: 42,
  kind: 'issue',
  labels: ['agent:codex'],
} as ActionItem;

beforeEach(() => {
  configureTestWatchedRepos([TEST_SPRINKLES_REPOSITORY]);
  replace.mockClear();
  vi.mocked(replyToItem).mockReset();
  vi.mocked(retryReplyToItem).mockReset();
});

describe('GitHub detail reply boundary', () => {
  it.each([true, false])(
    'discloses the assigned handoff before posting (secondary=%s)',
    async (secondary) => {
      vi.mocked(replyToItem).mockResolvedValue({
        ok: true,
        dispatched: true,
        note: 'Dispatched codex',
      });
      render(
        <MantineProvider>
          <GithubDetailReply item={item} secondary={secondary} />
        </MantineProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Reply on GitHub' }));
      const dialog = await screen.findByRole('dialog', {
        name: 'Reply on GitHub',
      });
      expect(dialog).toHaveTextContent(
        'supersprinklesracing/sprinkles#42 under your GitHub username. Anyone who can read the issue can see it.',
      );
      fireEvent.change(
        screen.getByRole('textbox', { name: 'GitHub comment' }),
        { target: { value: 'Use Firestore.' } },
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to codex' }),
      );
      await waitFor(() =>
        expect(replyToItem).toHaveBeenCalledWith(
          item.repo,
          42,
          'Use Firestore.',
          'codex',
          { handoff: false },
        ),
      );
      expect(await screen.findByRole('status')).toHaveTextContent(
        'Dispatched codex',
      );
    },
  );

  it.each([false, true])('retry admission with warning %s', async (warning) => {
    const note = 'Agent dispatched, but updating the GitHub assignment failed.';
    vi.mocked(replyToItem).mockResolvedValue({
      ok: true,
      dispatched: false,
      warning: true,
      note: 'Reply posted, but dispatch failed.',
      retry: { commentId: 123, pipeline: 'codex', resume: false },
    });
    vi.mocked(retryReplyToItem)
      .mockResolvedValueOnce({ ok: false, message: 'Dispatch unavailable' })
      .mockResolvedValueOnce(
        warning
          ? { ok: true, note, warning: true }
          : { ok: true, note: 'Dispatched codex' },
      );
    const repo = 'supersprinklesracing/sprinkles';
    const id = repo + '#42';
    window.history.replaceState(
      null,
      '',
      '/work?queue=review&repo=' +
        encodeURIComponent(repo) +
        '&focus=' +
        encodeURIComponent(id),
    );
    render(
      <MantineProvider>
        <Triage repo={repo} focus={id} ids={[id, 'another']}>
          <GithubDetailReply item={item} />
        </Triage>
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply on GitHub' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByRole('textbox', { name: 'GitHub comment' }), {
      target: { value: 'Use Firestore.' },
    });
    const fresh = screen.getByRole('checkbox', {
      name: /Start a new session/,
    });
    expect(fresh).not.toBeChecked();
    fireEvent.click(fresh);
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Post and hand off to codex' }),
      );
    });
    expect(replyToItem).toHaveBeenCalledWith(
      item.repo,
      42,
      'Use Firestore.',
      'codex',
      { handoff: false, resume: false },
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(replace).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry dispatch' }));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Dispatch unavailable',
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(replace).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry dispatch' }));
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Retry dispatch' }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      warning ? note : 'Dispatched codex',
    );
    const next =
      '/work?repo=supersprinklesracing%2Fsprinkles&queue=review&focus=another';
    expect(replace.mock.calls).toEqual(warning ? [] : [[next]]);
    fireEvent.click(screen.getByRole('button', { name: 'Reply on GitHub' }));
    expect(
      await screen.findByRole('checkbox', { name: /Start a new session/ }),
    ).not.toBeChecked();
    expect(retryReplyToItem).toHaveBeenCalledWith(item.repo, 42, 123, 'codex', {
      handoff: false,
      resume: false,
    });
    window.history.replaceState(null, '', '/');
    expect(replyToItem).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText('Reply posted, but dispatch failed.'),
    ).not.toBeInTheDocument();
  });

  it('retains a refused reply and displays the admission error', async () => {
    vi.mocked(replyToItem).mockResolvedValue({
      ok: false,
      message: 'task-busy',
    });
    render(
      <MantineProvider>
        <GithubDetailReply item={item} />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply on GitHub' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByRole('textbox', { name: 'GitHub comment' }), {
      target: { value: 'Keep this reply.' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Post and hand off to codex' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('task-busy');
    expect(screen.getByRole('textbox')).toHaveValue('Keep this reply.');
  });
});
