'use server';

import { logger } from '@agent-lcars/logging';
import {
  fallbackPipelinesSchema,
  startAtSchema,
  workIdSchema,
  workSpecSchema,
} from '@agent-lcars/work';
import { createServerFunctionable } from '@orpc/next';
import { z } from 'zod';

import { auth, githubAccessTokenFor, withFreshGithubAccessToken } from '@/auth';
import {
  createGithubUserClient,
  resolveWatchedRepo,
} from '@/lib/github-client';
import {
  composeQuickTaskEvidenceIssueBody,
  deriveQuickTaskTitle,
} from '@/lib/quick-task-evidence';
import {
  isQuickTaskEvidenceId,
  QUICK_TASK_EVIDENCE_MAX_INPUT_BYTES,
} from '@/lib/quick-task-evidence-contract';
import { createQuickTaskEvidenceLifecycle } from '@/lib/quick-task-evidence-lifecycle';
import { forbiddenReason, isWorkOperatorPrincipal } from '@/lib/work-mint';
import { workRouter } from '@/lib/work-router';

import { context } from './context';
import { inPlainWords } from './refusal-text';
import type { ServerFunctionInput } from './server-function-input';

const evidenceIntentSchema = z.strictObject({
  workId: workIdSchema,
  requestId: z.string().min(1).max(128),
  evidenceId: z.string().refine(isQuickTaskEvidenceId),
  repository: z.strictObject({
    owner: z.string().min(1),
    name: z.string().min(1),
  }),
  pipeline: workSpecSchema.shape.pipeline,
  priority: workSpecSchema.shape.priority,
  fallbackPipelines: fallbackPipelinesSchema.optional(),
  deliverable: workSpecSchema.shape.deliverable,
  startAt: startAtSchema.optional(),
  description: z.string().min(1),
  source: z.strictObject({
    route: z.string(),
    identities: z.string(),
    capturedAt: z.string(),
    deployment: z.string().optional(),
  }),
});

const functionable = createServerFunctionable({ context });

const createItemFn = functionable(workRouter.create);
const releaseDraftFn = functionable(workRouter.releaseDraft);
const redispatchItemFn = functionable(workRouter.redispatch);
const replyItemFn = functionable(workRouter.reply);
const getItemFn = functionable(workRouter.get);
const listItemsFn = functionable(workRouter.list);

/**
 * One-line forwarders, not a behavioral difference from the
 * procedures above: this repo's `fleet/use-server-actions-only` lint rule
 * requires every export of a file-level 'use server' module to be a
 * literal async function (so Next's Server Actions transform can find and
 * register it) - `functionable(workRouter.x)`'s return value is a call
 * expression's result, which the rule refuses to export directly.
 */
export async function createItem(
  input: ServerFunctionInput<typeof createItemFn>,
) {
  return settleCreate(() => createItemFn(input));
}

/**
 * An unexpected throw from a Server Action reaches the browser as React's
 * minified "error #441" (the real message is omitted in production), which
 * the create dialog then showed verbatim. Log the failure server-side, where
 * it is still legible, and hand the caller an ordinary coded error instead.
 */
async function settleCreate<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    logger.error('work item creation failed', error);
    return [
      {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Work item creation failed. Please try again.',
      },
      undefined,
    ] as const;
  }
}

const REJECTED_GITHUB_CREDENTIAL = {
  code: 'UNAUTHORIZED',
  message:
    'GitHub authorization failed. Sign out and sign in again, then retry.',
} as const;

/** A 401 from GitHub means the session's user token was rejected; retrying
 * with it cannot succeed, so callers ask for a fresh sign-in instead. */
function undefinedWhenGithubRejectsCredential(error: unknown): undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 401
  ) {
    return undefined;
  }
  throw error;
}

/** The signed-in operator's GitHub token, renewed first when GitHub's
 * eight-hour expiry has passed. */
async function operatorGithubToken(): Promise<string | undefined> {
  const session = await auth();
  return session
    ? githubAccessTokenFor(await withFreshGithubAccessToken(session))
    : undefined;
}

/** Native Work creation with an optional screenshot. The evidence keeps its
 * historical authenticated read URL and immutable binding, while the task is
 * minted exclusively through the canonical Work procedure. */
export async function createItemWithEvidence(form: FormData) {
  return settleCreate(() => createItemWithEvidenceUnsafe(form));
}

async function createItemWithEvidenceUnsafe(form: FormData) {
  const raw = form.get('intent');
  const file = form.get('evidence');
  if (typeof raw !== 'string' || !(file instanceof File)) {
    return [
      { code: 'BAD_REQUEST', message: 'Work evidence is invalid' },
      undefined,
    ] as const;
  }
  let intent: z.infer<typeof evidenceIntentSchema>;
  try {
    intent = evidenceIntentSchema.parse(JSON.parse(raw));
  } catch {
    return [
      { code: 'BAD_REQUEST', message: 'Work evidence intent is invalid' },
      undefined,
    ] as const;
  }
  if (file.size > QUICK_TASK_EVIDENCE_MAX_INPUT_BYTES) {
    return [
      { code: 'BAD_REQUEST', message: 'Work evidence exceeds the input limit' },
      undefined,
    ] as const;
  }
  const workContext = await context();
  const { principal } = workContext;
  if (!isWorkOperatorPrincipal(principal)) {
    return [
      { code: 'UNAUTHORIZED', message: 'work.operator scope required' },
      undefined,
    ] as const;
  }
  const repository = resolveWatchedRepo(intent.repository);
  const spec = workSpecSchema.parse({
    title: deriveQuickTaskTitle(intent.description),
    description: composeQuickTaskEvidenceIssueBody(
      { description: intent.description, source: intent.source },
      repository,
      process.env['AUTH_URL'] ?? '',
      intent.evidenceId,
    ),
    pipeline: intent.pipeline,
    priority: intent.priority,
    ...(intent.fallbackPipelines === undefined
      ? {}
      : { fallbackPipelines: intent.fallbackPipelines }),
    ...(intent.deliverable === undefined
      ? {}
      : { deliverable: intent.deliverable }),
    target: { repo: `${repository.owner}/${repository.name}` },
  });
  const capabilityReason = forbiddenReason(principal, spec);
  if (capabilityReason !== undefined) {
    return [
      { code: 'FORBIDDEN', message: capabilityReason },
      undefined,
    ] as const;
  }
  const token = await operatorGithubToken();
  if (!token) {
    return [
      {
        code: 'UNAUTHORIZED',
        message: 'Work evidence requires an authenticated GitHub session',
      },
      undefined,
    ] as const;
  }
  const response = await createGithubUserClient(token)
    .rest.repos.get({
      owner: repository.owner,
      repo: repository.name,
    })
    .catch(undefinedWhenGithubRejectsCredential);
  if (response === undefined) {
    return [REJECTED_GITHUB_CREDENTIAL, undefined] as const;
  }
  const { data: repo } = response;
  const visibility = repo.visibility;
  if (
    visibility !== 'public' &&
    visibility !== 'private' &&
    visibility !== 'internal'
  ) {
    return [
      { code: 'BAD_REQUEST', message: 'Repository visibility is unavailable' },
      undefined,
    ] as const;
  }
  const lifecycle = await createQuickTaskEvidenceLifecycle({
    bucket: process.env['QUICK_TASK_EVIDENCE_BUCKET'] ?? '',
    evidenceId: intent.evidenceId,
    bytes: new Uint8Array(await file.arrayBuffer()),
    createdAt: intent.source.capturedAt,
  });
  await lifecycle.prepare({
    intent,
    repositoryId: repo.id,
    visibility,
  });
  const result = await createItemFn({
    id: intent.workId,
    spec,
    ...(intent.startAt === undefined ? {} : { startAt: intent.startAt }),
  });
  // Once uploaded, an exact-binding concurrent retry can recover this same
  // generation and successfully mint the Work item first. No result from the
  // later create call proves the generation is now unreferenced, including a
  // spec conflict, so native evidence is retained for retry/reconciliation.
  return result;
}
export async function releaseDraftItem(
  input: ServerFunctionInput<typeof releaseDraftFn>,
) {
  return inPlainWords(await releaseDraftFn(input));
}

export async function cancelItem({
  id,
  runId,
  state,
}: {
  id: string;
  runId: string | null;
  state: string;
}) {
  // Bind the displayed round even when another operator acts before live refresh.
  const cancel = createServerFunctionable({
    context: async () => ({
      ...(await context()),
      expectedWork: { runId: runId ?? `work:${id}/r0`, state },
    }),
  })(workRouter.cancel);
  return inPlainWords(await cancel({ id }));
}
export async function updateItem({
  expected,
  ...input
}: {
  id: string;
  title: string;
  description: string;
  expected: { title: string; description: string };
}) {
  const update = createServerFunctionable({
    context: async () => ({
      ...(await context()),
      expectedProse: {
        title: expected.title,
        description: expected.description,
      },
    }),
  })(workRouter.update);
  return inPlainWords(await update(input));
}
export async function redispatchItem(
  input: ServerFunctionInput<typeof redispatchItemFn>,
) {
  return inPlainWords(await redispatchItemFn(input));
}
export async function replyToWorkItem(
  input: ServerFunctionInput<typeof replyItemFn>,
) {
  return inPlainWords(await replyItemFn(input));
}
export async function getItem(input: ServerFunctionInput<typeof getItemFn>) {
  return getItemFn(input);
}
export async function listItems(
  input: ServerFunctionInput<typeof listItemsFn>,
) {
  return listItemsFn(input);
}

const trackingIssueInputSchema = z.strictObject({
  workId: workIdSchema,
  repository: z.strictObject({
    owner: z.string().min(1),
    name: z.string().min(1),
  }),
  title: z.string().min(1),
  body: z.string().min(1),
});

/** Files a plain GitHub issue that tracks an already-created Work item. It
 * carries no `agent:*` label, so it never dispatches a second run; the Work
 * item stays the single execution anchor and the issue links back to it. */
export async function createTrackingIssue(
  input: z.input<typeof trackingIssueInputSchema>,
) {
  const parsed = trackingIssueInputSchema.safeParse(input);
  if (!parsed.success) {
    return [
      { code: 'BAD_REQUEST', message: 'Tracking issue request is invalid' },
      undefined,
    ] as const;
  }
  const { principal } = await context();
  if (!isWorkOperatorPrincipal(principal)) {
    return [
      { code: 'UNAUTHORIZED', message: 'work.operator scope required' },
      undefined,
    ] as const;
  }
  const token = await operatorGithubToken();
  if (!token) {
    return [
      {
        code: 'UNAUTHORIZED',
        message: 'Filing a GitHub issue requires an authenticated session',
      },
      undefined,
    ] as const;
  }
  const { workId, repository, title, body } = parsed.data;
  const watched = resolveWatchedRepo(repository);
  const origin = process.env['AUTH_URL'] ?? '';
  const created = await createGithubUserClient(token)
    .rest.issues.create({
      owner: watched.owner,
      repo: watched.name,
      title,
      body: `${body}\n\n---\nTracks Agent LCARS work item [work:${workId}](${origin}/work/${workId}).`,
    })
    .catch(undefinedWhenGithubRejectsCredential);
  if (created === undefined) {
    return [REJECTED_GITHUB_CREDENTIAL, undefined] as const;
  }
  const { data } = created;
  return [undefined, { number: data.number, url: data.html_url }] as const;
}
