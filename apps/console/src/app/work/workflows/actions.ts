'use server';

import { createServerFunctionable } from '@orpc/next';

import { workflowRouter } from '@/lib/workflow-router';

import { context } from '../context';
import type { ServerFunctionInput } from '../server-function-input';
import {
  type ProposalCommand,
  proposalDirectory,
  reviewProposal,
} from './proposal-service';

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
  return proposalDirectory(await context());
}

export async function handleProposal(input: ProposalCommand) {
  return reviewProposal(await context(), input);
}
