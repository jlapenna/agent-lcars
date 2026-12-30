import type { AgentPipeline } from '@agent-lcars/dispatch-contracts';
import { claimPeers, type OrchestratorStore } from '@agent-lcars/orchestrator';
import { z } from 'zod';

const proprietary = ['claude', 'codex', 'agy'] as const;
export const jobAgentPools = {
  proprietary,
  any: [...proprietary, 'opencode'],
} as const satisfies Record<string, readonly AgentPipeline[]>;

export const jobPoolTarget = z.strictObject({
  pool: z.enum(['proprietary', 'any']),
});

// This snapshot ranks candidates. Queue claims still enforce the actual
// ceilings and holds, including changes after the snapshot.
export async function selectJobProviders(
  store: Pick<OrchestratorStore, 'readQueueAdmissionStatus'>,
  members: readonly AgentPipeline[],
  now: string,
  off: readonly string[] = [],
) {
  const { providers } = await store.readQueueAdmissionStatus({
    pipelines: [...new Set(members.flatMap(claimPeers))],
    now,
  });
  const byName = new Map(providers.map((p) => [p.pipeline, p]));
  function lane(pipeline: string) {
    const status = byName.get(pipeline);
    if (!status) throw new Error('Incomplete provider queue snapshot');
    return status;
  }
  const ranked = members.map((pipeline) => {
    const status = lane(pipeline);
    const claims = claimPeers(pipeline).reduce(
      (sum, peer) => sum + lane(peer).liveClaims,
      0,
    );
    const hold = status.cooldown
      ? Math.max(0, Date.parse(status.cooldown.expiresAt) - Date.parse(now))
      : 0;
    const full =
      status.maxLiveClaims !== undefined && claims >= status.maxLiveClaims;
    return {
      pipeline,
      off: off.includes(pipeline),
      hold,
      full,
      load: claims + status.queued - status.deferred,
    };
  });
  ranked.sort(
    (a, b) =>
      Number(a.off) - Number(b.off) ||
      a.hold - b.hold ||
      Number(a.full) - Number(b.full) ||
      a.load - b.load,
  );
  const [first, ...rest] = ranked;
  if (!first) throw new Error('No authorized agent in job pool');
  return {
    harness: first.pipeline,
    fallbackHarnesses: rest.map(({ pipeline }) => pipeline),
  };
}
