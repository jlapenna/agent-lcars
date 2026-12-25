import { MantineProvider } from '@mantine/core';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { LocalTranscript } from './local-transcript';

const line = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: 'Local only prompt' },
});

describe('LocalTranscript', () => {
  afterEach(() => {
    cleanup();
    window.location.hash = '';
    Reflect.deleteProperty(window, 'showOpenFilePicker');
  });

  it('returns to the archive when a turn link is opened during local follow', async () => {
    Object.assign(window, {
      showOpenFilePicker: async () => [
        {
          name: 'local.jsonl',
          getFile: async () =>
            new File([line + '\n'], 'local.jsonl', { lastModified: 1 }),
        },
      ],
    });
    render(
      <MantineProvider>
        <LocalTranscript agent="claude-code">
          <p>archive</p>
        </LocalTranscript>
      </MantineProvider>,
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Follow local file' }),
      );
    });
    expect(await screen.findByText(/local\.jsonl/u)).toBeTruthy();
    expect(screen.queryByText('archive')).toBeNull();

    // Any other hash leaves the local file in place.
    act(() => {
      window.location.hash = '#transcript';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.queryByText('archive')).toBeNull();

    act(() => {
      window.location.hash = '#turn=snap.1.0123456789abcdef01234567';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByText('archive')).toBeTruthy();
    expect(screen.queryByText(/local\.jsonl/u)).toBeNull();
  });
});
