import type { Run } from '@agent-lcars/orchestrator';
import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';
import { listSessionDocsByRunIds } from '@agent-lcars/telemetry/server';
import { expect, it, vi } from 'vitest';

import { readCodexReviewUsageMetrics } from './codex-review-usage-metrics';

vi.mock('@agent-lcars/telemetry/server', () => ({
  getAgentTelemetryReaderFirestore: vi.fn(),
  listSessionDocsByRunIds: vi.fn(),
}));

it('counts terminal review attempts and exports only observed per-attempt token totals', async () => {
  const now = '2026-12-01T12:00:00.000Z';
  const run: Run = {
    runId: 'private/repo#42/r1',
    task: { repo: 'private/repo', issue: 42 },
    state: 'finished',
    pipeline: 'codex',
    requestId: 'private-request',
    requestSource: 'caller',
    leaseExpiresAt: now,
    queue: { state: 'queued' },
    events: [{ at: now, to: 'finished', by: 'report' }],
    params: { mode: 'review' },
    result: { ok: true, summary: 'review' },
    createdAt: now,
    updatedAt: now,
  };
  const root: IssueAgentSessionDoc = {
    runId: run.runId,
    sessionId: 'root',
    repo: { owner: 'private', name: 'repo' },
    source: 'issue-agent',
    agent: 'codex',
    liveness: 'ended',
    startedAt: now,
    lastActivityAt: now,
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 5,
      cacheReadTokens: 15,
      outputTokens: 5,
      cacheCreationTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    codexUsage: { input: 20, cached_input: null, output: 5, reasoning: 0 },
    model: 'gpt-6.3-astra',
    codexReasoningEffort: 'low',
  };
  const read = vi.mocked(listSessionDocsByRunIds);
  read.mockResolvedValueOnce([
    root,
    {
      ...root,
      sessionId: 'child',
      parentSessionId: root.sessionId,
      codexUsage: { input: 10, cached_input: 0, output: 0, reasoning: 0 },
      codexReasoningEffort: 'medium',
    },
  ]);
  const records = {
    recentRuns: [
      run,
      run,
      {
        ...run,
        runId: 'failed',
        result: { ok: false, summary: 'no-deliverable' },
      },
      { ...run, runId: 'implementation', params: { mode: 'implement' } },
    ],
    liveRuns: [],
    outstandingOutbox: [],
    complete: true,
  };
  const result = await readCodexReviewUsageMetrics(records, now);
  const labels =
    'provider="codex",model="gpt-6.3-astra",reasoning_effort="low",outcome="review"';
  expect(result).toContain(`codex_review_attempts_window{${labels}} 1\n`);
  expect(result).toContain(
    `codex_review_tokens_window{${labels},token_kind="input"} 30\n`,
  );
  expect(result).toContain(
    `codex_review_max_tokens_window{${labels},token_kind="input"} 30\n`,
  );
  expect(result).toContain(
    `codex_review_usage_samples_window{${labels},token_kind="reasoning"} 1\n`,
  );
  expect(result).toContain(
    `codex_review_tokens_window{${labels},token_kind="reasoning"} 0\n`,
  );
  expect(result).not.toContain('token_kind="cached_input"');
  expect(result).toContain(
    'model="unknown",reasoning_effort="unknown",outcome="other"} 1',
  );
  expect(result).not.toContain('private');
  expect(read.mock.calls[0]?.[1]).toEqual([run.runId, 'failed']);

  read.mockRejectedValueOnce(new Error('unavailable'));
  const failed = await readCodexReviewUsageMetrics(records, now);
  expect(failed).toContain('codex_review_usage_read_complete 0');
  expect(failed).not.toContain('codex_review_tokens_window');
});
