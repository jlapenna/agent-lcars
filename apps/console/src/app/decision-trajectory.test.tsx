import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { DecisionTrajectory } from './decision-trajectory';

// Use the real renderer, with no chunk download in the DOM test.
vi.mock('./lazy-console-markdown', async () => ({
  LazyConsoleMarkdown: (
    await vi.importActual<typeof import('./console-markdown')>(
      './console-markdown',
    )
  ).ConsoleMarkdown,
}));

afterEach(() => vi.restoreAllMocks());

function preview(messages: unknown[], displayedText?: string) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ messages }));
  return render(
    <MantineProvider>
      <DecisionTrajectory
        runId="r2"
        sessionId="session"
        displayedText={displayedText}
      />
    </MantineProvider>,
  );
}

it('keeps earlier replies in order and shows the latest update as safe Markdown', async () => {
  const { container } = preview([
    {
      role: 'user',
      anchor: '#turn=snap.2.0123456789abcdef01234567',
      text: '{"question":"**Which format?**","values":{"format":"Quick checklist"}}',
    },
    {
      role: 'assistant',
      text: 'Shared **the guide** via `work say`. ![beacon](https://example.com/pixel.png)',
    },
  ]);
  const latest = await screen.findByText('the guide', {}, { timeout: 5000 });
  expect(latest.tagName).toBe('STRONG');
  expect(screen.getByText('work say').tagName).toBe('CODE');
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('Quick checklist')).not.toBeVisible();
  fireEvent.click(screen.getByText('Earlier messages (1)'));
  expect(screen.getByRole('link', { name: 'User' })).toHaveAttribute(
    'href',
    '/sessions/session#turn=snap.2.0123456789abcdef01234567',
  );
  expect(screen.getByText('Which format?').tagName).toBe('STRONG');
  expect(screen.getByText('Quick checklist')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open session' })).toHaveAttribute(
    'href',
    '/sessions/session',
  );
});

it('keeps the answer on the card once while preserving prior context', async () => {
  preview(
    [
      { role: 'user', text: 'Why?' },
      {
        role: 'assistant',
        text: 'Already shown.',
        anchor: '#turn=snap.1.0123456789abcdef01234567',
      },
    ],
    'Already shown.',
  );
  fireEvent.click(await screen.findByText('Earlier messages (1)'));
  expect(await screen.findByText('Why?')).toBeVisible();
  expect(
    screen.getByRole('link', { name: 'View latest message in session' }),
  ).toHaveAttribute(
    'href',
    '/sessions/session#turn=snap.1.0123456789abcdef01234567',
  );
  expect(screen.queryByText('Already shown.')).toBeNull();
});
