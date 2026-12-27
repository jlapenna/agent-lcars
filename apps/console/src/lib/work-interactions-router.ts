import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import {
  deriveItemState,
  isLive,
  isWorkAnchor,
  type Run,
  runRecoveryDeadline,
  runSchema,
  type Task,
  taskDocumentSchema,
  type TaskId,
  taskKey,
} from '@agent-lcars/orchestrator';
import {
  type Interaction,
  interactionsContract,
  interactionTask,
  runInteractionId,
  workPayloadSchema,
} from '@agent-lcars/work';
import type { DocumentSnapshot } from '@google-cloud/firestore';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import { runTokenMatches } from './run-token';
import type { SlackPullRequest, SlackReport } from './slack-control';
import { repositoryForbiddenReason } from './work-authorization';
import { grantForPrincipal } from './work-grants';
import {
  claimedAt,
  conflict,
  type ConversationState,
  project,
  transition,
  updateSummaryText,
} from './work-interaction';
import {
  forbiddenReason,
  isWorkOperatorPrincipal,
  type WorkContext,
} from './work-mint';
import { requestReply } from './work-reply';
import {
  bindSlack,
  denied,
  interactionDb,
  notifySlack,
  resolveRoute,
  SLACK_PRINCIPAL,
  slackQuestionKey,
} from './work-slack';

type Context = WorkContext & {
  bearerToken?: string;
  canReadAll?: boolean;
  defer?: (task: () => Promise<void>) => void;
};
const os = implement(interactionsContract).$context<Context>();
const records = () => interactionDb().collection('work-interactions');
// Reviews and reports hand off without a question.
const ASKING_MODES = new Set(['implement', 'reply', 'event']);
// GitHub reports the label a park adds a little later. After this long, an
// item that is closed or has no label was taken off the queue.
const LABEL_WAIT_MS = 60 * 60 * 1000;

function answerDigest(input: Extract<Interaction, { values: unknown }>) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.op,
        input.runId,
        input.questionId,
        Object.entries(input.values).sort(([a], [b]) => a.localeCompare(b)),
        ...(input.action ? [input.action] : []),
      ]),
    )
    .digest('hex');
}

function failureAdvice(state: string, summary?: string) {
  if (state === 'lost')
    return 'The runner stopped reporting progress. Check the work item for partial changes before retrying from Status.';
  if (summary === 'runner-failed')
    return 'The runner could not start or finish the session. Check the run in LCARS, then retry from Status.';
  if (summary === 'setup-failed')
    return 'The session failed during setup. Check the configuration in LCARS before retrying from Status.';
  if (summary === 'provider-capacity')
    return 'The provider could not serve this run. Retry from Status when capacity returns.';
  if (
    summary === 'provider-limit' ||
    summary === 'quota-exhausted' ||
    summary === 'usage-limit'
  )
    return 'The provider reached its usage limit. Retry from Status when capacity returns.';
  return 'The agent could not finish this task. Check the run in LCARS before retrying from Status.';
}

function slackPullRequest(
  owner: Task,
  run: Run,
  state: string,
): SlackPullRequest | undefined {
  if (
    owner.delivery &&
    (owner.delivery.runId === run.runId ||
      owner.delivery.correctionRunId === run.runId)
  ) {
    const merged =
      owner.delivery.state === 'complete' ||
      Boolean(owner.delivery.mergeCommit);
    const waiting =
      !merged &&
      owner.delivery.state === 'waiting' &&
      state === 'running' &&
      !isLive(run.state);
    return {
      repo: owner.delivery.repo,
      number: owner.delivery.number,
      state: merged ? 'merged' : waiting ? 'waiting' : 'open',
      ...(owner.delivery.mergeCommit
        ? { mergeCommit: owner.delivery.mergeCommit }
        : {}),
    };
  }
  if (
    !run.result?.ok ||
    run.result.summary !== 'merged-deliverable' ||
    !run.result.ref
  )
    return undefined;
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/u.exec(
      run.result.ref.trim(),
    );
  if (!match?.[1] || !match[2]) return undefined;
  return {
    repo: match[1],
    number: Number(match[2]),
    state: 'merged',
  };
}

function slackReport(
  spec: { deliverable?: string },
  run: Run,
  state: string,
): SlackReport | undefined {
  if (
    spec.deliverable !== 'report' ||
    state !== 'done' ||
    !run.result?.ok ||
    run.result.summary !== 'report'
  )
    return undefined;
  const text = run.result.message?.trim();
  if (!text) return undefined;
  return {
    text,
    ...(run.result.messageOverflow ? { overflow: true } : {}),
    ...(run.result.recoveredAfterProviderExit !== undefined
      ? { recovered: true }
      : {}),
  };
}

function canReadInteraction(
  principal: WorkContext['principal'],
  canReadAll?: boolean,
): boolean {
  return Boolean(
    canReadAll ||
    principal?.scopes.has('work.operator') ||
    principal?.scopes.has('work.reader'),
  );
}

export async function interact(input: Interaction, context: Context) {
  const agent =
    input.op === 'ask' || input.op === 'say' || input.op === 'inbox';
  const slack = 'app' in input ? await bindSlack(input, context) : undefined;
  if (
    agent
      ? !context.bearerToken
      : input.op === 'read'
        ? !canReadInteraction(context.principal, context.canReadAll)
        : !slack && !isWorkOperatorPrincipal(context.principal)
  )
    denied();
  const id =
    slack?.id ??
    ('id' in input
      ? input.id
      : 'runId' in input
        ? runInteractionId(input.runId)
        : undefined);
  if (!id) denied();
  const actor = slack?.actor ?? context.principal?.principal ?? 'run';
  const db = interactionDb();
  const anchor = interactionTask(id);
  const task = taskKey(anchor);
  const ref = records().doc(encodeURIComponent(id));
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(
      db.collection('orchestrator-tasks').doc(encodeURIComponent(task)),
    );
    if (!snap.exists) throw new ORPCError('NOT_FOUND');
    const { task: owner } = taskDocumentSchema.parse(snap.data());
    const payload = workPayloadSchema.safeParse(owner.work);
    if (!payload.success) denied();
    const { spec, origin } = payload.data;
    const runId = task + '/r' + owner.runCount;
    const run = runSchema.parse(
      (
        await tx.get(
          db.collection('orchestrator-runs').doc(encodeURIComponent(runId)),
        )
      ).data(),
    );
    const state = deriveItemState(owner, [run]);
    if (
      state === 'running' &&
      !isLive(run.state) &&
      (input.op === 'slack-reply' ||
        input.op === 'answer' ||
        input.op === 'slack-answer')
    )
      conflict();
    if (agent) {
      if (
        !('runId' in input) ||
        input.runId !== runId ||
        owner.activeRunId !== runId ||
        !isLive(run.state) ||
        (!isWorkAnchor(anchor) &&
          !ASKING_MODES.has(run.params?.['mode'] ?? '')) ||
        !run.queue?.tokenHash ||
        !context.bearerToken ||
        !runTokenMatches(context.bearerToken, run.queue.tokenHash) ||
        !(
          Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) >
          context.now().getTime()
        )
      )
        denied();
    } else if (input.op === 'read') {
      const principal = context.principal;
      const adminViewer =
        context.canReadAll === true &&
        principal?.sourceRepository === undefined;
      if (
        adminViewer
          ? repositoryForbiddenReason({}, spec.target.repo) !== undefined
          : !principal ||
            (!principal.scopes.has('work.operator') &&
              !principal.scopes.has('work.reader')) ||
            repositoryForbiddenReason(principal, spec.target.repo) !== undefined
      )
        denied();
    } else {
      const principal = context.principal;
      if (
        !principal ||
        forbiddenReason(principal, { ...spec, pipeline: run.pipeline })
      )
        denied();
      if (
        slack &&
        (origin.channel !== 'slack' ||
          origin.principal !== SLACK_PRINCIPAL ||
          origin.thread !== slack.thread ||
          spec.target.repo !== slack.config.repo ||
          run.pipeline !== slack.config.pipeline ||
          spec.pipeline !== slack.config.pipeline)
      )
        denied();
    }
    const saved = await tx.get(ref);
    const current: ConversationState = saved.get('record') ?? { runId };
    const carriedUpdate = current.update
      ? { ...current.update, runId: current.update.runId ?? current.runId }
      : undefined;
    const baseline: ConversationState =
      current.runId === runId
        ? current
        : { runId, ...(carriedUpdate ? { update: carriedUpdate } : {}) };
    if (
      (input.op === 'slack-answer' || input.op === 'answer') &&
      input.runId !== runId
    ) {
      const receipt = await tx.get(
        ref.collection('answers').doc(input.requestId),
      );
      if (
        receipt.exists &&
        receipt.get('actor') === actor &&
        receipt.get('digest') === answerDigest(input)
      )
        return {
          next: baseline,
          state,
          changed: false,
          parkedNote: false,
          thread: undefined,
        };
      conflict();
    }
    // Refuse before saving an answer that could not resume the run.
    if (
      input.op === 'answer' &&
      state === 'parked' &&
      !isWorkAnchor(anchor) &&
      !baseline.answer
    ) {
      const item =
        await context.runtime.store.readGithubAnchorProjection(anchor);
      if (item?.state !== 'open' || !item.labels.includes('status:needs-human'))
        conflict();
    }
    // Fence Slack retries to the first run that accepted this message,
    // even if the caller lost a response and a later round has parked.
    if (slack && input.op === 'slack-reply') {
      const receipt = slack.ref.collection('replies').doc(input.requestId);
      const seen = await tx.get(receipt);
      const digest = createHash('sha256')
        .update(JSON.stringify([actor, input.text]))
        .digest('hex');
      if (seen.exists) {
        if (seen.get('digest') !== digest) conflict();
        if (seen.get('runId') !== runId || seen.get('state') !== 'parked')
          return {
            next: baseline,
            state,
            changed: false,
            parkedNote: false,
            thread: undefined,
          };
      } else tx.create(receipt, { runId, state, digest });
    }
    if (input.op === 'say') {
      const refUpdate = ref
        .collection('updates')
        .doc(slackQuestionKey(runId, input.requestId));
      const receipt = await tx.get(refUpdate);
      const digest = createHash('sha256')
        .update(
          JSON.stringify(
            input.surface ? [input.text ?? null, input.surface] : [input.text],
          ),
        )
        .digest('hex');
      if (receipt.exists) {
        if (receipt.get('digest') !== digest)
          conflict('Update ID already used.');
        return {
          next: baseline,
          state,
          changed: false,
          parkedNote: false,
          thread: undefined,
        };
      }
      tx.create(refUpdate, { digest });
    }
    const parkedNote = input.op === 'slack-reply' && state === 'parked';
    if (parkedNote && baseline.form && !baseline.seen)
      conflict('Use the form to answer this question.');
    const next = parkedNote
      ? baseline
      : transition(baseline, input, actor, state);
    const thread =
      origin.principal === SLACK_PRINCIPAL ? origin.thread : undefined;
    if (next !== baseline) {
      const changes = {
        record: next,
        updatedAt: context.now().toISOString(),
        pending: !!next.answer && !next.seen,
        ...(thread ? { notify: thread } : {}),
      };
      if (input.op === 'answer' || input.op === 'slack-answer') {
        const receipt = ref.collection('answers').doc(input.requestId);
        if ((await tx.get(receipt)).exists) conflict();
        tx.create(receipt, { actor, digest: answerDigest(input) });
        // Resume can advance the run before the original card is edited.
        if (thread)
          tx.set(
            db
              .collection('slack-answered')
              .doc(slackQuestionKey(input.runId, input.questionId)),
            { answered: true },
          );
      }
      const progress =
        updateSummaryText(next.update) ?? saved.get('publicProgress');
      tx.set(ref, {
        ...changes,
        ...(thread && progress ? { publicProgress: progress } : {}),
      });
    }
    return {
      next,
      state,
      thread,
      changed: next !== baseline,
      parkedNote,
      activity:
        input.op === 'slack-view'
          ? (() => {
              const pullRequest = slackPullRequest(owner, run, state);
              const report = slackReport(spec, run, state);
              return {
                started: run.createdAt,
                claimed: claimedAt(run),
                updated: run.updatedAt,
                queued:
                  run.state === 'pending' || run.queue?.state === 'queued',
                failure:
                  state === 'failed'
                    ? failureAdvice(run.state, run.result?.summary)
                    : undefined,
                latest:
                  updateSummaryText(baseline.update) ??
                  (saved.get('publicProgress') as string | undefined),
                ...(pullRequest ? { pullRequest } : {}),
                ...(report ? { report } : {}),
              };
            })()
          : undefined,
      handoff:
        input.op === 'slack-view' && state === 'parked'
          ? run.result?.message
          : undefined,
    };
  });
  const view = {
    ...project(id, result.state, result.next, input.op, result.handoff),
    ...(result.activity ? { activity: result.activity } : {}),
  };
  // Slack must acknowledge the committed answer promptly. The persisted
  // notify and pending flags also cover an interrupted post-response task.
  const finish = async () => {
    if (result.thread && result.changed)
      await flushNotice(id).catch(() =>
        logger.warn('Slack notice pending for Work %s', id),
      );
    if (result.parkedNote && input.op === 'slack-reply') {
      const reply = await requestReply(context, {
        task: anchor,
        channel: 'slack',
        principal: actor,
        text: input.text,
        requestId: 'slack:' + input.requestId,
        expectedParkedRunId: result.next.runId,
      });
      if (!reply.ok) conflict(reply.message);
      view.continuation = reply.runId;
    } else if (
      result.state === 'parked' &&
      (input.op === 'answer' || input.op === 'slack-answer')
    ) {
      const next = await resumeAnswer(context, id, result.next);
      if (next) view.continuation = next;
    }
  };
  if (input.op === 'slack-answer' && context.defer)
    context.defer(() =>
      finish().catch(() =>
        logger.warn('Slack answer pending reconciliation for %s', id),
      ),
    );
  else await finish();
  return view;
}

async function flushNotice(id: string) {
  const ref = records().doc(encodeURIComponent(id));
  const snap = await ref.get();
  const thread = snap.get('notify');
  if (typeof thread !== 'string') return;
  await notifySlack(thread);
  await ref.update({ notify: null }, { lastUpdateTime: snap.updateTime });
}

async function resumeAnswer(
  context: WorkContext,
  id: string,
  record: ConversationState,
) {
  const { answer, form, runId } = record;
  if (!answer || !form || record.seen) return;
  const grant = grantForPrincipal(answer.actor, context.grants());
  if (!grant?.scopes.includes('work.operator')) denied();
  if (answer.channel === 'slack') {
    const task = await context.runtime.store.readTask(interactionTask(id));
    const payload = workPayloadSchema.parse(task?.task.work);
    const policy = await resolveRoute(
      payload.origin.thread?.split('/')[1] ?? '',
    );
    if (
      !policy ||
      policy.repo !== payload.spec.target.repo ||
      !Object.values(policy.users).includes(answer.actor)
    )
      denied();
  }
  const principal = {
    principal: grant.principal,
    subject: grant.principal,
    scopes: new Set(grant.scopes),
    pipelines: grant.pipelines,
    via: 'session' as const,
  };
  const requestId =
    'form:' +
    createHash('sha256')
      .update(JSON.stringify([runId, form.requestId]))
      .digest('hex');
  const outcome = await requestReply(
    { ...context, principal },
    {
      task: interactionTask(id),
      validatedAnswer: true,
      channel: answer.channel,
      principal: answer.actor,
      expectedParkedRunId: runId,
      requestId,
      text: JSON.stringify({
        question: form.prompt,
        ...(answer.action ? { action: answer.action } : {}),
        values: answer.values,
      }),
    },
  );
  if (!outcome.ok) conflict(outcome.message);
  return outcome.runId;
}

async function takenOffQueue(
  context: WorkContext,
  task: TaskId,
  parkedAt: string,
) {
  if (
    isWorkAnchor(task) ||
    context.now().getTime() - Date.parse(parkedAt) < LABEL_WAIT_MS
  )
    return false;
  const item = await context.runtime.store.readGithubAnchorProjection(task);
  return item?.state !== 'open' || !item.labels.includes('status:needs-human');
}

// A live answer may commit just before the runner parks. Reconcile only
// unconsumed answers and let requestReply fence admission to that exact park.
async function settleAnswer(
  context: WorkContext,
  doc: DocumentSnapshot,
): Promise<void> {
  const id = decodeURIComponent(doc.id);
  const task = interactionTask(id);
  try {
    const record: ConversationState = doc.get('record');
    const owner = await context.runtime.store.readTask(task);
    const run = await context.runtime.store.readRun(record.runId);
    if (!owner || !run || isLive(run.state)) return;
    if (
      deriveItemState(owner.task, [run]) === 'parked' &&
      record.runId === taskKey(task) + '/r' + owner.task.runCount &&
      !(await takenOffQueue(context, task, run.updatedAt))
    )
      await resumeAnswer(context, id, record);
    await doc.ref.update(
      { pending: false },
      { lastUpdateTime: doc.updateTime },
    );
  } catch {
    logger.warn('Work answer reconciliation deferred for %s', doc.id);
  }
}

/** Resumes a run that just parked on a question already answered. */
export async function resumeEarlyAnswer(context: WorkContext, runId: string) {
  const doc = await records()
    .doc(encodeURIComponent(runInteractionId(runId)))
    .get();
  if (doc.get('pending') === true) await settleAnswer(context, doc);
}

/** Retries answers whose run's completion could not resume it. */
export async function reconcileInteractions(context: WorkContext) {
  const db = interactionDb();
  const due = await records().where('pending', '==', true).limit(32).get();
  for (const doc of due.docs) await settleAnswer(context, doc);
  const notices = await db
    .collection('work-interactions')
    .where('notify', '>', '')
    .limit(32)
    .get();
  for (const doc of notices.docs)
    await flushNotice(decodeURIComponent(doc.id)).catch(() =>
      logger.warn('Slack delivery deferred for %s', doc.id),
    );
}

export const interactionsHandler = new OpenAPIHandler(
  os.router({
    interact: os.interact.handler(({ input, context }) =>
      interact(input, context),
    ),
  }),
);
