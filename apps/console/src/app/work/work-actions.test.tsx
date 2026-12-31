// Follow up loads this dialog on first use; a cold import can outlast the wait.
import '../quick-task-dialog';

import {
  compilePresentation,
  compileScreen,
  PRESENT_CATALOG_ID,
  presentSurfaceSchema,
  screenQuestionSchema,
} from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadOnlyAgentInteraction } from './agent-form';
import { WorkActions } from './work-actions';

vi.mock('../lazy-console-markdown', async () => ({
  LazyConsoleMarkdown: (
    await vi.importActual<typeof import('../console-markdown')>(
      '../console-markdown',
    )
  ).ConsoleMarkdown,
}));

// 'use client' component needs an app router context - mocked the same way
// refresh-button.test.tsx does, since no <AppRouterContext.Provider> is
// mounted in this render.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

async function draftReply(value: string) {
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(
    await screen.findByRole('button', { name: /^(Reply|Follow up)$/ }),
  );
  await screen.findByRole('dialog', undefined, { timeout: 5_000 });
  fireEvent.change(await screen.findByRole('textbox'), { target: { value } });
}

const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
describe('WorkActions', () => {
  beforeEach(({ onTestFinished }) => {
    let round = 0;
    vi.stubGlobal('fetch', async () =>
      Response.json({
        id: workId,
        runId: 'work:ID1/r' + ++round,
        state: 'parked',
      }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
  });
  it.each([true, false])(
    'guards cancellation through refresh, dismissal and retry (workspace=%s)',
    async (workspace) => {
      const pending =
        Promise.withResolvers<
          readonly [{ code: string; message: string }, undefined]
        >();
      const cancel = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue([null, undefined]);
      const view = (latestRunId: string) => (
        <MantineProvider>
          <WorkActions
            id="ID1"
            context={{ title: 'Investigate' }}
            state="running"
            workspace={workspace}
            latestRunId={latestRunId}
            cancel={cancel}
          />
        </MantineProvider>
      );
      const { rerender } = render(view('work:ID1/r1'));
      const open = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        await screen.findByRole('dialog', { name: 'Cancel work?' });
        expect(screen.getByText('Investigate')).toBeVisible();
      };
      const closed = () =>
        waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await open();
      rerender(view('work:ID1/r2'));
      await closed();
      for (const name of ['Close', 'Keep working']) {
        await open();
        fireEvent.click(screen.getByRole('button', { name }));
        await closed();
      }
      await open();
      expect(cancel).not.toHaveBeenCalled();
      const confirm = screen.getByRole('button', { name: 'Cancel work' });
      fireEvent.click(confirm);
      expect(confirm).toBeDisabled();
      expect(
        screen.getByRole('button', { name: 'Keep working' }),
      ).toBeDisabled();
      fireEvent.click(confirm);
      const target = { id: 'ID1', runId: 'work:ID1/r2', state: 'running' };
      expect(cancel).toHaveBeenCalledExactlyOnceWith(target);
      await act(async () =>
        pending.resolve([{ code: 'ERROR', message: 'Try again' }, undefined]),
      );
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      await closed();
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenLastCalledWith(target);
    },
  );

  it('renders the last response in Reply and keeps the draft literal', async () => {
    render(
      <MantineProvider>
        <WorkActions
          id={workId}
          state="parked"
          cancel={vi.fn()}
          redispatch={vi.fn()}
          reply={vi.fn()}
          context={{
            title: 'Review',
            message:
              '**Ready**\n\n- See [report](https://example.org/report)\n- ![pixel](https://example.org/p.png)',
          }}
        />
      </MantineProvider>,
    );
    await draftReply('Check **this**.');
    expect(screen.getByRole('link', { name: 'report' })).toHaveAttribute(
      'href',
      'https://example.org/report',
    );
    expect(screen.getByText('Ready').tagName).toBe('STRONG');
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('Check **this**.');
  });
  it('keeps a follow-up instruction when another round arrives before submission', async () => {
    const props = {
      id: workId,
      cancel: vi.fn(),
      redispatch: vi.fn(),
      reply: vi.fn(),
    };
    const view = (state: 'done' | 'running', round: number) => (
      <MantineProvider>
        <WorkActions
          {...props}
          state={state}
          latestRunId={'work:ID1/r' + round}
        />
      </MantineProvider>
    );
    const { rerender } = render(view('done', 1));
    await draftReply('Check snapshots too.');
    rerender(view('running', 2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    rerender(view('done', 2));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Follow up', exact: true }),
    );
    expect(await screen.findByRole('textbox')).toHaveValue(
      'Check snapshots too.',
    );
    expect(props.reply).not.toHaveBeenCalled();
  });
  it('does not open a stale reply when a new question arrives', async () => {
    const props = {
      id: workId,
      state: 'parked' as const,
      cancel: vi.fn(),
      redispatch: vi.fn(),
      reply: vi.fn(),
    };
    const form = (latestRunId: string) => (
      <MantineProvider>
        <WorkActions {...props} latestRunId={latestRunId} />
      </MantineProvider>
    );
    const { rerender } = render(form('work:ID1/r1'));
    await draftReply('Use Firestore.');
    rerender(form('work:ID1/r2'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(props.reply).not.toHaveBeenCalled();
  });
  it('keeps cancellation but prohibits coding continuations for recipe occurrences', () => {
    const noop = vi.fn(async () => [null, undefined] as const);
    render(
      <MantineProvider>
        <WorkActions
          id="recipe"
          state="failed"
          recipe
          cancel={noop}
          redispatch={noop}
          reply={noop}
        />
      </MantineProvider>,
    );
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it.each([
    ['job', 'run of a repository job', false],
    ['delivery', 'still being delivered', true],
  ] as const)(
    'replaces a %s retry the server would refuse with the reason',
    (retryBlocked, reason, canReply) => {
      const noop = vi.fn(async () => [null, undefined] as const);
      render(
        <MantineProvider>
          <WorkActions
            id="x"
            state="failed"
            retryBlocked={retryBlocked}
            cancel={noop}
            redispatch={noop}
            reply={noop}
          />
        </MantineProvider>,
      );
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Reply' }) !== null).toBe(
        canReply,
      );
      expect(screen.getByText(reason, { exact: false })).toBeVisible();
    },
  );
  it.each(['parked', 'failed'] as const)(
    'offers retry for %s and cancel unless settled',
    (state) => {
      const noop = vi.fn(async () => [null, undefined] as const);
      const { rerender } = render(
        <MantineProvider>
          <WorkActions
            id="x"
            state={state}
            cancel={noop}
            redispatch={noop}
            reply={noop}
          />
        </MantineProvider>,
      );
      expect(screen.getByRole('button', { name: /Retry/ })).toBeEnabled();
      expect(screen.getByRole('button', { name: /Cancel/ })).toBeEnabled();
      rerender(
        <MantineProvider>
          <WorkActions
            id="x"
            state="done"
            cancel={noop}
            redispatch={noop}
            reply={noop}
          />
        </MantineProvider>,
      );
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
    },
  );

  it.each(['Reply', 'Retry'])(
    'starts fresh for a single %s on an issue',
    async (action) => {
      const submit = vi.fn().mockResolvedValue([null, undefined]);
      render(
        <MantineProvider>
          <WorkActions
            id="x"
            state="parked"
            issueBacked
            cancel={vi.fn()}
            redispatch={submit}
            reply={submit}
          />
        </MantineProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name: action }));
      await screen.findByRole('dialog');
      const fresh = screen.getByRole('checkbox', {
        name: /Start a new session/,
      });
      expect(fresh).not.toBeChecked();
      fireEvent.click(fresh);
      if (action === 'Reply')
        fireEvent.change(screen.getByRole('textbox'), {
          target: { value: 'Rework it' },
        });
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: action === 'Reply' ? 'Send reply' : 'Retry work',
          }),
        );
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith({
        id: 'x',
        resume: false,
        ...(action === 'Reply' ? { text: 'Rework it' } : {}),
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: action }));
      expect(
        await screen.findByRole('checkbox', { name: /Start a new session/ }),
      ).not.toBeChecked();
    },
  );

  it('offers no actions at all while a run is live', () => {
    const noop = vi.fn(async () => [null, undefined] as const);
    const { container } = render(
      <MantineProvider>
        <WorkActions
          id="x"
          state="running"
          cancel={noop}
          redispatch={noop}
          reply={noop}
        />
      </MantineProvider>,
    );
    // Cancel is offered while running; reply is not (there is nothing yet
    // to answer), and nothing else renders unexpectedly.
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Reply/ })).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('sends a reply to an agent at work and says what happens to it', async () => {
    const reply = vi.fn().mockResolvedValue([
      null,
      {
        id: workId,
        spec: { title: 'Choose decision storage' },
        admittedRunId: 'work:ID1/r1',
        resumed: false,
        steered: true,
      },
    ]);
    render(
      <MantineProvider>
        <WorkActions
          id={workId}
          state="running"
          latestRunId="work:ID1/r1"
          takesReplies
          cancel={vi.fn()}
          redispatch={vi.fn()}
          reply={reply}
        />
      </MantineProvider>,
    );
    await draftReply('Also cover the empty case.');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    });
    expect(reply).toHaveBeenCalledWith({
      id: workId,
      text: 'Also cover the empty case.',
    });
    expect(
      await screen.findByTestId('work-reply-confirmation'),
    ).toHaveTextContent('The agent reads it while it works.');
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeEnabled();
  });

  it('offers a reply box on a parked item and calls reply({ id, text })', async () => {
    const reply = vi.fn().mockResolvedValue([
      null,
      {
        id: workId,
        spec: { title: 'Choose decision storage' },
        admittedRunId: 'work:ID1/r2',
        resumed: true,
      },
    ]);
    render(
      <MantineProvider>
        <WorkActions
          id={workId}
          state="parked"
          cancel={vi.fn()}
          redispatch={vi.fn()}
          reply={reply}
        />
      </MantineProvider>,
    );
    await draftReply('Use Firestore.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    });
    await waitFor(() =>
      expect(reply).toHaveBeenCalledWith({
        id: workId,
        text: 'Use Firestore.',
      }),
    );
  });

  it('offers a reply box on a done item too -- "one more tweak"', () => {
    render(
      <MantineProvider>
        <WorkActions
          id={workId}
          state="done"
          cancel={vi.fn()}
          redispatch={vi.fn()}
          reply={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole('button', { name: 'Follow up' }),
    ).toBeInTheDocument();
  });

  it.each([
    { state: 'parked', resumed: false },
    { state: 'failed', resumed: false },
    { state: 'done', resumed: false },
    { state: 'parked', resumed: true },
    { state: 'failed', resumed: true },
    { state: 'done', resumed: true },
  ] as const)(
    'retains $state reply admission (resumed: $resumed) only for its accepted item and round',
    async ({ state, resumed }) => {
      const reply = vi.fn().mockResolvedValue([
        null,
        {
          id: workId,
          spec: { title: 'Choose decision storage' },
          admittedRunId: 'work:ID1/r2',
          resumed,
        },
      ]);
      const props = {
        id: workId,
        latestRunId: 'work:ID1/r1',
        cancel: vi.fn(),
        redispatch: vi.fn(),
        reply,
      };
      const { rerender } = render(
        <MantineProvider>
          <WorkActions {...props} state={state} />
        </MantineProvider>,
      );
      await draftReply('Use Firestore.');
      // Reply starts an async transition; finish its act scope before
      // applying the refresh, even if the draft has already cleared.
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /^(Send reply|Continue task)$/ }),
        );
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // Apply the real refresh's new state; a permanently parked test would
      // miss the original regression, which hid the note behind canReply.
      rerender(
        <MantineProvider>
          <WorkActions {...props} state="running" latestRunId="work:ID1/r2" />
        </MantineProvider>,
      );
      expect(screen.getByRole('status')).toHaveTextContent(
        resumed
          ? /saved transcript.*Resume will be attempted/
          : /fresh session.*no resumable transcript/,
      );
      expect(screen.getByTestId('work-reply-confirmation')).toHaveTextContent(
        'Choose decision storage',
      );
      expect(screen.queryByRole('textbox')).toBeNull();
      // Even retaining the old round id must not attribute this ack to ID2.
      rerender(
        <MantineProvider>
          <WorkActions
            {...props}
            id="ID2"
            state="running"
            latestRunId="work:ID1/r2"
          />
        </MantineProvider>,
      );
      expect(screen.queryByRole('status')).toBeNull();
      // A later admission of the original item must not reuse the old ack.
      rerender(
        <MantineProvider>
          <WorkActions {...props} state="running" latestRunId="work:ID1/r3" />
        </MantineProvider>,
      );
      expect(screen.queryByRole('status')).toBeNull();
    },
  );

  it.each(['done', 'parked', 'failed'] as const)(
    'retains admission when the first refreshed accepted round is already %s',
    async (state) => {
      const reply = vi.fn().mockResolvedValue([
        null,
        {
          id: workId,
          spec: { title: 'Choose decision storage' },
          admittedRunId: 'work:ID1/r2',
          resumed: false,
        },
      ]);
      const props = { id: workId, cancel: vi.fn(), redispatch: vi.fn(), reply };
      const { rerender } = render(
        <MantineProvider>
          <WorkActions {...props} state="parked" latestRunId="work:ID1/r1" />
        </MantineProvider>,
      );
      await draftReply('Finish this quickly.');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // Never observe running: the accepted round finishes before refresh.
      rerender(
        <MantineProvider>
          <WorkActions {...props} state={state} latestRunId="work:ID1/r2" />
        </MantineProvider>,
      );
      expect(await screen.findByRole('status')).toHaveTextContent(
        /fresh session/,
      );
      rerender(
        <MantineProvider>
          <WorkActions {...props} state="canceled" latestRunId="work:ID1/r2" />
        </MantineProvider>,
      );
      expect(screen.queryByRole('status')).toBeNull();
    },
  );

  it('does not attribute an accepted fresh reply to a newer round already in its response history', async () => {
    const response = [
      null,
      {
        id: workId,
        spec: { title: 'Choose decision storage' },
        admittedRunId: 'work:ID1/r2',
        resumed: false,
        runs: [{ runId: 'work:ID1/r2' }, { runId: 'work:ID1/r3' }],
      },
    ] as const;
    let finish: (value: typeof response) => void = () => undefined;
    const reply = vi.fn(
      () =>
        new Promise<typeof response>((resolve) => {
          finish = resolve;
        }),
    );
    const props = { id: workId, cancel: vi.fn(), redispatch: vi.fn(), reply };
    const { rerender } = render(
      <MantineProvider>
        <WorkActions {...props} state="parked" latestRunId="work:ID1/r1" />
      </MantineProvider>,
    );
    await draftReply('Start fresh.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
      // Another operator's r3 is visible before our r2 response arrives. Its
      // history is current, but resumed=false still describes r2 alone.
      rerender(
        <MantineProvider>
          <WorkActions {...props} state="running" latestRunId="work:ID1/r3" />
        </MantineProvider>,
      );
    });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeDisabled();
    await act(async () => {
      finish(response);
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Cancel/i })).toBeEnabled(),
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/fresh session/)).toBeNull();
  });

  it('keeps a refused reply editable without admission confirmation', async () => {
    const reply = vi
      .fn()
      .mockResolvedValue([
        { code: 'CONFLICT', message: 'task-busy' },
        undefined,
      ]);
    render(
      <MantineProvider>
        <WorkActions
          id={workId}
          latestRunId="work:ID1/r1"
          state="parked"
          cancel={vi.fn()}
          redispatch={vi.fn()}
          reply={reply}
        />
      </MantineProvider>,
    );
    await draftReply('Keep my refused draft.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Send reply' })).toBeEnabled(),
    );
    expect(screen.getByRole('textbox')).toHaveValue('Keep my refused draft.');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders persisted Markdown and A2UI updates for read-only and canceled views without mutation buttons', async () => {
    const presentation = compilePresentation(
      presentSurfaceSchema.parse({
        version: '1.0',
        createSurface: {
          surfaceId: 'res',
          catalogId: PRESENT_CATALOG_ID,
          components: [
            { id: 'root', component: 'Column', children: ['checks'] },
            {
              id: 'checks',
              component: 'Checklist',
              items: [{ text: 'Inbound Slack links normalized', done: true }],
            },
          ],
        },
      }),
    );
    const form = compileScreen(
      screenQuestionSchema.parse({
        requestId: 'q1',
        prompt: 'Deploy now?',
        surface: {
          version: '1.0',
          createSurface: {
            surfaceId: 'q1',
            catalogId: 'lcars.jlapenna.net:question/v1',
            components: [
              {
                id: 'root',
                component: 'Column',
                children: ['why', 'go', 'no'],
              },
              { id: 'why', component: 'Text', text: 'Ready for production.' },
              { id: 'go-label', component: 'Text', text: 'Ship it' },
              {
                id: 'go',
                component: 'Button',
                variant: 'primary',
                child: 'go-label',
                action: { event: { name: 'ship' } },
              },
              { id: 'no-label', component: 'Text', text: 'Hold' },
              {
                id: 'no',
                component: 'Button',
                child: 'no-label',
                action: { event: { name: 'hold' } },
              },
            ],
          },
        },
      }),
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({
          id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
          runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r2',
          state: 'running',
          update:
            'Shipped [PR #4487](https://github.com/jlapenna/agent-lcars/pull/4487).',
          presentation,
          form,
        }),
      );
    try {
      const { unmount } = render(
        <MantineProvider>
          <WorkActions
            id="01J5Z3K9QX8F0N2B4V6C8D1E3G"
            latestRunId="work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r2"
            state="canceled"
            showInteraction
            cancel={vi.fn()}
            redispatch={vi.fn()}
          />
        </MantineProvider>,
      );
      expect(
        await screen.findByRole('link', { name: 'PR #4487' }),
      ).toHaveAttribute(
        'href',
        'https://github.com/jlapenna/agent-lcars/pull/4487',
      );
      expect(
        screen.getByText(/Inbound Slack links normalized/),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Ship it' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /Cancel/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /Reply/i })).toBeNull();
      unmount();

      render(
        <MantineProvider>
          <ReadOnlyAgentInteraction
            id="01J5Z3K9QX8F0N2B4V6C8D1E3G"
            runId="work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r2"
            panel
          />
        </MantineProvider>,
      );
      expect(
        await screen.findByRole('heading', { name: 'Latest update' }),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Ship it' })).toBeDisabled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('parked question reads', () => {
  const current = { id: workId, runId: 'r1', state: 'parked' };
  const form = {
    requestId: 'storage',
    prompt: 'Choose storage',
    fields: [{ id: 'store', kind: 'text', label: 'Storage', required: true }],
  };
  function setup(...responses: Response[]) {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      responses.shift()!,
    );
    vi.stubGlobal('fetch', fetch);
    const actions = { reply: vi.fn(), redispatch: vi.fn(), cancel: vi.fn() };
    const view = (runId: string, id = workId) => (
      <MantineProvider>
        <WorkActions {...actions} id={id} latestRunId={runId} state="parked" />
      </MantineProvider>
    );
    const { rerender } = render(view('r1'));
    return {
      change: (runId: string, id?: string) => rerender(view(runId, id)),
      assertReads(count: number) {
        expect(
          fetch.mock.calls.map(([url, init]) => [
            url,
            JSON.parse(String(init.body)),
          ]),
        ).toEqual(
          Array.from({ length: count }, () => [
            '/api/work/v1/interactions',
            { op: 'read', id: workId },
          ]),
        );
        for (const action of Object.values(actions))
          expect(action).not.toHaveBeenCalled();
      },
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('clears an error on item change and refuses a response for another item', async () => {
    const id = '01J5Z3K9QX8F0N2B4V6C8D1E3H';
    const { change } = setup(
      new Response(null, { status: 503 }),
      Response.json({ ...current, form }),
      Response.json({ ...current, id }),
    );
    await screen.findByRole('alert');
    change('r1', id);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Reload question' }),
    );
    expect(await screen.findByRole('button', { name: 'Reply' })).toBeEnabled();
  });
  it.each([true, false])(
    'recovers from 503 by reading only (form present: %s)',
    async (present) => {
      const { assertReads } = setup(
        new Response(null, { status: 503 }),
        Response.json(present ? { ...current, form } : current),
      );
      expect(screen.getByText('Loading question…')).toBeVisible();
      expect(screen.queryByRole('button', { name: /Reply|Retry/ })).toBeNull();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t load the question',
      );
      expect(screen.queryByRole('button', { name: /Reply|Retry/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Reload question' }));
      const expected = present ? ['Answer question'] : ['Reply', 'Retry'];
      for (const name of expected)
        expect(await screen.findByRole('button', { name })).toBeEnabled();
      const excluded = present ? /Reply|Retry/ : /Answer question/;
      expect(screen.queryByRole('button', { name: excluded })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      assertReads(2);
    },
  );

  it.each([
    ['done', 'Follow up', 'Continue task', ['Check again.']],
    ['failed', 'Retry', 'Retry work', []],
  ] as const)(
    'recovers a failed reread inside the open %s dialog',
    async (state, open, submit, draft) => {
      const responses = [
        Response.json({ ...current, state }),
        new Response(null, { status: 503 }),
        Response.json({ ...current, state }),
      ];
      vi.stubGlobal('fetch', async () => responses.shift()!);
      const reply = vi.fn();
      const redispatch = vi.fn();
      render(
        <MantineProvider>
          <WorkActions
            id={workId}
            latestRunId="r1"
            state={state}
            issueBacked
            cancel={vi.fn()}
            reply={reply}
            redispatch={redispatch}
          />
        </MantineProvider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: open }));
      const dialog = within(await screen.findByRole('dialog'));
      for (const value of draft)
        fireEvent.change(dialog.getByRole('textbox'), { target: { value } });
      const button = dialog.getByRole('button', { name: submit });
      expect(button).toBeEnabled();

      await act(async () => {
        window.dispatchEvent(new Event('lcars:work-refresh'));
      });
      expect(button).toBeDisabled();
      for (const text of dialog.queryAllByRole('textbox'))
        fireEvent.keyDown(text, { key: 'Enter', ctrlKey: true });
      expect(reply).not.toHaveBeenCalled();
      expect(redispatch).not.toHaveBeenCalled();

      fireEvent.click(dialog.getByRole('button', { name: 'Reload question' }));
      await waitFor(() => expect(button).toBeEnabled());
      expect(
        dialog
          .queryAllByRole<HTMLTextAreaElement>('textbox')
          .map(({ value }) => value),
      ).toEqual(draft);
      expect(dialog.queryByRole('alert')).toBeNull();
    },
  );

  it('preserves a draft across refresh failure and rejects a stale round', async () => {
    const question = { ...current, form };
    const { change, assertReads } = setup(
      Response.json(question),
      new Response(null, { status: 503 }),
      Response.json(question),
      Response.json(question),
      Response.json({ ...question, runId: 'r2' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Answer question' }),
    );
    fireEvent.change(await screen.findByRole('textbox'), {
      target: { value: 'Firestore' },
    });
    await act(async () => {
      window.dispatchEvent(new Event('lcars:work-refresh'));
    });
    expect(
      screen.getByRole('button', { name: 'Submit answer' }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload question' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Submit answer' }),
      ).toBeEnabled(),
    );
    expect(await screen.findByRole('textbox')).toHaveValue('Firestore');
    change('r2');
    expect(screen.queryByDisplayValue('Firestore')).toBeNull();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Reload question' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Answer question' }),
    );
    expect(await screen.findByRole('textbox')).toHaveValue('');
    assertReads(5);
  });
});
