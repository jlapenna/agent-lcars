import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AgentForm } from './agent-form';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(() => {
  vi.unstubAllGlobals();
});
it('submits a typed answer and retires the web controls', async () => {
  const view = {
    id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
    runId: 'r1',
    state: 'running',
    form: {
      requestId: 'csv',
      prompt: 'Export?',
      fields: [
        {
          id: 'count',
          label: 'Row count',
          kind: 'number' as const,
          required: true,
        },
        {
          id: 'keep',
          kind: 'boolean' as const,
          label: 'Keep filters',
          required: false,
        },
      ],
    },
  };
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ ...view, answeredBy: 'user:joe' }),
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <MantineProvider>
      <AgentForm view={view} />
    </MantineProvider>,
  );
  expect(screen.queryByRole('spinbutton')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Answer question' }));
  expect(await screen.findByRole('dialog')).toHaveAccessibleName('Export?');
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '42' } });
  fireEvent.click(screen.getByLabelText('Keep filters'));
  fireEvent.click(screen.getByText('Submit answer'));
  expect(await screen.findByRole('status')).toHaveTextContent('Answer saved');
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    op: 'answer',
    questionId: 'csv',
    values: { count: 42, keep: true },
  });
  expect(screen.queryByText('Submit answer')).toBeNull();
});
