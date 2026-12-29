import 'server-only';

import {
  DISPATCH_PIPELINES,
  isDispatchPipeline,
  pipelineContract,
  serializedJsonBytes,
} from '@agent-lcars/dispatch-contracts';

import { isControlPlaneRepository } from '@/lib/deployment';
import {
  AgentAdmissionError,
  agentProfiles,
  mayAdmitClaw,
  resolveAgentRuntime,
} from '@/lib/repository-agent-runs';
import type { AgentStore, CatalogAgent } from '@/lib/repository-agent-store';
import { repoKey, type WatchedRepo } from '@/lib/watched-repo';
import type { WorkPrincipal } from '@/lib/work-auth';

import { repositoryAgentStore } from './repository-agents-runtime';
import { getWatchedRepos } from './watched-repos-config';
import { grantForPrincipal } from './work-grants';
import { safeEvidence } from './workflow-evidence';

type DirectoryPrincipal = Pick<
  WorkPrincipal,
  'principal' | 'pipelines' | 'scopes'
>;

export function agentDirectory(
  principal: DirectoryPrincipal,
  repos: WatchedRepo[],
  catalog: CatalogAgent[],
  audience: 'controller' | 'planner' = 'controller',
) {
  if (!principal.scopes.has('work.operator')) return [];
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
          audience === 'planner'
            ? definition.manifest.description
            : definition.manifest.description +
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

/** Only the origin's local, currently authorized choices. Keep the request
 * intact and never project the operator's profile or runtime into a brief. */
export async function plannerMessage(
  agent: string,
  principal: string,
  message: string,
  store?: Pick<AgentStore, 'list'>,
) {
  if (!agent.endsWith('/planner')) return message;
  const repo = agent.slice(0, -'/planner'.length);
  const grant = grantForPrincipal(principal);
  const choices: { name: string; description: string; coding: boolean }[] = [];
  if (grant?.scopes.includes('work.operator')) {
    const watched = getWatchedRepos().filter((r) => repoKey(r) === repo);
    const catalog = grant.scopes.includes('work.claw.admit')
      ? await (store ?? repositoryAgentStore()).list()
      : [];
    const [local] = agentDirectory(
      { ...grant, scopes: new Set(grant.scopes) },
      watched,
      catalog,
      'planner',
    );
    for (const { name, description } of local?.agents ?? []) {
      if (name === 'planner' || !safeEvidence(description)) continue;
      const choice = {
        name,
        description: description.slice(0, 512),
        coding: isDispatchPipeline(name),
      };
      if (serializedJsonBytes([...choices, choice]) > 8192) break;
      choices.push(choice);
    }
  }
  // This response is assembled after reading the bounded Work document.
  // Even a maximal request must remain inside the untrusted request field.
  return JSON.stringify({ availableAgents: choices, request: message });
}
