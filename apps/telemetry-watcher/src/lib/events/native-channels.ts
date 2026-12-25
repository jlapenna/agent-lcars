import type { AgentPipeline } from '@agent-lcars/dispatch-contracts';
import { HARNESS_CHANNEL } from '@agent-lcars/telemetry';

/**
 * Sessions attached over `notices.sock`, whose own process submits a notice
 * through the harness's input API (docs/event-subscriptions.md, "Attached
 * sessions").
 */

export type NativeState = 'idle' | 'working';

export interface AttachRequest {
  readonly sessionId: string;
  /** The process that attaches; only its later requests count. */
  readonly client: string;
  readonly runtime: AgentPipeline;
  readonly state: NativeState;
  /** Receipt IDs that entered the conversation. */
  readonly delivered: readonly string[];
  /** Receipt IDs handed to the harness and not yet taken in. */
  readonly submitted: readonly string[];
}

export type AttachFrame =
  | { readonly ids: readonly string[]; readonly text: string }
  | { readonly end: 'rotate' | 'replaced' };

/** One session's open stream. */
export interface AttachStream {
  write(frame: AttachFrame): void;
  end(): void;
}

/**
 * - `delivered`: every ID entered the conversation.
 * - `pending`: the session holds it and has not taken it in yet.
 * - `refused`: the harness turned it down.
 * - `waiting`: nothing was submitted, or the session never got it.
 */
export type NativeResult = 'delivered' | 'pending' | 'refused' | 'waiting';

interface Attached {
  readonly client: string;
  readonly runtime: AgentPipeline;
  state: NativeState;
  stream?: AttachStream;
  delivered: Set<string>;
  submitted: Set<string>;
  readonly refused: Set<string>;
  readonly waiters: Set<() => void>;
  cancelTimer?: () => void;
}

/** How long a session has to attach again before another channel is used. */
export const REATTACH_GRACE_MS = 10_000;
/** Claude Code allows a request ten minutes at most. */
export const ROTATE_AFTER_MS = 9 * 60_000;

export interface NativeChannelsDeps {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => () => void;
}

export class NativeChannels {
  private readonly sessions = new Map<string, Attached>();
  private readonly startedAt: number;

  constructor(private readonly deps: NativeChannelsDeps) {
    this.startedAt = deps.now();
  }

  attach(request: AttachRequest, stream: AttachStream): void {
    const previous = this.sessions.get(request.sessionId);
    previous?.cancelTimer?.();
    if (previous?.stream) {
      previous.stream.write({ end: 'replaced' });
      previous.stream.end();
    }
    const session: Attached = {
      client: request.client,
      runtime: request.runtime,
      state: request.state,
      stream,
      delivered: new Set(request.delivered),
      submitted: new Set(request.submitted),
      refused: new Set(),
      // A submission in progress keeps waiting across a reconnect.
      waiters: previous?.waiters ?? new Set(),
    };
    session.cancelTimer = this.deps.setTimeout(() => {
      stream.write({ end: 'rotate' });
      stream.end();
    }, ROTATE_AFTER_MS);
    this.sessions.set(request.sessionId, session);
    wake(session);
  }

  /** The stream closed. A stream that was already replaced changes nothing. */
  closed(sessionId: string, stream: AttachStream): void {
    const session = this.sessions.get(sessionId);
    if (session?.stream !== stream) return;
    session.stream = undefined;
    session.cancelTimer?.();
    session.cancelTimer = this.deps.setTimeout(
      () => this.drop(sessionId, session),
      REATTACH_GRACE_MS,
    );
  }

  detach(sessionId: string, client: string): void {
    const session = this.attachedAs(sessionId, client);
    if (!session) return;
    session.cancelTimer?.();
    const { stream } = session;
    session.stream = undefined;
    this.drop(sessionId, session);
    stream?.end();
  }

  setState(sessionId: string, client: string, state: NativeState): void {
    const session = this.attachedAs(sessionId, client);
    if (session) session.state = state;
  }

  acknowledge(
    sessionId: string,
    client: string,
    ids: readonly string[],
    ok: boolean,
  ): void {
    const session = this.attachedAs(sessionId, client);
    if (!session) return;
    for (const id of ids) {
      session.submitted.delete(id);
      (ok ? session.delivered : session.refused).add(id);
    }
    wake(session);
  }

  /** `settling` while an attachable session may still be about to attach. */
  target(
    sessionId: string,
    runtime: AgentPipeline | undefined,
  ): NativeState | 'settling' | undefined {
    const session = this.sessions.get(sessionId);
    if (session) return session.stream ? session.state : 'settling';
    return runtime &&
      HARNESS_CHANNEL[runtime].interactive.transport === 'in-process' &&
      this.deps.now() - this.startedAt < REATTACH_GRACE_MS
      ? 'settling'
      : undefined;
  }

  /**
   * Submits the notices the session does not hold yet and waits until all of
   * `ids` entered its conversation. `render` is called at most once, right
   * before the text is written, with the missing IDs.
   */
  async submit(
    sessionId: string,
    ids: readonly string[],
    render: (missing: readonly string[]) => string | undefined,
    waitMs: number,
  ): Promise<NativeResult> {
    const session = this.sessions.get(sessionId);
    if (!session?.stream) return 'waiting';
    const missing = ids.filter(
      (id) => !session.delivered.has(id) && !session.submitted.has(id),
    );
    if (missing.length > 0) {
      const text = render(missing);
      if (text === undefined) return 'waiting';
      for (const id of missing) {
        session.refused.delete(id);
        session.submitted.add(id);
      }
      session.stream.write({ ids: missing, text });
    }
    let timedOut = false;
    let settle: () => void = () => undefined;
    const cancel = this.deps.setTimeout(() => {
      timedOut = true;
      settle();
    }, waitMs);
    const { waiters } = session;
    try {
      for (;;) {
        // Attaching again replaces the record, so it is read each time.
        const current = this.sessions.get(sessionId);
        if (!current) return 'pending';
        if (ids.every((id) => current.delivered.has(id))) return 'delivered';
        if (ids.some((id) => current.refused.has(id))) return 'refused';
        const held = (id: string) =>
          current.delivered.has(id) || current.submitted.has(id);
        if (!ids.every(held)) return 'waiting';
        if (timedOut) return 'pending';
        await new Promise<void>((resolve) => {
          settle = resolve;
          waiters.add(resolve);
        });
        waiters.delete(settle);
      }
    } finally {
      cancel();
    }
  }

  /** Attached sessions by harness, for the gauge. */
  counts(): Map<AgentPipeline, number> {
    const counts = new Map<AgentPipeline, number>();
    for (const { runtime, stream } of this.sessions.values())
      if (stream) counts.set(runtime, (counts.get(runtime) ?? 0) + 1);
    return counts;
  }

  /** The session, unless another process has replaced `client` in it. */
  private attachedAs(sessionId: string, client: string): Attached | undefined {
    const session = this.sessions.get(sessionId);
    return session?.client === client ? session : undefined;
  }

  private drop(sessionId: string, session: Attached): void {
    if (this.sessions.get(sessionId) !== session) return;
    this.sessions.delete(sessionId);
    wake(session);
  }
}

function wake(session: Attached): void {
  for (const resolve of [...session.waiters]) resolve();
}
