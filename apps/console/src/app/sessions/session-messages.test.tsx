import { MantineProvider } from '@mantine/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMessageView } from '@/lib/session-message-view';

import {
  readSessionMessagesAction,
  sendSessionMessageAction,
} from './session-message-actions';
import { SessionMessages } from './session-messages';

vi.mock('./session-message-actions', () => ({
  sendSessionMessageAction: vi.fn(),
  readSessionMessagesAction: vi.fn(),
}));

const TARGET = { sessionId: 's1', title: 'Tune the alert', host: 'pike' };
function view(overrides: Partial<SessionMessageView> = {}): SessionMessageView {
  return {
    messageId: 'm1',
    host: 'pike',
    author: 'octocat',
    text: 'Rebase onto main.',
    createdAt: '2026-12-25T12:00:00.000Z',
    status: 'delivered',
    ...overrides,
  };
}
/** `null` is a session that cannot be messaged now. */
function show(
  initial: SessionMessageView[],
  target: typeof TARGET | null = TARGET,
) {
  return render(
    <MantineProvider>
      <SessionMessages
        sessionId="s1"
        target={target ?? undefined}
        initial={initial}
      />
    </MantineProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(sendSessionMessageAction).mockReset();
  vi.mocked(readSessionMessagesAction).mockReset();
});

describe('SessionMessages', () => {
  it('renders nothing for a session that cannot be messaged and never was', () => {
    const { container } = show([], null);
    expect(
      container.querySelector('[data-testid="session-messages"]'),
    ).toBeNull();
  });

  it('lists what was sent and what became of it, without the button once the session is gone', () => {
    show(
      [
        view({ messageId: 'm2', status: 'refused' }),
        view({ status: 'delivered' }),
      ],
      null,
    );
    const statuses = screen
      .getAllByTestId('session-message-status')
      .map((node) => node.textContent);
    expect(statuses).toEqual([
      'Messages are off on pike. Turn them on there with: lcars session messages on',
      'Typed into the session',
    ]);
    expect(
      screen.queryByRole('button', { name: 'Message session' }),
    ).toBeNull();
  });

  it('sends a message, shows it as sending, and follows it to its outcome', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(sendSessionMessageAction).mockResolvedValue({
      ok: true,
      messages: [view({ status: 'sending' })],
    });
    vi.mocked(readSessionMessagesAction).mockResolvedValue([
      view({ status: 'delivered' }),
    ]);
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Message session' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Rebase onto main.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(screen.getByTestId('session-message-status')).toHaveTextContent(
        'Sending…',
      ),
    );
    // One message at a time.
    expect(
      screen.getByRole('button', { name: 'Message session' }),
    ).toBeDisabled();
    expect(
      screen.getByText('A message is on its way to this session.'),
    ).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await waitFor(() =>
      expect(screen.getByTestId('session-message-status')).toHaveTextContent(
        'Typed into the session',
      ),
    );
    expect(readSessionMessagesAction).toHaveBeenCalledWith('s1');
    expect(
      screen.getByRole('button', { name: 'Message session' }),
    ).toBeEnabled();
    // Settled: it stops asking.
    const calls = vi.mocked(readSessionMessagesAction).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(vi.mocked(readSessionMessagesAction).mock.calls).toHaveLength(calls);
  });

  it('keeps showing a sending message when a refresh fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(readSessionMessagesAction).mockRejectedValue(
      new Error('Unauthorized'),
    );
    show([view({ status: 'sending' })]);
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(readSessionMessagesAction).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('session-message-status')).toHaveTextContent(
      'Sending…',
    );
  });

  it('keeps the draft and says why when a message is refused', async () => {
    vi.mocked(sendSessionMessageAction).mockResolvedValue({
      ok: false,
      error: 'An earlier message to this session is still on its way.',
    });
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Message session' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Second thought.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'An earlier message to this session is still on its way.',
    );
    expect(field).toHaveValue('Second thought.');
    // The same draft goes out under the same id when it is sent again.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(sendSessionMessageAction).toHaveBeenCalledTimes(2),
    );
    const [first, second] = vi
      .mocked(sendSessionMessageAction)
      .mock.calls.map(([input]) => (input as { messageId: string }).messageId);
    expect(second).toBe(first);
  });

  it('lists a message whose send the Console could not confirm, and keeps the draft', async () => {
    vi.mocked(sendSessionMessageAction).mockResolvedValue({
      ok: false,
      error: 'The Console could not confirm that the message left.',
      messages: [
        view({ text: 'Maybe sent.', status: 'sending', sendUnconfirmed: true }),
      ],
    });
    vi.mocked(readSessionMessagesAction).mockResolvedValue(undefined);
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Message session' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Maybe sent.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await within(dialog).findByRole('alert');
    expect(field).toHaveValue('Maybe sent.');
    expect(screen.getByTestId('session-message-status')).toHaveTextContent(
      'The Console could not confirm this left.',
    );
    // It can be sent again unchanged, so the button stays usable.
    expect(screen.getByTestId('session-message-open')).toBeEnabled();
  });

  it('follows the page refresh, which brings messages sent elsewhere', () => {
    const shown = show([view({ messageId: 'm1', text: 'From this tab.' })]);
    shown.rerender(
      <MantineProvider>
        <SessionMessages
          sessionId="s1"
          target={TARGET}
          initial={[
            view({ messageId: 'm2', text: 'From the Inbox.' }),
            view({ messageId: 'm1', text: 'From this tab.' }),
          ]}
        />
      </MantineProvider>,
    );
    expect(
      screen.getAllByTestId('session-message').map((row) => row.textContent),
    ).toEqual([
      expect.stringContaining('From the Inbox.'),
      expect.stringContaining('From this tab.'),
    ]);
  });

  it('keeps the draft of a message that can no longer be sent, and sends it as a new one', async () => {
    vi.mocked(sendSessionMessageAction).mockResolvedValue({
      ok: false,
      renew: true,
      error: 'This message expired before its host answered.',
    });
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Message session' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Still wanted.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await within(dialog).findByRole('alert');
    // Nothing was sent: the dialog stays open with the draft.
    expect(field).toHaveValue('Still wanted.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(sendSessionMessageAction).toHaveBeenCalledTimes(2),
    );
    const [first, second] = vi
      .mocked(sendSessionMessageAction)
      .mock.calls.map(
        ([input]) => input as { messageId: string; text: string },
      );
    expect(second?.text).toBe('Still wanted.');
    expect(second?.messageId).not.toBe(first?.messageId);
  });

  it('sends an edited draft as a new message after a failed send', async () => {
    vi.mocked(sendSessionMessageAction).mockResolvedValue({
      ok: false,
      error: 'The message could not be sent. Nothing left the Console.',
    });
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Message session' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'First wording.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await within(dialog).findByRole('alert');
    expect(field).toHaveValue('First wording.');
    fireEvent.change(field, { target: { value: 'Second wording.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(sendSessionMessageAction).toHaveBeenCalledTimes(2),
    );
    const [first, second] = vi
      .mocked(sendSessionMessageAction)
      .mock.calls.map(
        ([input]) => input as { messageId: string; text: string },
      );
    expect(second?.text).toBe('Second wording.');
    expect(second?.messageId).not.toBe(first?.messageId);
  });
});
