import type { JobSecretRecord } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JobCredentialsPanel } from './credentials-panel';

function renderPanel() {
  return render(
    <MantineProvider>
      <JobCredentialsPanel />
    </MantineProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('credential registry read states', () => {
  it('announces a pending read, then distinguishes a successfully empty registry', async () => {
    let complete: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      complete = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await ready;
        return new Response('[]');
      }),
    );
    renderPanel();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Loading credential registry',
    );
    expect(
      screen.getByRole('combobox', { name: 'Registered secret' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Register', exact: true }),
    ).toBeEnabled();
    await act(async () => {
      complete();
    });
    expect(await screen.findByText('No secrets registered.')).toBeVisible();
    expect(screen.getByText('No credential sets registered.')).toBeVisible();
    expect(
      screen.queryByText(/Loading credential registry/),
    ).not.toBeInTheDocument();
  });

  it('retains known metadata when refreshing fails', async () => {
    const secrets: JobSecretRecord[] = [
      {
        name: 'deploy-token',
        kind: 'opaque',
        enabled: false,
        updatedAt: '2026-12-30T16:00:00Z',
        updatedBy: 'fixture',
      },
    ];
    const request = vi.fn(
      async (input: string) =>
        new Response(JSON.stringify(input.endsWith('/secrets') ? secrets : [])),
    );
    vi.stubGlobal('fetch', request);
    renderPanel();
    expect(
      await screen.findByRole('cell', { name: 'deploy-token', exact: true }),
    ).toBeVisible();
    request.mockRejectedValue(new Error('read unavailable'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Refresh', exact: true }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Credential operation refused',
    );
    expect(
      screen.getByRole('cell', { name: 'deploy-token', exact: true }),
    ).toBeVisible();
    expect(
      screen.queryByText('No secrets registered.'),
    ).not.toBeInTheDocument();
  });

  it('keeps a failed read distinct from empty data and permits a read-only retry', async () => {
    const request = vi.fn().mockRejectedValue(new Error('read unavailable'));
    vi.stubGlobal('fetch', request);
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Credential registry could not be loaded',
    );
    expect(
      screen.queryByText('No secrets registered.'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Upload version' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Register', exact: true }),
    ).toBeEnabled();
    request.mockImplementation(async () => new Response('[]'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Refresh', exact: true }),
    );
    expect(await screen.findByText('No secrets registered.')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
