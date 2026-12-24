import 'server-only';

import { createHash } from 'node:crypto';

import { required } from '@agent-lcars/util-server';
import { CloudTasksClient } from '@google-cloud/tasks';

import { assertGitHubDeliveryId } from './github-webhook-auth';

export interface GitHubWebhookEnvelope {
  rawBody: Buffer;
  deliveryId: string;
  eventName: string;
  signature: string;
  /** Starts a new durable retry lifecycle after a projection repair reaches
   * its Cloud Tasks retry budget. This is independent from the new task's
   * retry count, and travels as an internal task header so each successor can
   * allocate a distinct name after its own retry budget is exhausted. */
  repairGeneration?: number;
  /** Earliest time the task may run. A repair successor uses it so a
   *  poisoned anchor retries on a schedule instead of thrashing the queue. */
  notBefore?: Date;
}

export interface WebhookTask {
  oidcToken?: { serviceAccountEmail: string; audience: string };
  taskId: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  scheduleTime?: { seconds: number };
}

export interface WebhookTaskQueue {
  enqueue(task: WebhookTask): Promise<void>;
}

class GoogleCloudTasksWebhookQueue implements WebhookTaskQueue {
  constructor(private readonly client = new CloudTasksClient()) {}

  async enqueue(task: WebhookTask): Promise<void> {
    const project = required('PROJECT_ID');
    const location = required('AGENT_LCARS_WEBHOOK_QUEUE_LOCATION');
    const queue = required('AGENT_LCARS_WEBHOOK_QUEUE');
    const parent = this.client.queuePath(project, location, queue);

    await this.client.createTask({
      parent,
      task: {
        name: this.client.taskPath(project, location, queue, task.taskId),
        httpRequest: {
          url: task.url,
          httpMethod: 'POST',
          headers: task.headers,
          body: task.body,
          ...(task.oidcToken === undefined
            ? {}
            : { oidcToken: task.oidcToken }),
        },
        ...(task.scheduleTime && { scheduleTime: task.scheduleTime }),
        // Firestore authority deliberately waits for a contested lease before
        // retrying. Give that bounded wait room to finish in the worker, while
        // the public GitHub endpoint only waits for this durable enqueue.
        dispatchDeadline: { seconds: 300 },
      },
    });
  }
}

export const defaultWebhookTaskQueue = new GoogleCloudTasksWebhookQueue();

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 6
  );
}

/** The public endpoint checks Linear's signature/freshness before durable
 * enqueue. Google authenticates delayed delivery; queued retries do not
 * reinterpret an old timestamp as a fresh public webhook. */
export async function enqueueLinearWebhook(
  rawBody: Buffer,
  signature: string,
  queue: WebhookTaskQueue = defaultWebhookTaskQueue,
  repair?: { generation: number; notBefore: Date },
): Promise<{ outcome: 'enqueued' | 'duplicate' }> {
  const target = `${required('AUTH_URL').replace(/\/$/u, '')}/api/control-plane/linear/process`;
  try {
    await queue.enqueue({
      taskId: `linear-${createHash('sha256').update(rawBody).digest('hex')}${repair ? `-repair-${repair.generation}` : ''}`,
      url: target,
      headers: {
        'content-type': 'application/json',
        'linear-signature': signature,
        ...(repair
          ? {
              'x-agent-lcars-projection-repair-generation': String(
                repair.generation,
              ),
            }
          : {}),
      },
      body: rawBody,
      oidcToken: {
        serviceAccountEmail: required(
          'AGENT_LCARS_WEBHOOK_TASK_SERVICE_ACCOUNT',
        ),
        audience: target,
      },
      ...(repair
        ? {
            scheduleTime: {
              seconds: Math.floor(repair.notBefore.getTime() / 1000),
            },
          }
        : {}),
    });
    return { outcome: 'enqueued' };
  } catch (error) {
    if (isAlreadyExists(error)) return { outcome: 'duplicate' };
    throw error;
  }
}

export async function enqueueGitHubWebhook(
  envelope: GitHubWebhookEnvelope,
  queue: WebhookTaskQueue = defaultWebhookTaskQueue,
): Promise<{
  deliveryId: string;
  eventName: string;
  outcome: 'enqueued' | 'duplicate';
}> {
  assertGitHubDeliveryId(envelope.deliveryId);
  if (!envelope.eventName.trim()) {
    throw new Error('GitHub webhook event name is missing');
  }

  const target = `${required('AUTH_URL').replace(/\/$/u, '')}/api/control-plane/webhook/process`;
  try {
    await queue.enqueue({
      taskId: `github-${envelope.deliveryId.toLowerCase()}${
        envelope.repairGeneration === undefined
          ? ''
          : `-repair-${envelope.repairGeneration}`
      }`,
      url: target,
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': envelope.deliveryId,
        'x-github-event': envelope.eventName,
        'x-hub-signature-256': envelope.signature,
        ...(envelope.repairGeneration === undefined
          ? {}
          : {
              'x-agent-lcars-projection-repair-generation': String(
                envelope.repairGeneration,
              ),
            }),
      },
      body: envelope.rawBody,
      ...(envelope.notBefore === undefined
        ? {}
        : {
            scheduleTime: {
              seconds: Math.floor(envelope.notBefore.getTime() / 1000),
            },
          }),
    });
    return {
      deliveryId: envelope.deliveryId,
      eventName: envelope.eventName,
      outcome: 'enqueued',
    };
  } catch (error) {
    // A named task makes GitHub redelivery idempotent at the durable boundary.
    // Cloud Tasks reports an existing name as gRPC ALREADY_EXISTS (code 6).
    if (isAlreadyExists(error)) {
      return {
        deliveryId: envelope.deliveryId,
        eventName: envelope.eventName,
        outcome: 'duplicate',
      };
    }
    throw error;
  }
}

/**
 * Queues a GitHub delivery for agent event routing (#3569): the same signed
 * envelope as admission, on the same queue, to its own route and under its
 * own task name, so routing retries independently of admission and a
 * repeated enqueue for one delivery is a duplicate.
 */
export async function enqueueGitHubAgentEvents(
  envelope: Pick<
    GitHubWebhookEnvelope,
    'rawBody' | 'deliveryId' | 'eventName' | 'signature' | 'notBefore'
  >,
  queue: WebhookTaskQueue = defaultWebhookTaskQueue,
): Promise<{ outcome: 'enqueued' | 'duplicate' }> {
  assertGitHubDeliveryId(envelope.deliveryId);
  if (!envelope.eventName.trim()) {
    throw new Error('GitHub webhook event name is missing');
  }
  const target = `${required('AUTH_URL').replace(/\/$/u, '')}/api/control-plane/webhook/events`;
  try {
    await queue.enqueue({
      taskId: `github-events-${envelope.deliveryId.toLowerCase()}`,
      url: target,
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': envelope.deliveryId,
        'x-github-event': envelope.eventName,
        'x-hub-signature-256': envelope.signature,
      },
      body: envelope.rawBody,
      ...(envelope.notBefore
        ? {
            scheduleTime: {
              seconds: Math.floor(envelope.notBefore.getTime() / 1000),
            },
          }
        : {}),
    });
    return { outcome: 'enqueued' };
  } catch (error) {
    if (isAlreadyExists(error)) return { outcome: 'duplicate' };
    throw error;
  }
}

export function slackTaskTarget() {
  return (
    required('AUTH_URL').replace(/\/$/u, '') +
    '/api/control-plane/slack/process'
  );
}

export async function enqueueSlackTask(
  input:
    | Extract<import('@agent-lcars/work').Interaction, { app: string }>
    | import('./slack-control-schema').SlackControl,
  queue: WebhookTaskQueue = defaultWebhookTaskQueue,
) {
  const url = slackTaskTarget();
  const body = Buffer.from(JSON.stringify(input));
  // Refresh requests must survive the queue's task-name retention period.
  const key =
    input.op === 'slack-view'
      ? crypto.randomUUID()
      : createHash('sha256').update(body).digest('hex');
  try {
    await queue.enqueue({
      taskId: 'slack-' + key,
      url,
      body,
      headers: { 'content-type': 'application/json' },
      oidcToken: {
        serviceAccountEmail: required(
          'AGENT_LCARS_WEBHOOK_TASK_SERVICE_ACCOUNT',
        ),
        audience: url,
      },
    });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}
