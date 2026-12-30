import 'server-only';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type AgentEvent,
  type AgentEventDelivery,
  agentEventDeliveryId,
  agentEventSchema,
  type AgentEventTarget,
  commentPredatesSubscription,
  eventEndsSubscription,
  isPendingSubscription,
  renderAgentEventNotice,
  subscriptionMatches,
} from '@agent-lcars/work';
import { PubSub } from '@google-cloud/pubsub';

import {
  type AgentEventSubscriptionStore,
  type StoredAgentEventSubscription,
} from './agent-event-store';
import type { WorkResumeOutcome, WorkResumeRequest } from './work-event-resume';

/** Publishes one delivery to the topic each host's delivery agent pulls. */
export interface AgentEventPublisher {
  publish(data: Buffer, attributes: Record<string, string>): Promise<string>;
}

class PubSubAgentEventPublisher implements AgentEventPublisher {
  private client: PubSub | undefined;

  async publish(
    data: Buffer,
    attributes: Record<string, string>,
  ): Promise<string> {
    this.client ??= new PubSub({ projectId: required('PROJECT_ID') });
    return this.client
      .topic(required('AGENT_LCARS_AGENT_EVENTS_TOPIC'))
      .publishMessage({ data, attributes });
  }
}

export const defaultAgentEventPublisher: AgentEventPublisher =
  new PubSubAgentEventPublisher();

export interface AgentEventRoutingDeps {
  store: AgentEventSubscriptionStore;
  publisher: AgentEventPublisher;
  /** Records the event on a Work a dispatched run subscribed, so it resumes
   * that Work (`queueWorkEventResume`). */
  resumeWork: (request: WorkResumeRequest) => Promise<WorkResumeOutcome>;
}

export type RoutedDelivery =
  | {
      readonly subscriptionId: string;
      readonly deliveryId: string;
      readonly outcome: 'published';
      readonly host: string;
      readonly ended: boolean;
      readonly messageId: string;
    }
  | {
      readonly subscriptionId: string;
      readonly deliveryId: string;
      /** A duplicate is settled. A pending receipt needs a fresh source attempt. */
      readonly outcome: 'duplicate' | 'receipt-pending';
    }
  | {
      readonly subscriptionId: string;
      readonly deliveryId: string;
      /** A Work target: the event now waits on the Work and resumes it. */
      readonly outcome: 'resume-queued';
      readonly workId: string;
      readonly ended: boolean;
    }
  | {
      readonly subscriptionId: string;
      readonly deliveryId: string;
      /** A Work target that cannot take this event now: its waiting list is
       * full while a run holds it. This event is dropped; the subscription
       * stays. */
      readonly outcome: 'resume-dropped';
      readonly workId: string;
    }
  | {
      readonly subscriptionId: string;
      readonly deliveryId: string;
      /** A Work target that can never take the event (unknown, closed,
       * canceled, or over its event-resume limit); the subscription is
       * removed. */
      readonly outcome: 'resume-refused';
      readonly workId: string;
      readonly reason: string;
    };

/**
 * Routes one event to every subscription that matches it (#3538): one
 * Pub/Sub message per session subscription, addressed to the subscribing
 * session's host, and the subscription is removed when the event ends it.
 * A Work subscription (#3570) records the event on that Work instead, which
 * starts a resume run of it once no run holds it; a Work that can never take
 * the event loses the subscription.
 *
 * Repeating an event id is safe. A subscription remembers the event ids it
 * was published for and skips them, and one the event ended is gone. Two
 * concurrent calls for the same event may both publish; the delivery agent
 * drops the repeat by its delivery id.
 *
 * An invalid event throws before anything is read. A failed publish leaves
 * that subscription untouched and is thrown after the rest are routed, so
 * the caller retries the event and only the failed deliveries go out again.
 */
export async function routeAgentEvent(
  input: unknown,
  deps: AgentEventRoutingDeps,
  origin?: AgentEventTarget,
): Promise<{ eventId: string; deliveries: RoutedDelivery[] }> {
  const event = agentEventSchema.parse(input);
  return routeAgentEventToSubscriptions(
    event,
    await deps.store.listForKey(event.key),
    deps,
    { origin },
  );
}

/**
 * {@link routeAgentEvent} for a caller that already read the key's
 * subscriptions, so a source that checks for subscribers before doing more
 * work reads them once. Only the given subscriptions that match the event
 * are routed.
 */
export async function routeAgentEventToSubscriptions(
  input: unknown,
  candidates: readonly StoredAgentEventSubscription[],
  deps: AgentEventRoutingDeps,
  attribution: {
    origin?: AgentEventTarget;
    createdCommentId?: string;
    finalAttempt?: boolean;
    /** The event was read from a snapshot that can predate a registration. */
    snapshot?: boolean;
    /** Watches reached by an ending event earlier in this source delivery. */
    endedSubscriptions?: Set<string>;
  } = {},
): Promise<{ eventId: string; deliveries: RoutedDelivery[] }> {
  const event = agentEventSchema.parse(input);
  const subscriptions = candidates
    .filter(
      (subscription) =>
        !attribution.endedSubscriptions?.has(subscription.id) &&
        !isPendingSubscription(subscription) &&
        !(
          attribution.snapshot &&
          commentPredatesSubscription(event, subscription)
        ) &&
        subscriptionMatches(subscription, event, {
          origin: attribution.origin,
        }),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  const deliveries: RoutedDelivery[] = [];
  const failures: unknown[] = [];
  for (const subscription of subscriptions) {
    const deliveryId = agentEventDeliveryId(event, subscription);
    const base = { subscriptionId: subscription.id, deliveryId };
    if (subscription.routedEventIds?.includes(event.id)) {
      deliveries.push({ ...base, outcome: 'duplicate' });
      continue;
    }
    const { target } = subscription;
    const ended = eventEndsSubscription(subscription, event);
    // Reserve an ending event even when its publish fails. A later derived
    // event must not remove the watch while the first awaits a retry.
    if (ended) attribution.endedSubscriptions?.add(subscription.id);
    if (
      !ended &&
      subscription.excludeSelf &&
      attribution.createdCommentId &&
      event.kind === 'comment'
    ) {
      const receipts = subscription.commentReceipts ?? [];
      if (receipts.some((r) => r.commentId === attribution.createdCommentId))
        continue;
      const now = Date.now();
      if (
        !attribution.finalAttempt &&
        receipts.some(
          (r) =>
            !r.commentId &&
            r.pendingUntil > now &&
            (subscription.source !== 'outline:doc' ||
              r.operation === attribution.createdCommentId),
        )
      ) {
        // The source task retries with fresh registrations. Finish delivering
        // to peers now; their settled delivery IDs survive the retry.
        deliveries.push({ ...base, outcome: 'receipt-pending' });
        continue;
      }
    }
    if (target.type === 'work') {
      try {
        const result = await resumeWorkTarget(
          deps,
          subscription,
          target.workId,
          { event, deliveryId, ended },
        );
        if (result.outcome === 'resume-refused')
          attribution.endedSubscriptions?.add(subscription.id);
        if (result.outcome === 'resume-dropped')
          attribution.endedSubscriptions?.delete(subscription.id);
        deliveries.push(result);
      } catch (error) {
        failures.push(error);
      }
      continue;
    }
    const body: AgentEventDelivery = {
      deliveryId,
      ...(subscription.deliver && { deliver: subscription.deliver }),
      subscriptionId: subscription.id,
      ...(subscription.scopedDelivery && {
        subscriptionCreatedAt: subscription.createdAt,
      }),
      target,
      event,
      ended,
      notice: renderAgentEventNotice(event, subscription, ended),
    };
    try {
      const messageId = await deps.publisher.publish(
        Buffer.from(JSON.stringify(body)),
        { host: target.host, delivery_id: deliveryId },
      );
      await deps.store.settleRouted(subscription, event.id, ended);
      deliveries.push({
        ...base,
        outcome: 'published',
        host: target.host,
        ended,
        messageId,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      `${failures.length} of ${subscriptions.length} deliveries for event ${event.id} failed`,
    );
  return { eventId: event.id, deliveries };
}

/** Records the event on the subscribed Work and settles the subscription:
 * kept on a transient refusal, removed when the Work can never take it. */
async function resumeWorkTarget(
  deps: AgentEventRoutingDeps,
  subscription: StoredAgentEventSubscription,
  workId: string,
  input: {
    event: AgentEvent;
    deliveryId: string;
    ended: boolean;
  },
): Promise<RoutedDelivery> {
  const { event, deliveryId, ended } = input;
  const base = { subscriptionId: subscription.id, deliveryId };
  const resumed = await deps.resumeWork({
    workId,
    deliveryId,
    notice: renderAgentEventNotice(event, subscription, ended),
  });
  switch (resumed.outcome) {
    case 'refused':
      await deps.store.settleRouted(subscription, event.id, true, true);
      logger.warn(
        'agent-lcars: removed event subscription %s: work %s refused event %s (%s)',
        subscription.id,
        workId,
        event.id,
        resumed.reason,
      );
      return {
        ...base,
        outcome: 'resume-refused',
        workId,
        reason: resumed.reason,
      };
    case 'dropped':
      // Settled as routed so a redelivery is not retried, but never as
      // ended: the Work keeps waiting for its later events.
      await deps.store.settleRouted(subscription, event.id, false);
      logger.warn(
        'agent-lcars: work %s dropped event %s for subscription %s: too many events waiting',
        workId,
        event.id,
        subscription.id,
      );
      return { ...base, outcome: 'resume-dropped', workId };
    case 'duplicate':
      await deps.store.settleRouted(subscription, event.id, ended);
      return { ...base, outcome: 'duplicate' };
    case 'queued':
      await deps.store.settleRouted(subscription, event.id, ended);
      return { ...base, outcome: 'resume-queued', workId, ended };
  }
}
