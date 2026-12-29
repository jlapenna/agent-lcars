import type { Run as OrchestratorRun } from '@agent-lcars/orchestrator';
import type { ItemView } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import type { LogicalWork } from '../../lib/logical-work';
import { closeIssue } from '../actions';
import type { UpdateAction } from '../work/edit-work';
import { type GithubItemDetail, ItemPageContent } from './item-page';

// `../work/actions` and `../actions` are `'use server'` modules built on
// `@orpc/next` and the GitHub client, whose imports only resolve under
// Next.js's bundler; the page only passes them to its controls.
const updateItem = vi.hoisted(() => vi.fn<UpdateAction>());
vi.mock('../work/actions', () => ({
  getItem: vi.fn(),
  cancelItem: vi.fn(),
  redispatchItem: vi.fn(),
  replyToWorkItem: vi.fn(),
  updateItem,
}));
vi.mock('../actions', () => ({
  approveAndRebase: vi.fn(),
  assignPipeline: vi.fn(),
  clearHumanNeeded: vi.fn(),
  closeIssue: vi.fn(),
  mergePr: vi.fn(),
  rebasePr: vi.fn(),
  replyToItem: vi.fn(),
  retryReplyToItem: vi.fn(),
  updateIssueContent: vi.fn(),
}));
vi.mock('../task/review-wait-action', () => ({ inspectReviewWait: vi.fn() }));
vi.mock('./../agent-activity-panel', () => ({
  PipelineBadge: ({ pipeline }: { pipeline: string }) => (
    <span>{pipeline}</span>
  ),
}));
// WorkActions and the GitHub reply call useRouter.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
// No ModalsProvider is mounted, so openConfirmModal confirms immediately.
vi.mock('@mantine/modals', () => ({
  modals: {
    openConfirmModal: vi.fn(({ onConfirm }) => onConfirm()),
  },
}));
vi.mock('@mantine/notifications', () => ({
  notifications: { show: vi.fn() },
}));

const parkedItem: ItemView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'parked',
  spec: {
    title: 'Add healthz',
    description: 'd',
    pipeline: 'claude',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'user:jlapenna', channel: 'api' },
  createdAt: '2026-08-26T10:00:00.000Z',
  updatedAt: '2026-08-26T10:05:00.000Z',
  runs: [
    {
      runId: 'work:x/r1',
      state: 'finished',
      pipeline: 'claude',
      createdAt: '2026-08-26T10:00:00.000Z',
      updatedAt: '2026-08-26T10:05:00.000Z',
    },
  ],
  sessions: [
    {
      sessionId: 'sess_1',
      runId: 'work:x/r1',
      startedAt: '2026-08-26T10:00:00.000Z',
      lastActivityAt: '2026-08-26T10:05:00.000Z',
      transcriptGcsUri: 'gs://bucket/sess_1.jsonl',
    },
  ],
};

function renderDetail(item: ItemView, canViewSessions = false) {
  render(
    <MantineProvider>
      <ItemPageContent
        detail={{ status: 'ok', item }}
        canViewSessions={canViewSessions}
      />
    </MantineProvider>,
  );
}

const sectionOrder = () =>
  screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);

describe('native item page', () => {
  beforeEach(({ onTestFinished }) => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ id: parkedItem.id, runId: 'work:x/r1', state: 'parked' }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
  });
  it('formats the native task description in read-only Source', () => {
    const item = {
      ...parkedItem,
      spec: { ...parkedItem.spec, description: 'Check `healthz`.' },
    };
    render(
      <MantineProvider>
        <ItemPageContent
          detail={{ status: 'ok', item }}
          canViewSessions={false}
          canOperate={false}
        />
      </MantineProvider>,
    );
    const source = screen
      .getByRole('heading', { name: 'Source' })
      .closest('section')!;
    expect(within(source).getByText('healthz').tagName).toBe('CODE');
  });

  it('renders the tracker description in Source', () => {
    renderDetail({
      ...parkedItem,
      issue: {
        reference: {
          tracker: 'github',
          repo: 'jlapenna/agent-lcars',
          issue: 42,
        },
        identifier: '#42',
        title: 'Health check',
        description:
          'Add [health check](https://example.org/health) to `server.ts`.',
        url: 'https://github.com/jlapenna/agent-lcars/issues/42',
        updatedAt: parkedItem.updatedAt,
        state: 'open',
        labels: [],
        assignees: [],
      },
    });
    fireEvent.click(screen.getByText('Current issue description'));
    expect(screen.getByRole('link', { name: 'health check' })).toHaveAttribute(
      'href',
      'https://example.org/health',
    );
    expect(screen.getByText('server.ts').tagName).toBe('CODE');
  });
  it.each(['source-managed', 'recipe'] as const)(
    'offers separate follow-up on a completed %s item in Full details',
    async (kind) => {
      const item: ItemView = {
        ...parkedItem,
        state: 'done',
        ...(kind === 'source-managed'
          ? { origin: { ...parkedItem.origin, principal: 'svc:fleet-triage' } }
          : {
              spec: {
                title: parkedItem.spec.title,
                description: parkedItem.spec.description,
                target: { repo: 'jlapenna/agent-lcars' },
                pipeline: 'goose',
                priority: 'background',
                jobOccurrence: 'a'.repeat(64),
              },
            }),
      };
      render(
        <MantineProvider>
          <ItemPageContent
            detail={{ status: 'ok', item }}
            canViewSessions={false}
            watchedRepos={[{ owner: 'jlapenna', name: 'agent-lcars' }]}
          />
        </MantineProvider>,
      );
      const followUp = await screen.findByRole('button', {
        name: 'Follow up',
        exact: true,
      });
      fireEvent.click(followUp);
      const dialog = await screen.findByRole(
        'dialog',
        { name: 'Follow up' },
        { timeout: 5_000 },
      );
      expect(
        within(dialog).getByText(
          'Create a separate task linked to the original.',
        ),
      ).toBeVisible();
      expect(
        within(dialog).queryByRole('button', { name: 'Continue task' }),
      ).toBeNull();
    },
  );
  it('shows one acceptance panel per PR and preserves the workflow merge anchor across runs', () => {
    const mergeCommit = 'c'.repeat(40);
    function run(
      id: number,
      repo: string,
      number: number,
      merged = false,
    ): ItemView['runs'][number] {
      const runId = 'work:x/r' + id;
      return {
        runId,
        state: 'finished',
        pipeline: 'claude',
        createdAt: parkedItem.createdAt,
        updatedAt: parkedItem.updatedAt,
        delivery: {
          runId,
          repo,
          number,
          baseRef: 'main',
          head: 'a'.repeat(40),
          observedAt: parkedItem.updatedAt,
          state: merged ? 'complete' : 'waiting',
          ...(merged ? { mergeCommit } : {}),
        },
      };
    }
    renderDetail({
      ...parkedItem,
      runs: [
        run(1, 'org/app', 7),
        run(2, 'org/app', 7, true),
        run(3, 'org/app', 7),
        run(4, 'org/other', 7),
        run(5, 'org/app', 8),
      ],
    });
    expect(
      screen.getAllByRole('button', { name: 'Check evidence' }),
    ).toHaveLength(3);
    expect(
      document.getElementById('acceptance-' + mergeCommit),
    ).toContainElement(screen.getByRole('link', { name: 'org/app#7' }));
  });

  it('links only the current failed restore to the existing fresh session controls', async () => {
    const failed = {
      ...parkedItem,
      state: 'failed' as const,
      timeline: [
        {
          at: parkedItem.updatedAt,
          label: 'Session restore failed',
          runId: 'work:x/r1',
        },
      ],
    };
    renderDetail(failed);
    expect(screen.getByRole('link', { name: 'Go to Actions' })).toHaveAttribute(
      'href',
      '#item-actions',
    );
    const reply = await screen.findByRole('button', { name: /Reply/i });
    expect(document.getElementById('item-actions')).toContainElement(reply);
    fireEvent.click(reply);
    expect(
      await screen.findByRole('checkbox', { name: 'Start a new session' }),
    ).not.toBeChecked();
    cleanup();
    renderDetail({ ...failed, state: 'running' });
    expect(screen.queryByRole('link', { name: 'Go to Actions' })).toBeNull();
  });

  it('renders the conversation view and a reply box for a parked item', async () => {
    renderDetail(parkedItem);
    // The conversation view (Task 5) replaced the raw description block --
    // round 1's human turn is the item's own description.
    expect(screen.getByText('d')).toBeInTheDocument();
    // `replyToWorkItem` is wired through, so a parked item offers a reply.
    expect(
      await screen.findByRole('button', { name: /Reply/i }),
    ).toBeInTheDocument();
  });

  it('puts the conversation next to actions and deliverables before execution history', () => {
    renderDetail(parkedItem);
    expect(sectionOrder()).toEqual([
      'Conversation',
      'Actions',
      'Deliverables',
      'Source',
      'Timeline',
      'Runs',
      'Session history',
      'External artifacts',
    ]);
    expect(screen.queryByRole('link', { name: 'Add healthz' })).toBeNull();
  });

  it('links sessions only for a principal who may view them', () => {
    renderDetail(parkedItem, false);
    expect(screen.queryByRole('link', { name: 'sess_1' })).toBeNull();
    cleanup();
    renderDetail(parkedItem, true);
    expect(screen.getByRole('link', { name: 'sess_1' })).toHaveAttribute(
      'href',
      '/sessions/sess_1',
    );
  });

  it('shows the load error as the page', () => {
    render(
      <MantineProvider>
        <ItemPageContent
          detail={{
            status: 'error',
            message: 'Your GitHub login has no work grant.',
          }}
          canViewSessions={false}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('item-page-error')).toHaveTextContent(
      'Your GitHub login has no work grant.',
    );
    expect(screen.queryByTestId('item-summary')).toBeNull();
  });

  it.each(['conflict', 'exception'])(
    'keeps the draft across a running refresh after a save %s',
    async (failure) => {
      const page = (state: ItemView['state']) => (
        <MantineProvider>
          <ItemPageContent
            detail={{ status: 'ok', item: { ...parkedItem, state } }}
            canViewSessions={false}
            canOperate
          />
        </MantineProvider>
      );
      updateItem.mockClear();
      if (failure === 'conflict') {
        updateItem.mockResolvedValueOnce([
          { code: 'CONFLICT', message: 'task-busy' },
          undefined,
        ]);
      } else {
        updateItem.mockRejectedValueOnce(new Error('Save interrupted'));
      }
      const { rerender } = render(page('parked'));
      const edit = () =>
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      edit();
      fireEvent.change(screen.getByLabelText('Title'), {
        target: { value: 'Mine' },
      });
      fireEvent.change(screen.getByLabelText('Description'), {
        target: { value: 'Unsaved' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled(),
      );
      rerender(page('running'));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
      expect(sectionOrder()).not.toContain('Source');
      rerender(page('parked'));
      edit();
      expect(screen.getByLabelText('Title')).toHaveValue('Mine');
      expect(screen.getByLabelText('Description')).toHaveValue('Unsaved');
      expect(updateItem).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps Edit and Cancel for a pipeline-restricted operator while hiding dispatch and read-only mutations', () => {
    render(
      <MantineProvider>
        <ItemPageContent
          detail={{ status: 'ok', item: parkedItem }}
          canViewSessions={false}
          canOperate
          canDispatch={false}
        />
      </MantineProvider>,
    );
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reply/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
    cleanup();
    render(
      <MantineProvider>
        <ItemPageContent
          detail={{ status: 'ok', item: parkedItem }}
          canViewSessions={false}
          canOperate={false}
          canDispatch={false}
        />
      </MantineProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
});

describe('claw agent run detail', () => {
  const first = 'Why did the backup alert fire?';
  const second = 'And why did the restore check pass?';
  const run = (n: number, question: string, message: string) => ({
    runId: `work:01J5Z3K9QX8F0N2B4V6C8D1E3H/r${n}`,
    state: 'finished' as const,
    pipeline: 'claw-investigator',
    createdAt: `2026-11-14T10:0${n}:00.000Z`,
    updatedAt: `2026-11-14T10:0${n}:30.000Z`,
    sourceRevision: {
      key: String(n).repeat(64),
      input: {
        agent: 'jlapenna/homelab/investigator',
        revision: 'c'.repeat(40),
        digest: 'd'.repeat(64),
        requireToolEvidence: true,
        message: question,
      },
    },
    revisionAttempt: 1,
    result: { ok: true, summary: 'report', message },
  });
  const clawItem: ItemView = {
    id: '01J5Z3K9QX8F0N2B4V6C8D1E3H',
    state: 'done',
    spec: {
      title: `jlapenna/homelab/investigator: ${first}`,
      description:
        "Run of repository-owned agent jlapenna/homelab/investigator, source key alert:backup. Each round's message and pinned definition are its revision input.",
      pipeline: 'claw-investigator',
      priority: 'background',
      agent: 'jlapenna/homelab/investigator',
      sourceKey: 'alert:backup',
    },
    origin: { principal: 'user:jlapenna', channel: 'console' },
    createdAt: '2026-11-14T10:00:00.000Z',
    updatedAt: '2026-11-14T10:05:00.000Z',
    runs: [
      run(1, first, 'The backup job hit its two-hour timeout on riker.'),
      run(2, second, 'The restore check read a cached snapshot.'),
    ],
    sessions: [],
  };

  it('links each report to its own complete message even when earlier rounds are folded', () => {
    render(
      <MantineProvider>
        <ItemPageContent
          canViewSessions={false}
          detail={{
            status: 'ok',
            item: {
              ...clawItem,
              timeline: clawItem.runs.map((r) => ({
                runId: r.runId,
                at: r.updatedAt,
                label: 'Run succeeded',
              })),
            },
          }}
        />
      </MantineProvider>,
    );
    const reportLinks = (panel: HTMLElement) =>
      within(panel).getAllByRole<HTMLAnchorElement>('link', {
        name: 'Read full report',
      });
    const links = reportLinks(screen.getByRole('region', { name: 'Timeline' }));
    expect(
      reportLinks(screen.getByTestId('task-deliverables')).map((a) => a.hash),
    ).toEqual(links.map((a) => a.hash));
    expect(links).toHaveLength(2);
    for (const [index, link] of links.entries()) {
      const target = document.getElementById(
        decodeURIComponent(link.hash.slice(1)),
      );
      expect(target).toHaveTextContent(
        clawItem.runs[index].result?.message ?? 'Missing report',
      );
    }
  });

  it("shows each round's own question beside its report and offers no coding mutations", () => {
    renderDetail(clawItem);
    expect(screen.getAllByText(first)).toHaveLength(1);
    expect(screen.getAllByText(second)).toHaveLength(1);
    expect(
      screen.getByText('The backup job hit its two-hour timeout on riker.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('The restore check read a cached snapshot.'),
    ).toBeInTheDocument();
    const turns = document.body.textContent ?? '';
    expect(turns.indexOf(first)).toBeLessThan(
      turns.indexOf('two-hour timeout'),
    );
    expect(turns.indexOf('two-hour timeout')).toBeLessThan(
      turns.indexOf(second),
    );
    expect(turns.indexOf(second)).toBeLessThan(
      turns.indexOf('cached snapshot'),
    );
    expect(screen.getAllByText('Claw job · claw-investigator')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Reply/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/i })).toBeNull();
  });
});

const work: LogicalWork = {
  task: {
    repository: { owner: 'supersprinklesracing', name: 'sprinkles' },
    issueNumber: 42,
  },
  title: 'Fix the thing',
  url: 'https://github.com/supersprinklesracing/sprinkles/issues/42',
  state: 'active',
  runs: [],
  anomalies: [],
  provenance: { kind: 'authoritative', revision: 3 },
};

const run: OrchestratorRun = {
  runId: 'supersprinklesracing/sprinkles#42/r1',
  task: { repo: 'supersprinklesracing/sprinkles', issue: 42 },
  state: 'running',
  pipeline: 'claude',
  requestId: 'request-1',
  leaseExpiresAt: '2026-08-29T01:00:00Z',
  events: [{ at: '2026-08-29T00:00:00Z', to: 'pending', by: 'request' }],
  createdAt: '2026-08-29T00:00:00Z',
  updatedAt: '2026-08-29T00:01:00Z',
};

const item: ActionItem = {
  kind: 'issue',
  repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
  number: 42,
  title: 'Fix the thing',
  url: 'https://github.com/supersprinklesracing/sprinkles/issues/42',
  updatedAt: '2026-08-29T00:00:00Z',
  actionTypes: [],
  labels: [],
  assigneeLogins: [],
};

function githubTask(
  overrides: Partial<GithubItemDetail> = {},
): GithubItemDetail {
  return {
    status: 'ok',
    work,
    runs: [],
    item,
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    anchorState: 'open',
    generatedAt: '2026-08-29T00:00:00Z',
    ...overrides,
  } as GithubItemDetail;
}

function renderGithub(task: GithubItemDetail) {
  render(
    <MantineProvider>
      <ItemPageContent detail={{ status: 'ok', task }} canViewSessions />
    </MantineProvider>,
  );
}

describe('GitHub item page', () => {
  it('heads the page with the GitHub anchor and its authoritative state', () => {
    renderGithub(githubTask());
    expect(
      screen.getByText('supersprinklesracing/sprinkles / #42'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Fix the thing' })).toBeNull();
    expect(
      screen.getByRole('link', { name: 'View on GitHub ↗' }),
    ).toHaveAttribute('href', work.url);
    expect(screen.getByTestId('logical-work-state')).toHaveTextContent(
      'active',
    );
    expect(screen.getByText('authoritative state rev 3')).toBeInTheDocument();
    expect(screen.getByTestId('no-authoritative-runs')).toBeInTheDocument();
  });

  it('does not offer a conversation link on a GitHub item without conversation history', () => {
    renderGithub(
      githubTask({
        runs: [
          {
            ...run,
            state: 'finished',
            events: [
              ...run.events,
              { at: run.updatedAt, by: 'report', to: 'finished' },
            ],
            result: { ok: true, summary: 'report', message: 'Volume at 41%.' },
          },
        ],
      }),
    );
    expect(screen.getByText('The agent generated a report')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Read full report' })).toBeNull();
  });

  it('renders authoritative run history without an Actions-attempt fallback', () => {
    renderGithub(githubTask({ runs: [run] }));
    expect(screen.getByTestId('runs-section')).toBeInTheDocument();
    expect(screen.getByText('Work was requested')).toBeVisible();
    fireEvent.click(screen.getByText(/Event log/));
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: 'Run 1' });
    expect(link).toHaveAttribute(
      'href',
      '#run-supersprinklesracing%2Fsprinkles%2342%2Fr1',
    );
    expect(
      document.getElementById(decodeURIComponent(link.hash.slice(1))),
    ).toBeInTheDocument();
    expect(screen.getByText('Run requested')).toBeVisible();
    expect(
      screen.queryByTestId('logical-work-attempts'),
    ).not.toBeInTheDocument();
  });

  it("offers the item's overflow actions in its summary", async () => {
    vi.mocked(closeIssue).mockResolvedValue({ ok: true });
    renderGithub(githubTask());
    fireEvent.click(
      screen.getByRole('button', { name: 'More actions for #42' }),
    );
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Close issue' }),
    );
    await waitFor(() => expect(closeIssue).toHaveBeenCalledTimes(1));
  });

  it('offers the review wait only for an open pull request, and no native edit form', () => {
    renderGithub(githubTask({ item: { ...item, kind: 'pr' } }));
    expect(
      screen.getByRole('button', { name: 'Check current review status' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save/i })).toBeNull();
    cleanup();
    renderGithub(githubTask());
    expect(
      screen.queryByRole('button', { name: 'Check current review status' }),
    ).toBeNull();
    cleanup();
    renderGithub(
      githubTask({ item: { ...item, kind: 'pr' }, anchorState: 'closed' }),
    );
    expect(
      screen.queryByRole('button', { name: 'Check current review status' }),
    ).toBeNull();
  });

  it('shares the native page sections when the anchor has a work history', () => {
    renderGithub(
      githubTask({
        runs: [run],
        spec: parkedItem.spec,
        history: { ...parkedItem, id: 'supersprinklesracing/sprinkles#42' },
      }),
    );
    expect(sectionOrder()).toEqual([
      'Conversation',
      'Actions',
      'Deliverables',
      'Source',
      'Timeline',
      'Runs',
      'Session history',
      'External artifacts',
    ]);
    expect(screen.getByTestId('work-spec-snapshot')).toBeInTheDocument();
    expect(screen.getByTestId('item-summary-state')).toHaveTextContent(
      'parked',
    );
    expect(
      screen.getByRole('button', { name: 'Reply on GitHub' }),
    ).toBeInTheDocument();
  });
});
