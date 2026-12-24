import {
  isTerminalAgentEventKind,
  partitionCoalescedAgentEvents,
  renderAgentEventDigest,
  renderAgentEventNotice,
} from '@agent-lcars/work';

import type { DeliveredStore } from './delivered-store';
import {
  type AgentEventDelivery,
  parseAgentEventDelivery,
} from './delivery-message';
import type { HerdrSendResult } from './herdr-core-send';
import type { HookNotices } from './hook-notices';
import type { DeliveryMetrics, DeliveryOutcome } from './metrics';
import {
  type EndedSubscriptionRecord,
  memorySubscriptionLedger,
  type SubscriptionLedger,
} from './subscription-ledger';
import type { TargetCheck, UndeliverableReason } from './terminal-target';

/** One message from the host's subscription, as the agent needs it. */
export interface InboundDelivery {
  readonly attributes: Readonly<Record<string, string>>;
  readonly data: Buffer;
  /** When the router published it. */
  readonly publishTime: Date;
  /** Acks; resolves once Pub/Sub confirmed it (exactly-once delivery). */
  readonly ack: () => Promise<void>;
  /** Releases it back to Pub/Sub for a later delivery attempt. */
  readonly nack: () => Promise<void>;
}

/**
 * Where an undeliverable delivery goes next: the source's fallback, such as
 * a reply in an Outline thread. Sources without one only log it. A failure
 * here releases the message for retry, preserving the source's fallback
 * contract across a lost response or transport failure.
 */
export type UndeliverableHandler = (
  delivery: AgentEventDelivery,
  reason: UndeliverableReason,
) => Promise<void>;

/** A structured log record. Never carries notice text. */
export type DeliveryLog = (record: Record<string, unknown>) => void;

export interface DeliveryAgentOptions {
  /** How long to hold one delivery while its session is busy before
   * releasing it back to Pub/Sub. Within the subscriber's lease extension. */
  readonly holdMs: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  /** How long a typed notice has to start a turn. */
  readonly confirmMs: number;
  readonly confirmPollMs: number;
  /** The most text typed as one digest; see `takeCompanions`. */
  readonly maxDigestBytes: number;
}

export const DEFAULT_DELIVERY_OPTIONS: DeliveryAgentOptions = {
  holdMs: 10 * 60 * 1000,
  initialBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  confirmMs: 15_000,
  confirmPollMs: 1_000,
  maxDigestBytes: 64 * 1024,
};

export interface DeliveryAgentDependencies {
  readonly host: string;
  readonly checkTarget: (sessionId: string) => Promise<TargetCheck>;
  readonly send: (
    address: string,
    text: string,
    condition?: 'idle',
  ) => Promise<HerdrSendResult>;
  readonly sendCodex?: (
    sessionId: string,
    ids: string[],
    since: number,
    render: (ids: readonly string[]) => Promise<string | undefined>,
  ) => Promise<boolean>;
  readonly hooks?: Pick<HookNotices, 'offer'>;
  /** Once submitted to Codex's native queue, reconcile this delivery there
   * across restarts, even if the next attempt finds a working turn. */
  readonly codexSubmissions?: DeliveredStore;
  readonly delivered: DeliveredStore;
  /** Persisted ledger of ended and unsubscribed subscriptions on this host. */
  readonly subscriptions?: SubscriptionLedger;
  readonly onUndeliverable: UndeliverableHandler;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly options?: Partial<DeliveryAgentOptions>;
}

type Cancellation = {
  readonly outcome: 'superseded' | 'dropped';
  readonly reason: string;
  readonly supersededBy?: string;
};

type Attempt =
  | {
      readonly kind: 'delivered';
      readonly attempt: number;
      /** Notices typed with this one in a single digest. */
      readonly companions: readonly PendingItem[];
    }
  | {
      readonly kind: 'undeliverable';
      readonly reason: UndeliverableReason;
      /** Notices typed (twice) with this one in a digest that started no
       * turn: settled with it, never typed again. */
      readonly companions?: readonly PendingItem[];
    }
  | {
      readonly kind: 'retry';
      readonly why: string;
      readonly scanIssues?: Record<string, number>;
    }
  | { readonly kind: 'yield' }
  | {
      readonly kind: 'canceled';
      readonly outcome: 'superseded' | 'dropped';
      readonly reason: string;
      readonly supersededBy?: string;
    };

type DeliverResult = DeliveryOutcome | 'yielded' | 'retried-idle';

interface PendingItem {
  readonly message: InboundDelivery;
  readonly delivery: AgentEventDelivery;
  readonly key: string;
  readonly kind: string;
  readonly subscriptionId: string;
  readonly ended: boolean;
  readonly occurredAtMs: number;
  readonly publishTimeMs: number;
  readonly seq: number;
  readonly holdUntil: number;
  supersededCount: number;
  canceled?: Cancellation;
  /** While this item is typed as a digest's head: the later notices typed
   * with it, out of the pending queue until the digest settles. */
  companions?: PendingItem[];
  /** Set once the item's outcome is final and only bookkeeping/acks remain,
   * keeping duplicate detection active while blocking late cancellation or
   * coalescing mutations. */
  settling?: boolean;
  readonly resolve: (outcome: DeliveryOutcome) => void;
}

interface SessionQueueState {
  active?: PendingItem;
  /** An eligible notice to try before an older idle-only notice. */
  next?: PendingItem;
  pending: PendingItem[];
  draining: boolean;
}

function parseOccurredAtMs(occurredAt: string, fallbackMs: number): number {
  const parsed = Date.parse(occurredAt);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** Deterministic chronological order for a session's queued deliveries:
 * event `occurredAt` ascending (falling back to Pub/Sub `publishTime`),
 * then `publishTime` ascending, then local arrival `seq` ascending. */
function comparePendingItems(a: PendingItem, b: PendingItem): number {
  if (a.occurredAtMs !== b.occurredAtMs) {
    return a.occurredAtMs - b.occurredAtMs;
  }
  if (a.publishTimeMs !== b.publishTimeMs) {
    return a.publishTimeMs - b.publishTimeMs;
  }
  return a.seq - b.seq;
}

/** A turn counts as started once the terminal's turn advanced or it went
 * to work, or to a dialog, which only a turn in progress opens. */
function turnStarted(before: number, check: TargetCheck): boolean {
  if (check.kind === 'ready') return check.turn > before;
  if (check.kind === 'busy') {
    return (
      check.turn > before ||
      check.status === 'working' ||
      check.status === 'blocked'
    );
  }
  return false;
}

function isTerminalDelivery(delivery: AgentEventDelivery): boolean {
  return (
    delivery.ended ||
    isTerminalAgentEventKind(delivery.event.key, delivery.event.kind)
  );
}

/**
 * Delivers one host's event notices to its sessions.
 *
 * For each message: validate it; drop a delivery id already finished or a
 * subscription already ended/unsubscribed; coalesce pending notices for the
 * same session and subscription (superseding earlier coalesced-kind events and
 * any event before a terminal one); wait, holding the message, until the target
 * terminal still runs the subscribing session and that session is at its
 * prompt or accepts a notice in its running turn; submit with `hc send`.
 * For a prompt send, confirm a turn started within
 * `confirmMs`, typing once more if it did not; then ack. When several
 * notices wait for the session once it is ready, they are typed as one
 * digest, oldest first, all of them that fit one `hc send`, so the session catches up in
 * one turn instead of one turn per notice.
 *
 * Deliveries to one session are serialized, so two notices are never typed
 * over each other; deliveries to different sessions run concurrently.
 */
export class DeliveryAgent {
  private readonly options: DeliveryAgentOptions;
  private readonly subscriptions: SubscriptionLedger;
  private readonly sessions = new Map<string, SessionQueueState>();
  private readonly inFlight = new Map<string, Promise<DeliveryOutcome>>();
  private nextSeq = 0;

  constructor(private readonly deps: DeliveryAgentDependencies) {
    this.options = { ...DEFAULT_DELIVERY_OPTIONS, ...deps.options };
    this.subscriptions = deps.subscriptions ?? memorySubscriptionLedger();
  }

  /** Cancels all pending and in-flight deliveries for a subscription on this
   * host and records it as unsubscribed if it had not already ended. */
  cancelSubscription(subscriptionId: string): {
    readonly canceled: number;
    readonly ended?: EndedSubscriptionRecord;
  } {
    const existing = this.subscriptions.get(subscriptionId);
    if (existing?.reason !== 'ended') {
      this.subscriptions.recordUnsubscribed(subscriptionId, this.deps.now());
    }
    let canceled = 0;
    for (const state of this.sessions.values()) {
      if (state.active && !state.active.settling) {
        if (
          state.active.subscriptionId === subscriptionId &&
          !state.active.canceled
        ) {
          state.active.canceled = {
            outcome: 'dropped',
            reason: 'unsubscribed',
          };
          canceled += 1;
        }
        for (const companion of state.active.companions ?? []) {
          if (
            companion.subscriptionId === subscriptionId &&
            !companion.canceled
          ) {
            companion.canceled = {
              outcome: 'dropped',
              reason: 'unsubscribed',
            };
            canceled += 1;
          }
        }
      }
      const kept: PendingItem[] = [];
      for (const item of state.pending) {
        if (item.subscriptionId === subscriptionId) {
          canceled += 1;
          void this.finishCanceled(item, {
            outcome: 'dropped',
            reason: 'unsubscribed',
          });
        } else {
          kept.push(item);
        }
      }
      state.pending = kept;
    }
    return { canceled, ...(existing ? { ended: existing } : {}) };
  }

  async handle(message: InboundDelivery): Promise<DeliveryOutcome> {
    const { metrics } = this.deps;
    metrics.inFlight += 1;
    try {
      return await this.handleOne(message);
    } finally {
      metrics.inFlight -= 1;
    }
  }

  private async handleOne(message: InboundDelivery): Promise<DeliveryOutcome> {
    const parsed = parseAgentEventDelivery(message, this.deps.host);
    if (!parsed.ok) {
      this.deps.log({
        level: 'warn',
        msg: 'invalid delivery',
        outcome: 'invalid',
        reason: parsed.reason,
      });
      return this.finish(message, 'invalid');
    }
    const delivery = parsed.value;
    if (!delivery.noticeMatches) {
      this.deps.log({
        level: 'warn',
        msg: 'router notice differs from the local rendering; typing the local one',
        ...fields(delivery),
      });
    }
    const owner = this.inFlight.get(delivery.deliveryId);
    if (this.deps.delivered.has(delivery.deliveryId) || owner) {
      // A redelivery may hold Pub/Sub's only valid acknowledgement ID.
      // Keep it retryable if the attempt already handling the notice retries.
      if (owner && (await owner) === 'retried') {
        this.deps.log({
          level: 'info',
          msg: 'released for a later attempt',
          outcome: 'retried',
          reason: 'in-flight-retried',
          ...fields(delivery),
        });
        this.deps.metrics.count('retried');
        await settle(message.nack, this.deps.log, 'nack');
        return 'retried';
      }
      this.deps.log({
        level: 'info',
        msg: 'duplicate delivery',
        outcome: 'duplicate',
        ...fields(delivery),
      });
      return this.finish(message, 'duplicate');
    }

    const ledgerEntry = this.subscriptions.get(delivery.subscriptionId);
    if (ledgerEntry?.reason === 'unsubscribed') {
      this.deps.delivered.record(delivery.deliveryId, this.deps.now());
      this.deps.log({
        level: 'info',
        msg: 'dropped delivery for unsubscribed subscription',
        outcome: 'dropped',
        reason: 'unsubscribed',
        ...fields(delivery),
      });
      return this.finish(message, 'dropped');
    }
    if (
      ledgerEntry?.reason === 'ended' &&
      delivery.deliveryId !== ledgerEntry.terminalDeliveryId
    ) {
      this.subscriptions.addSuperseded(delivery.subscriptionId, 1);
      this.deps.delivered.record(delivery.deliveryId, this.deps.now());
      this.deps.log({
        level: 'info',
        msg: 'superseded delivery for ended subscription',
        outcome: 'superseded',
        reason: 'subscription-ended',
        supersededBy: ledgerEntry.terminalDeliveryId,
        ...fields(delivery),
      });
      return this.finish(message, 'superseded');
    }

    const terminal = isTerminalDelivery(delivery);
    if (terminal) {
      this.subscriptions.recordEnded(delivery.subscriptionId, {
        key: delivery.event.key,
        kind: delivery.event.kind,
        occurredAt: delivery.event.occurredAt,
        terminalDeliveryId: delivery.deliveryId,
        at: this.deps.now(),
      });
    }

    const completion = new Promise<DeliveryOutcome>((resolve) => {
      const state = this.sessionState(delivery.sessionId);
      const publishTimeMs = message.publishTime.getTime();
      const item: PendingItem = {
        message,
        delivery,
        key: delivery.event.key,
        kind: delivery.event.kind,
        subscriptionId: delivery.subscriptionId,
        ended: terminal,
        occurredAtMs: parseOccurredAtMs(
          delivery.event.occurredAt,
          publishTimeMs,
        ),
        publishTimeMs,
        seq: (this.nextSeq += 1),
        holdUntil: this.deps.now() + this.options.holdMs,
        supersededCount: 0,
        resolve,
      };
      this.enqueuePending(state, item);
      this.safeCollapseSessionQueue(delivery.sessionId, state);
      if (!state.draining) {
        state.draining = true;
        void this.drainSession(delivery.sessionId, state);
      }
    });
    this.inFlight.set(delivery.deliveryId, completion);
    try {
      return await completion;
    } finally {
      // A release may already have admitted the next attempt for this id.
      if (this.inFlight.get(delivery.deliveryId) === completion) {
        this.inFlight.delete(delivery.deliveryId);
      }
    }
  }

  private enqueuePending(state: SessionQueueState, item: PendingItem): void {
    state.pending.push(item);
    state.pending.sort(comparePendingItems);
  }

  private sessionState(sessionId: string): SessionQueueState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { pending: [], draining: false };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private safeCollapseSessionQueue(
    sessionId: string,
    state: SessionQueueState,
  ): void {
    try {
      this.collapseSessionQueue(state);
    } catch (error) {
      this.deps.log({
        level: 'error',
        msg: 'session queue collapse failed',
        sessionId,
        error: error instanceof Error ? error.name : 'error',
      });
    }
  }

  private collapseSessionQueue(state: SessionQueueState): void {
    const active =
      state.active && !state.active.canceled && !state.active.settling
        ? state.active
        : undefined;
    const combined = active ? [active, ...state.pending] : [...state.pending];
    if (combined.length < 2) return;
    combined.sort(comparePendingItems);

    const { kept, superseded } = partitionCoalescedAgentEvents(combined);
    if (superseded.length === 0) return;

    const winnerMap = new Map<PendingItem, PendingItem>();
    for (const { event: loser, by: winner } of superseded) {
      winnerMap.set(loser, winner);
      const delta = 1 + loser.supersededCount;
      winner.supersededCount += delta;
      if (winner.ended) {
        try {
          this.subscriptions.addSuperseded(winner.subscriptionId, delta);
        } catch (error) {
          this.deps.log({
            level: 'warn',
            msg: 'failed to persist superseded count',
            subscriptionId: winner.subscriptionId,
            error: error instanceof Error ? error.name : 'error',
          });
        }
      }
    }

    if (active) {
      const winner = winnerMap.get(active);
      if (winner) {
        active.canceled = {
          outcome: 'superseded',
          reason: winner.ended ? 'terminal-event' : 'coalesced',
          supersededBy: winner.delivery.deliveryId,
        };
      }
    }

    const keptSet = new Set(kept.map((entry) => entry.event));
    const nextPending: PendingItem[] = [];
    for (const item of state.pending) {
      if (keptSet.has(item)) {
        nextPending.push(item);
      } else {
        const winner = winnerMap.get(item);
        void this.finishCanceled(item, {
          outcome: 'superseded',
          reason: winner?.ended ? 'terminal-event' : 'coalesced',
          ...(winner ? { supersededBy: winner.delivery.deliveryId } : {}),
        });
      }
    }
    state.pending = nextPending;
  }

  private async drainSession(
    sessionId: string,
    state: SessionQueueState,
  ): Promise<void> {
    try {
      while (state.pending.length > 0) {
        this.safeCollapseSessionQueue(sessionId, state);
        const index = state.next ? state.pending.indexOf(state.next) : -1;
        state.next = undefined;
        const item =
          index < 0 ? state.pending.shift() : state.pending.splice(index, 1)[0];
        if (!item) break;
        state.active = item;
        let shouldReleasePending = false;
        try {
          const outcome = await this.deliver(item, state);
          if (outcome === 'yielded') {
            state.active = undefined;
            this.enqueuePending(state, item);
            continue;
          }
          item.resolve(outcome === 'retried-idle' ? 'retried' : outcome);
          // An idle-only wait expiring cannot establish that newer running
          // notices are also undeliverable. Try them with their own deadlines.
          shouldReleasePending = outcome === 'retried';
        } catch (error) {
          const outcome = await this.failItem(item, error);
          item.resolve(outcome);
        } finally {
          state.active = undefined;
        }
        if (shouldReleasePending) {
          await this.releasePendingForHeadRetry(state);
        }
      }
    } finally {
      state.draining = false;
      if (!state.active && state.pending.length === 0) {
        this.sessions.delete(sessionId);
      }
    }
  }

  /** Releases remaining pending items back to Pub/Sub when the head item is
   * retried so a newer queued event cannot overtake the older one. */
  private async releasePendingForHeadRetry(
    state: SessionQueueState,
  ): Promise<void> {
    const released = state.pending.splice(0, state.pending.length);
    for (const pending of released) {
      this.deps.log({
        level: 'info',
        msg: 'released for a later attempt',
        outcome: 'retried',
        reason: 'head-retried',
        ...fields(pending.delivery),
      });
      this.deps.metrics.count('retried');
      await this.release(pending);
      pending.resolve('retried');
    }
  }

  private async failItem(
    item: PendingItem,
    error: unknown,
  ): Promise<DeliveryOutcome> {
    this.deps.log({
      level: 'error',
      msg: 'delivery failed unexpectedly',
      outcome: 'retried',
      error: error instanceof Error ? error.name : 'error',
      ...fields(item.delivery),
    });
    this.deps.metrics.count('retried');
    await this.release(item);
    return 'retried';
  }

  private async finishCanceled(
    item: PendingItem,
    cancellation: Cancellation,
  ): Promise<DeliveryOutcome> {
    const { deps } = this;
    try {
      deps.delivered.record(item.delivery.deliveryId, deps.now());
      deps.log({
        level: 'info',
        msg:
          cancellation.outcome === 'superseded'
            ? 'superseded delivery'
            : 'dropped delivery',
        outcome: cancellation.outcome,
        reason: cancellation.reason,
        ...(cancellation.supersededBy
          ? { supersededBy: cancellation.supersededBy }
          : {}),
        ...fields(item.delivery),
      });
      const outcome = await this.finish(item.message, cancellation.outcome);
      item.resolve(outcome);
      return outcome;
    } catch (error) {
      const outcome = await this.failItem(item, error);
      item.resolve(outcome);
      return outcome;
    }
  }

  private async deliver(
    item: PendingItem,
    state: SessionQueueState,
  ): Promise<DeliverResult> {
    const { deps } = this;
    const { message, delivery } = item;

    if (item.canceled) {
      deps.delivered.record(delivery.deliveryId, deps.now());
      deps.log({
        level: 'info',
        msg:
          item.canceled.outcome === 'superseded'
            ? 'superseded delivery'
            : 'dropped delivery',
        outcome: item.canceled.outcome,
        reason: item.canceled.reason,
        ...(item.canceled.supersededBy
          ? { supersededBy: item.canceled.supersededBy }
          : {}),
        ...fields(delivery),
      });
      return this.finish(message, item.canceled.outcome);
    }

    // Another message with this id may have finished while this one waited
    // its turn behind the session's queue.
    if (deps.delivered.has(delivery.deliveryId)) {
      deps.log({
        level: 'info',
        msg: 'duplicate delivery',
        outcome: 'duplicate',
        ...fields(delivery),
      });
      return this.finish(message, 'duplicate');
    }

    let result: Attempt;
    try {
      result = await this.attempt(item, state);
    } catch (error) {
      result = {
        kind: 'retry',
        why: error instanceof Error ? error.name : 'error',
      };
    }

    if (result.kind === 'yield') {
      return 'yielded';
    }

    if (result.kind === 'canceled') {
      deps.delivered.record(delivery.deliveryId, deps.now());
      deps.log({
        level: 'info',
        msg:
          result.outcome === 'superseded'
            ? 'superseded delivery'
            : 'dropped delivery',
        outcome: result.outcome,
        reason: result.reason,
        ...(result.supersededBy ? { supersededBy: result.supersededBy } : {}),
        ...fields(delivery),
      });
      return this.finish(message, result.outcome);
    }

    if (result.kind === 'retry') {
      deps.log({
        level: 'info',
        msg: 'released for a later attempt',
        outcome: 'retried',
        reason: result.why,
        ...(result.scanIssues && { scanIssues: result.scanIssues }),
        ...fields(delivery),
      });
      deps.metrics.count('retried');
      await this.release(item);
      return result.why === 'busy-working' && !this.canDeliverWhileWorking(item)
        ? 'retried-idle'
        : 'retried';
    }

    if (result.kind === 'delivered') {
      // Every notice in the digest was delivered: settle the companions whatever
      // happens to the head's own bookkeeping below.
      item.settling = true;
      try {
        return await this.finishDelivered(item, result);
      } finally {
        // Kept on the head until each is settled, so a redelivery meanwhile
        // is still recognized as in flight.
        try {
          for (const companion of result.companions) {
            await this.finishCompanion(companion, item, result.attempt);
          }
        } finally {
          item.companions = undefined;
        }
      }
    }

    item.settling = true;
    try {
      return await this.finishUndeliverable(item, result.reason);
    } finally {
      try {
        for (const companion of result.companions ?? []) {
          try {
            companion.resolve(
              await this.finishUndeliverable(companion, result.reason),
            );
          } catch (error) {
            companion.resolve(await this.failItem(companion, error));
          }
        }
      } finally {
        item.companions = undefined;
      }
    }
  }

  private async finishDelivered(
    item: PendingItem,
    result: Extract<Attempt, { kind: 'delivered' }>,
  ): Promise<DeliveryOutcome> {
    const { deps } = this;
    const { message, delivery } = item;
    deps.delivered.record(delivery.deliveryId, deps.now());
    const latencySeconds = (deps.now() - message.publishTime.getTime()) / 1000;
    deps.metrics.observeLatency(latencySeconds);
    deps.log({
      level: 'info',
      msg: 'delivered',
      outcome: 'delivered',
      attempt: result.attempt,
      latencySeconds,
      ...(item.supersededCount > 0
        ? { supersededCount: item.supersededCount }
        : {}),
      ...(result.companions.length > 0
        ? { digestSize: 1 + result.companions.length }
        : {}),
      ...fields(delivery),
    });
    return this.finish(message, 'delivered');
  }

  private async finishUndeliverable(
    item: PendingItem,
    reason: UndeliverableReason,
  ): Promise<DeliveryOutcome> {
    const { deps } = this;
    const { message, delivery } = item;
    deps.metrics.countUndeliverable(reason);
    deps.log({
      level: 'info',
      msg: 'undeliverable',
      outcome: 'undeliverable',
      reason: reason,
      ...fields(delivery),
    });
    try {
      await deps.onUndeliverable(delivery, reason);
    } catch (error) {
      deps.log({
        level: 'error',
        msg: 'undeliverable fallback failed',
        error: error instanceof Error ? error.name : 'error',
        ...fields(delivery),
      });
      deps.metrics.count('retried');
      await this.release(item);
      return 'retried';
    }
    deps.delivered.record(delivery.deliveryId, deps.now());
    return this.finish(message, 'undeliverable');
  }

  private noticeFor(item: PendingItem): string {
    const { delivery } = item;
    const ledgerEntry = this.subscriptions.get(delivery.subscriptionId);
    const persistedSuperseded =
      ledgerEntry?.reason === 'ended' &&
      ledgerEntry.terminalDeliveryId === delivery.deliveryId
        ? ledgerEntry.supersededCount
        : 0;
    const totalSuperseded = Math.max(item.supersededCount, persistedSuperseded);
    item.supersededCount = totalSuperseded;
    if (totalSuperseded <= 0) return delivery.notice;
    return renderAgentEventNotice(
      delivery.event,
      { id: delivery.subscriptionId },
      delivery.ended,
      { supersededCount: totalSuperseded },
    );
  }

  private checkCanceled(item: PendingItem): Attempt | undefined {
    if (item.canceled) {
      return {
        kind: 'canceled',
        outcome: item.canceled.outcome,
        reason: item.canceled.reason,
        ...(item.canceled.supersededBy
          ? { supersededBy: item.canceled.supersededBy }
          : {}),
      };
    }
    const ledgerEntry = this.subscriptions.get(item.subscriptionId);
    if (ledgerEntry?.reason === 'unsubscribed') {
      return {
        kind: 'canceled',
        outcome: 'dropped',
        reason: 'unsubscribed',
      };
    }
    if (
      ledgerEntry?.reason === 'ended' &&
      item.delivery.deliveryId !== ledgerEntry.terminalDeliveryId
    ) {
      try {
        this.subscriptions.addSuperseded(
          item.subscriptionId,
          1 + item.supersededCount,
        );
      } catch (error) {
        this.deps.log({
          level: 'warn',
          msg: 'failed to persist superseded count',
          subscriptionId: item.subscriptionId,
          error: error instanceof Error ? error.name : 'error',
        });
      }
      return {
        kind: 'canceled',
        outcome: 'superseded',
        reason: 'subscription-ended',
        supersededBy: ledgerEntry.terminalDeliveryId,
      };
    }
    return undefined;
  }

  /** Waits for the session, types the notice (or a digest) and confirms the
   * turn. Companions taken for a digest that was not delivered go back to
   * the pending queue in order. */
  private async attempt(
    item: PendingItem,
    state: SessionQueueState,
  ): Promise<Attempt> {
    let result: Attempt | undefined;
    try {
      result = await this.attemptLoop(item, state);
      return result;
    } finally {
      const settledWithHead =
        result?.kind === 'delivered' ||
        (result?.kind === 'undeliverable' && result.companions !== undefined);
      if (!settledWithHead) this.restoreCompanions(item, state);
    }
  }

  /** Takes the later notices that can be typed with `item` from the pending
   * queue: not canceled, not finished, their subscription still live. */
  /**
   * Every waiting notice joins the digest, up to a size `hc send` can take:
   * the text travels as one argv string, which Linux caps at 128 KiB, and a
   * digest that can never be sent would be released and redelivered forever.
   * Whatever does not fit is typed next turn.
   */
  private takeCompanions(
    item: PendingItem,
    state: SessionQueueState,
    running: boolean,
  ): void {
    // A send the session refused leaves companions taken: start over.
    this.restoreCompanions(item, state);
    this.safeCollapseSessionQueue(item.delivery.sessionId, state);
    const companions: PendingItem[] = [];
    const kept: PendingItem[] = [];
    let bytes = Buffer.byteLength(this.noticeFor(item));
    let full = false;
    for (const pending of state.pending) {
      const size =
        !full &&
        (!running || this.canDeliverWhileWorking(pending)) &&
        this.canJoinDigest(pending)
          ? Buffer.byteLength(this.noticeFor(pending))
          : undefined;
      if (size !== undefined && bytes + size <= this.options.maxDigestBytes) {
        bytes += size;
        companions.push(pending);
      } else {
        // A later, smaller notice must not overtake the first that did not fit.
        if (size !== undefined) full = true;
        kept.push(pending);
      }
    }
    state.pending = kept;
    item.companions = companions;
  }

  private canDeliverWhileWorking(item: PendingItem): boolean {
    return (
      item.delivery.deliver !== 'idle' &&
      !this.deps.codexSubmissions?.has(item.delivery.deliveryId)
    );
  }

  private canJoinDigest(item: PendingItem): boolean {
    if (item.canceled) return false;
    if (this.deps.delivered.has(item.delivery.deliveryId)) return false;
    const ledgerEntry = this.subscriptions.get(item.subscriptionId);
    if (ledgerEntry?.reason === 'unsubscribed') return false;
    return !(
      ledgerEntry?.reason === 'ended' &&
      item.delivery.deliveryId !== ledgerEntry.terminalDeliveryId
    );
  }

  /** Hands a message back to Pub/Sub for a later attempt. */
  private async release(item: PendingItem): Promise<void> {
    item.settling = true;
    this.inFlight.delete(item.delivery.deliveryId);
    await settle(item.message.nack, this.deps.log, 'nack');
  }

  private pruneCompanions(item: PendingItem, state: SessionQueueState): void {
    const companions = item.companions;
    if (!companions || companions.length === 0) return;
    const kept: PendingItem[] = [];
    for (const companion of companions) {
      const canceled = this.checkCanceled(companion);
      if (canceled?.kind === 'canceled') {
        void this.finishCanceled(companion, {
          outcome: canceled.outcome,
          reason: canceled.reason,
          ...(canceled.supersededBy
            ? { supersededBy: canceled.supersededBy }
            : {}),
        });
      } else if (this.canJoinDigest(companion)) {
        kept.push(companion);
      } else {
        this.enqueuePending(state, companion);
      }
    }
    item.companions = kept;
  }

  private restoreCompanions(item: PendingItem, state: SessionQueueState): void {
    const companions = item.companions ?? [];
    item.companions = undefined;
    if (companions.length === 0) return;
    const restored = new Set<PendingItem>();
    for (const companion of companions) {
      if (companion.canceled) {
        void this.finishCanceled(companion, companion.canceled);
        continue;
      }
      const ledgerEntry = this.subscriptions.get(companion.subscriptionId);
      if (ledgerEntry?.reason === 'unsubscribed') {
        void this.finishCanceled(companion, {
          outcome: 'dropped',
          reason: 'unsubscribed',
        });
        continue;
      }
      restored.add(companion);
      this.enqueuePending(state, companion);
    }
    if (restored.size === 0) return;
    this.safeCollapseSessionQueue(item.delivery.sessionId, state);
    const kept: PendingItem[] = [];
    for (const pending of state.pending) {
      if (!restored.has(pending)) {
        kept.push(pending);
        continue;
      }
      const canceled = this.checkCanceled(pending);
      if (canceled?.kind === 'canceled') {
        void this.finishCanceled(pending, {
          outcome: canceled.outcome,
          reason: canceled.reason,
          ...(canceled.supersededBy
            ? { supersededBy: canceled.supersededBy }
            : {}),
        });
      } else {
        kept.push(pending);
      }
    }
    state.pending = kept;
  }

  /** Acks a notice that was typed inside another one's digest. */
  private async finishCompanion(
    companion: PendingItem,
    head: PendingItem,
    attempt: number,
  ): Promise<void> {
    const { deps } = this;
    try {
      deps.delivered.record(companion.delivery.deliveryId, deps.now());
      const latencySeconds =
        (deps.now() - companion.message.publishTime.getTime()) / 1000;
      deps.metrics.observeLatency(latencySeconds);
      deps.log({
        level: 'info',
        msg: 'delivered',
        outcome: 'delivered',
        attempt,
        latencySeconds,
        digestOf: head.delivery.deliveryId,
        ...(companion.supersededCount > 0
          ? { supersededCount: companion.supersededCount }
          : {}),
        ...fields(companion.delivery),
      });
      companion.resolve(await this.finish(companion.message, 'delivered'));
    } catch (error) {
      companion.resolve(await this.failItem(companion, error));
    }
  }

  private digestFor(item: PendingItem, companions: readonly PendingItem[]) {
    return renderAgentEventDigest(
      [item, ...companions].map((entry) => {
        this.noticeFor(entry);
        return {
          event: entry.delivery.event,
          subscription: { id: entry.delivery.subscriptionId },
          ended: entry.delivery.ended,
          supersededCount: entry.supersededCount,
        };
      }),
    );
  }

  private async attemptLoop(
    item: PendingItem,
    state: SessionQueueState,
  ): Promise<Attempt> {
    const { deps, options } = this;
    const { delivery } = item;
    const deadline = item.holdUntil;
    let backoff = options.initialBackoffMs;
    let typed = 0;
    for (;;) {
      const canceled = this.checkCanceled(item);
      if (canceled) return canceled;

      const check = await deps.checkTarget(delivery.sessionId);
      const canceledAfterCheck = this.checkCanceled(item);
      if (canceledAfterCheck) return canceledAfterCheck;

      if (check.kind === 'gone') {
        return { kind: 'undeliverable', reason: check.reason };
      }
      const running = check.kind === 'busy' && check.acceptsRunning === true;
      if (check.kind === 'ready' || running) {
        const eligible = !running || this.canDeliverWhileWorking(item);
        if (!eligible && deps.now() >= deadline)
          return { kind: 'retry', why: 'busy-working' };
        const first = running
          ? state.pending.find((p) => this.canDeliverWhileWorking(p))
          : state.pending[0];
        if (
          typed === 0 &&
          first &&
          (!eligible || comparePendingItems(first, item) < 0)
        ) {
          state.next = first;
          return { kind: 'yield' };
        }
      }
      if (
        running &&
        this.canDeliverWhileWorking(item) &&
        typed === 0 &&
        deps.hooks
      ) {
        const remaining = deadline - deps.now();
        if (remaining <= 0) return { kind: 'retry', why: 'busy-working' };
        const result = await deps.hooks.offer(
          delivery.sessionId,
          check.codex ? undefined : check.address,
          () => {
            if (this.checkCanceled(item)) return undefined;
            const older = state.pending.find((p) =>
              this.canDeliverWhileWorking(p),
            );
            if (older && comparePendingItems(older, item) < 0) return undefined;
            this.takeCompanions(item, state, true);
            if (this.checkCanceled(item)) return undefined;
            const companions = item.companions ?? [];
            return companions.length
              ? this.digestFor(item, companions)
              : this.noticeFor(item);
          },
          Math.min(backoff, remaining),
        );
        if (result === 'delivered')
          return {
            kind: 'delivered',
            attempt: 1,
            companions: item.companions ?? [],
          };
        if (result === 'unconfirmed')
          return { kind: 'retry', why: 'hook-unconfirmed' };
        backoff = Math.min(backoff * 2, options.maxBackoffMs);
        continue;
      }
      if (check.kind === 'ready') {
        if (typed === 0) this.takeCompanions(item, state, false);
        else this.pruneCompanions(item, state);
        const companions = item.companions ?? [];
        if (check.codex) {
          const group = [item, ...companions];
          let retryReason = 'codex-prompt-unconfirmed';
          const confirmed = await deps.sendCodex?.(
            delivery.sessionId,
            group.map((e) => e.delivery.deliveryId),
            Math.min(...group.map((e) => e.message.publishTime.getTime())),
            async (ids) => {
              // The queue/history lookup can take seconds. Never submit on a
              // reporter snapshot, a changed target or a canceled digest.
              const current = await deps.checkTarget(delivery.sessionId);
              if (
                current.kind !== 'ready' ||
                !current.codex ||
                current.address !== check.address ||
                current.turn !== check.turn ||
                group.some((entry) => !this.canJoinDigest(entry))
              ) {
                retryReason =
                  current.kind === 'busy' && current.acceptsRunning
                    ? 'busy-working'
                    : 'codex-target-changed';
                return undefined;
              }
              for (const id of ids)
                deps.codexSubmissions?.record(id, deps.now());
              const [first, ...rest] = group.filter((e) =>
                ids.includes(e.delivery.deliveryId),
              );
              if (!first) throw new Error('Empty Codex delivery group');
              return rest.length
                ? this.digestFor(first, rest)
                : this.noticeFor(first);
            },
          );
          return confirmed
            ? { kind: 'delivered', attempt: 1, companions }
            : { kind: 'retry', why: retryReason };
        }
        const text = companions.length
          ? this.digestFor(item, companions)
          : this.noticeFor(item);
        const sent = await deps.send(check.address, text, check.condition);
        if (sent.kind === 'gone') {
          return { kind: 'undeliverable', reason: 'terminal-gone' };
        }
        if (sent.kind === 'failed') {
          return { kind: 'retry', why: `send-${sent.error}` };
        }
        if (sent.kind === 'sent') {
          typed += 1;
          if (await this.confirmTurn(delivery.sessionId, check.turn, sent)) {
            return { kind: 'delivered', attempt: typed, companions };
          }
          deps.log({
            level: 'warn',
            msg: 'notice did not start a turn',
            attempt: typed,
            ...fields(delivery),
          });
          // A duplicate notice beats a lost one: type it once more.
          if (typed >= 2) {
            return {
              kind: 'undeliverable',
              reason: 'turn-not-started',
              ...(companions.length > 0 ? { companions } : {}),
            };
          }
          continue;
        }
        // Refused: the session went busy between the check and the send.
        // Nothing was typed, so the companions go back to the queue, where
        // cancellation and coalescing see them while the session works.
        if (typed === 0) this.restoreCompanions(item, state);
      }
      // Busy, refused, or herdr-core did not answer: wait and look again.
      if (deps.now() + backoff > deadline) {
        return {
          kind: 'retry',
          ...(check.kind === 'unavailable' &&
            check.scanIssues && { scanIssues: check.scanIssues }),
          why:
            check.kind === 'busy'
              ? `busy-${check.status}`
              : check.kind === 'unavailable'
                ? (check.reason ?? check.kind)
                : check.kind,
        };
      }
      await deps.sleep(backoff);
      backoff = Math.min(backoff * 2, options.maxBackoffMs);
    }
  }

  private async confirmTurn(
    sessionId: string,
    turnBefore: number,
    sent: Extract<HerdrSendResult, { kind: 'sent' }>,
  ): Promise<boolean> {
    if (sent.started === true) return true;
    const { deps, options } = this;
    const deadline = deps.now() + options.confirmMs;
    for (;;) {
      const check = await deps.checkTarget(sessionId);
      if (turnStarted(turnBefore, check)) return true;
      if (check.kind === 'gone' || deps.now() >= deadline) return false;
      await deps.sleep(options.confirmPollMs);
    }
  }

  private async finish(
    message: InboundDelivery,
    outcome: Exclude<DeliveryOutcome, 'retried'>,
  ): Promise<DeliveryOutcome> {
    this.deps.metrics.count(outcome);
    await settle(message.ack, this.deps.log, 'ack');
    return outcome;
  }
}

/** Fields a log line may carry about a delivery: LCARS-generated ids, the
 * event's key and kind. Never the notice. */
function fields(delivery: AgentEventDelivery): Record<string, unknown> {
  return {
    deliveryId: delivery.deliveryId,
    subscriptionId: delivery.subscriptionId,
    sessionId: delivery.sessionId,
    key: delivery.event.key,
    kind: delivery.event.kind,
  };
}

/** An ack that fails leaves the delivery to come back, where the delivered
 * record drops it; a nack that fails expires on its own. */
async function settle(
  action: () => Promise<void>,
  log: DeliveryLog,
  name: 'ack' | 'nack',
): Promise<void> {
  try {
    await action();
  } catch (error) {
    log({
      level: 'warn',
      msg: `${name} failed`,
      error: error instanceof Error ? error.name : 'error',
    });
  }
}
