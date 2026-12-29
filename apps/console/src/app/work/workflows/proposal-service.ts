import 'server-only';

import { createHash } from 'node:crypto';

import {
  type ProposalDocument,
  withFullRunMessages,
} from '@agent-lcars/orchestrator';
import { storedWorkPayloadSchema, ulid, workIdSchema } from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';
import { z } from 'zod';

import type { AgentStore } from '@/lib/repository-agent-store';
import { repositoryAgentStore } from '@/lib/repository-agents-runtime';
import { getWatchedRepos } from '@/lib/watched-repos-config';
import type { WorkContext } from '@/lib/work-mint';
import { agentDirectory } from '@/lib/workflow-directory';
import { runWorkflow } from '@/lib/workflow-engine';

import { proposedWorkflow, readProposal } from './proposal';

type Context = Pick<WorkContext, 'principal' | 'now' | 'grants'> & {
  agents?: Pick<AgentStore, 'read' | 'list'>;
  runtime: Pick<WorkContext['runtime'], 'store' | 'drain'>;
};
const report = z.string().min(1).max(131072);
const sourceSchema = z.union([
  z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/u) }),
  z.strictObject({ workId: workIdSchema, runId: z.string().max(96) }),
  z.strictObject({ report }),
]);
const edit = z.strictObject({
  repo: z.string().max(256),
  report,
  version: z.int().nonnegative(),
});
const commandSchema = z.strictObject({
  source: sourceSchema,
  change: z
    .discriminatedUnion('action', [
      edit.extend({ action: z.literal('save') }),
      edit.extend({
        action: z.literal('approve'),
        implement: z.array(z.string().max(48)).max(24),
      }),
    ])
    .optional(),
});
export type ProposalCommand = z.infer<typeof commandSchema>;

class ReviewProblem extends Error {}
function operator(ctx: Context) {
  const p = ctx.principal;
  if (
    !p?.scopes.has('work.operator') ||
    p.via !== 'session' ||
    p.sourceRepository !== undefined
  )
    throw new ReviewProblem('Workflow operator required.');
  return p;
}

async function directory(ctx: Context) {
  const principal = operator(ctx);
  const catalog = principal.scopes.has('work.claw.admit')
    ? await (ctx.agents ?? repositoryAgentStore()).list()
    : [];
  return agentDirectory(principal, getWatchedRepos(), catalog);
}

export async function proposalDirectory(ctx: Context) {
  const { principal } = operator(ctx);
  const [agents, drafts] = await Promise.all([
    directory(ctx),
    ctx.runtime.store.openProposals(principal),
  ]);
  return {
    agents,
    drafts: drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

function draftKey(owner: string, kind: string, identity: string) {
  return createHash('sha256')
    .update(JSON.stringify([owner, kind, identity]))
    .digest('hex');
}

async function identify(
  ctx: Context,
  owner: string,
  source: ProposalCommand['source'],
): Promise<{ id: string; source?: ProposalDocument['source'] }> {
  if ('id' in source) return source;
  if ('report' in source)
    return {
      id: draftKey(owner, 'paste', JSON.stringify(readProposal(source.report))),
    };
  const { workId, runId } = source;
  const { store } = ctx.runtime;
  const missing = new ReviewProblem('Planner report unavailable.');
  if (
    !runId.startsWith('work:' + workId + '/r') ||
    !/^work:[A-Z0-9]+\/r[1-9]\d*$/u.test(runId)
  )
    throw missing;
  const [item, run] = await Promise.all([
    store.readTask({ workId }),
    store.readRun(runId),
  ]);
  const payload = storedWorkPayloadSchema.safeParse(item?.task.work).data;
  if (
    !payload ||
    !('agent' in payload.spec) ||
    !payload.spec.agent.endsWith('/planner') ||
    !run ||
    run.state !== 'finished' ||
    !run.result?.ok ||
    run.result.summary !== 'report'
  )
    throw missing;
  const [full] = await withFullRunMessages(store, [run], () => {
    throw missing;
  });
  if (!full?.result?.message) throw missing;
  readProposal(full.result.message);
  const repo = payload.spec.agent.slice(0, -'/planner'.length);
  const key = payload.spec.sourceKey;
  const number = key.startsWith(repo + '#')
    ? Number(key.slice(repo.length + 1))
    : NaN;
  const request = run.sourceRevision?.input['requestId'];
  const issue =
    payload.origin.channel === 'github' &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof request === 'string' &&
    request.startsWith('github-issue-event:' + key + ':') &&
    (await store.readSourceWorkId(request)) === workId
      ? number
      : undefined;
  return {
    id: draftKey(owner, 'work', runId),
    source: { workId, runId, repo, ...(issue ? { issue } : {}) },
  };
}

export async function reviewProposal(ctx: Context, input: ProposalCommand) {
  let saved: ProposalDocument | undefined;
  try {
    const owner = operator(ctx).principal;
    const { source, change } = commandSchema.parse(input);
    const identity = await identify(ctx, owner, source);
    const { store } = ctx.runtime;
    const current = await store.readProposal(identity.id);
    if ((current && current.owner !== owner) || (!current && 'id' in source))
      throw new ReviewProblem('Draft unavailable.');
    if (current?.approved) return { workflowId: current.workflowId };
    if (!change) return current ? { draft: present(current) } : {};
    const proposal = readProposal(change.report);
    const destination = (await directory(ctx)).find(
      (entry) => entry.repo === change.repo,
    );
    if (!destination)
      throw new ReviewProblem('Select an available repository.');
    const plan =
      change.action === 'approve'
        ? proposedWorkflow(proposal, destination, new Set(change.implement))
        : undefined;
    const serialized = JSON.stringify(proposal);
    const next = await store.editProposal({
      id: identity.id,
      decide(previous) {
        if (
          previous?.owner === owner &&
          previous.report === serialized &&
          previous.repo === change.repo
        )
          return previous;
        if (
          previous?.approved ||
          (previous && previous.owner !== owner) ||
          (previous?.version ?? 0) !== change.version
        )
          throw new ReviewProblem(
            'Draft changed. Reopen the saved draft to review its latest version.',
          );
        return {
          ...(previous ?? identity),
          owner,
          workflowId: previous?.workflowId ?? ulid(),
          repo: change.repo,
          report: serialized,
          title: proposal.title,
          version: change.version + 1,
          updatedAt: ctx.now().toISOString(),
          approved: false,
        };
      },
    });
    if (next.approved) return { workflowId: next.workflowId };
    if (!plan) return { draft: present(next) };
    // The draft commit survives a refused start. Return its revision so a
    // controller can keep editing without overwriting a concurrent change.
    saved = next;
    const result = await runWorkflow(store, {
      id: next.workflowId,
      owner,
      session: true,
      now: ctx.now(),
      grants: ctx.grants(),
      agents: ctx.agents,
      proposal: { id: next.id, version: next.version },
      plan,
    });
    saved = undefined;
    await ctx.runtime.drain();
    return { workflowId: result.id };
  } catch (error) {
    if (error instanceof ReviewProblem) return { error: error.message };
    if (error instanceof ORPCError && error.code === 'CONFLICT')
      return {
        error:
          'Proposal changed. Reopen it to see the saved version or existing workflow.',
      };
    if (saved)
      return {
        draft: present(saved),
        error:
          'Draft saved. Workflow start was not confirmed. Check access, edit or retry.',
      };
    return {
      error:
        'Could not confirm this proposal. Check the report and current access, then reopen or retry.',
    };
  }
}

function present({
  id,
  repo,
  version,
  report,
  updatedAt,
  source,
}: ProposalDocument) {
  return { id, repo, version, report, updatedAt, source };
}
