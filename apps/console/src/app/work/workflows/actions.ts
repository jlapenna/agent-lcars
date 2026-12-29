'use server';

import { createServerFunctionable } from '@orpc/next';

import { repositoryAgentStore } from '@/lib/repository-agents-runtime';
import { getWatchedRepos } from '@/lib/watched-repos-config';
import { workflowRouter } from '@/lib/workflow-router';

import { context } from '../context';
import type { ServerFunctionInput } from '../server-function-input';
import { agentDirectory } from './directory';

const functionable = createServerFunctionable({ context });

const createWorkflowFn = functionable(workflowRouter.create);
export async function createWorkflow(
  input: ServerFunctionInput<typeof createWorkflowFn>,
) {
  return createWorkflowFn(input);
}
const listWorkflowsFn = functionable(workflowRouter.list);
export async function listWorkflows(
  input: ServerFunctionInput<typeof listWorkflowsFn>,
) {
  return listWorkflowsFn(input);
}
const getWorkflowFn = functionable(workflowRouter.get);
export async function getWorkflow(
  input: ServerFunctionInput<typeof getWorkflowFn>,
) {
  return getWorkflowFn(input);
}
const cancelWorkflowFn = functionable(workflowRouter.cancel);
export async function cancelWorkflow(
  input: ServerFunctionInput<typeof cancelWorkflowFn>,
) {
  return cancelWorkflowFn(input);
}

export async function listWorkflowAgents() {
  const ctx = await context();
  const principal = ctx.principal;
  if (
    !principal?.scopes.has('work.operator') ||
    principal.sourceRepository !== undefined
  )
    throw new Error('Workflow operator required');
  const catalog = principal.scopes.has('work.claw.admit')
    ? await (ctx.agents ?? repositoryAgentStore()).list()
    : [];
  return agentDirectory(principal, getWatchedRepos(), catalog);
}
