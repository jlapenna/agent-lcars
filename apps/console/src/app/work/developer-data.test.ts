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
