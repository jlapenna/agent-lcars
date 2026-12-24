import type { Run } from './model';

export const PROVIDER_LIMIT_PROBE_MS = 15 * 60_000;
/** Ceiling of a repeated capacity hold, the same as the longest provider
 * wait (`PROVIDER_WAIT_MAX_MS`). */
export const CAPACITY_HOLD_MAX_MS = 6 * 60 * 60_000;
const MAX_RESET_MS = 7 * 24 * 60 * 60_000;
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const PROVIDER_FAILURE_PREFIX =
  'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ';
const CODEX_RETRY_NOTICE_PREFIX = 'Reconnecting... ';
const CODEX_RESET_PATTERN =
  /\b[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) (AM|PM)( \(UTC\))?(?=\.(?:\s|$)|\s|$)/gu;

export interface ProviderCooldown {
  pipeline: string;
  runId: string;
  observedAt: string;
  expiresAt: string;
  cause?: 'provider-limit' | 'provider-capacity';
}

export interface ProviderCooldownRecord extends ProviderCooldown {
  probeQuota?: true;
  expiryOnly?: ProviderCooldown;
}

/** Only the CLI's explicit UTC reset format supplies a longer hold. */
function claudeReset(message: string, now: number): number | undefined {
  const match =
    /resets (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?(am|pm) \(UTC\)$/u.exec(
      message,
    );
  if (match === null) return undefined;
  const hour = Number(match[3]);
  const minute = Number(match[4] ?? '0');
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  const date = new Date(now);
  const month =
    match[1] === undefined ? date.getUTCMonth() : MONTHS.indexOf(match[1]);
  const day = match[2] === undefined ? date.getUTCDate() : Number(match[2]);
  const utcHour = (hour % 12) + (match[5] === 'pm' ? 12 : 0);
  let reset = Date.UTC(date.getUTCFullYear(), month, day, utcHour, minute);
  if (
    new Date(reset).getUTCMonth() !== month ||
    new Date(reset).getUTCDate() !== day
  )
    return undefined;
  if (reset <= now) {
    reset =
      match[1] === undefined
        ? reset + 24 * 60 * 60_000
        : Date.UTC(date.getUTCFullYear() + 1, month, day, utcHour, minute);
  }
  return reset > now && reset - now <= MAX_RESET_MS ? reset : undefined;
}

function codexFailureEvents(message: string): string[] {
  if (!message.startsWith(PROVIDER_FAILURE_PREFIX)) return [];
  return message
    .slice(PROVIDER_FAILURE_PREFIX.length)
    .split('\n')
    .filter((line) => !line.startsWith(CODEX_RETRY_NOTICE_PREFIX))
    .filter(Boolean);
}

/** Only a runner-captured CLI failure event or stderr quota banner with a
 * runner-pinned `(UTC)` full calendar date supplies a longer Codex hold; an
 * assistant final message alone (`LAST_MESSAGE_FILE`) never carries the
 * retained-failure envelope and stays on the 15-minute probe. The runner
 * retains one line per event; Codex's retry notices
 * (`Reconnecting... N/M (<err>)`) are transient diagnostics, so a retry hint
 * quoted there never supplies the reset. */
function codexReset(
  events: readonly string[],
  now: number,
): number | undefined {
  let reset: number | undefined;
  for (const match of events.join('\n').matchAll(CODEX_RESET_PATTERN)) {
    if (
      match[1] === undefined ||
      match[2] === undefined ||
      match[3] === undefined ||
      match[7] === undefined
    )
      return undefined;
    const month = MONTHS.indexOf(match[1]);
    const day = Number(match[2]);
    const year = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    if (
      month === -1 ||
      day < 1 ||
      day > 31 ||
      hour < 1 ||
      hour > 12 ||
      minute > 59
    )
      return undefined;
    const utcHour = (hour % 12) + (match[6] === 'PM' ? 12 : 0);
    const candidate = Date.UTC(year, month, day, utcHour, minute);
    const parsed = new Date(candidate);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month ||
      parsed.getUTCDate() !== day
    )
      return undefined;
    if (reset !== undefined && reset !== candidate) return undefined;
    reset = candidate;
  }
  if (reset === undefined) return undefined;
  return reset > now && reset - now <= MAX_RESET_MS ? reset : undefined;
}

const AGY_QUOTA_EVENT_PREFIX = 'RESOURCE_EXHAUSTED: ';
const AGY_RESET_PATTERN = /\bResets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./gu;

/** Antigravity reports its quota reset as a relative duration ("Resets in
 * 104h8m21s.") inside the structured `AGY_ERROR` record the runner retains as
 * `RESOURCE_EXHAUSTED: <short_error>` lines. Only those retained lines under
 * the runner's failure envelope supply a hold, measured from the run's
 * settlement; disagreeing resets fall back to the probe. */
function agyReset(message: string, now: number): number | undefined {
  if (!message.startsWith(PROVIDER_FAILURE_PREFIX)) return undefined;
  let durationMs: number | undefined;
  for (const line of message
    .slice(PROVIDER_FAILURE_PREFIX.length)
    .split('\n')) {
    if (!line.startsWith(AGY_QUOTA_EVENT_PREFIX)) continue;
    for (const match of line.matchAll(AGY_RESET_PATTERN)) {
      if (
        match[1] === undefined &&
        match[2] === undefined &&
        match[3] === undefined
      )
        continue;
      const minutes = Number(match[2] ?? '0');
      const seconds = Number(match[3] ?? '0');
      if (minutes > 59 || seconds > 59) return undefined;
      const candidate =
        ((Number(match[1] ?? '0') * 60 + minutes) * 60 + seconds) * 1000;
      if (durationMs !== undefined && durationMs !== candidate)
        return undefined;
      durationMs = candidate;
    }
  }
  if (durationMs === undefined || durationMs <= 0) return undefined;
  return durationMs <= MAX_RESET_MS ? now + durationMs : undefined;
}

/** Derived from a failed execution report, never from queued task text. */
export function providerCooldownForRun(
  run: Pick<Run, 'runId' | 'state' | 'pipeline' | 'updatedAt' | 'result'>,
): ProviderCooldownRecord | undefined {
  if (run.state !== 'finished' || run.result?.ok !== false) return undefined;
  const message = run.result.message?.trim() ?? '';
  // Only the runner's own classification opens a cooldown: the direct runner
  // reports a provider quota or capacity stop as provider-limit or
  // provider-capacity, never as an unclassified failure.
  if (
    run.result.summary !== 'provider-limit' &&
    run.result.summary !== 'provider-capacity'
  )
    return undefined;
  const now = Date.parse(run.updatedAt);
  if (!Number.isFinite(now)) return undefined;
  // A capacity stop has no reported reset window, so it can only ever get the
  // bounded probe below.
  const events = run.pipeline === 'codex' ? codexFailureEvents(message) : [];
  const reset =
    run.result.summary === 'provider-capacity'
      ? undefined
      : run.pipeline === 'claude'
        ? claudeReset(message, now)
        : run.pipeline === 'codex'
          ? codexReset(events, now)
          : run.pipeline === 'agy'
            ? agyReset(message, now)
            : undefined;
  // Codex's primary bucket can only prove recovery from the generic CLI
  // limit banner. Named limits and ambiguous failure text keep their expiry.
  // Claude's usage API reports every window, including model-scoped ones, so
  // any Claude limit banner with a reset can be checked.
  const probeQuota =
    run.result.summary === 'provider-limit' &&
    (run.pipeline === 'codex'
      ? events.length > 0 &&
        events.every((event) =>
          /^You['’]ve hit your usage limit\./u.test(event),
        )
      : run.pipeline === 'claude' && reset !== undefined);
  return {
    pipeline: run.pipeline,
    ...(probeQuota ? { probeQuota: true } : {}),
    runId: run.runId,
    cause: run.result.summary,
    observedAt: run.updatedAt,
    expiresAt: new Date(reset ?? now + PROVIDER_LIMIT_PROBE_MS).toISOString(),
  };
}

export function providerCooldownExpiresAt(value: unknown): number | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('expiresAt' in value) ||
    typeof value.expiresAt !== 'string'
  )
    return undefined;
  const ms = Date.parse(value.expiresAt);
  return Number.isFinite(ms) ? ms : undefined;
}

export function providerIsCoolingDown(value: unknown, now: string): boolean {
  const expiresAt = providerCooldownExpiresAt(value);
  return expiresAt !== undefined && expiresAt > Date.parse(now);
}

/** Keeps an already-active hold when a later completion would shorten it. */
export function shouldWriteProviderCooldown(
  current: unknown,
  next: ProviderCooldown,
): boolean {
  const expiresAt = providerCooldownExpiresAt(current);
  if (expiresAt === undefined || !(expiresAt > Date.parse(next.observedAt)))
    return true;
  return Date.parse(next.expiresAt) >= expiresAt;
}

/** A bad durable record cannot support a healthy-provider claim in the UI. */
export function parseProviderCooldown(
  value: unknown,
  pipeline: string,
): ProviderCooldown | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object')
    throw new Error('Invalid provider cooldown');
  const record = value as Record<string, unknown>;
  if (
    record['pipeline'] !== pipeline ||
    typeof record['runId'] !== 'string' ||
    !record['runId'] ||
    typeof record['observedAt'] !== 'string' ||
    !Number.isFinite(Date.parse(record['observedAt'])) ||
    typeof record['expiresAt'] !== 'string' ||
    !Number.isFinite(Date.parse(record['expiresAt']))
  )
    throw new Error('Invalid provider cooldown');
  return {
    pipeline,
    runId: record['runId'],
    observedAt: record['observedAt'],
    expiresAt: record['expiresAt'],
    ...(record['cause'] === 'provider-limit' ||
    record['cause'] === 'provider-capacity'
      ? { cause: record['cause'] }
      : {}),
  };
}

/** A capacity stop has no reported reset, so its hold doubles while the
 * provider keeps stopping: a stop observed after the previous capacity hold
 * expired, and no later than `CAPACITY_HOLD_MAX_MS` after it, holds twice as
 * long as that hold, up to `CAPACITY_HOLD_MAX_MS`. A successful run in
 * between removes the expired hold (`endCapacityStreak`), so only stops
 * with no success between them escalate, and a stop inside a live capacity
 * hold, even one nested under a longer quota hold, leaves that hold unchanged
 * (`mergeProviderCooldown`). An outage that outlasts
 * one probe (an unreachable model backend) is then re-probed by ever fewer
 * runs, and the first stop after a quiet period starts again at one probe.
 * Recovery needs no operator: the last hold simply expires. */
export function escalateCapacityHold(
  current: ProviderCooldownRecord | undefined,
  next: ProviderCooldownRecord,
): ProviderCooldownRecord {
  if (
    next.cause !== 'provider-capacity' ||
    current?.cause !== 'provider-capacity' ||
    current.pipeline !== next.pipeline
  )
    return next;
  const previousObserved = Date.parse(current.observedAt);
  const previousExpiry = Date.parse(current.expiresAt);
  const observed = Date.parse(next.observedAt);
  const sinceExpiry = observed - previousExpiry;
  if (
    !(previousExpiry > previousObserved) ||
    !(sinceExpiry >= 0) ||
    sinceExpiry > CAPACITY_HOLD_MAX_MS
  )
    return next;
  const hold = Math.min(
    Math.max(
      2 * (previousExpiry - previousObserved),
      Date.parse(next.expiresAt) - observed,
    ),
    CAPACITY_HOLD_MAX_MS,
  );
  return { ...next, expiresAt: new Date(observed + hold).toISOString() };
}

/** A successful run of the provider ends a capacity streak: its expired
 * capacity hold, top-level or nested under a probeable quota hold, is dropped,
 * so the provider's next capacity stop starts again at one probe. A live
 * capacity hold is left alone, and a live quota hold is kept without its
 * nested capacity hold. Returns `undefined` when nothing changes, otherwise
 * the record to keep (`next: undefined` deletes it). */
export function endCapacityStreak(
  current: ProviderCooldownRecord | undefined,
  run: Pick<Run, 'state' | 'pipeline' | 'updatedAt' | 'result'>,
): { next: ProviderCooldownRecord | undefined } | undefined {
  if (run.state !== 'finished' || run.result?.ok !== true) return undefined;
  const capacity = current?.probeQuota === true ? current.expiryOnly : current;
  if (
    current === undefined ||
    capacity?.cause !== 'provider-capacity' ||
    capacity.pipeline !== run.pipeline ||
    providerIsCoolingDown(capacity, run.updatedAt)
  )
    return undefined;
  if (current.probeQuota !== true) return { next: undefined };
  if (!providerIsCoolingDown(current, run.updatedAt))
    return { next: undefined };
  const quota = { ...current };
  delete quota.expiryOnly;
  return { next: quota };
}

/** Keep an independently expiring stop under a longer, probeable quota
 * hold. The top-level expiry is still the latest expiry used by claims. */
export function mergeProviderCooldown(
  current: ProviderCooldownRecord | undefined,
  candidate: ProviderCooldownRecord,
): ProviderCooldownRecord | undefined {
  // The provider's capacity hold is the record itself, or the one nested
  // under a longer probeable quota hold.
  const capacity = current?.probeQuota === true ? current.expiryOnly : current;
  // A capacity stop inside a live capacity hold came from a run claimed
  // before that hold began. It adds no new evidence, and replacing either
  // record would reset the escalation step, so the live hold stands.
  if (
    candidate.cause === 'provider-capacity' &&
    capacity?.cause === 'provider-capacity' &&
    capacity.pipeline === candidate.pipeline &&
    providerIsCoolingDown(capacity, candidate.observedAt)
  )
    return undefined;
  const next = escalateCapacityHold(capacity, candidate);
  const replace = shouldWriteProviderCooldown(current, next);
  if (current === undefined) return next;
  if (replace && next.probeQuota !== true) return next;
  if (!replace && current.probeQuota !== true) return undefined;

  const expiryOnly = current.probeQuota === true ? current.expiryOnly : current;
  if (replace) {
    return expiryOnly !== undefined &&
      providerIsCoolingDown(expiryOnly, next.observedAt)
      ? { ...next, expiryOnly }
      : next;
  }
  if (next.probeQuota === true) {
    // A probe for the prior observation cannot clear this new quota stop.
    return {
      ...current,
      runId: next.runId,
      observedAt: next.observedAt,
    };
  }
  if (!shouldWriteProviderCooldown(expiryOnly, next)) return undefined;
  return { ...current, expiryOnly: next };
}

export function parseProviderCooldownRecord(
  value: unknown,
  pipeline: string,
): ProviderCooldownRecord | undefined {
  const cooldown = parseProviderCooldown(value, pipeline);
  if (cooldown === undefined) return undefined;
  const record = value as Record<string, unknown>;
  if (record['probeQuota'] !== true) return cooldown;
  const expiryOnly = parseProviderCooldown(record['expiryOnly'], pipeline);
  return {
    ...cooldown,
    probeQuota: true,
    ...(expiryOnly === undefined ? {} : { expiryOnly }),
  };
}
