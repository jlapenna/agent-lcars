import {
  compilePresentation,
  compileScreen,
  type InteractionView,
  PRESENT_CATALOG_ID,
  presentSurfaceSchema,
  screenQuestionSchema,
} from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AgentForm } from './agent-form';

vi.mock('../lazy-console-markdown', async () => ({
  LazyConsoleMarkdown: (
    await vi.importActual<typeof import('../console-markdown')>(
      '../console-markdown',
    )
  ).ConsoleMarkdown,
}));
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
      prompt: 'Export **these** [rows](https://example.org/rows)?',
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
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('link', { name: 'rows' })).toHaveAttribute(
    'href',
    'https://example.org/rows',
  );
  expect(dialog.getByRole('form')).toHaveAccessibleName('Export these rows?');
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
              items: [{ text: '**Unit tests**', done: true }],
            },
            {
              kind: 'comparison',
              title: 'Time',
              rows: [
                { label: 'Before', detail: '6s' },
                { label: 'After', detail: '`4s`' },
              ],
            },
            {
              kind: 'screenshot',
              title: 'Result',
              alt: '*Work thread*',
              url: 'https://example.org/image',
            },
            {
              kind: 'deliverable',
              title: 'Download',
              description: '[Release](https://example.org/release)',
              url: 'https://example.org/file',
            },
          ],
        }}
      />
    </MantineProvider>,
  );
  expect(screen.getByText('Published')).toBeVisible();
  expect(screen.getByText(/Complete/)).toBeInTheDocument();
  expect(screen.getByText('Unit tests').tagName).toBe('STRONG');
  expect(screen.getByText('4s').tagName).toBe('CODE');
  expect(screen.getByText('Work thread').tagName).toBe('EM');
  expect(screen.getByRole('link', { name: 'Release' })).toHaveAttribute(
    'href',
    'https://example.org/release',
  );
  expect(screen.getByText('After')).toBeVisible();
  expect(screen.getByRole('link', { name: 'View screenshot' })).toHaveAttribute(
    'href',
    'https://example.org/image',
  );
  expect(
    screen.getByRole('link', { name: 'View deliverable' }),
  ).toHaveAttribute('rel', 'noreferrer');
});

it('renders Markdown links and A2UI presentation surfaces in place without images or raw HTML', () => {
  const presentation = compilePresentation(
    presentSurfaceSchema.parse({
      version: '1.0',
      createSurface: {
        surfaceId: 'result',
        catalogId: PRESENT_CATALOG_ID,
        components: [
          {
            id: 'root',
            component: 'Column',
            children: ['summary', 'checks', 'pr'],
          },
          {
            id: 'summary',
            component: 'Text',
            text: 'Updated [the spec](https://github.com/jlapenna/agent-lcars/blob/main/docs/work-interactions.md) [insecure](http://example.org) [creds](https://u:p@example.org) ![pixel](https://example.org/p.png)',
          },
          {
            id: 'checks',
            component: 'Checklist',
            items: [{ text: 'Passed `vitest`', done: true }],
          },
          {
            id: 'pr',
            component: 'Link',
            text: 'Pull request #4476',
            url: 'https://github.com/jlapenna/agent-lcars/pull/4476',
          },
        ],
      },
    }),
  );
  const { container } = render(
    <MantineProvider>
      <AgentForm
        view={{
          id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
          runId: 'r1',
          state: 'done',
          update:
            'Shipped [PR #4476](https://github.com/jlapenna/agent-lcars/pull/4476).',
          presentation,
        }}
      />
    </MantineProvider>,
  );
  expect(screen.getByRole('link', { name: 'PR #4476' })).toHaveAttribute(
    'href',
    'https://github.com/jlapenna/agent-lcars/pull/4476',
  );
  expect(screen.getByRole('link', { name: 'the spec' })).toHaveAttribute(
    'href',
    'https://github.com/jlapenna/agent-lcars/blob/main/docs/work-interactions.md',
  );
  expect(
    screen.getByRole('link', { name: 'Pull request #4476 (github.com)' }),
  ).toHaveAttribute(
    'href',
    'https://github.com/jlapenna/agent-lcars/pull/4476',
  );
  expect(screen.getByText('vitest').tagName).toBe('CODE');
  expect(container.querySelector('img')).toBeNull();
  for (const anchor of container.querySelectorAll('a')) {
    expect(anchor.getAttribute('href') ?? '').toMatch(/^https:\/\/[^@]+$/u);
  }
});

const screenView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  runId: 'r1',
  state: 'parked',
  form: compileScreen(
    screenQuestionSchema.parse({
      requestId: 'mongo',
      prompt: 'How should it upgrade?',
      surface: {
        version: '1.0',
        createSurface: {
          surfaceId: 'mongo',
          catalogId: 'lcars.jlapenna.net:question/v1',
          components: [
            {
              id: 'root',
              component: 'Column',
              children: ['why', 'path', 'notes', 'stay', 'go'],
            },
            { id: 'why', component: 'Text', text: '<b>7.0</b> is too old.' },
            {
              id: 'path',
              component: 'ChoicePicker',
              label: 'Upgrade path',
              options: [
                { label: 'Step', value: 'Step' },
                { label: 'Fresh', value: 'Fresh' },
              ],
              value: { '@path': '/path' },
              '@checks': [
                {
                  condition: {
                    '@call': 'required',
                    args: { value: { '@path': '/path' } },
                  },
                },
              ],
            },
            {
              id: 'notes',
              component: 'TextField',
              label: 'Notes',
              value: { '@path': '/notes' },
            },
            { id: 'stay-label', component: 'Text', text: 'Stay on 7.0' },
            {
              id: 'stay',
              component: 'Button',
              child: 'stay-label',
              action: { event: { name: 'stay' } },
            },
            { id: 'go-label', component: 'Text', text: 'Use this path' },
            {
              id: 'go',
              component: 'Button',
              variant: 'primary',
              child: 'go-label',
              action: { event: { name: 'go' } },
            },
          ],
        },
      },
    }),
  ),
};
function showScreen(view: InteractionView = screenView) {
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
  return () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
}
it('shows a screen in place, with literal text, and submits the pressed button', async () => {
  const sent = showScreen();
  expect(screen.getByText('<b>7.0</b> is too old.')).toBeVisible();
  fireEvent.click(screen.getByRole('radio', { name: 'Step' }));
  fireEvent.click(screen.getByRole('button', { name: 'Use this path' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Answer saved');
  expect(sent()).toMatchObject([{ action: 'go', values: { path: 'Step' } }]);
});
it('names a required field the primary button still needs', async () => {
  const sent = showScreen();
  fireEvent.click(screen.getByRole('button', { name: 'Use this path' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Check Upgrade path.',
  );
  expect(sent()).toEqual([]);
});
it('lets a person decline a screen without its required fields', async () => {
  const sent = showScreen();
  fireEvent.click(screen.getByRole('button', { name: 'Stay on 7.0' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Answer saved');
  expect(sent()).toMatchObject([{ action: 'stay', values: {} }]);
});
it('does not press a button when Enter is typed in a field', () => {
  showScreen();
  expect(
    fireEvent.keyDown(screen.getByLabelText('Notes'), { key: 'Enter' }),
  ).toBe(false);
});
it('names the button that answered a screen', () => {
  showScreen({ ...screenView, answeredBy: 'user:joe', action: 'stay' });
  expect(screen.getByRole('status')).toHaveTextContent(
    'Answered by user:joe · Stay on 7.0',
  );
  expect(screen.queryByRole('button')).toBeNull();
});
