import { expect, it, vi } from 'vitest';

import { LIVE_RUNS_UNAVAILABLE } from '../../lib/agent-activity';
import { developerData } from './developer-data';

const { native, github, cards, activity } = vi.hoisted(() => ({
  activity: vi.fn(),
  native: vi.fn(),
  github: vi.fn(),
  cards: vi.fn(),
}));
vi.mock('./actions', () => ({ listItems: native }));
vi.mock('./context', () => ({
  context: async () => ({
    runtime: { store: {} },
    principal: { scopes: new Set(['work.operator']) },
  }),
}));
vi.mock('../../lib/dashboard-data', () => ({
  getCachedQueueItems: github,
  getCachedAgentActivity: activity,
}));
vi.mock('../../lib/native-inbox', () => ({ getNativeInboxCards: cards }));
vi.mock('../../lib/runner-sessions', () => ({
  getRunnerSessionsByRunId: async () => ({
    sessionsByRunId: new Map(),
    warnings: [],
  }),
}));

const origin = { principal: 'user:developer', channel: 'api' };
const spec = {
  title: 'Repair search',
  description: 'Index new entries.',
  pipeline: 'claude',
  target: { repo: 'acme/web' },
};
const task = { origin, spec, state: 'failed', runs: [] };
function question(id: string, repo = 'acme/web') {
  return {
    kind: 'decision',
    queued: true,
    work: {
      ...task,
      id: 'work:' + id,
      anchor: { workId: id },
      state: 'parked',
      spec: { ...spec, target: { repo } },
    },
  };
}

it('scans past automation, restores older questions and keeps non-admin reads native', async () => {
  native
    .mockResolvedValueOnce([
      null,
      {
        items: [
          { ...task, id: 'scheduled', origin: { ...origin, channel: 'cron' } },
          { ...task, id: 'job', spec: { ...spec, pipeline: 'goose' } },
          {
            ...task,
            id: 'internal',
            spec: {
              title: spec.title,
              description: spec.description,
              pipeline: 'inbox-summary',
              priority: 'background',
              sourceKey: 'summary',
            },
          },
        ],
        nextCursor: 'older',
      },
    ])
    .mockResolvedValueOnce([
      null,
      {
        items: [
          { ...task, id: 'retry' },
          { ...task, id: 'waiting-for-ci', state: 'parked' },
          { ...task, id: 'question', state: 'parked' },
        ],
      },
    ]);
  cards.mockResolvedValueOnce([
    question('question'),
    question('older'),
    question('foreign', 'acme/docs'),
  ]);
  const view = await developerData('acme/web', false);
  expect(view.warnings).toEqual([]);
  expect(view.native.map((row) => row.id)).toEqual([
    'question',
    'older',
    'retry',
  ]);
  expect(native).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: 'older', repo: 'acme/web' }),
  );
  expect(github).not.toHaveBeenCalled();
});

it('keeps native tasks available when decision data is unavailable', async () => {
  native.mockResolvedValueOnce([null, { items: [{ ...task, id: 'retry' }] }]);
  cards.mockRejectedValueOnce(new Error('unavailable'));
  github.mockRejectedValueOnce(new Error('unavailable'));
  const view = await developerData(undefined, true);
  expect(view.native.map((row) => row.id)).toEqual(['retry']);
  expect(view.warnings).toHaveLength(2);
});

it.each([false, true])(
  'keeps all developer matches on the final page (automation sample enabled: %s)',
  async (includeAutomation) => {
    const tasks = Array.from({ length: 99 }, (_, i) => ({
      ...task,
      id: String(i),
      state: i === 98 ? 'running' : 'failed',
    }));
    if (includeAutomation) {
      native.mockResolvedValueOnce([null, { items: tasks }]);
    } else {
      native
        .mockResolvedValueOnce([
          null,
          { items: tasks.slice(0, 49), nextCursor: 'older' },
        ])
        .mockResolvedValueOnce([null, { items: tasks.slice(49) }]);
    }
    cards.mockResolvedValueOnce([]);
    const view = await developerData('acme/web', false, includeAutomation);
    expect(view.native).toHaveLength(99);
    expect(view.native.at(-1)).toEqual(tasks.at(-1));
  },
);

it('groups scheduled errors separately without crowding older developer work out of the queue', async () => {
  const day = '2026-12-20T15:00:00.000Z';
  const job = {
    ...task,
    origin: { ...origin, channel: 'cron' },
    spec: { ...spec, title: 'skill-evals · acme/web' },
    createdAt: day,
    updatedAt: day,
    runs: [
      {
        pipeline: 'goose',
        createdAt: day,
        result: { summary: 'agent-failed', message: 'Server error' },
      },
    ],
  };
  native
    .mockResolvedValueOnce([
      null,
      {
        items: Array.from({ length: 200 }, (_, i) => ({
          ...job,
          id: String(i),
        })),
        nextCursor: 'older',
      },
    ])
    .mockResolvedValueOnce([null, { items: [{ ...task, id: 'retry' }] }]);
  cards.mockResolvedValueOnce([]);
  const view = await developerData('acme/web', false, true);
  expect(view.native.map((i) => i.id)).toEqual(['retry']);
  expect(view.automation?.groups).toHaveLength(1);
  expect(view.automation?.groups[0]?.members).toHaveLength(200);
  expect(view.automation?.truncated).toBe(true);
});

it.each([
  ['Runner autoscaler status unavailable.', []],
  [LIVE_RUNS_UNAVAILABLE, ['GitHub activity may be incomplete.']],
] as const)(
  'only reports missing queue evidence for %s',
  async (warning, expected) => {
    native.mockResolvedValueOnce([null, { items: [] }]);
    cards.mockResolvedValueOnce([]);
    github.mockResolvedValueOnce({ data: { items: [] } });
    activity.mockResolvedValueOnce({
      data: { liveRuns: [], recentRuns: [], warnings: [warning] },
    });
    expect((await developerData(undefined, true)).warnings).toEqual(expected);
  },
);
