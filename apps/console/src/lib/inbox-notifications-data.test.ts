import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  queue: vi.fn(),
  activity: vi.fn(),
  sessions: vi.fn(),
  native: vi.fn(),
  attention: vi.fn(),
  context: vi.fn(),
  snoozes: vi.fn(),
}));
vi.mock('./decision-snooze-store', () => ({
  getDecisionSnoozeStore: () => ({ read: mocks.snoozes }),
}));
vi.mock('../auth', () => ({ auth: mocks.auth }));
vi.mock('./dashboard-data', () => ({
  getCachedQueueItems: mocks.queue,
  getCachedAgentActivity: mocks.activity,
}));
vi.mock('./runner-sessions', () => ({
  getRunnerSessionsByRunId: mocks.sessions,
}));
vi.mock('./native-inbox', () => ({ getNativeInboxCards: mocks.native }));
vi.mock('./session-attention-inbox', () => ({
  getSessionAttentionCards: mocks.attention,
}));
vi.mock('../app/work/context', () => ({ context: mocks.context }));
import type { InboxCard, SessionAttentionCard } from '../app/inbox-card';
import { inboxCardSignature } from '../app/inbox-card';
import {
  advanceNotificationState,
  emptyNotificationState,
  NOTIFICATION_DECISION_MAX,
  NOTIFICATION_FRESH_MS,
} from './inbox-notifications';
import {
  loadInboxDecisionCount,
  loadInboxNotificationSnapshot,
  notificationDecisions,
} from './inbox-notifications-data';

const github = {
  item: {
    repo: { owner: 'owner', name: 'repo' },
    number: 1,
    actionTypes: ['needs-human'],
    title: 'Rotate staging key',
    body: 'RAW_ISSUE_BODY_SECRET',
    humanDecision: {
      runId: 'owner/repo#1/r1',
      ask: 'Approve rotating the staging key now?',
      choices: [{ kind: 'approval', label: 'Rotate staging key' }],
    },
    updatedAt: '2026-10-10T01:00:00Z',
  },
} as InboxCard;
const native = (
  canReply: boolean,
  state = 'parked',
  message?: string,
): InboxCard =>
  ({
    work: {
      id: 'work:01ABC',
      state,
      spec: { title: 'Choose storage' },
      runs: [
        {
          runId: 'work:01ABC/r2',
          ...(message !== undefined
            ? { result: { ok: true, summary: 'park', message } }
            : {}),
        },
      ],
    },
    canReply,
  }) as InboxCard;

const waitingSession = (
  attention: 'blocked' | 'waiting',
  sessionId = 's1',
  title: { text?: string; declared?: boolean } = {},
): InboxCard =>
  ({
    session: {
      sessionId,
      title: title.text ?? 'Fix the importer',
      status: 'SESSION_STATUS_TEXT',
      agent: 'claude-code',
      liveness: 'idle',
    },
    host: 'pike',
    attention,
    since: '2026-10-10T01:00:00.000Z',
    ...(title.declared !== false && { titleDeclared: true }),
  }) as InboxCard;

describe('notification authorization and privacy', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.snoozes.mockResolvedValue({});
    vi.useFakeTimers();
    vi.setSystemTime(150_000);
    mocks.auth.mockResolvedValue({ user: { id: 'viewer', isAdmin: true } });
    mocks.queue.mockResolvedValue({
      data: { items: [] },
      fetchedAt: new Date().toISOString(),
    });
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [], liveRuns: [], warnings: [] },
      fetchedAt: new Date().toISOString(),
    });
    mocks.sessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    mocks.context.mockResolvedValue({ runtime: { store: {} }, principal: {} });
    mocks.native.mockResolvedValue([native(true)]);
    mocks.attention.mockResolvedValue({
      cards: [],
      available: true,
      warnings: [],
    });
  });
  it('notifies for a blocked local session only, naming the reason and host', async () => {
    mocks.native.mockResolvedValue([]);
    mocks.attention.mockResolvedValue({
      cards: [waitingSession('waiting'), waitingSession('blocked', 's2')],
      available: true,
      warnings: [],
    });
    const snapshot = await loadInboxNotificationSnapshot();
    expect(snapshot.available).toBe(true);
    // The finished turn (s1) is an Inbox row, never a notification.
    expect(snapshot.decisions).toEqual([
      {
        id: 'session:s2',
        generation: 'blocked|2026-10-10T01:00:00.000Z',
        title: 'Fix the importer',
        decision: 'Waiting on an approval or question on pike',
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('SESSION_STATUS_TEXT');
  });
  it.each([
    [
      'question' as const,
      'Which database?\nOptions: A · B',
      'Question on pike: Which database?\nOptions: A · B',
    ],
    [
      'permission' as const,
      'Bash: git push',
      'Approval on pike: Bash: git push',
    ],
  ])('puts a %s itself in the notification', (reason, ask, decision) => {
    const withAsk = (attention: 'blocked' | 'waiting') => {
      const card = waitingSession(attention) as SessionAttentionCard;
      card.session.blocked = { reason, since: card.since, ask };
      return card;
    };
    expect(notificationDecisions([withAsk('blocked')])[0]?.decision).toBe(
      decision,
    );
    expect(notificationDecisions([withAsk('waiting')])).toEqual([]);
  });

  it('bounds a long question to what a notification accepts', () => {
    const card = waitingSession('blocked') as SessionAttentionCard;
    card.session.blocked = {
      reason: 'question',
      since: card.since,
      ask: 'x'.repeat(1000),
    };
    expect(notificationDecisions([card])[0]?.decision).toHaveLength(
      NOTIFICATION_DECISION_MAX,
    );
  });

  it('never puts a title taken from the conversation in a notification', async () => {
    mocks.native.mockResolvedValue([]);
    // Codex titles a session with its first user message.
    mocks.attention.mockResolvedValue({
      cards: [
        waitingSession('waiting', 's1', {
          text: 'FIRST_USER_MESSAGE with a customer name',
          declared: false,
        }),
        waitingSession('blocked', 's2', {
          text: 'FIRST_USER_MESSAGE with a customer name',
          declared: false,
        }),
      ],
      available: true,
      warnings: [],
    });
    const snapshot = await loadInboxNotificationSnapshot();
    expect(snapshot.decisions).toEqual([
      {
        id: 'session:s2',
        generation: 'blocked|2026-10-10T01:00:00.000Z',
        title: 'Session on pike',
        decision: 'Waiting on an approval or question on pike',
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('FIRST_USER_MESSAGE');
  });

  it('keeps the Inbox branch fallback out of an untitled session notification', () => {
    const since = '2026-01-01T00:00:00.000Z';
    const [preview] = notificationDecisions([
      {
        session: {
          sessionId: 'untitled',
          branch: 'feature/private-topic',
          agent: 'claude-code',
          liveness: 'idle',
          turns: 1,
          totalTokens: 10,
          startedAt: since,
          lastActivityAt: since,
        },
        host: 'test-host',
        attention: 'blocked',
        since,
      },
    ]);
    expect(preview).toMatchObject({
      title: 'Session on test-host',
      decision: 'Waiting on an approval or question on test-host',
    });
  });

  it('names an untitled blocked session by its repository and host', () => {
    const since = '2026-01-01T00:00:00.000Z';
    const [preview] = notificationDecisions([
      {
        session: {
          sessionId: 'untitled',
          title: 'FIRST_USER_MESSAGE',
          branch: 'feature/private-topic',
          repo: { owner: 'jlapenna', name: 'agent-lcars', alias: 'lcars' },
          agent: 'codex',
          liveness: 'idle',
          turns: 1,
          totalTokens: 10,
          startedAt: since,
          lastActivityAt: since,
        },
        host: 'worf',
        attention: 'blocked',
        since,
      },
    ]);
    expect(preview).toMatchObject({
      title: 'lcars session on worf',
      decision: 'Waiting on an approval or question on worf',
    });
  });

  it('counts a finished turn in the Inbox pill without notifying for it', async () => {
    mocks.native.mockResolvedValue([]);
    const quiet = waitingSession('waiting');
    mocks.attention.mockResolvedValue({
      cards: [quiet, waitingSession('blocked', 's2')],
      available: true,
      warnings: [],
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toHaveLength(1);
    expect(await loadInboxDecisionCount()).toEqual({
      available: true,
      count: 2,
    });
    // One row, zero notifications.
    mocks.attention.mockResolvedValue({
      cards: [quiet],
      available: true,
      warnings: [],
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toEqual([]);
    expect(await loadInboxDecisionCount()).toEqual({
      available: true,
      count: 1,
    });
    // A snoozed finished turn is not counted either.
    mocks.snoozes.mockResolvedValue({
      'session:s1': { signature: inboxCardSignature(quiet) },
    });
    expect(await loadInboxDecisionCount()).toEqual({
      available: true,
      count: 0,
    });
  });
  it('reports the pill count as unavailable when sessions could not be read', async () => {
    mocks.attention.mockResolvedValue({
      cards: [],
      available: false,
      warnings: ['unreadable'],
    });
    expect((await loadInboxDecisionCount()).available).toBe(false);
  });
  it('requires an admin before counting the Inbox pill', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'viewer', isAdmin: false } });
    await expect(loadInboxDecisionCount()).rejects.toThrow('Unauthorized');
  });

  it('never notifies for a session that only finished a turn', () => {
    expect(notificationDecisions([waitingSession('waiting')])).toEqual([]);
  });

  it('snoozes one block of a session and notifies again for its next one', async () => {
    mocks.native.mockResolvedValue([]);
    const card = waitingSession('blocked');
    mocks.attention.mockResolvedValue({
      cards: [card],
      available: true,
      warnings: [],
    });
    mocks.snoozes.mockResolvedValue({
      'session:s1': { signature: inboxCardSignature(card) },
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toEqual([]);
    mocks.attention.mockResolvedValue({
      cards: [{ ...card, since: '2026-10-10T02:00:00.000Z' }],
      available: true,
      warnings: [],
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toHaveLength(1);
  });
  it('pauses accounting when the waiting sessions could not be read', async () => {
    mocks.attention.mockResolvedValue({
      cards: [],
      available: false,
      warnings: ['unreadable'],
    });
    const snapshot = await loadInboxNotificationSnapshot();
    expect(snapshot.available).toBe(false);
    const state = { ...emptyNotificationState(), enabled: true };
    expect(advanceNotificationState(state, snapshot, 150_000)).toBe(state);
  });
  it('requires a currently authenticated admin before any data read', async () => {
    for (const user of [
      null,
      { user: { id: 'viewer', isAdmin: false } },
      { user: { id: '', isAdmin: true } },
    ]) {
      mocks.auth.mockResolvedValue(user);
      await expect(loadInboxNotificationSnapshot()).rejects.toThrow(
        'Unauthorized',
      );
    }
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it('includes only explicit human handoffs and currently permitted native parks with their human decision', () => {
    const nonHuman = {
      ...github,
      item: {
        ...(github as { item: object }).item,
        actionTypes: ['run-failed'],
      },
    } as InboxCard;
    const structuredNative = native(
      true,
      'parked',
      'Human ask: Which backend should store decisions?\nHuman option: Firestore\nHuman option: GitHub\n\nExtra context',
    );
    const plainNative = native(
      true,
      'parked',
      'Should we keep the legacy worker alive?',
    );
    if ('work' in plainNative) plainNative.work.id = 'work:01DEF';
    expect(
      notificationDecisions([
        github,
        nonHuman,
        native(false),
        native(true, 'running'),
        structuredNative,
        plainNative,
      ]),
    ).toEqual([
      {
        id: 'owner/repo#1',
        generation: 'needs-human',
        title: 'owner/repo #1: Rotate staging key',
        decision:
          'Approve rotating the staging key now?\nApprove: Rotate staging key',
      },
      {
        id: 'work:01ABC',
        generation: 'work:01ABC/r2',
        title: 'Choose storage',
        decision:
          'Which backend should store decisions?\nOptions: Firestore · GitHub',
      },
      {
        id: 'work:01DEF',
        generation: 'work:01ABC/r2',
        title: 'Choose storage',
        decision: 'Should we keep the legacy worker alive?',
      },
    ]);
  });
  it('rechecks native Work grants and returns decision previews without raw issue bodies', async () => {
    mocks.native.mockResolvedValue([
      native(true, 'parked', 'Human ask: Pick Firestore or GitHub?'),
    ]);
    const result = await loadInboxNotificationSnapshot();
    expect(result).toMatchObject({
      principalId: 'viewer',
      available: true,
      decisions: [
        {
          id: 'work:01ABC',
          generation: 'work:01ABC/r2',
          title: 'Choose storage',
          decision: 'Pick Firestore or GitHub?',
        },
      ],
    });
    expect(result.observedAt).toBe(Date.parse((await mocks.queue()).fetchedAt));
    expect(JSON.stringify(result)).not.toContain('RAW_ISSUE_BODY_SECRET');
    expect(mocks.native).toHaveBeenCalledWith({}, {});
  });
  it('honors matching server snoozes and resumes on changed decision signatures', async () => {
    mocks.snoozes.mockResolvedValue({
      'work:01ABC': { signature: inboxCardSignature(native(true)) },
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toEqual([]);
    mocks.snoozes.mockResolvedValue({
      'work:01ABC': { signature: 'earlier-run' },
    });
    expect((await loadInboxNotificationSnapshot()).decisions).toHaveLength(1);
  });
  it('marks stale or degraded evidence unavailable instead of fabricating empty success', async () => {
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [], liveRuns: [], warnings: ['degraded'] },
      fetchedAt: new Date().toISOString(),
    });
    expect((await loadInboxNotificationSnapshot()).available).toBe(false);
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [], liveRuns: [], warnings: [] },
      fetchedAt: '2000-01-01T00:00:00.000Z',
    });
    expect((await loadInboxNotificationSnapshot()).available).toBe(false);
  });
  it.each(['queue', 'activity'] as const)(
    'marks invalid, future and expired %s clocks unavailable',
    async (source) => {
      const value = await mocks[source]();
      for (const fetchedAt of [
        'invalid',
        new Date(150_001).toISOString(),
        new Date(150_000 - NOTIFICATION_FRESH_MS).toISOString(),
      ]) {
        mocks[source].mockResolvedValue({ ...value, fetchedAt });
        const snapshot = await loadInboxNotificationSnapshot();
        expect(snapshot.available).toBe(false);
        const state = { ...emptyNotificationState(), enabled: true };
        expect(advanceNotificationState(state, snapshot, 150_000)).toBe(state);
      }
    },
  );
  it('keeps cached source vectors through the loader and rejects a false mixed-source reopening', async () => {
    mocks.native.mockResolvedValue([]);
    const load = async (
      queueAt: number,
      activityAt: number,
      present: boolean,
    ) => {
      mocks.queue.mockResolvedValue({
        data: { items: present ? [(github as { item: object }).item] : [] },
        fetchedAt: new Date(queueAt).toISOString(),
      });
      mocks.activity.mockResolvedValue({
        data: { recentRuns: [], liveRuns: [], warnings: [] },
        fetchedAt: new Date(activityAt).toISOString(),
      });
      return loadInboxNotificationSnapshot();
    };
    const baseline = await load(100_000, 100_000, true);
    let state = advanceNotificationState(
      { ...emptyNotificationState(), enabled: true },
      baseline,
      Date.now(),
    );
    expect(state.active).toEqual([
      { id: 'owner/repo#1', generation: 'needs-human' },
    ]);
    const absent = await load(130_000, 100_000, false);
    state = advanceNotificationState(state, absent, Date.now());
    expect(state.active).toEqual([]);

    // The minimum advances even though the queue regresses: scalar ordering
    // would incorrectly notify this cached presence as a reopening.
    vi.setSystemTime(151_000);
    const olderPresence = await load(110_000, 140_000, true);
    expect(olderPresence).toMatchObject({
      available: true,
      observedAt: 110_000,
      sourceTimes: { queue: 110_000, activity: 140_000, native: 151_000 },
    });
    expect(advanceNotificationState(state, olderPresence, Date.now())).toBe(
      state,
    );
    expect(state.pending).toEqual([]);

    vi.setSystemTime(152_000);
    const reopened = await load(140_000, 140_000, true);
    state = advanceNotificationState(state, reopened, Date.now());
    expect(state.pending).toEqual([
      { id: 'owner/repo#1', generation: 'needs-human' },
    ]);
    expect(state.sourceTimes).toEqual(reopened.sourceTimes);
    expect(advanceNotificationState(state, reopened, Date.now())).toBe(state);
  });
  it('observes a new permitted native park with unchanged cached GitHub clocks', async () => {
    const first = await loadInboxNotificationSnapshot();
    const state = advanceNotificationState(
      { ...emptyNotificationState(), enabled: true },
      first,
      Date.now(),
    );
    const next = native(true);
    if ('work' in next)
      next.work.runs = [{ ...next.work.runs[0], runId: 'work:01ABC/r3' }];
    mocks.native.mockResolvedValue([next]);
    vi.setSystemTime(151_000);
    const snapshot = await loadInboxNotificationSnapshot();
    expect(snapshot.sourceTimes).toEqual({
      ...first.sourceTimes,
      native: 151_000,
    });
    expect(
      advanceNotificationState(state, snapshot, Date.now()).pending,
    ).toEqual([{ id: 'work:01ABC', generation: 'work:01ABC/r3' }]);
  });
});
