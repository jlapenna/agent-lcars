// @vitest-environment node
import type { Run } from '@agent-lcars/orchestrator';
import { expect, it } from 'vitest';

import { type JobRunAuthDeps, jobRunSubject } from './job-run-auth';
import type { JobOccurrence } from './repository-job-store';
import { hashRunToken } from './run-token';

const workId = '01JOBS00000000000000000000';
const runId = `work:${workId}/r1`;
const run = {
  runId,
  task: { workId },
  pipeline: 'codex',
  state: 'running',
  params: { jobOccurrence: 'b'.repeat(64) },
  leaseExpiresAt: '2026-12-27T01:00:00Z',
  queue: { tokenHash: hashRunToken('fixture-token') },
} as unknown as Run;

function subject(
  over: {
    token?: string;
    run?: Partial<Run>;
    now?: string;
    occurrenceWork?: string;
    revoked?: boolean;
  } = {},
) {
  const deps = {
    readRun: async (id: string) =>
      id === runId ? ({ ...run, ...over.run } as Run) : undefined,
    jobs: () => ({
      deps: {
        store: {
          readOccurrence: async () =>
            ({ workId: over.occurrenceWork ?? workId }) as JobOccurrence,
        },
      },
      authorizeOccurrence: (_occurrence: JobOccurrence, pipeline: string) => {
        if (pipeline !== run.pipeline) throw new Error('Wrong provider');
        if (over.revoked) throw new Error('Reserved execution profile changed');
        return { name: 'lcars-admin' };
      },
    }),
    now: () => new Date(over.now ?? '2026-12-27T00:00:00Z'),
  } as unknown as JobRunAuthDeps;
  return jobRunSubject(over.token ?? 'fixture-token', runId, deps);
}

it('names the authorized profile of a live job run', async () => {
  expect(await subject()).toBe('job-profile:lcars-admin');
});

it.each([
  ['another token', { token: 'wrong' }],
  [
    'an agent with a job id',
    { run: { pipeline: 'claw-default' } as Partial<Run> },
  ],
  ['a finished run', { run: { state: 'finished' } as Partial<Run> }],
  ['an expired lease', { now: '2026-12-27T02:00:00Z' }],
  ['a run that is not a job', { run: { params: {} } }],
  [
    'a GitHub run',
    { run: { task: { repo: 'o/r', issue: 1 } } as Partial<Run> },
  ],
  ["another Work's occurrence", { occurrenceWork: 'foreign' }],
  ['a changed or revoked profile', { revoked: true }],
])('refuses %s', async (_, over) => {
  expect(await subject(over)).toBeUndefined();
});

it('refuses an empty run ID without reading the store', async () => {
  const deps = {
    readRun: async () => {
      throw new Error('Path must be a non-empty string');
    },
  } as unknown as JobRunAuthDeps;
  expect(await jobRunSubject('fixture-token', '', deps)).toBeUndefined();
});
