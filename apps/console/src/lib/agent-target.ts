import 'server-only';

import { workRevisionSchema } from '@agent-lcars/orchestrator';
import { agentWorkSpecSchema, type WorkOrigin } from '@agent-lcars/work';

import { isControlPlaneRepository } from './deployment';
import {
  type AgentDefinition,
  agentId,
  agentKey,
} from './repository-agent-definition';
import {
  agentProfiles,
  mayAdmitClaw,
  pinnedAgentRound,
  resolveAgentRuntime,
} from './repository-agent-runs';
import type { AgentStore, CatalogAgent } from './repository-agent-store';
import { repositoryAgentStore } from './repository-agents-runtime';
import { repoKey } from './watched-repo';
import { getWatchedRepos } from './watched-repos-config';
import type { WorkGrant } from './work-grants';

export function agentRepositoryEnabled(repository: string) {
  return (
    isControlPlaneRepository(repository) &&
    getWatchedRepos().some(
      (repo) => repoKey(repo) === repository && repo.agents !== false,
    )
  );
}
export type AgentTarget = { definition: AgentDefinition; pipeline: string };
export type AgentPin = Pick<AgentDefinition, 'revision' | 'digest'> & {
  pipeline: string;
};

export function agentPin({ definition, pipeline }: AgentTarget): AgentPin {
  return { revision: definition.revision, digest: definition.digest, pipeline };
}

/** The job/workflow grant is checked by the parent. No authority is inherited by the child. */
export async function resolveAgentTarget(
  repository: string,
  name: string,
  grant: WorkGrant | undefined,
  store?: Pick<AgentStore, 'read'>,
): Promise<AgentTarget | undefined> {
  if (!grant?.scopes.includes('work.claw.admit')) return;
  const entry = await (store ?? repositoryAgentStore()).read(
    agentKey(repository, name),
  );
  return authorizedAgentTarget(repository, name, grant, entry);
}

export function authorizedAgentTarget(
  repository: string,
  name: string,
  grant: WorkGrant | undefined,
  entry: CatalogAgent | undefined,
): AgentTarget | undefined {
  if (!grant || !agentRepositoryEnabled(repository)) return;
  const definition = entry?.definition;
  if (
    !entry?.enabled ||
    entry.error ||
    entry.vetoedBy ||
    !definition ||
    definition.repository !== repository ||
    definition.name !== name
  )
    return;
  const { pipeline } = resolveAgentRuntime(
    definition,
    grant.principal,
    agentProfiles(),
  );
  if (
    !mayAdmitClaw(
      { scopes: new Set(grant.scopes), pipelines: grant.pipelines },
      pipeline,
    )
  )
    return;
  return { definition, pipeline };
}

/** An unrelated commit may have advanced the catalog. Always use the approved revision. */
export function pinnedTarget(
  target: AgentTarget | undefined,
  pin: AgentPin | undefined,
): AgentTarget | undefined {
  if (
    !target ||
    !pin ||
    pin.digest !== target.definition.digest ||
    pin.pipeline !== target.pipeline
  )
    return;
  return {
    ...target,
    definition: { ...target.definition, revision: pin.revision },
  };
}

export function agentChild(
  target: AgentTarget,
  origin: WorkOrigin,
  workId: string,
  title: string,
  message: string,
  maxAttempts: number,
) {
  const { definition, pipeline } = target;
  const spec = agentWorkSpecSchema.parse({
    title,
    description: 'Repository agent report for ' + title,
    priority: 'background',
    pipeline,
    agent: agentId(definition.repository, definition.name),
    sourceKey: workId,
  });
  const sourceRevision = workRevisionSchema.parse({
    key: workId,
    input: pinnedAgentRound(definition, message, workId),
  });
  return {
    taskId: { workId },
    requestId: workId,
    pipeline: spec.pipeline,
    priority: spec.priority,
    work: { origin, spec },
    params: { mode: 'claw', maxAttempts: String(maxAttempts) },
    sourceRevision,
  };
}
