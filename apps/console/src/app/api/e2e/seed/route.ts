import { logger } from '@agent-lcars/logging';
import {
  CLI_SESSION_RETENTION_DAYS,
  type CliSessionDoc,
  type IssueAgentSessionDoc,
  type SessionWrite,
  tokenMinuteOf,
} from '@agent-lcars/telemetry';
import {
  getAgentTelemetryWriterFirestore,
  SESSIONS_COLLECTION,
  upsertSession,
} from '@agent-lcars/telemetry/server';
import { isE2eTesting } from '@agent-lcars/util-server';
import {
  SESSION_MESSAGE_TTL_MS,
  type SessionAttention,
  type SessionMessageOutcome,
} from '@agent-lcars/work';
import { NextRequest, NextResponse } from 'next/server';

import { E2E_FIXTURE_BRANCH } from '../../../../lib/e2e-fixtures';
import {
  E2E_FIXTURE_REPO,
  E2E_ITEM_NUMBERS,
  resetGithubActionFixture,
  resetIssueContentEdits,
  setPopulatedFixtures,
} from '../../../../lib/e2e-github-fixtures';
import {
  E2E_ORCHESTRATOR_RUN_IDS,
  resetE2eOrchestratorFixtures,
  seedPopulatedE2eOrchestratorFixtures,
} from '../../../../lib/e2e-orchestrator-fixtures';
import {
  E2E_ANTIGRAVITY_SESSION_IDS,
  E2E_OPENCODE_SESSION_IDS,
  E2E_PAGINATED_SESSION_ID,
} from '../../../../lib/e2e-transcript-fixtures';
import { handoffStore } from '../../../../lib/handoff-store';
import { sessionAttentionStore } from '../../../../lib/session-attention-store';
import { sessionMessageStore } from '../../../../lib/session-message-store';

const RUNNER_STATUS_COLLECTION = 'runner-status';
const E2E_IDLE_SESSION_HOST = 'e2e-fixture-host-2';
const E2E_RUNNER_STATUS_ID = 'e2e-fixture-arc-lane';
const E2E_EXECUTOR_STATUS_ID = 'e2e-fixture-queue-executor';
const E2E_HOSTS_STATUS_ID = 'e2e-fixture-hosts';

export const E2E_CLI_SESSION_IDS = {
  live: 'e2e-cli-session-live',
  idle: 'e2e-cli-session-idle',
  ended: 'e2e-cli-session-ended',
  stale: 'e2e-cli-session-stale',
} as const;

/** Populated mode only (#40). An `issue-agent` doc had never been seeded at
 * all, so the session detail page's stat grid and the `agent` source badge
 * had only ever been exercised by unit tests. */
export const E2E_ISSUE_AGENT_SESSION_ID = 'e2e-issue-agent-session';

// Timestamps are relative to seeding time, not frozen: the console applies a
// lastActivityAt recency window both to which sessions it lists at all and to
// the liveness it displays (see cli-sessions.ts / displayLiveness), so frozen
// fixture dates would age out of the window and change their rendered state.
const minutesAgo = (minutes: number) =>
  // The console's e2e specs don't pin ?e2eNow=; page clock and seed share
  // real now, so this can't drift (and the liveness windows here are
  // real-now-relative by design).

  new Date(Date.now() - minutes * 60 * 1000).toISOString();

const expireAtFor = (lastActivityAt: string) => {
  const expireAt = new Date(lastActivityAt);
  expireAt.setUTCDate(expireAt.getUTCDate() + CLI_SESSION_RETENTION_DAYS);
  return expireAt.toISOString();
};

function fixtureSessions(): CliSessionDoc[] {
  const liveLastActivityAt = minutesAgo(1);
  const idleLastActivityAt = minutesAgo(20);
  const endedLastActivityAt = minutesAgo(235);
  const staleLastActivityAt = minutesAgo(350);

  return [
    {
      sessionId: E2E_CLI_SESSION_IDS.live,
      source: 'cli',
      agent: 'claude-code',
      liveness: 'live',
      startedAt: minutesAgo(15),
      lastActivityAt: liveLastActivityAt,
      expireAt: expireAtFor(liveLastActivityAt),
      turns: 12,
      toolCallCounts: { Read: 5, Edit: 3, Bash: 4 },
      tokens: {
        inputTokens: 8000,
        outputTokens: 4200,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      // Hook telemetry's per-minute growth, so the Bridge's Tokens / min
      // renders a value and sparkline bars.
      tokenMinutes: [3, 2].map((minutes) => ({
        minute: tokenMinuteOf(minutesAgo(minutes)),
        tokens: 2_400,
      })),
      host: 'e2e-fixture-host-1',
      branch: E2E_FIXTURE_BRANCH,
      worktree: 'agent-lcars-e2e-fixture',
      model: 'claude-sonnet-5',
      title: 'E2E fixture: live CLI session',
      artifacts: ['report.md', 'chart.png'],
      deliverables: { prNumbers: [], commitShas: [] },
      plan: {
        format: 'egm-lite',
        title: 'EGM-Lite Checklist: Session Plan Coverage',
        sourcePath: 'egm_lite_checklist.md',
        totalSteps: 4,
        completedSteps: 2,
        inProgressSteps: 1,
        failedSteps: 0,
        skippedSteps: 0,
        steps: [
          {
            title: 'Author canonical session-plans spec',
            status: 'completed',
            section: 'Phase 1',
          },
          {
            title: 'Add EGM and multi-format plan parsers',
            status: 'completed',
            section: 'Phase 1',
          },
          {
            title: 'Verify WCAG AA contrast on SessionPlanPanel',
            status: 'in_progress',
            section: 'Phase 2',
          },
          {
            title: 'Verify mobile overflow at 390px',
            status: 'pending',
            section: 'Phase 2',
          },
        ],
        proofs: [
          {
            label: 'Spec Review',
            kind: 'spec-review',
            status: 'passed',
            detail: 'LGTM',
          },
          {
            label: 'Empirical Tests',
            kind: 'verification',
            status: 'pending',
            detail: '1 scheduled',
          },
        ],
        updatedAt: liveLastActivityAt,
      },
    },
    {
      sessionId: E2E_CLI_SESSION_IDS.idle,
      source: 'cli',
      agent: 'claude-code',
      liveness: 'idle',
      startedAt: minutesAgo(120),
      lastActivityAt: idleLastActivityAt,
      expireAt: expireAtFor(idleLastActivityAt),
      turns: 3,
      toolCallCounts: { Read: 2 },
      tokens: {
        inputTokens: 900,
        outputTokens: 300,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      host: E2E_IDLE_SESSION_HOST,
      branch: 'e2e-idle-fixture-branch',
      model: 'claude-opus-4-8',
      title: 'E2E fixture: idle CLI session',
      deliverables: { prNumbers: [], commitShas: [] },
    },
    {
      sessionId: E2E_CLI_SESSION_IDS.ended,
      source: 'cli',
      agent: 'claude-code',
      liveness: 'ended',
      startedAt: minutesAgo(240),
      lastActivityAt: endedLastActivityAt,
      expireAt: expireAtFor(endedLastActivityAt),
      turns: 1,
      toolCallCounts: {},
      tokens: {
        inputTokens: 150,
        outputTokens: 60,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      host: 'e2e-fixture-host-3',
      title: 'E2E fixture: ended CLI session',
      deliverables: { prNumbers: [], commitShas: [] },
    },
    {
      sessionId: E2E_CLI_SESSION_IDS.stale,
      source: 'cli',
      agent: 'claude-code',
      liveness: 'stale',
      startedAt: minutesAgo(360),
      lastActivityAt: staleLastActivityAt,
      expireAt: expireAtFor(staleLastActivityAt),
      turns: 2,
      toolCallCounts: {},
      tokens: {
        inputTokens: 400,
        outputTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      host: 'e2e-fixture-host-4',
      title: 'E2E fixture: stale CLI session',
      deliverables: { prNumbers: [], commitShas: [] },
    },
  ];
}

/**
 * The `issue-agent` half of the populated fixture set. Joined to
 * `E2E_ORCHESTRATOR_RUN_IDS.silentError` (a successful broker Run) with zero
 * turns and zero cost, which is exactly the signature
 * `deriveSilentErrorDiagnoses` looks for — so seeding this is what makes
 * the dashboard's `silent-error` action type render at all.
 */
function fixtureIssueAgentSession(): IssueAgentSessionDoc {
  const lastActivityAt = minutesAgo(52);
  return {
    sessionId: E2E_ISSUE_AGENT_SESSION_ID,
    source: 'issue-agent',
    agent: 'claude-code',
    liveness: 'ended',
    repo: { owner: E2E_FIXTURE_REPO.owner, name: E2E_FIXTURE_REPO.name },
    runId: E2E_ORCHESTRATOR_RUN_IDS.silentError,
    issueNumber: E2E_ITEM_NUMBERS.silentError,
    startedAt: minutesAgo(56),
    lastActivityAt,
    expireAt: expireAtFor(lastActivityAt),
    turns: 0,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    model: 'claude-opus-5',
    permissionMode: 'acceptEdits',
    title:
      'E2E fixture: issue-agent session title deliberately exceeds the fixed desktop console header column without overflowing navigation',
    totalCostUsd: 0,
    result: { subtype: 'success', isError: false },
    deliverables: { prNumbers: [], commitShas: [] },
  };
}

/** Archive-only history gives the phone Sessions view enough distinct issue
 * groups to exercise its progressive disclosure. These docs intentionally
 * have no runId: they are historical session evidence, not live/recent run
 * joins, so they cannot change dashboard classifications. */
function fixtureArchiveIssueSessions(): IssueAgentSessionDoc[] {
  return Array.from({ length: 9 }, (_, index) => {
    const issueNumber = 9101 + index;
    const lastActivityAt = minutesAgo(61 + index);
    return {
      sessionId: `e2e-archive-issue-session-${issueNumber}`,
      source: 'issue-agent',
      agent: index === 0 ? 'codex' : 'claude-code',
      ...(index === 0 && {
        codexUsage: {
          input: 120,
          cached_input: 0,
          output: 40,
          reasoning: null,
        },
      }),
      liveness: 'ended',
      repo: { owner: E2E_FIXTURE_REPO.owner, name: E2E_FIXTURE_REPO.name },
      issueNumber,
      startedAt: minutesAgo(66 + index),
      lastActivityAt,
      expireAt: expireAtFor(lastActivityAt),
      turns: 2,
      toolCallCounts: {},
      tokens: {
        inputTokens: 120,
        outputTokens: 40,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      model: index === 0 ? 'gpt-6.3-astra' : 'claude-opus-5',
      permissionMode: 'acceptEdits',
      title: `E2E archive history for issue #${issueNumber}`,
      deliverables: { prNumbers: [], commitShas: [] },
    };
  });
}

interface SeedRequest {
  /** `seed` is the original CLI-session-only fixture set; `seed-populated`
   * adds the issue-agent session plus authoritative broker Work/Run records;
   * GitHub fixture mode remains only for issue/PR metadata. `reset` clears all
   * hermetic fixture state. */
  action?:
    | 'share-live'
    | 'revoke-live'
    | 'seed'
    | 'seed-populated'
    | 'seed-inbox'
    | 'seed-inbox-only'
    | 'session-attention'
    | 'session-message'
    | 'reset';
  /** With `session-attention`: what the idle fixture session's host reports
   * (`none` clears it), as its events agent would. */
  attention?: SessionAttention;
  /** With `session-message`: an admin's message to the idle fixture session
   * and the outcome its host reports for it, as its events agent would. */
  text?: string;
  outcome?: SessionMessageOutcome;
  reason?: string;
  resume?: boolean;
  transcripts?: boolean;
}

/**
 * Seeds/clears fixture `source: 'cli'` session docs directly into the
 * session store's Firestore database (the id `AGENT_TELEMETRY_DATABASE_ID`
 * names, which defaults to the project's `(default)`), guarded by `isE2eTesting()`
 * like
 * every other `/api/e2e/*` fixture route in this repo. Only the app server
 * itself writes here (never the Playwright test process, whose writes
 * wouldn't reach the store the running app server reads).
 */
async function seedRunnerStatus() {
  const firestore = getAgentTelemetryWriterFirestore();
  await firestore
    .collection(RUNNER_STATUS_COLLECTION)
    .doc(E2E_RUNNER_STATUS_ID)
    .set({
      schemaVersion: 3,
      kind: 'arc-lane',
      lane: 'e2e-fixture-runners',
      expectedLanes: 'e2e-fixture-runners',
      registrationUrl: 'https://github.com/supersprinklesracing/sprinkles',
      assignedJobs: 1,
      runningJobs: 1,
      pendingJobs: 0,
      registeredRunners: 2,
      idleRunners: 1,
      desiredRunners: 2,
      minRunners: 0,
      maxRunners: 2,
      // Two recorded minutes, one with three job starts, so the Bridge's CI
      // wait p50 renders a value and a sparkline bar.
      jobStartup: {
        bounds: [10, 60, 300],
        startedAt: minutesAgo(30),
        intervals: [
          { endedAt: minutesAgo(1), counts: [0, 0, 0, 0] },
          { endedAt: minutesAgo(0), counts: [1, 3, 3, 3] },
        ],
      },
      updatedAt: new Date().toISOString(),
    });
  await firestore
    .collection(RUNNER_STATUS_COLLECTION)
    .doc(E2E_HOSTS_STATUS_ID)
    .set({
      schemaVersion: 1,
      kind: 'hosts',
      inventory: {
        hosts: [
          {
            name: 'e2e-host-spark',
            ready: true,
            unschedulable: false,
            cpuMillis: 20_000,
            memoryBytes: 128 * 1024 ** 3,
            requestedCpuMillis: 17_000,
            requestedMemoryBytes: 40 * 1024 ** 3,
            runnerPods: 2,
            queueJobPods: 1,
          },
          {
            name: 'e2e-host-worf',
            ready: false,
            unschedulable: false,
            cpuMillis: 8_000,
            memoryBytes: 16 * 1024 ** 3,
            requestedCpuMillis: 0,
            requestedMemoryBytes: 0,
            runnerPods: 0,
            queueJobPods: 0,
          },
        ],
      },
      updatedAt: new Date().toISOString(),
    });
  await firestore
    .collection(RUNNER_STATUS_COLLECTION)
    .doc(E2E_EXECUTOR_STATUS_ID)
    .set({
      schemaVersion: 2,
      kind: 'queue-executor',
      executor: 'queue',
      ready: true,
      maxConcurrent: 3,
      // The executor's own Work API calls, so the Bridge's Work API p95
      // renders a value and a sparkline bar.
      workApiLatency: {
        bounds: [0.1, 0.3, 1],
        startedAt: minutesAgo(30),
        intervals: [
          { endedAt: minutesAgo(1), counts: [0, 0, 0, 0] },
          { endedAt: minutesAgo(0), counts: [18, 20, 20, 20] },
        ],
      },
      updatedAt: new Date().toISOString(),
    });
}

export async function POST(req: NextRequest) {
  if (!isE2eTesting()) {
    return NextResponse.json(
      { success: false, error: 'Forbidden' },
      { status: 403 },
    );
  }

  try {
    const body = (await req.json().catch(() => ({}))) as SeedRequest;

    if (body.action === 'share-live' || body.action === 'revoke-live') {
      const session = getAgentTelemetryWriterFirestore()
        .collection(SESSIONS_COLLECTION)
        .doc(E2E_CLI_SESSION_IDS.live);
      await session.update({
        repo: { owner: 'fixture', name: 'repo' },
        cliTranscriptArchive:
          body.action === 'share-live'
            ? {
                status: 'pending',
                live: {
                  publisher: 'fixture',
                  revision: 'a'.repeat(36),
                  agent: 'claude-code',
                  host: 'e2e-fixture-host-1',
                  repo: 'fixture/repo',
                  truncated: false,
                  expiresAt: new Date(Date.now() + 90000).toISOString(),
                },
              }
            : { status: 'expired' },
      });
      return NextResponse.json({ success: true });
    }
    if (body.action === 'session-attention') {
      await sessionAttentionStore.report({
        sessionId: E2E_CLI_SESSION_IDS.idle,
        host: E2E_IDLE_SESSION_HOST,
        attention: body.attention ?? 'none',
        occurredAt: new Date().toISOString(),
        now: new Date(),
      });
      return NextResponse.json({ success: true });
    }
    if (body.action === 'session-message') {
      const now = new Date();
      const messageId = crypto.randomUUID();
      await sessionMessageStore.create(
        {
          messageId,
          sessionId: E2E_CLI_SESSION_IDS.idle,
          host: E2E_IDLE_SESSION_HOST,
          author: 'e2e-admin',
          text: body.text ?? 'E2E fixture: operator message',
          createdAt: now.toISOString(),
          expiresAt: new Date(
            now.getTime() + SESSION_MESSAGE_TTL_MS,
          ).toISOString(),
        },
        now,
      );
      if (body.outcome)
        await sessionMessageStore.settle({
          sessionId: E2E_CLI_SESSION_IDS.idle,
          messageId,
          host: E2E_IDLE_SESSION_HOST,
          outcome: body.outcome,
          ...(body.reason && { reason: body.reason }),
          now,
        });
      return NextResponse.json({ success: true });
    }
    if (body.action === 'reset') {
      setPopulatedFixtures(false);
      resetIssueContentEdits();
      resetGithubActionFixture();
      const telemetry = getAgentTelemetryWriterFirestore();
      const snapshot = await telemetry.collection(SESSIONS_COLLECTION).get();
      await Promise.all([
        ...snapshot.docs.map((doc) => doc.ref.delete()),
        telemetry
          .collection(RUNNER_STATUS_COLLECTION)
          .doc(E2E_RUNNER_STATUS_ID)
          .delete(),
        telemetry
          .collection(RUNNER_STATUS_COLLECTION)
          .doc(E2E_EXECUTOR_STATUS_ID)
          .delete(),
        telemetry
          .collection(RUNNER_STATUS_COLLECTION)
          .doc(E2E_HOSTS_STATUS_ID)
          .delete(),
        resetE2eOrchestratorFixtures(),
        sessionAttentionStore.report({
          sessionId: E2E_CLI_SESSION_IDS.idle,
          host: E2E_IDLE_SESSION_HOST,
          attention: 'none',
          occurredAt: new Date().toISOString(),
          now: new Date(),
        }),
        sessionMessageStore.clear(E2E_CLI_SESSION_IDS.idle),
        // Handoff records the fixture sessions made through the Work API.
        ...Object.values(E2E_CLI_SESSION_IDS).map(async (sessionId) => {
          for (const { anchor } of await handoffStore.forSession(sessionId))
            await handoffStore.remove(anchor);
        }),
      ]);
      return NextResponse.json({ success: true });
    }

    const inbox =
      body.action === 'seed-inbox' || body.action === 'seed-inbox-only';
    const populated = body.action === 'seed-populated' || inbox;
    setPopulatedFixtures(populated && body.action !== 'seed-inbox-only');
    const docs = populated
      ? [
          ...fixtureSessions(),
          fixtureIssueAgentSession(),
          ...fixtureArchiveIssueSessions(),
        ]
      : fixtureSessions();
    if (inbox && body.resume === true) {
      const runId = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
      docs.push({
        ...fixtureIssueAgentSession(),
        sessionId: 'e2e-native-resume-session',
        runId,
        intentId: runId,
        issueNumber: 0,
        transcriptGcsUri:
          'gs://demo-no-project/e2e-native-resume-session.jsonl',
        renderable: false,
      });
    }
    if (body.transcripts) {
      for (const sessionId of Object.values(E2E_OPENCODE_SESSION_IDS)) {
        docs.push({
          ...fixtureIssueAgentSession(),
          sessionId,
          agent: 'opencode',
          title: `OpenCode archive ${sessionId}`,
          transcriptGcsUri: `gs://e2e-transcripts/${sessionId}.jsonl`,
          resumeGcsUri: `gs://e2e-transcripts/${sessionId}.export.json`,
          // Covers already-stored docs from before OpenCode timeline support.
          renderable: false,
        });
      }
      for (const sessionId of Object.values(E2E_ANTIGRAVITY_SESSION_IDS)) {
        docs.push({
          ...fixtureIssueAgentSession(),
          sessionId,
          agent: 'antigravity',
          title: `Antigravity archive ${sessionId}`,
          transcriptGcsUri: `gs://e2e-transcripts/${sessionId}.jsonl`,
          renderable: true,
        });
      }
      docs.push({
        ...fixtureIssueAgentSession(),
        sessionId: E2E_PAGINATED_SESSION_ID,
        agent: 'claude-code',
        title: `Paginated archive ${E2E_PAGINATED_SESSION_ID}`,
        runId: 'work:paginated/r1',
        transcriptGcsUri: `gs://e2e-transcripts/runs/work:paginated/r1/claude-code/${E2E_PAGINATED_SESSION_ID}.jsonl`,
        renderable: true,
      });
    }
    // Full-fixture writes, not a status update - nothing to clear. See
    // SessionWrite's doc comment (@agent-lcars/telemetry): upsertSession
    // takes the complete write description rather than a bare doc, so
    // every caller states its clear intent explicitly instead of it being
    // inferred from the doc's own (possibly-absent) fields.
    const writes: SessionWrite[] = docs.map((doc) => ({
      doc,
      clearFields: [],
    }));
    await Promise.all(writes.map((write) => upsertSession(write)));
    if (populated) {
      await Promise.all([
        seedPopulatedE2eOrchestratorFixtures(
          inbox,
          body.action === 'seed-inbox-only',
        ),
        seedRunnerStatus(),
      ]);
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('agent-lcars: error in E2E seed API:', error);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 },
    );
  }
}
