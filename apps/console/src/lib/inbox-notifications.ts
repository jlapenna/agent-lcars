/** Persisted ledgers (browser localStorage and Firestore) hold only
 * identifiers and generations; preview text is returned only on authenticated
 * no-store responses immediately before OS display. */
export interface NotificationDecision {
  id: string;
  generation: string;
}

export interface NotificationDecisionSnapshot extends NotificationDecision {
  title?: string;
  decision?: string;
}

export interface NotificationSourceTimes {
  queue: number;
  activity: number;
  native: number;
}

export interface InboxNotificationSnapshot {
  principalId: string;
  observedAt: number;
  available: boolean;
  sourceTimes: NotificationSourceTimes;
  decisions: NotificationDecisionSnapshot[];
}

export const NOTIFICATION_RATE_MS = 60_000;
export const NOTIFICATION_FRESH_MS = 60_000;
export const NOTIFICATION_MAX_DECISIONS = 1_000;
export const NOTIFICATION_TITLE_MAX = 120;
export const NOTIFICATION_DECISION_MAX = 500;
export const NOTIFICATION_DEFAULT_TITLE = 'Agent LCARS';
export const NOTIFICATION_DEFAULT_BODY =
  'A new human decision is available. Open the Inbox to review.';
export const NOTIFICATION_COALESCED_DEFAULT_BODY =
  'New human decisions are available. Open the Inbox to review.';
export const NOTIFICATION_MODE_LOCK = 'agent-lcars:notification-mode';
export const NOTIFICATION_SCOPE = '/inbox/';
export const NOTIFICATION_WORKER = '/inbox-notifications-sw.js';
/** Tag of the background Web Push notification; the worker repeats it. */
export const NOTIFICATION_PUSH_TAG = 'lcars-inbox-push';

export function openTabNotificationTag(principalId: string): string {
  return `inbox:${encodeURIComponent(principalId)}`;
}

/** Carried by a displayed notification, so a page can later tell which of its
 * decisions were resolved. The worker writes the same shape. */
export interface DisplayedNotificationData {
  href: string;
  principalId: string;
  sourceTimes: NotificationSourceTimes;
  decisions: NotificationDecision[];
  /** Background notifications only: the push attempt that displayed it. */
  attemptAt?: number;
}

/** One wait: a decision that reopens has a new generation. */
export function decisionKey({ id, generation }: NotificationDecision) {
  return `${id}\0${generation}`;
}

export function stripDecisionPreview(
  decision: NotificationDecision,
): NotificationDecision {
  return { id: decision.id, generation: decision.generation };
}

export interface InboxNotificationState {
  version: 1;
  enabled: boolean;
  active: NotificationDecision[] | null;
  pending: NotificationDecision[];
  observedAt: number;
  lastSentAt: number;
  sourceTimes: NotificationSourceTimes;
}

export function notificationStorageKey(principalId: string): string {
  return `agent-lcars:inbox-notifications:v1:${encodeURIComponent(principalId)}`;
}

export function emptyNotificationState(): InboxNotificationState {
  return {
    version: 1,
    enabled: false,
    active: null,
    pending: [],
    observedAt: 0,
    lastSentAt: 0,
    sourceTimes: { queue: 0, activity: 0, native: 0 },
  };
}

function decisionsValid(value: unknown): value is NotificationDecision[] {
  return (
    Array.isArray(value) &&
    value.length <= NOTIFICATION_MAX_DECISIONS &&
    value.every(
      (d: unknown) =>
        d !== null &&
        typeof d === 'object' &&
        'id' in d &&
        typeof d.id === 'string' &&
        d.id.length > 0 &&
        d.id.length <= 200 &&
        'generation' in d &&
        typeof d.generation === 'string' &&
        d.generation.length <= 400,
    ) &&
    new Set(value.map((d: NotificationDecision) => d.id)).size === value.length
  );
}

function snapshotDecisionsValid(
  value: unknown,
): value is NotificationDecisionSnapshot[] {
  return (
    decisionsValid(value) &&
    value.every((d: NotificationDecisionSnapshot) => {
      return (
        (d.title === undefined ||
          (typeof d.title === 'string' &&
            d.title.length <= NOTIFICATION_TITLE_MAX)) &&
        (d.decision === undefined ||
          (typeof d.decision === 'string' &&
            d.decision.length <= NOTIFICATION_DECISION_MAX))
      );
    })
  );
}

function sourceTimesValid(value: unknown): value is NotificationSourceTimes {
  return (
    value !== null &&
    typeof value === 'object' &&
    ['queue', 'activity', 'native'].every((key) => {
      const time = (value as Record<string, unknown>)[key];
      return typeof time === 'number' && Number.isFinite(time) && time >= 0;
    })
  );
}

/** Corrupt or blocked storage is unavailable, not an empty dedupe ledger. */
export function parseNotificationState(
  raw: string | null,
): InboxNotificationState {
  if (raw === null) return emptyNotificationState();
  const value: unknown = JSON.parse(raw);
  if (
    value === null ||
    typeof value !== 'object' ||
    !('sourceTimes' in value) ||
    !sourceTimesValid(value.sourceTimes) ||
    !('version' in value) ||
    value.version !== 1 ||
    !('enabled' in value) ||
    typeof value.enabled !== 'boolean' ||
    !('active' in value) ||
    (value.active !== null && !decisionsValid(value.active)) ||
    !('pending' in value) ||
    !decisionsValid(value.pending) ||
    !('observedAt' in value) ||
    typeof value.observedAt !== 'number' ||
    !Number.isFinite(value.observedAt) ||
    value.observedAt < 0 ||
    !('lastSentAt' in value) ||
    typeof value.lastSentAt !== 'number' ||
    !Number.isFinite(value.lastSentAt) ||
    value.lastSentAt < 0
  )
    throw new Error('Notification preferences unavailable');
  return value as InboxNotificationState;
}

export function notificationSnapshotFresh(
  snapshot: InboxNotificationSnapshot,
  now: number,
): boolean {
  return (
    snapshot.available &&
    sourceTimesValid(snapshot.sourceTimes) &&
    Object.values(snapshot.sourceTimes).every(
      (time: number) => time <= now && now - time < NOTIFICATION_FRESH_MS,
    ) &&
    snapshotDecisionsValid(snapshot.decisions) &&
    Number.isFinite(snapshot.observedAt) &&
    snapshot.observedAt <= now &&
    now - snapshot.observedAt < NOTIFICATION_FRESH_MS
  );
}

/** An older read of any source cannot show that a decision was resolved. */
export function notificationSourcesRegressed(
  next: NotificationSourceTimes,
  previous: NotificationSourceTimes,
): boolean {
  return (['queue', 'activity', 'native'] as const).some(
    (key) => next[key] < previous[key],
  );
}

/** The snapshot's entries, with previews, for those `decisions` that still
 * wait. A reopened decision is a new generation, so it does not match. */
export function decisionsStillWaiting(
  decisions: readonly NotificationDecision[],
  snapshot: InboxNotificationSnapshot,
): NotificationDecisionSnapshot[] {
  const keys = new Set(decisions.map(decisionKey));
  return snapshot.decisions.filter((d) => keys.has(decisionKey(d)));
}

/** A complete fresh snapshot observes disappearance/reopening. Partial,
 * stale and older snapshots cannot erase the active set or invent reopenings.
 * First observation is a quiet baseline, including on explicit re-enable. */
export function advanceNotificationState(
  state: InboxNotificationState,
  snapshot: InboxNotificationSnapshot,
  now: number,
): InboxNotificationState {
  if (
    !state.enabled ||
    !notificationSnapshotFresh(snapshot, now) ||
    notificationSourcesRegressed(snapshot.sourceTimes, state.sourceTimes) ||
    Object.keys(state.sourceTimes).every(
      (key) =>
        snapshot.sourceTimes[key as keyof NotificationSourceTimes] ===
        state.sourceTimes[key as keyof NotificationSourceTimes],
    )
  )
    return state;
  const active = new Map(snapshot.decisions.map((d) => [d.id, d.generation]));
  const previous = new Map(state.active?.map((d) => [d.id, d.generation]));
  const pending = new Map(
    state.pending
      .filter((d) => active.get(d.id) === d.generation)
      .map((d) => [d.id, stripDecisionPreview(d)]),
  );
  if (state.active !== null) {
    for (const decision of snapshot.decisions) {
      if (previous.get(decision.id) !== decision.generation)
        pending.set(decision.id, stripDecisionPreview(decision));
    }
  }
  return {
    ...state,
    active: snapshot.decisions.map(stripDecisionPreview),
    pending: [...pending.values()],
    observedAt: snapshot.observedAt,
    sourceTimes: snapshot.sourceTimes,
  };
}

export function notificationHref(
  decisions: readonly NotificationDecision[],
): string {
  return decisions.length === 1
    ? `/inbox?${new URLSearchParams({ item: decisions[0].id })}`
    : '/inbox';
}

function previewLine(text: string | undefined, limit: number): string {
  const first = text
    ?.trim()
    .split(/\r?\n/u, 1)[0]
    ?.replace(/\s+/gu, ' ')
    .trim();
  if (!first) return '';
  return first.length <= limit
    ? first
    : `${first.slice(0, limit - 1).trimEnd()}…`;
}

/** One line of a coalesced notification: which item or session it is, then
 * what it asks. */
function coalescedLine(decision: NotificationDecisionSnapshot): string {
  const title = previewLine(decision.title, 140);
  const summary = previewLine(decision.decision, 140);
  return title && summary ? `${title} — ${summary}` : title || summary;
}

/** Formats the OS notification title and body so the human decision itself is
 * visible without opening the Inbox first. */
export function formatInboxNotification(
  decisions: readonly NotificationDecisionSnapshot[],
): { title: string; body: string } {
  if (decisions.length === 1) {
    const [only] = decisions;
    return {
      title: only.title?.trim() || NOTIFICATION_DEFAULT_TITLE,
      body: only.decision?.trim() || NOTIFICATION_DEFAULT_BODY,
    };
  }
  if (decisions.length > 1) {
    const title = `${NOTIFICATION_DEFAULT_TITLE} — ${decisions.length} human decisions`;
    const lines = decisions
      .slice(0, 3)
      .map((d) => coalescedLine(d))
      .filter(Boolean)
      .map((line) => `• ${line}`);
    if (lines.length === 0)
      return { title, body: NOTIFICATION_COALESCED_DEFAULT_BODY };
    if (decisions.length > 3) lines.push(`… and ${decisions.length - 3} more`);
    return { title, body: lines.join('\n') };
  }
  return { title: NOTIFICATION_DEFAULT_TITLE, body: NOTIFICATION_DEFAULT_BODY };
}
