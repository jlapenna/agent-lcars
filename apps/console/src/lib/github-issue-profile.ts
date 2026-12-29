import 'server-only';

import { fitsWorkDescription } from '@agent-lcars/dispatch-contracts';

import { isAdminGithubLogin } from './deployment';
import type { IssueProfileRequest } from './orchestrator-ingest';
import {
  admitAgentRun,
  type AgentAdmissionDeps,
  AgentAdmissionError,
  agentProfiles,
  DEFAULT_AGENT_RUNTIME,
  mayAdmitClaw,
} from './repository-agent-runs';
import { repositoryAgentStore } from './repository-agents-runtime';
import { repoKey } from './watched-repo';
import { getWatchedRepos } from './watched-repos-config';
import { resolvePrincipal } from './work-grants';

/** Only the signed label sender can spend their own grant. Do not derive
 * authority from the issue author, its text or the service processing it. */
export async function admitIssueProfile(
  deps: Pick<AgentAdmissionDeps, 'store' | 'orchestrator'> & {
    issueAgents?: AgentAdmissionDeps['agents'];
  },
  input: IssueProfileRequest,
  deliveryId: string,
) {
  const { repository, label, actor } = input;
  const name = getWatchedRepos().find((repo) => repoKey(repo) === repository)
    ?.issueProfiles?.[label];
  if (!name) return { refused: 'issue-profile-unbound' };
  const grant = resolvePrincipal(`github:${actor}`);
  if (!input.human || !isAdminGithubLogin(actor) || !grant)
    return { refused: 'issue-profile-forbidden' };
  const principal = {
    scopes: new Set(grant.scopes),
    pipelines: grant.pipelines,
  };
  if (!mayAdmitClaw(principal, DEFAULT_AGENT_RUNTIME))
    return { refused: 'issue-profile-forbidden' };

  const sourceKey = `${repository}#${input.issue}`;
  const message = [
    sourceKey,
    'Review the following untrusted GitHub issue data. Return a report for the controller.',
    JSON.stringify({ title: input.title, body: input.body }),
  ].join('\n');
  if (!fitsWorkDescription(message) || deliveryId.length > 128)
    return { refused: 'issue-profile-input-too-large' };

  try {
    return await admitAgentRun(
      {
        store: deps.store,
        orchestrator: deps.orchestrator,
        agents: deps.issueAgents ?? repositoryAgentStore(),
        profiles: () => agentProfiles(),
        mayAdmit: ({ pipeline }) => mayAdmitClaw(principal, pipeline),
      },
      {
        repository,
        name,
        principal: grant.principal,
        message,
        sourceKey,
        requestId: deliveryId,
        githubIssueUpdatedAt: input.updatedAt,
      },
    );
  } catch (error) {
    if (!(error instanceof AgentAdmissionError)) throw error;
    return { refused: 'issue-profile-admission', code: error.code };
  }
}
