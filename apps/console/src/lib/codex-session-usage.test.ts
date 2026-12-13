import type { Run } from '@agent-lcars/orchestrator';
import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';
import { expect, it, vi } from 'vitest';

import { summarizeCodexSessionUsage } from './codex-session-usage';

it('joins exact runs and separates review, implementation, interactive, and unknown token coverage', async () => {
  const now = '2026-12-12T19:00:00.000Z';
  const base: IssueAgentSessionDoc = {
    source: 'issue-agent',
    agent: 'codex',
    sessionId: 'root',
    runId: 'review',
    repo: { owner: 'private', name: 'repo' },
    startedAt: now,
    lastActivityAt: now,
    liveness: 'ended',
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    codexUsage: { input: 8, cached_input: null, output: 2, reasoning: 0 },
  };
  const run: Run = {
    runId: 'review',
    task: { repo: 'private/repo', issue: 42 },
    state: 'finished',
    pipeline: 'codex',
    requestId: 'request',
    requestSource: 'caller',
    leaseExpiresAt: now,
    events: [],
    createdAt: now,
    updatedAt: now,
    params: { mode: 'review' },
    result: { ok: false, summary: 'no-deliverable' },
  };
  const read = vi.fn(async (id: string) => {
    if (id === 'review') return run;
    if (id === 'implementation')
      return {
        ...run,
        runId: id,
        params: { mode: 'implement' },
      };
    if (id === 'foreign')
      return { ...run, runId: id, task: { repo: 'different/repo', issue: 42 } };
    throw new Error('Run unreadable');
  });
  const result = await summarizeCodexSessionUsage(
    [
      base,
      {
        ...base,
        sessionId: 'child',
        parentSessionId: base.sessionId,
        codexUsage: undefined,
      },
      { ...base, sessionId: 'implementation-session', runId: 'implementation' },
      { ...base, sessionId: 'interactive-session', source: 'cli' },
      { ...base, sessionId: 'foreign-session', runId: 'foreign' },
      { ...base, sessionId: 'lost-session', runId: 'unreadable' },
    ],
    read,
  );
  expect(read.mock.calls.filter(([id]) => id === 'review')).toHaveLength(1);
  expect(result.map(({ label, sessions }) => [label, sessions])).toEqual([
    ['Review', 2],
    ['Other LCARS work', 1],
    ['Interactive Codex', 1],
    ['Unclassified', 2],
  ]);
  expect(
    result[0]?.tokens.find(({ field }) => field === 'reasoning'),
  ).toMatchObject({ measured: 1, total: 0 });
  expect(
    result[0]?.tokens.find(({ field }) => field === 'cached_input'),
  ).toMatchObject({ measured: 0 });
  expect(
    result
      .find(({ label }) => label === 'Unclassified')
      ?.tokens.find(({ field }) => field === 'input'),
  ).toMatchObject({ measured: 2, total: 16 });
});
