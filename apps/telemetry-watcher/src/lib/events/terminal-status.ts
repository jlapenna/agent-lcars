import {
  asRecord,
  HARNESS_ATTENTION,
  isHarnessGap,
  sessionAsk,
  sessionBlockReason,
} from '@agent-lcars/telemetry';

import { type HookSessionState } from '../hook/hook-state';
import { type PaneChange } from '../hook/pane-event';
import { type DeliveryLog } from './delivery-agent';
import { type DeliveryMetrics } from './metrics';

/** What one look at a session's own terminal found. */
export type TerminalLook =
  | { readonly kind: 'gone' }
  /** Every Codex terminal names its thread, and none names this one. */
  | { readonly kind: 'not-visible' }
  | {
      readonly kind: 'live';
      readonly address: string;
      /** herdr-core's `terminal.get` answer. */
      readonly terminal: unknown;
    };

export interface TerminalStatusDependencies {
  /** Whether the change was new and is now spooled. */
  readonly record: (
    session: HookSessionState,
    change: PaneChange,
    occurredAt: string,
  ) => Promise<boolean>;
  readonly metrics: Pick<DeliveryMetrics, 'countTerminalObservation'>;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/**
 * Records what a session's terminal shows and its hooks did not report
 * (docs/hooks-telemetry-design.md §4.8, "The terminal join"). The status
 * message is a tool's input or a question: it goes only into the block's `ask`,
 * never into a log line.
 */
export function terminalStatusRecorder(deps: TerminalStatusDependencies) {
  /** The block or failure already recorded per session. The same status is
   * seen on every look, and later events must not bring it back. */
  const recorded = new Map<string, string>();

  return async (
    session: HookSessionState,
    look: TerminalLook,
  ): Promise<void> => {
    const { sessionId } = session;
    const terminal = look.kind === 'live' ? asRecord(look.terminal) : undefined;
    const status = asRecord(terminal?.['status']);
    // A dialog that opens just after a Codex terminal changed threads can be
    // taken for the previous thread's. Only such a block is withdrawn: a hook
    // can report one from a terminal herdr-core does not hold.
    const change: PaneChange | undefined =
      look.kind === 'not-visible'
        ? session.lastKind === 'blocked' && recorded.has(sessionId)
          ? { kind: 'stopped' }
          : undefined
        : changeFor(session, look, status);
    const statusMs = terminal?.['status_ms'];
    const key = `${String(status?.['state'])}@${String(statusMs)}`;
    const raises = change?.kind === 'blocked' || change?.kind === 'failed';
    // A block that could not be withdrawn is tried again on the next look.
    if (!raises && session.lastKind !== 'blocked') recorded.delete(sessionId);
    if (!change || (raises && recorded.get(sessionId) === key)) return;
    const now = deps.now();
    const at =
      typeof statusMs === 'number' && statusMs > 0 && statusMs <= now
        ? statusMs
        : now;
    try {
      if (!(await deps.record(session, change, new Date(at).toISOString())))
        return;
    } catch (error) {
      deps.log({
        level: 'error',
        msg: 'terminal status not recorded',
        sessionId,
        error: error instanceof Error ? error.name : 'error',
      });
      return;
    }
    if (raises) recorded.set(sessionId, key);
    else recorded.delete(sessionId);
    deps.metrics.countTerminalObservation(change.kind);
    deps.log({
      level: 'info',
      msg: 'terminal status recorded',
      sessionId,
      change: change.kind,
    });
  };
}

function changeFor(
  session: HookSessionState,
  look: Exclude<TerminalLook, { kind: 'not-visible' }>,
  status: Record<string, unknown> | undefined,
): PaneChange | undefined {
  if (!session.runtime) return undefined;
  const wasBlocked = session.lastKind === 'blocked';
  if (look.kind === 'gone')
    return wasBlocked || session.openQuestionAt ? { kind: 'gone' } : undefined;
  const { permission, question, failedStop } =
    HARNESS_ATTENTION[session.runtime];
  switch (status?.['state']) {
    case 'blocked': {
      if (!isHarnessGap(permission) && !isHarnessGap(question))
        return undefined;
      const ask = sessionAsk(status['msg']);
      return {
        kind: 'blocked',
        reason: sessionBlockReason(status['kind']),
        ...(ask && { ask }),
        ...(!session.herdrPaneId && { paneId: look.address }),
      };
    }
    case 'working':
      return wasBlocked ? { kind: 'answered' } : undefined;
    case 'idle':
    case 'done':
      return wasBlocked ? { kind: 'stopped' } : undefined;
    case 'error':
      if (isHarnessGap(failedStop)) return { kind: 'failed' };
      return wasBlocked ? { kind: 'stopped' } : undefined;
    default:
      return undefined;
  }
}
