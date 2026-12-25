import {
  renderSessionMessage,
  SESSION_MESSAGE_OUTCOMES,
  SESSION_MESSAGE_SOURCE,
  type SessionMessage,
  type SessionMessageOutcome,
  type SessionMessageReport,
  sessionMessageSchema,
} from '@agent-lcars/work';

import type { CodexSubmission } from './codex-notice';
import type { DeliveryLog, InboundDelivery } from './delivery-agent';
import { turnStarted } from './delivery-agent';
import { MAX_DELIVERY_BYTES } from './delivery-message';
import type { HerdrSendResult } from './herdr-core-send';
import type {
  DeliveryMetrics,
  DeliveryOutcome,
  OperatorReportOutcome,
} from './metrics';
import type { ForwardResult } from './subscribe-forwarder';
import type { TargetCheck } from './terminal-target';

/**
 * Types messages an admin sent from the Console into this host's sessions
 * (docs/lifecycle-systems.md, "Operator messages to local sessions").
 *
 * A message is the operator's own instruction, so it shares nothing with
 * the notice path but the pull stream: it is never coalesced, never handed
 * to a hook mid-turn and never retyped. It is acknowledged before anything
 * is typed, so Pub/Sub cannot deliver it again afterwards, and its outcome
 * is kept in a ledger until the Console has it.
 */

export const OPERATOR_MESSAGES_FILE = 'operator-messages.json';
/** How often a busy session is looked at again. */
export const OPERATOR_MESSAGE_POLL_MS = 2_000;
/** How long a typed message may take to start a turn. */
export const OPERATOR_MESSAGE_CONFIRM_MS = 15_000;
export const OPERATOR_MESSAGE_CONFIRM_POLL_MS = 1_000;
export const OPERATOR_REPORT_RETRY_INITIAL_MS = 5_000;
export const OPERATOR_REPORT_RETRY_MAX_MS = 5 * 60_000;
/** An outcome the Console never took is dropped after this long. */
export const OPERATOR_REPORT_GIVE_UP_MS = 24 * 60 * 60_000;

/** What this host knows about one message. No text is kept. */
export interface OperatorMessageEntry {
  readonly sessionId: string;
  /** When the host accepted it, in epoch milliseconds. */
  readonly at: number;
  readonly outcome?: SessionMessageOutcome;
  readonly reason?: string;
  /** When the outcome was settled. */
  readonly occurredAt?: string;
  /** The Console has the outcome, or refused it. */
  readonly reported?: boolean;
  readonly attempts?: number;
  readonly nextReportAt?: number;
}

export function isOperatorMessageEntry(
  value: unknown,
): value is OperatorMessageEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['sessionId'] === 'string' &&
    typeof record['at'] === 'number' &&
    Number.isFinite(record['at']) &&
    (record['outcome'] === undefined ||
      SESSION_MESSAGE_OUTCOMES.includes(
        record['outcome'] as SessionMessageOutcome,
      ))
  );
}

export interface OperatorMessageLedger {
  readonly entries: Map<string, OperatorMessageEntry>;
  /** Persists the entries; throws when it cannot. */
  save(): void;
}

export interface OperatorMessageHandlerDeps {
  readonly host: string;
  /** Whether this host's operator has turned operator messages on. */
  readonly accepted: () => boolean;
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
  ) => Promise<CodexSubmission>;
  readonly report?: (
    report: SessionMessageReport,
  ) => Promise<ForwardResult<{ readonly recorded: boolean }>>;
  readonly ledger: OperatorMessageLedger;
  readonly metrics: Pick<
    DeliveryMetrics,
    'countOperatorMessage' | 'countOperatorMessageReport'
  >;
  readonly log: DeliveryLog;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Everything that is not an operator message. */
  readonly next: (message: InboundDelivery) => Promise<DeliveryOutcome>;
}

type Settlement = {
  readonly outcome: SessionMessageOutcome;
  readonly reason?: string;
};

export class OperatorMessageHandler {
  /** One message at a time per session, in arrival order. */
  private readonly queues = new Map<string, Promise<void>>();
  private flushing: Promise<void> | undefined;

  constructor(private readonly deps: OperatorMessageHandlerDeps) {
    // A message this host accepted and never settled was cut off by a
    // restart. Whether it was typed is unknown, so it is never typed again.
    for (const [id, entry] of deps.ledger.entries) {
      if (entry.outcome === undefined)
        this.settle(id, entry.sessionId, {
          outcome: 'failed',
          reason: 'interrupted',
        });
    }
  }

  readonly handle = async (
    message: InboundDelivery,
  ): Promise<DeliveryOutcome> => {
    if (message.attributes['source'] !== SESSION_MESSAGE_SOURCE)
      return this.deps.next(message);
    const { deps } = this;
    const parsed = this.parse(message);
    if (!parsed) {
      deps.log({ level: 'warn', msg: 'operator message invalid' });
      deps.metrics.countOperatorMessage('invalid');
      await message.ack();
      return 'invalid';
    }
    const fields = {
      messageId: parsed.messageId,
      sessionId: parsed.sessionId,
    };
    if (deps.ledger.entries.has(parsed.messageId)) {
      await message.ack();
      return 'duplicate';
    }
    try {
      deps.ledger.entries.set(parsed.messageId, {
        sessionId: parsed.sessionId,
        at: deps.now(),
      });
      deps.ledger.save();
      // Acknowledged before anything is typed: after this, Pub/Sub cannot
      // deliver the message again, whatever happens to this process.
      await message.ack();
    } catch (error) {
      deps.ledger.entries.delete(parsed.messageId);
      deps.log({
        level: 'error',
        msg: 'operator message not accepted',
        error: error instanceof Error ? error.name : 'error',
        ...fields,
      });
      await message.nack().catch(() => undefined);
      return 'retried';
    }

    const previous = this.queues.get(parsed.sessionId) ?? Promise.resolve();
    const done = previous.then(async () => {
      let settlement: Settlement;
      try {
        settlement = await this.type(parsed);
      } catch (error) {
        deps.log({
          level: 'error',
          msg: 'operator message crashed',
          error: error instanceof Error ? error.name : 'error',
          ...fields,
        });
        settlement = { outcome: 'failed', reason: 'error' };
      }
      this.settle(parsed.messageId, parsed.sessionId, settlement);
    });
    this.queues.set(parsed.sessionId, done);
    void done.finally(() => {
      if (this.queues.get(parsed.sessionId) === done)
        this.queues.delete(parsed.sessionId);
    });
    await done;
    const outcome = deps.ledger.entries.get(parsed.messageId)?.outcome;
    return outcome === 'delivered' || outcome === 'unconfirmed'
      ? 'delivered'
      : 'undeliverable';
  };

  /** Sends outcomes the Console does not have yet. */
  tick(): Promise<void> {
    this.flushing ??= this.flush().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private parse(message: InboundDelivery): SessionMessage | undefined {
    if (message.data.length > MAX_DELIVERY_BYTES) return undefined;
    let body: unknown;
    try {
      body = JSON.parse(message.data.toString('utf8'));
    } catch {
      return undefined;
    }
    const parsed = sessionMessageSchema.safeParse(body);
    if (
      !parsed.success ||
      parsed.data.host !== this.deps.host ||
      message.attributes['host'] !== this.deps.host ||
      message.attributes['delivery_id'] !== parsed.data.messageId
    )
      return undefined;
    return parsed.data;
  }

  private async type(message: SessionMessage): Promise<Settlement> {
    const { deps } = this;
    if (!deps.accepted()) return { outcome: 'refused' };
    const deadline = Date.parse(message.expiresAt);
    if (deps.now() >= deadline) return { outcome: 'expired' };
    const text = renderSessionMessage(message);
    // What the wait came to if the message expires during it.
    let lapsed: Settlement = { outcome: 'expired' };
    for (;;) {
      const check = await deps.checkTarget(message.sessionId);
      // Read again after every look, immediately before anything is typed:
      // the operator can turn messages off while one waits, and a host that
      // slept through the wait wakes past the deadline.
      if (!deps.accepted()) return { outcome: 'refused' };
      if (check.kind === 'gone')
        return { outcome: 'undeliverable', reason: check.reason };
      if (deps.now() >= deadline) return lapsed;
      let busy = check.kind === 'busy';
      let unavailable = 'terminal-unavailable';
      if (check.kind === 'ready') {
        const typed = check.codex
          ? await this.queueCodex(message, text, check, deadline)
          : ((await this.sendAtPrompt(message, text, check)) ?? 'busy');
        if (typeof typed === 'object') return typed;
        busy = typed === 'busy';
        if (!busy) unavailable = 'codex-unavailable';
      }
      lapsed = busy
        ? { outcome: 'busy' }
        : { outcome: 'failed', reason: unavailable };
      if (deps.now() + OPERATOR_MESSAGE_POLL_MS >= deadline) return lapsed;
      await deps.sleep(OPERATOR_MESSAGE_POLL_MS);
    }
  }

  /** Undefined when nothing was typed and the session may be tried again. */
  private async sendAtPrompt(
    message: SessionMessage,
    text: string,
    check: Extract<TargetCheck, { kind: 'ready'; codex?: undefined }>,
  ): Promise<Settlement | undefined> {
    const { deps } = this;
    const sent = await deps.send(check.address, text, check.condition);
    // Refused: it went busy or opened a dialog; nothing was typed.
    if (sent.kind === 'refused') return undefined;
    if (sent.kind === 'gone')
      return { outcome: 'undeliverable', reason: 'terminal-gone' };
    // Whether a failed send typed anything is unknown: never send again.
    if (sent.kind === 'failed')
      return { outcome: 'failed', reason: 'send-failed' };
    if (sent.started === true) return { outcome: 'delivered' };
    const until = deps.now() + OPERATOR_MESSAGE_CONFIRM_MS;
    for (;;) {
      const now = await deps.checkTarget(message.sessionId);
      if (turnStarted(check.turn, now)) return { outcome: 'delivered' };
      if (now.kind === 'gone' || deps.now() >= until)
        return { outcome: 'unconfirmed' };
      await deps.sleep(OPERATOR_MESSAGE_CONFIRM_POLL_MS);
    }
  }

  /** Codex takes text through its own queue, which answers by message id,
   * so a message it already holds is never queued twice. `busy` and
   * `unavailable` submitted nothing, and the session may be tried again. */
  private async queueCodex(
    message: SessionMessage,
    text: string,
    check: Extract<TargetCheck, { kind: 'ready' }>,
    deadline: number,
  ): Promise<Settlement | 'busy' | 'unavailable'> {
    const { deps } = this;
    if (!deps.sendCodex)
      return { outcome: 'failed', reason: 'codex-unavailable' };
    let stopped: Settlement | undefined;
    const submission = await deps.sendCodex(
      message.sessionId,
      [message.messageId],
      Date.parse(message.createdAt),
      async () => {
        // The queue lookup takes seconds: submit only to the same prompt,
        // and only while the message is still wanted.
        const current = await deps.checkTarget(message.sessionId);
        if (!deps.accepted()) {
          stopped = { outcome: 'refused' };
          return undefined;
        }
        if (deps.now() >= deadline) {
          stopped = { outcome: 'expired' };
          return undefined;
        }
        if (
          current.kind !== 'ready' ||
          !current.codex ||
          current.address !== check.address ||
          current.turn !== check.turn
        )
          return undefined;
        return text;
      },
    );
    switch (submission) {
      case 'confirmed':
        return { outcome: 'delivered' };
      // Codex holds it and runs it when it reaches it.
      case 'queued':
        return { outcome: 'unconfirmed' };
      case 'refused':
        return { outcome: 'failed', reason: 'codex-refused' };
      // Whether Codex took it is unknown: never queue it again.
      case 'unknown':
        return { outcome: 'failed', reason: 'send-failed' };
      case 'declined':
        return stopped ?? 'busy';
      case 'unavailable':
        return 'unavailable';
    }
  }

  private settle(
    messageId: string,
    sessionId: string,
    settlement: Settlement,
  ): void {
    const { deps } = this;
    const entry = deps.ledger.entries.get(messageId);
    deps.ledger.entries.set(messageId, {
      sessionId,
      at: entry?.at ?? deps.now(),
      outcome: settlement.outcome,
      ...(settlement.reason && { reason: settlement.reason }),
      occurredAt: new Date(deps.now()).toISOString(),
    });
    this.save();
    deps.metrics.countOperatorMessage(settlement.outcome);
    deps.log({
      level:
        settlement.outcome === 'delivered' || settlement.outcome === 'refused'
          ? 'info'
          : 'warn',
      msg: 'operator message settled',
      outcome: settlement.outcome,
      ...(settlement.reason && { reason: settlement.reason }),
      messageId,
      sessionId,
    });
    void this.tick();
  }

  private save(): void {
    try {
      this.deps.ledger.save();
    } catch (error) {
      this.deps.log({
        level: 'error',
        msg: 'operator message ledger not saved',
        error: error instanceof Error ? error.name : 'error',
      });
    }
  }

  private async flush(): Promise<void> {
    const { deps } = this;
    if (!deps.report) return;
    let changed = false;
    for (const [messageId, entry] of [...deps.ledger.entries]) {
      if (!entry.outcome || !entry.occurredAt || entry.reported) continue;
      const now = deps.now();
      if ((entry.nextReportAt ?? 0) > now) continue;
      let outcome: OperatorReportOutcome;
      if (now - entry.at > OPERATOR_REPORT_GIVE_UP_MS) outcome = 'rejected';
      else {
        const result = await deps
          .report({
            sessionId: entry.sessionId,
            messageId,
            outcome: entry.outcome,
            ...(entry.reason && { reason: entry.reason }),
            occurredAt: entry.occurredAt,
          })
          .catch((): ForwardResult<never> => ({
            ok: false,
            error: 'unavailable',
            message: 'report failed',
            retryable: true,
          }));
        outcome = result.ok
          ? 'reported'
          : result.retryable
            ? 'retried'
            : 'rejected';
      }
      deps.metrics.countOperatorMessageReport(outcome);
      const attempts = (entry.attempts ?? 0) + 1;
      deps.ledger.entries.set(
        messageId,
        outcome === 'retried'
          ? {
              ...entry,
              attempts,
              nextReportAt:
                deps.now() +
                Math.min(
                  OPERATOR_REPORT_RETRY_INITIAL_MS * 2 ** (attempts - 1),
                  OPERATOR_REPORT_RETRY_MAX_MS,
                ),
            }
          : { ...entry, reported: true },
      );
      changed = true;
      if (outcome !== 'reported')
        deps.log({
          level: 'warn',
          msg: 'operator message outcome not reported',
          outcome,
          messageId,
          sessionId: entry.sessionId,
        });
    }
    if (changed) this.save();
  }
}
