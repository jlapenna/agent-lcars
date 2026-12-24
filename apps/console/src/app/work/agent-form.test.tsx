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
it('renders public content on the work item with no open question', () => {
  render(
    <MantineProvider>
      <AgentForm
        view={{
          id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
          runId: 'r1',
          state: 'done',
          update: 'Review ready',
          blocks: [
            { kind: 'summary', title: 'Build', text: 'Published' },
            {
              kind: 'checklist',
              title: 'Checks',
              items: [{ text: 'Unit tests', done: true }],
            },
            {
              kind: 'comparison',
              title: 'Time',
              rows: [
                { label: 'Before', detail: '6s' },
                { label: 'After', detail: '4s' },
              ],
            },
            {
              kind: 'screenshot',
              title: 'Result',
              alt: 'Work thread',
              url: 'https://example.org/image',
            },
            {
              kind: 'deliverable',
              title: 'Download',
              description: 'Release',
              url: 'https://example.org/file',
            },
          ],
        }}
      />
    </MantineProvider>,
  );
  expect(screen.getByText('Published')).toBeVisible();
  expect(screen.getByText(/Complete · Unit tests/)).toBeVisible();
  expect(screen.getByText('After')).toBeVisible();
  expect(screen.getByRole('link', { name: 'View screenshot' })).toHaveAttribute(
    'href',
    'https://example.org/image',
  );
  expect(
    screen.getByRole('link', { name: 'View deliverable' }),
  ).toHaveAttribute('rel', 'noreferrer');
});
