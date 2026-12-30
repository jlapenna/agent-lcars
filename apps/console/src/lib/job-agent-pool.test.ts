import type { ProviderQueueAdmissionStatus } from '@agent-lcars/orchestrator';
import { expect, it } from 'vitest';

import { jobAgentPools, selectJobProviders } from './job-agent-pool';

const now = '2026-12-02T12:00:00.000Z';
function queue(changes: Record<string, Partial<ProviderQueueAdmissionStatus>>) {
  return {
    readQueueAdmissionStatus: async ({
      pipelines,
    }: {
      pipelines: readonly string[];
    }) => ({
      observedAt: now,
      provenance: 'orchestrator' as const,
      providers: pipelines.map((pipeline) => ({
        pipeline,
        queued: 0,
        deferred: 0,
        liveClaims: 0,
        eligible: 0,
        ...changes[pipeline],
      })),
    }),
  };
}
function cooldown(pipeline: string, minutes: number) {
  return {
    pipeline,
    runId: 'limited',
    observedAt: now,
    expiresAt: new Date(Date.parse(now) + minutes * 60000).toISOString(),
  };
}
it('prefers an idle provider over a full lane and a quota hold', async () => {
  const store = queue({
    claude: { cooldown: cooldown('claude', 60) },
    codex: { liveClaims: 1, maxLiveClaims: 1 },
    agy: { queued: 4 },
  });
  expect(
    await selectJobProviders(store, jobAgentPools.proprietary, now),
  ).toEqual({
    harness: 'agy',
    fallbackHarnesses: ['codex', 'claude'],
  });
  expect(
    (await selectJobProviders(store, jobAgentPools.any, now)).harness,
  ).toBe('opencode');
});
it('counts the shared Pi load without routing a pool job to Pi', async () => {
  const store = queue({
    opencode: { maxLiveClaims: 2 },
    pi: { liveClaims: 2 },
    agy: { queued: 4 },
    codex: { queued: 7, deferred: 4 },
    claude: { liveClaims: 4 },
  });
  expect(await selectJobProviders(store, jobAgentPools.any, now)).toEqual({
    harness: 'codex',
    fallbackHarnesses: ['claude', 'agy', 'opencode'],
  });
});
it('queues behind the earliest reset when all members are held', async () => {
  const store = queue({
    claude: { cooldown: cooldown('claude', 30) },
    codex: { cooldown: cooldown('codex', 15) },
    agy: { cooldown: cooldown('agy', 60) },
  });
  expect(
    (await selectJobProviders(store, jobAgentPools.proprietary, now)).harness,
  ).toBe('codex');
});
