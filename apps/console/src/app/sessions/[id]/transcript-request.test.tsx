import { MantineProvider } from '@mantine/core';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requestTranscriptAction = vi.hoisted(() => vi.fn());
vi.mock('./transcript-request-action', () => ({ requestTranscriptAction }));

import { TranscriptRequest } from './transcript-request';

const view = (uploadedAt?: string, wanted = true) => (
  <MantineProvider>
    <TranscriptRequest sessionId="s1" wanted={wanted} uploadedAt={uploadedAt} />
  </MantineProvider>
);

beforeEach(() => {
  vi.useFakeTimers();
  requestTranscriptAction.mockReset().mockResolvedValue('pike');
});
afterEach(() => vi.useRealTimers());
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('TranscriptRequest', () => {
  it('asks once, and is done when the new copy arrives', async () => {
    const { rerender } = render(view('old'));
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('Asked pike');
    rerender(view('old'));
    rerender(view('new'));
    await settle(60_000);
    expect(screen.queryByRole('status')).toBeNull();
    expect(requestTranscriptAction).toHaveBeenCalledOnce();
  });

  it('says that the copy may be old when the host does not answer', async () => {
    render(view('old'));
    await settle();
    await settle(60_000);
    expect(screen.getByRole('status')).toHaveTextContent('may be out of date');
  });

  it('does not ask when a live view that was open ends', async () => {
    const { rerender } = render(view('old', false));
    rerender(view('old', true));
    await settle();
    expect(requestTranscriptAction).not.toHaveBeenCalled();
  });

  it('says nothing when there was nothing to ask for', async () => {
    requestTranscriptAction.mockResolvedValue(undefined);
    render(view('old'));
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
