import type { ItemView } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import type { ItemAnchor } from '../../lib/item-href';
import { ActionItemSummary, WorkItemSummary } from './item-summary';

const work: ItemView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'parked',
  spec: {
    title: 'Retention',
    description: 'Choose retention.',
    pipeline: 'codex',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'github:jlapenna', channel: 'github' },
  createdAt: '2026-10-09T00:00:00Z',
  updatedAt: '2026-10-09T01:00:00Z',
  runs: [
    {
      runId: 'r1',
      pipeline: 'codex',
      state: 'finished',
      createdAt: '2026-10-09T00:00:00Z',
      updatedAt: '2026-10-09T00:30:00Z',
    },
  ],
  sessions: [],
};

const github: ItemAnchor = { repo: 'jlapenna/agent-lcars', issue: 42 };

function renderWork(
  props: Partial<Parameters<typeof WorkItemSummary>[0]> = {},
) {
  render(
    <MantineProvider>
      <WorkItemSummary work={work} anchor={github} {...props} />
    </MantineProvider>,
  );
}

describe('WorkItemSummary', () => {
  for (const [anchor, href, identity, origin] of [
    [
      { workId: work.id },
      `/work/${work.id}`,
      `jlapenna/agent-lcars / ${work.id}`,
      'Native work',
    ],
    [
      github,
      '/task/jlapenna/agent-lcars/42',
      'jlapenna/agent-lcars / #42',
      'GitHub',
    ],
  ] as const) {
    it(`links a ${origin} preview to its one item page`, () => {
      renderWork({ anchor });
      expect(screen.getByRole('link', { name: 'Retention' })).toHaveAttribute(
        'href',
        href,
      );
      expect(screen.getByText(identity)).toBeInTheDocument();
      expect(screen.getByTestId('item-summary-state')).toHaveTextContent(
        'parked',
      );
      expect(screen.getByTestId('item-summary-meta')).toHaveTextContent(
        `${origin} · effective provider codex · github:jlapenna via github`,
      );
    });
  }

  it('leaves the title to the page heading on the page itself, with its revision', () => {
    renderWork({ linked: false, revision: 3 });
    // The page shell's H1 names the item; a second heading would repeat it.
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Retention' })).toBeNull();
    expect(screen.getByTestId('item-summary-meta')).toHaveTextContent(
      'authoritative state rev 3',
    );
  });

  it('links a GitHub anchor to GitHub', () => {
    renderWork();
    expect(
      screen.getByRole('link', { name: 'View on GitHub ↗' }),
    ).toHaveAttribute(
      'href',
      'https://github.com/jlapenna/agent-lcars/issues/42',
    );
  });

  it("shows a tracker issue's own status beside its source link", () => {
    const issue = {
      reference: { tracker: 'linear', id: 'issue-1' },
      identifier: 'ENG-7',
      url: 'https://linear.app/acme/issue/ENG-7',
      title: 'Retention',
      description: '',
      state: 'open',
      updatedAt: '2026-10-09T00:00:00Z',
      labels: [],
      assignees: [],
    } as unknown as NonNullable<ItemView['issue']>;
    renderWork({
      anchor: { workId: work.id },
      work: {
        ...work,
        issue: { ...issue, status: { id: 's', name: 'In Review', type: 'x' } },
      },
    });
    expect(
      screen.getByRole('link', { name: 'Linear · ENG-7 ↗' }),
    ).toHaveAttribute('href', 'https://linear.app/acme/issue/ENG-7');
    expect(screen.getByTestId('item-summary-source-status')).toHaveTextContent(
      'In Review',
    );
  });

  it('falls back to the issue state when the tracker reports no status', () => {
    const issue = {
      reference: { tracker: 'github', repo: 'jlapenna/agent-lcars', number: 9 },
      identifier: '#9',
      url: 'https://github.com/jlapenna/agent-lcars/issues/9',
      title: 'Retention',
      description: '',
      state: 'closed',
      updatedAt: '2026-10-09T00:00:00Z',
      labels: [],
      assignees: [],
    } as unknown as NonNullable<ItemView['issue']>;
    renderWork({ anchor: { workId: work.id }, work: { ...work, issue } });
    expect(screen.getByTestId('item-summary-source-status')).toHaveTextContent(
      'closed',
    );
  });

  it('shows requested versus effective provider and refused handoff without implying success', () => {
    renderWork({
      work: {
        ...work,
        providerRouting: {
          requestId: 'switch',
          requestedAt: '2026-10-09T01:00:00Z',
          actor: 'jlapenna',
          requestedPipeline: 'opencode',
          effectivePipeline: 'codex',
          status: 'refused',
          reason: 'physical-retirement-required',
        },
      },
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Requested provider opencode · effective provider codex · handoff refused (physical-retirement-required)',
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Reapply the intended label',
    );
  });

  for (const status of ['accepted', 'refused'] as const) {
    it(`shows accepted routing intent after a ${status} handoff`, () => {
      renderWork({
        work: {
          ...work,
          runs: [{ ...work.runs[0], pipeline: 'opencode' }],
          providerRouting: {
            requestId: 'saved-route',
            requestedAt: '2026-10-09T01:00:00Z',
            actor: 'jlapenna',
            requestedPipeline: status === 'accepted' ? 'codex' : 'claude',
            effectivePipeline: 'codex',
            status,
            acceptedGeneration: {
              runId: 'r1',
              requestedAt: '2026-10-09T00:00:00Z',
              pipeline: 'codex',
            },
          },
        },
      });
      expect(screen.getByTestId('item-summary-meta')).toHaveTextContent(
        'effective provider codex',
      );
      expect(screen.getByRole('status')).toHaveTextContent(
        'requested by jlapenna at Oct 8, 2026, 6:00 PM PDT',
      );
      expect(screen.getByRole('status').querySelector('time')).toHaveAttribute(
        'datetime',
        '2026-10-09T01:00:00Z',
      );
    });
  }

  it('uses immutable Work routing before any accepted label handoff', () => {
    renderWork({
      work: { ...work, runs: [{ ...work.runs[0], pipeline: 'opencode' }] },
    });
    expect(screen.getByTestId('item-summary-meta')).toHaveTextContent(
      'effective provider codex',
    );
  });

  it('uses persisted effective routing for older records without an accepted generation', () => {
    renderWork({
      work: {
        ...work,
        providerRouting: {
          requestId: 'legacy-route',
          requestedAt: '2026-10-09T01:00:00Z',
          actor: 'jlapenna',
          requestedPipeline: 'claude',
          effectivePipeline: 'codex',
          status: 'refused',
        },
      },
    });
    expect(screen.getByTestId('item-summary-meta')).toHaveTextContent(
      'effective provider codex',
    );
  });
});

describe('ActionItemSummary', () => {
  const item: ActionItem = {
    kind: 'pr',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    number: 42,
    title: 'Fix the thing',
    url: 'https://github.com/supersprinklesracing/sprinkles/pull/42',
    updatedAt: '2026-08-29T00:00:00Z',
    actionTypes: [],
    labels: [],
    assigneeLogins: [],
  };

  it('links a GitHub queue item to its one item page and to GitHub', () => {
    render(
      <MantineProvider>
        <ActionItemSummary item={item} />
      </MantineProvider>,
    );
    expect(screen.getByRole('link', { name: 'Fix the thing' })).toHaveAttribute(
      'href',
      '/task/supersprinklesracing/sprinkles/42',
    );
    expect(
      screen.getByRole('link', { name: 'View on GitHub ↗' }),
    ).toHaveAttribute('href', item.url);
    expect(screen.getByText('PR')).toBeInTheDocument();
  });
});
