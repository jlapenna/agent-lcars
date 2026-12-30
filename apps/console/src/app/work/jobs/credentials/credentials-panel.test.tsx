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

  it('retains metadata and disables dependent operations until a successful refresh', async () => {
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
    fireEvent.click(
      screen.getByRole('combobox', { name: 'Registered secret' }),
    );
    fireEvent.click(
      await screen.findByRole('option', { name: 'deploy-token', exact: true }),
    );
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Version to promote' }),
      { target: { value: '1' } },
    );
    for (const name of [
      'Upload version',
      'Promote version',
      'Disable delivery',
      'Enable delivery',
      'Save definition',
    ]) {
      expect(screen.getByRole('button', { name, exact: true })).toBeEnabled();
    }
    request.mockRejectedValue(new Error('read unavailable'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Refresh', exact: true }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Credential registry unavailable',
    );
    expect(
      screen.getByRole('cell', { name: 'deploy-token', exact: true }),
    ).toBeVisible();
    expect(
      screen.queryByText('No secrets registered.'),
    ).not.toBeInTheDocument();
    for (const name of [
      'Upload version',
      'Promote version',
      'Disable delivery',
      'Enable delivery',
      'Save definition',
    ]) {
      expect(screen.getByRole('button', { name, exact: true })).toBeDisabled();
    }
    expect(
      screen.getByRole('button', { name: 'Register', exact: true }),
    ).toBeEnabled();
    request.mockImplementation(
      async (input: string) =>
        new Response(JSON.stringify(input.endsWith('/secrets') ? secrets : [])),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Refresh', exact: true }),
    );
    expect(await screen.findByText('Registry refreshed')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    for (const name of [
      'Upload version',
      'Promote version',
      'Disable delivery',
      'Enable delivery',
      'Save definition',
    ]) {
      expect(screen.getByRole('button', { name, exact: true })).toBeEnabled();
    }
  });

  it('shows expiry and last use in Pacific while retaining exact instants and missing-value fallbacks', async () => {
    const secret: JobSecretRecord = {
      name: 'dated-fixture',
      kind: 'opaque',
      enabled: true,
      updatedAt: '2026-12-30T16:00:00Z',
      updatedBy: 'fixture',
      expiresAt: '2026-12-30T16:00:00Z',
      lastUsedAt: '2026-07-01T16:00:00Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (input: string) =>
          new Response(
            JSON.stringify(
              input.endsWith('/secrets')
                ? [
                    secret,
                    {
                      ...secret,
                      name: 'undated-fixture',
                      expiresAt: undefined,
                      lastUsedAt: undefined,
                    },
                  ]
                : [],
            ),
          ),
      ),
    );
    renderPanel();
    const expiry = await screen.findByText('Dec 30, 2026, 8:00 AM PST');
    expect(expiry).toHaveAttribute('datetime', secret.expiresAt);
    const lastUse = screen.getByText('Jul 1, 2026, 9:00 AM PDT');
    expect(lastUse).toHaveAttribute('datetime', secret.lastUsedAt);
    expect(
      screen.getByRole('cell', { name: 'Not declared', exact: true }),
    ).toBeVisible();
    expect(
      screen.getByRole('cell', { name: 'Never', exact: true }),
    ).toBeVisible();
  });

  it('keeps a failed read distinct from empty data and permits a read-only retry', async () => {
    const request = vi.fn().mockRejectedValue(new Error('read unavailable'));
    vi.stubGlobal('fetch', request);
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Credential registry unavailable',
    );
    expect(
      screen.queryByText('No secrets registered.'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Upload version' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Save definition' }),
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
  it.each([401, 403, 503])(
    'distinguishes denied reads from unavailable reads (%s)',
    async (status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{}', { status })),
      );
      renderPanel();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        status === 503
          ? 'Credential registry unavailable'
          : 'Credential registry access denied',
      );
      expect(
        screen.queryByText('No secrets registered.'),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Save definition' }),
      ).toBeDisabled();
      expect(
        screen.getByRole('button', { name: 'Upload version' }),
      ).toBeDisabled();
      expect(
        screen.getByRole('button', { name: 'Refresh', exact: true }),
      ).toBeEnabled();
    },
  );
});
