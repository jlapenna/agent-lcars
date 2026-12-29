import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { EditWork, type UpdateAction } from './edit-work';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

function renderEdit(
  update = vi.fn<UpdateAction>().mockResolvedValue([null, undefined]),
) {
  const editor = (
    title = 'Old title',
    description = 'Old description',
    id = 'x',
  ) => (
    <MantineProvider>
      <EditWork {...{ id, title, description, update }} running={false} />
    </MantineProvider>
  );
  const { rerender } = render(editor());
  return {
    update,
    refresh: (...args: Parameters<typeof editor>) => rerender(editor(...args)),
  };
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function closed() {
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

describe('EditWork', () => {
  it('renders nothing while a run is live', () => {
    render(
      <MantineProvider>
        <EditWork
          id="x"
          title="t"
          description="d"
          running
          update={vi.fn(async () => [null, undefined] as const)}
        />
      </MantineProvider>,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each(['Escape', 'Close'])(
    'retains both fields after %s without writing',
    async (method) => {
      const { update } = renderEdit();
      click('Edit');
      change('Title', 'Draft');
      change('Description', 'Local text');
      if (method === 'Escape')
        fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Escape' });
      else click('Close');
      await closed();
      click('Edit');
      expect(screen.getByLabelText('Title')).toHaveValue('Draft');
      expect(screen.getByLabelText('Description')).toHaveValue('Local text');
      click('Cancel edit');
      await closed();
      click('Edit');
      expect(screen.getByLabelText('Title')).toHaveValue('Old title');
      expect(screen.getByLabelText('Description')).toHaveValue(
        'Old description',
      );
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('isolates an open draft when navigating to another item', () => {
    const { refresh } = renderEdit();
    click('Edit');
    change('Title', 'Private');
    refresh('Other', 'Other text', 'y');
    expect(screen.queryByRole('dialog')).toBeNull();
    click('Edit');
    expect(screen.getByLabelText('Title')).toHaveValue('Other');
  });

  it('follows clean refreshes and requires explicit conflict resolution', async () => {
    const { refresh, update } = renderEdit();
    click('Edit');
    refresh('Updated', 'Updated text');
    expect(screen.getByLabelText('Title')).toHaveValue('Updated');
    change('Title', 'Mine');
    click('Close');
    await closed();
    refresh('Theirs', 'Latest text');
    click('Edit');
    expect(screen.getByLabelText('Title')).toHaveValue('Mine');
    expect(screen.getByLabelText('Description')).toHaveValue('Latest text');
    expect(screen.getByText('Saved title: Theirs')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(update).not.toHaveBeenCalled();
    click('Keep my title');
    refresh('Newer', 'Latest text');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    click('Use saved title');
    expect(screen.getByLabelText('Title')).toHaveValue('Newer');
    expect(update).not.toHaveBeenCalled();
  });

  it('retains a rejected edit through dismissal and clears it after retry', async () => {
    const { update, refresh } = renderEdit();
    update.mockResolvedValueOnce([
      { code: 'CONFLICT', message: 'Changed' },
      undefined,
    ]);
    click('Edit');
    change('Description', 'Retry');
    click('Save');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled(),
    );
    click('Close');
    await closed();
    refresh('New title');
    click('Edit');
    expect(screen.getByLabelText('Description')).toHaveValue('Retry');
    click('Save');
    await closed();
    expect(update).toHaveBeenLastCalledWith({
      id: 'x',
      title: 'New title',
      description: 'Retry',
      expected: { title: 'New title', description: 'Old description' },
    });
    refresh('New title', 'Later');
    click('Edit');
    expect(screen.getByLabelText('Description')).toHaveValue('Later');
  });

  it('saves the edited title and description', async () => {
    const { update } = renderEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: 'New title' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: 'x',
        expected: { title: 'Old title', description: 'Old description' },
        title: 'New title',
        description: 'Old description',
      }),
    );
  });

  it('refuses an empty title', () => {
    renderEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: ' ' },
    });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});
