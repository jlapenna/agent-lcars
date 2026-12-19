import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ScheduleCreateButton } from './schedule-create-button';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}));

describe('ScheduleCreateButton', () => {
  it('opens the create form in a dialog and refreshes after saving', async () => {
    refresh.mockReset();
    const create = vi.fn().mockResolvedValue([null, { id: 'X' }]);
    render(
      <MantineProvider>
        <ScheduleCreateButton
          create={create}
          defaultRepo="jlapenna/agent-lcars"
          pipelines={['claude', 'codex']}
        />
      </MantineProvider>,
    );

    expect(
      screen.queryByRole('form', { name: 'Create schedule' }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'New schedule' }));

    expect(
      await screen.findByRole('dialog', { name: 'New schedule' }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Title/), {
      target: { value: 'Nightly sync' },
    });
    fireEvent.change(screen.getByLabelText(/^Description/), {
      target: { value: 'Run the nightly sync.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'New schedule' }),
      ).not.toBeInTheDocument(),
    );
  });
});
