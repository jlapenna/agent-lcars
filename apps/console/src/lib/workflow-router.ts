import 'server-only';

import { workflowsContract, workflowViewSchema } from '@agent-lcars/work';
import { implement, ORPCError } from '@orpc/server';

import type { WorkContext } from './work-mint';
import { runWorkflow } from './workflow-engine';

const os = implement(workflowsContract).$context<WorkContext>();
const operator = os.use(async ({ context, next }) => {
  const p = context.principal;
  if (!p?.scopes.has('work.operator')) throw new ORPCError('UNAUTHORIZED');
  if (p.sourceRepository !== undefined) throw new ORPCError('FORBIDDEN');
  return next({
    context: { owner: p.principal, session: p.via === 'session' },
  });
});

export const workflowRouter = os.router({
  create: operator.create.handler(async ({ context, input }) => {
    const result = await runWorkflow(context.runtime.store, {
      ...input,
      owner: context.owner,
      session: context.session,
      expireItemSessions: context.runtime.expireItemSessions,
      now: context.now(),
      grants: context.grants(),
    });
    await context.runtime.drain();
    return result;
  }),
  cancel: operator.cancel.handler(async ({ context, input }) => {
    const result = await runWorkflow(context.runtime.store, {
      ...input,
      owner: context.owner,
      session: context.session,
      expireItemSessions: context.runtime.expireItemSessions,
      cancel: true,
      now: context.now(),
      grants: context.grants(),
    });
    await context.runtime.drain();
    return result;
  }),
  get: operator.get.handler(async ({ context, input }) => {
    const doc = await context.runtime.store.readWorkflow(input.id);
    if (doc?.owner !== context.owner) throw new ORPCError('NOT_FOUND');
    return workflowViewSchema.parse(doc.view);
  }),
  list: operator.list.handler(async ({ context }) => ({
    workflows: (await context.runtime.store.recentWorkflows(context.owner)).map(
      (doc) => workflowViewSchema.parse(doc.view),
    ),
  })),
});
