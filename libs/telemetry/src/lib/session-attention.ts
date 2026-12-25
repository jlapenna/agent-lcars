/**
 * Why a session waits on a person, and why its last turn failed
 * (docs/hooks-telemetry-design.md §4.8). Both are closed lists of words; what
 * is asked travels only in `SessionBlock.ask`.
 */
export const SESSION_BLOCK_REASONS = [
  'permission',
  'question',
  'auth',
  'unknown',
] as const;
export type SessionBlockReason = (typeof SESSION_BLOCK_REASONS)[number];

/** Claude Code's `StopFailure` errors. The other harnesses report only that
 * the turn failed, which is `unknown`. */
export const SESSION_STOP_FAILURE_REASONS = [
  'rate_limit',
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'billing_error',
  'invalid_request',
  'model_not_found',
  'server_error',
  'max_output_tokens',
  'cloud_credential_error',
  'unknown',
] as const;
export type SessionStopFailureReason =
  (typeof SESSION_STOP_FAILURE_REASONS)[number];

/** Present exactly while the stored `liveness` is `blocked`. */
export interface SessionBlock {
  reason: SessionBlockReason;
  /** When the current block began, ISO. */
  since: string;
  /** What it asks, bounded by `sessionAsk`: a question with its choices, or
   * the tool input awaiting approval. Absent when the harness gave none. */
  ask?: string;
}

/** The session's last turn ended in an error. Absent once it works again. */
export interface SessionStopFailure {
  reason: SessionStopFailureReason;
  at: string;
}

export function sessionBlockReason(value: unknown): SessionBlockReason {
  return SESSION_BLOCK_REASONS.find((reason) => reason === value) ?? 'unknown';
}

export function sessionStopFailureReason(
  value: unknown,
): SessionStopFailureReason {
  return (
    SESSION_STOP_FAILURE_REASONS.find((reason) => reason === value) ?? 'unknown'
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const isTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

export function parseSessionBlock(value: unknown): SessionBlock | undefined {
  const { reason, since } = record(value) ?? {};
  return isTimestamp(since)
    ? { reason: sessionBlockReason(reason), since }
    : undefined;
}

export function parseSessionStopFailure(
  value: unknown,
): SessionStopFailure | undefined {
  const { reason, at } = record(value) ?? {};
  return isTimestamp(at)
    ? { reason: sessionStopFailureReason(reason), at }
    : undefined;
}
