import 'server-only';

import {
  DISPATCH_PIPELINES,
  isDispatchPipeline,
  pipelineContract,
} from '@agent-lcars/dispatch-contracts';

import { isControlPlaneRepository } from '@/lib/deployment';
import {
  AgentAdmissionError,
  agentProfiles,
  mayAdmitClaw,
  resolveAgentRuntime,
} from '@/lib/repository-agent-runs';
import type { CatalogAgent } from '@/lib/repository-agent-store';
import { repoKey, type WatchedRepo } from '@/lib/watched-repo';
import type { WorkPrincipal } from '@/lib/work-auth';

import type { DirectoryEntry } from './proposal';

export function agentDirectory(
  principal: WorkPrincipal,
  repos: WatchedRepo[],
  catalog: CatalogAgent[],
): DirectoryEntry[] {
  const profiles = agentProfiles();
  return repos.flatMap((watched) => {
    const repo = repoKey(watched);
    if (watched.agents === false || !isControlPlaneRepository(repo)) return [];
    const agents = DISPATCH_PIPELINES.filter((name) =>
      principal.pipelines.includes(name),
    ).map((name) => ({
      name: String(name),
      description: pipelineContract(name).displayName + ' · Coding and reports',
      labels: [pipelineContract(name).label],
    }));
    for (const { definition, enabled, vetoedBy, error } of catalog) {
      if (
        !enabled ||
        !definition ||
        definition.repository !== repo ||
        vetoedBy ||
        error ||
        isDispatchPipeline(definition.name)
      )
        continue;
      let runtime: string;
      try {
        const { pipeline } = resolveAgentRuntime(
          definition,
          principal.principal,
          profiles,
        );
        if (!mayAdmitClaw(principal, pipeline)) continue;
        runtime = pipeline;
      } catch (error) {
        if (error instanceof AgentAdmissionError) continue;
        throw error;
      }
      agents.push({
        name: definition.name,
        description:
          definition.manifest.description +
          ' · Profile ' +
          (definition.manifest.profile ?? 'default') +
          ' · Runtime ' +
          runtime,
        labels: Object.entries(watched.issueProfiles ?? {})
          .filter(([, name]) => name === definition.name)
          .map(([label]) => label),
      });
    }
    return agents.length ? [{ repo, agents }] : [];
  });
}
