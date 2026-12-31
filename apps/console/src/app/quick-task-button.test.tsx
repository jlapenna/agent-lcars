import { Button, MantineProvider, Menu } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { useRef } from 'react';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { QuickTaskButton } from './quick-task-button';
import type { QuickTaskFollowUp } from './quick-task-dialog';
import {
  createItem,
  createItemWithEvidence,
  createTrackingIssue,
} from './work/actions';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('./work/actions', () => ({
  createItem: vi.fn(),
  createItemWithEvidence: vi.fn(),
  createTrackingIssue: vi.fn(),
}));
vi.mock('@mantine/notifications', () => ({
  notifications: { show: vi.fn(), update: vi.fn(), hide: vi.fn() },
}));

const REPO = { owner: 'supersprinklesracing', name: 'sprinkles' };

function MenuLaunch() {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <MantineProvider>
      <QuickTaskButton
        watchedRepos={[REPO]}
        initialRepoKey="supersprinklesracing/sprinkles"
        returnFocusTarget={trigger}
        renderTrigger={(props) => (
          <Menu>
            <Menu.Target>
              <Button ref={trigger}>More console options</Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item {...props}>New work</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
      />
    </MantineProvider>
  );
}

describe('New work from the console menu', () => {
  it('closes the menu, retains the dialog draft, and returns focus to the menu trigger', async () => {
    render(<MenuLaunch />);
    const trigger = screen.getByRole('button', {
      name: 'More console options',
    });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New work' }));
    const description = await screen.findByRole(
      'textbox',
      { name: 'Description' },
      { timeout: 5_000 },
    );
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.change(description, { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New work' }));
    expect(await screen.findByDisplayValue('Keep this draft')).toBeVisible();
  });
});

describe('a replaced control', () => {
  const button = (retired: boolean) => (
    <MantineProvider>
      <QuickTaskButton
        watchedRepos={[REPO]}
        label="Follow up"
        retired={retired}
      />
    </MantineProvider>
  );

  it('leaves the page when nobody opened it', () => {
    const view = render(button(false));
    view.rerender(button(true));
    expect(screen.queryByRole('button', { name: 'Follow up' })).toBeNull();
  });

  it('keeps an open draft', async () => {
    const view = render(button(false));
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }));
    const field = await screen.findByLabelText(
      /Instructions|Description|Request/,
      {},
      { timeout: 5_000 },
    );
    fireEvent.change(field, { target: { value: 'Half a thought' } });
    view.rerender(button(true));
    expect(screen.getByDisplayValue('Half a thought')).toBeInTheDocument();
  });
});

describe('Task follow-up', () => {
  const id = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
  const followUp = (continueTask = vi.fn().mockResolvedValue(true)) => ({
    context: { title: 'Improve backups', message: 'Backups are verified.' },
    sourceHref: '/work/' + id,
    continueTask,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:follow-up');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    window.history.replaceState(null, '', '/work?focus=' + id);
    (createItem as Mock).mockResolvedValue([null, { id: 'created' }]);
  });

  async function openFollowUp(
    options: QuickTaskFollowUp = followUp(),
    repos = [REPO],
  ) {
    render(
      <MantineProvider>
        <QuickTaskButton
          watchedRepos={repos}
          initialRepoKey="supersprinklesracing/sprinkles"
          label="Follow up"
          followUp={options}
          sourceIdentities={[{ label: 'Task', value: id }]}
          openInWorkspace
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }));
    await screen.findByRole(
      'dialog',
      { name: 'Follow up' },
      { timeout: 5_000 },
    );
  }

  it('stays centered over the task it continues', async () => {
    await openFollowUp();
    expect(screen.getByRole('dialog')).not.toHaveAttribute('data-full-screen');
  });

  it('renders the latest response as Markdown without loading remote images', async () => {
    const options = followUp();
    options.context.message =
      'See [report](https://example.com/report).\n\n' +
      '- **Setup:** Run `backup`.\n- **Undo:** Remove the job.\n\n' +
      '![pixel](https://example.com/pixel.png)';
    await openFollowUp(options);

    const report = await screen.findByRole(
      'link',
      { name: 'report' },
      { timeout: 5_000 },
    );
    expect(report).toHaveAttribute('href', 'https://example.com/report');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Setup:', { selector: 'strong' })).toBeVisible();
    expect(screen.getByText('backup', { selector: 'code' })).toBeVisible();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps one draft across outcomes and dismissal, then continues the same task', async () => {
    const options = followUp();
    await openFollowUp(options);
    expect(await screen.findByText('Backups are verified.')).toBeVisible();
    expect(
      screen.getByRole('radio', { name: 'Continue this task' }),
    ).toBeChecked();
    const field = screen.getByRole('textbox', {
      name: 'What should happen next?',
    });
    fireEvent.change(field, { target: { value: 'Check snapshots too.' } });
    fireEvent.click(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    );
    expect(field).toHaveValue('Check snapshots too.');
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }));
    await screen.findByRole('dialog');
    expect(screen.getByRole('textbox')).toHaveValue('Check snapshots too.');
    fireEvent.click(screen.getByRole('radio', { name: 'Continue this task' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue task' }));
    await waitFor(() =>
      expect(options.continueTask).toHaveBeenCalledWith(
        'Check snapshots too.',
        false,
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createItem).not.toHaveBeenCalled();
  });

  it('creates a separate task with the selected repository and original task link', async () => {
    const options = followUp();
    await openFollowUp(options);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Add a snapshot report.' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Start a new session' }),
    );
    fireEvent.click(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    );
    expect(
      screen.queryByRole('checkbox', { name: 'Start a new session' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    const request = (createItem as Mock).mock.calls[0][0];
    expect(request.spec.target.repo).toBe('supersprinklesracing/sprinkles');
    expect(request.spec.description).toContain('Add a snapshot report.');
    expect(request.spec.description).toContain(
      '](' + window.location.origin + '/work/' + id + ')',
    );
    expect(options.continueTask).not.toHaveBeenCalled();
  });

  it('keeps the continuation draft and session choice after a refusal without creating work', async () => {
    const options = followUp(vi.fn().mockResolvedValue(false));
    await openFollowUp(options, []);
    expect(
      screen.queryByRole('radio', { name: 'Create a separate task' }),
    ).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Check snapshots too.' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Start a new session' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Continue task' }));
    await waitFor(() =>
      expect(options.continueTask).toHaveBeenCalledWith(
        'Check snapshots too.',
        true,
      ),
    );
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('Check snapshots too.');
    expect(
      screen.getByRole('checkbox', { name: 'Start a new session' }),
    ).toBeChecked();
    expect(createItem).not.toHaveBeenCalled();
  });

  it('submits a continuation once and locks its outcome while admission is pending', async () => {
    let accept!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      accept = resolve;
    });
    const options = followUp(vi.fn(() => pending));
    await openFollowUp(options);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Check snapshots too.' } });
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
    expect(options.continueTask).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    expect(screen.getByRole('dialog')).toBeVisible();
    await act(async () => {
      accept(true);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createItem).not.toHaveBeenCalled();
  });

  it('only offers separate work when the source task cannot continue', async () => {
    await openFollowUp({ ...followUp(), continueTask: undefined });
    expect(
      screen.queryByRole('radio', { name: 'Continue this task' }),
    ).toBeNull();
    expect(
      screen.getByText('Create a separate task linked to the original.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create task' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Add a new report.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
  });

  it('requires removing creation-only evidence before continuing and clears creation options on success', async () => {
    const options = followUp();
    await openFollowUp(options);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Check snapshots too.' },
    });
    fireEvent.click(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    );
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: {
        files: [new File(['image'], 'failure.png', { type: 'image/png' })],
      },
    });
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'File a GitHub issue to track this work',
      }),
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Continue this task' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Screenshots can only be sent with a separate task.',
    );
    expect(
      screen.getByRole('button', { name: 'Continue task' }),
    ).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), {
      key: 'Enter',
      ctrlKey: true,
    });
    expect(options.continueTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove screenshot' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue task' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(
      screen.getByRole('button', { name: 'Follow up', exact: true }),
    );
    await screen.findByRole('dialog');
    fireEvent.click(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    );
    expect(
      screen.queryByRole('img', { name: /Screenshot preview/ }),
    ).toBeNull();
    expect(
      screen.getByRole('checkbox', {
        name: 'File a GitHub issue to track this work',
      }),
    ).not.toBeChecked();
    expect(createItemWithEvidence).not.toHaveBeenCalled();
  });

  it('retains an absolute source link when a separate task is also filed on GitHub', async () => {
    (createTrackingIssue as Mock).mockResolvedValue([
      null,
      { number: 123, url: 'https://github.com/example/repo/issues/123' },
    ]);
    await openFollowUp();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Add a new report.' },
    });
    fireEvent.click(
      screen.getByRole('radio', { name: 'Create a separate task' }),
    );
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'File a GitHub issue to track this work',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await waitFor(() => expect(createTrackingIssue).toHaveBeenCalledTimes(1));
    const { body } = (createTrackingIssue as Mock).mock.calls[0][0];
    expect(body).toContain('](' + window.location.origin + '/work/' + id + ')');
  });
});

function renderButton() {
  render(
    <MantineProvider>
      <QuickTaskButton watchedRepos={[REPO]} />
    </MantineProvider>,
  );
}

async function submit(description = 'Fix the flaky test') {
  fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
  // First activation compiles/loads the lazy dialog in the Node test runtime.
  await screen.findByRole('dialog', undefined, { timeout: 5_000 });
  fireEvent.change(await screen.findByLabelText('Description'), {
    target: { value: description },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
}

describe('New work creation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/sessions');
    // jsdom 31.3 Blobs are unreadable by Vitest's URL.createObjectURL wrapper.
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    (createItem as Mock).mockResolvedValue([undefined, { id: 'created' }]);
  });

  it('starts in the selected repository even after working elsewhere and keeps a link to the result', async () => {
    window.localStorage.setItem(
      'agent-lcars:quick-task-preferences:v1',
      JSON.stringify({ repoKey: 'other/repo', pipeline: 'codex' }),
    );
    render(
      <MantineProvider>
        <QuickTaskButton
          watchedRepos={[{ owner: 'other', name: 'repo' }, REPO]}
          initialRepoKey="supersprinklesracing/sprinkles"
        />
      </MantineProvider>,
    );
    await submit();
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    const { id, spec } = (createItem as Mock).mock.calls[0][0];
    expect(spec.target.repo).toBe('supersprinklesracing/sprinkles');
    const receipt = (notifications.update as Mock).mock.calls.at(-1)?.[0];
    expect(receipt.autoClose).toBe(false);
    render(<MantineProvider>{receipt.message}</MantineProvider>);
    expect(
      screen.getByRole('link', { name: /Open work item/ }),
    ).toHaveAttribute('href', '/work/' + id);
  });

  it('keeps the draft target across a live refresh of a scoped workspace', async () => {
    const other = { owner: 'other', name: 'repo' };
    const form = (watchedRepos: (typeof REPO)[]) => (
      <MantineProvider>
        <QuickTaskButton
          openInWorkspace
          watchedRepos={watchedRepos}
          initialRepoKey="supersprinklesracing/sprinkles"
        />
      </MantineProvider>
    );
    const { rerender } = render(form([REPO, other]));
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Fix the flaky test' },
    });
    fireEvent.click(screen.getByRole('combobox', { name: 'Repo' }));
    fireEvent.click(await screen.findByRole('option', { name: 'other/repo' }));
    expect(screen.getByRole('combobox', { name: 'Repo' })).toHaveValue(
      'other/repo',
    );

    rerender(form([other, REPO]));
    expect(screen.getByRole('combobox', { name: 'Repo' })).toHaveValue(
      'other/repo',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        expect.stringMatching(/^\/work\?focus=.+&repo=other%2Frepo$/),
      ),
    );
    expect((createItem as Mock).mock.calls[0][0].spec.target.repo).toBe(
      'other/repo',
    );
  });

  it('files no GitHub issue unless the checkbox is ticked', async () => {
    renderButton();
    await submit();
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect(createTrackingIssue).not.toHaveBeenCalled();
  });

  it('files a tracking issue after the work item when ticked', async () => {
    (createTrackingIssue as Mock).mockResolvedValue([
      undefined,
      { number: 7, url: 'https://github.com/o/r/issues/7' },
    ]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(await screen.findByLabelText('Description'), {
      target: { value: 'Fix the flaky test' },
    });
    fireEvent.click(screen.getByLabelText(/File a GitHub issue/u));
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createTrackingIssue).toHaveBeenCalledTimes(1));
    expect(createTrackingIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        workId: expect.any(String),
        repository: REPO,
        title: 'Fix the flaky test',
      }),
    );
  });

  it('gives New work the full view', async () => {
    render(
      <MantineProvider>
        <QuickTaskButton watchedRepos={[REPO]} />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    expect(
      await screen.findByRole(
        'dialog',
        { name: 'New work' },
        { timeout: 5_000 },
      ),
    ).toHaveAttribute('data-full-screen', 'true');
  });

  it('creates one repository-explicit native work item', async () => {
    renderButton();
    await submit();
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect(createItem).toHaveBeenCalledWith({
      id: expect.any(String),
      spec: expect.objectContaining({
        title: 'Fix the flaky test',
        pipeline: 'claude',
        priority: 'normal',
        target: { repo: 'supersprinklesracing/sprinkles' },
      }),
    });
    expect(notifications.update).toHaveBeenCalledWith(
      expect.objectContaining({ color: 'green' }),
    );
  });
  it.each([
    { wide: false, label: 'folds the options on a phone' },
    { wide: true, label: 'unfolds every option on a wide screen' },
  ])('$label, never the screenshot picker', async ({ wide }) => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: wide && query.includes('min-width'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    render(
      <MantineProvider>
        <QuickTaskButton watchedRepos={[REPO]} openInWorkspace />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', {}, { timeout: 5_000 });

    expect(
      screen
        .getByRole('button', { name: 'Attach screenshot' })
        .closest('details'),
    ).toBeNull();
    for (const summary of [/^Options/, 'Fallback agents']) {
      const element = screen.getByText(summary);
      await waitFor(() => expect(element.closest('details')?.open).toBe(wide));
      expect(element.hidden).toBe(wide);
    }
    vi.mocked(window.matchMedia).mockRestore();
  });

  it('reopens options closed on a phone once the screen widens', async () => {
    let wide = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          get matches() {
            return wide && query.includes('min-width');
          },
          media: query,
          addEventListener: (
            _: string,
            listener: (event: { matches: boolean }) => void,
          ) => query.includes('min-width') && listeners.add(listener),
          removeEventListener: (
            _: string,
            listener: (event: { matches: boolean }) => void,
          ) => listeners.delete(listener),
        }) as unknown as MediaQueryList,
    );
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', {}, { timeout: 5_000 });
    const options = screen.getByText(/^Options/).closest('details');
    if (!options) throw new Error('Options disclosure is missing');
    options.open = false;

    wide = true;
    act(() => listeners.forEach((listener) => listener({ matches: true })));

    await waitFor(() => expect(options.open).toBe(true));
    vi.mocked(window.matchMedia).mockRestore();
  });

  it('carries explicitly selected fallback order on this task only', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByText('Fallback agents'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    if (!screen.getByText('Fallback agents').closest('details')?.open)
      fireEvent.click(screen.getByText('Fallback agents'));
    expect(screen.getByRole('checkbox', { name: 'codex' })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Try the authorized alternate after a limit' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect(
      (createItem as Mock).mock.calls[0][0].spec.fallbackPipelines,
    ).toEqual(['codex']);
    await submit('Another task without opt-in');
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    expect(
      (createItem as Mock).mock.calls[1][0].spec.fallbackPipelines,
    ).toBeUndefined();
  });

  it('opts only the ticked task into a read-only report and disables filing a tracking issue', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    const issueCheckbox = screen.getByLabelText(/File a GitHub issue/u);
    fireEvent.click(issueCheckbox);
    expect(issueCheckbox).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Read-only report/u }));
    expect(issueCheckbox).not.toBeChecked();
    expect(issueCheckbox).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Audit the retry paths' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start report' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].spec.deliverable).toBe(
      'report',
    );
    expect(createTrackingIssue).not.toHaveBeenCalled();
    await submit('Fix what the audit found');
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    expect(
      (createItem as Mock).mock.calls[1][0].spec.deliverable,
    ).toBeUndefined();
  });

  it('opts only the selected task into a requested draft handoff', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.click(screen.getByRole('radio', { name: 'Draft pull request' }));
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Prepare the requested draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].spec.deliverable).toBe(
      'draft-pull-request',
    );
    await submit('A later normal change');
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    expect(
      (createItem as Mock).mock.calls[1][0].spec.deliverable,
    ).toBeUndefined();
  });

  it('keeps source context in the native item description', async () => {
    renderButton();
    await submit('Investigate this screen');
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].spec.description).toContain(
      'Console route: `/sessions`',
    );
  });

  it('keeps a draft when the lazily loaded dialog is dismissed and reopened', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Keep this draft' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Priority' }), {
      target: { value: 'background' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    expect(screen.getByLabelText('Description')).toHaveValue('Keep this draft');
    expect(screen.getByRole('combobox', { name: 'Priority' })).toHaveValue(
      'background',
    );
    expect(createItem).not.toHaveBeenCalled();
  });

  it('retains the same trigger and captures the click route before lazy loading', async () => {
    renderButton();
    const trigger = await screen.findByRole('button', { name: 'New work' });
    fireEvent.click(trigger);
    window.history.replaceState(null, '', '/inbox');
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    expect(screen.getByRole('button', { name: 'New work' })).toBe(trigger);
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Investigate the originating page' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].spec.description).toContain(
      'Console route: `/sessions`',
    );
  });

  it('submits the selected urgent priority without changing provider', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    const selector = screen.getByRole('combobox', { name: 'Priority' });
    fireEvent.change(selector, { target: { value: 'urgent' } });
    expect(selector).toHaveValue('urgent');
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Urgent fix' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].spec).toMatchObject({
      priority: 'urgent',
      pipeline: 'claude',
    });
  });

  it('schedules a start in local time and refuses one that has passed', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Compare the nightly runs' },
    });
    const start = screen.getByLabelText('Start at');
    fireEvent.change(start, { target: { value: '2020-01-01T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(createItem).not.toHaveBeenCalled();
    expect(start).toHaveValue('2020-01-01T09:00');

    fireEvent.change(start, { target: { value: '2099-12-28T09:47' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(1));
    expect((createItem as Mock).mock.calls[0][0].startAt).toBe(
      new Date('2099-12-28T09:47').toISOString(),
    );
  });

  it('offers to start now when the start passes during submission', async () => {
    (createItem as Mock)
      .mockResolvedValueOnce([
        {
          code: 'BAD_REQUEST',
          data: { reason: 'START_PASSED' },
          message: 'Schedule expired',
        },
        undefined,
      ])
      .mockResolvedValueOnce([undefined, { id: 'created' }]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('Start at'), {
      target: { value: '2099-12-28T09:47' },
    });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'A long description worth keeping' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(notifications.update).toHaveBeenCalled());
    const failure = vi
      .mocked(notifications.update)
      .mock.calls.find(([notification]) => notification.color === 'red');
    if (!failure) throw new Error('Expected the failure notification');
    render(<MantineProvider>{failure[0].message}</MantineProvider>);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start now' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    const [[refused], [started]] = (createItem as Mock).mock.calls;
    const { startAt, ...immediate } = refused;
    expect(startAt).toBeDefined();
    expect(started).toEqual(immediate);
  });

  it('does not start now on a half-typed start or outlive a screenshot', async () => {
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Inspect later' },
    });
    const start = screen.getByLabelText('Start at');
    const validity = vi
      .spyOn(start as HTMLInputElement, 'validity', 'get')
      .mockReturnValue({ badInput: true } as ValidityState);
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    validity.mockRestore();
    fireEvent.change(start, { target: { value: '2099-12-28T09:47' } });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: {
        files: [new File(['image'], 'screen.png', { type: 'image/png' })],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(createItem).not.toHaveBeenCalled();
    expect(createItemWithEvidence).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Description')).toHaveValue('Inspect later');
  });

  it('retries the frozen urgent request while the next draft resets to normal', async () => {
    (createItem as Mock)
      .mockResolvedValueOnce([{ message: 'Response lost' }, undefined])
      .mockResolvedValueOnce([undefined, { id: 'created' }]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(screen.getByRole('combobox', { name: 'Priority' }), {
      target: { value: 'urgent' },
    });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Urgent request with a lost response' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(notifications.update).toHaveBeenCalled());
    const failure = vi
      .mocked(notifications.update)
      .mock.calls.find(([notification]) => notification.color === 'red');
    expect(failure).toBeDefined();
    if (!failure) throw new Error('Expected the retry notification');
    render(<MantineProvider>{failure[0].message}</MantineProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    expect((createItem as Mock).mock.calls[1][0]).toEqual(
      (createItem as Mock).mock.calls[0][0],
    );
    expect((createItem as Mock).mock.calls[1][0].spec.priority).toBe('urgent');
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    expect(screen.getByRole('combobox', { name: 'Priority' })).toHaveValue(
      'normal',
    );
  });

  async function renderFailure() {
    const failure = await waitFor(() => {
      const call = vi
        .mocked(notifications.update)
        .mock.calls.find(([notification]) => notification.color === 'red');
      if (!call) throw new Error('Expected a rejection');
      return call[0];
    });
    render(<MantineProvider>{failure.message}</MantineProvider>);
  }

  it('edits a refused plain request without treating the message as an expiry signal', async () => {
    (createItem as Mock).mockResolvedValueOnce([
      { code: 'BAD_REQUEST', message: 'start time has already passed' },
      undefined,
    ]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('Start at'), {
      target: { value: '2099-12-28T09:47' },
    });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Plain request' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await renderFailure();
    expect(screen.queryByText('Start now')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit draft' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
    const [[first], [second]] = vi.mocked(createItem).mock.calls;
    expect(second.id).not.toBe(first.id);
    expect(second.startAt).toBe(new Date('2099-12-28T09:47').toISOString());
    expect(second.spec).toEqual(first.spec);
  });

  async function submitScheduledScreenshot() {
    vi.setSystemTime(new Date('2030-01-15T09:59:59'));
    (createItemWithEvidence as Mock).mockResolvedValueOnce([
      undefined,
      { id: 'created' },
    ]);
    (createTrackingIssue as Mock).mockResolvedValueOnce([
      undefined,
      { number: 7, url: 'https://github.com/o/r/issues/7' },
    ]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    const file = new File(['image'], 'screen.png', { type: 'image/png' });
    const start = '2030-01-15T10:00';
    fireEvent.change(screen.getByLabelText('Start at'), {
      target: { value: start },
    });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Inspect screenshot' },
    });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: { files: [file] },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Priority' }), {
      target: { value: 'urgent' },
    });
    fireEvent.click(
      screen.getByRole('checkbox', { name: /File a GitHub issue/ }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await renderFailure();
    expect(screen.queryByText('Start now')).toBeNull();
    expect(createTrackingIssue).not.toHaveBeenCalled();
    return { file, start };
  }

  async function recoveredIntents(file: File, start: string) {
    await waitFor(() => expect(createTrackingIssue).toHaveBeenCalledTimes(1));
    expect(createItemWithEvidence).toHaveBeenCalledTimes(2);
    const [[first], [second]] = vi.mocked(createItemWithEvidence).mock.calls;
    expect(second.get('evidence')).toBe(file);
    const before = JSON.parse(String(first.get('intent')));
    const after = JSON.parse(String(second.get('intent')));
    expect(after.startAt).toBe(new Date(start).toISOString());
    return { before, after };
  }

  it('edits scheduled evidence after a visibility refusal and preserves a newer draft', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
    });
    (createItemWithEvidence as Mock).mockResolvedValueOnce([
      { code: 'BAD_REQUEST', message: 'Repository visibility is unavailable' },
      undefined,
    ]);
    const { file, start } = await submitScheduledScreenshot();
    expect(screen.queryByText('Retry')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Newer draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit draft' }));
    expect(await screen.findByLabelText('Description')).toHaveValue(
      'Inspect screenshot',
    );
    expect(screen.getByLabelText('Start at')).toHaveValue(start);
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Edited request' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    const { before, after } = await recoveredIntents(file, start);
    for (const key of ['workId', 'requestId', 'evidenceId'])
      expect(after[key]).not.toBe(before[key]);
    expect(after).toEqual({
      ...before,
      workId: expect.any(String),
      requestId: expect.any(String),
      evidenceId: expect.any(String),
      description: 'Edited request',
      priority: 'urgent',
    });
    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    expect(await screen.findByLabelText('Description')).toHaveValue(
      'Newer draft',
    );
  });

  it('retries a lost response with the same scheduled evidence and files one tracking issue', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
    });
    (createItemWithEvidence as Mock).mockRejectedValueOnce(
      new Error('Network error'),
    );
    const { file, start } = await submitScheduledScreenshot();
    expect(screen.queryByText('Edit draft')).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    const { before, after } = await recoveredIntents(file, start);
    expect(after).toEqual(before);
  });

  it('keeps the screenshot when starting now after a scheduled upload is refused', async ({
    onTestFinished,
  }) => {
    vi.setSystemTime(new Date('2030-01-15T09:59:59'));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    (createItemWithEvidence as Mock)
      .mockResolvedValueOnce([
        {
          code: 'BAD_REQUEST',
          data: { reason: 'START_PASSED' },
          message: 'Schedule expired',
        },
        undefined,
      ])
      .mockResolvedValueOnce([undefined, { id: 'created' }]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', {}, { timeout: 5000 });
    const file = new File(['image'], 'screen.png', { type: 'image/png' });
    const description = 'Inspect screenshot';
    const start = '2030-01-15T10:00';
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: description },
    });
    fireEvent.change(screen.getByLabelText('Start at'), {
      target: { value: start },
    });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));

    const failure = await waitFor(() => {
      const call = vi
        .mocked(notifications.update)
        .mock.calls.find(([notification]) => notification.color === 'red');
      if (!call) throw new Error('Expected the failure notification');
      return call[0];
    });
    render(<MantineProvider>{failure.message}</MantineProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Start now' }));
    await waitFor(() =>
      expect(createItemWithEvidence).toHaveBeenCalledTimes(2),
    );

    const [[refused], [started]] = vi.mocked(createItemWithEvidence).mock.calls;
    expect(refused.get('evidence')).toBe(file);
    expect(started.get('evidence')).toBe(file);
    const { startAt, ...intent } = JSON.parse(String(refused.get('intent')));
    expect(startAt).toBe(new Date(start).toISOString());
    expect(intent.description).toBe(description);
    expect(JSON.parse(String(started.get('intent')))).toEqual(intent);
  });

  it('uses the evidence-aware native action for an attachment', async () => {
    (createItemWithEvidence as Mock).mockResolvedValue([
      undefined,
      { id: 'created' },
    ]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog');
    fireEvent.change(await screen.findByLabelText('Description'), {
      target: { value: 'Inspect screenshot' },
    });
    const file = new File(['image'], 'screen.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() =>
      expect(createItemWithEvidence).toHaveBeenCalledTimes(1),
    );
    const submitted = (createItemWithEvidence as Mock).mock
      .calls[0][0] as FormData;
    expect(submitted.get('evidence')).toBe(file);
    const rawIntent = submitted.get('intent');
    expect(typeof rawIntent).toBe('string');
    const wireIntent = JSON.parse(rawIntent as string) as Record<
      string,
      unknown
    >;
    expect(Object.keys(wireIntent).sort()).toEqual([
      'description',
      'evidenceId',
      'pipeline',
      'priority',
      'repository',
      'requestId',
      'source',
      'workId',
    ]);
    expect(wireIntent).not.toHaveProperty('file');
    expect(wireIntent.priority).toBe('normal');
    expect(createItem).not.toHaveBeenCalled();
  });

  it('sends a report opt-in with evidence and omits the tracking-issue choice from the wire intent', async () => {
    (createItemWithEvidence as Mock).mockResolvedValue([
      undefined,
      { id: 'created' },
    ]);
    (createTrackingIssue as Mock).mockResolvedValue([
      undefined,
      { number: 7, url: 'https://github.com/o/r/issues/7' },
    ]);
    renderButton();
    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(await screen.findByLabelText('Description'), {
      target: { value: 'Audit this screen' },
    });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: {
        files: [new File(['image'], 'screen.png', { type: 'image/png' })],
      },
    });
    fireEvent.click(screen.getByRole('radio', { name: /Read-only report/u }));
    fireEvent.click(screen.getByRole('button', { name: 'Start report' }));
    await waitFor(() =>
      expect(createItemWithEvidence).toHaveBeenCalledTimes(1),
    );
    expect(createTrackingIssue).not.toHaveBeenCalled();
    const reportSubmitted = (createItemWithEvidence as Mock).mock
      .calls[0][0] as FormData;
    const reportIntent = JSON.parse(
      reportSubmitted.get('intent') as string,
    ) as Record<string, unknown>;
    expect(reportIntent.deliverable).toBe('report');
    expect(reportIntent).not.toHaveProperty('fileGithubIssue');

    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    await screen.findByRole('dialog', undefined, { timeout: 5_000 });
    fireEvent.change(await screen.findByLabelText('Description'), {
      target: { value: 'Fix this screen' },
    });
    fireEvent.change(screen.getByLabelText('Screenshot file'), {
      target: {
        files: [new File(['image'], 'screen.png', { type: 'image/png' })],
      },
    });
    fireEvent.click(screen.getByLabelText(/File a GitHub issue/u));
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    await waitFor(() => expect(createTrackingIssue).toHaveBeenCalledTimes(1));
    const issueSubmitted = (createItemWithEvidence as Mock).mock
      .calls[1][0] as FormData;
    const issueIntent = JSON.parse(
      issueSubmitted.get('intent') as string,
    ) as Record<string, unknown>;
    expect(issueIntent).not.toHaveProperty('fileGithubIssue');
  });
});
