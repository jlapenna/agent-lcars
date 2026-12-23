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
    context: {
      owner: p.principal,
      session: p.via === 'session',
      manageScheduled:
        p.pipelines.includes('goose') && p.pipelines.includes('codex'),
    },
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
      manageScheduled: context.manageScheduled,
      now: context.now(),
      grants: context.grants(),
    });
    await context.runtime.drain();
    return result;
  }),
  get: operator.get.handler(async ({ context, input }) => {
    const doc = await context.runtime.store.readWorkflow(input.id);
    if (
      !doc ||
      (doc.owner !== context.owner &&
        !(doc.sourceJobWorkId && context.manageScheduled))
    )
      throw new ORPCError('NOT_FOUND');
    return workflowViewSchema.parse(doc.view);
  }),
  list: operator.list.handler(async ({ context }) => {
    const { store } = context.runtime;
    const [personal, scheduled] = await Promise.all([
      store.recentWorkflows(context.owner),
      context.manageScheduled ? store.recentWorkflows({ scheduled: true }) : [],
    ]);
    return {
      workflows: [
        ...personal,
        ...scheduled.filter((doc) => doc.owner !== context.owner),
      ]
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, 50)
        .map((doc) => workflowViewSchema.parse(doc.view)),
    };
  }),
});
