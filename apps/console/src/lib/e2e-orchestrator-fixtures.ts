import 'server-only';

import { type Run, type Task, taskKey } from '@agent-lcars/orchestrator';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';

import {
  E2E_FIXTURE_REPO,
  E2E_ITEM_NUMBERS,
  populatedGithubAnchorProjections,
} from './e2e-github-fixtures';

const COLLECTION_PREFIX = 'orchestrator-';
const COLLECTIONS = ['tasks', 'runs', 'outbox', 'github-anchors'] as const;
const REPOSITORY = `${E2E_FIXTURE_REPO.owner}/${E2E_FIXTURE_REPO.name}`;

/** Stable ids let the telemetry fixture join the exact authoritative Run it
 * describes. They are broker ids, not stand-in GitHub Actions ids. */
export const E2E_ORCHESTRATOR_RUN_IDS = {
  running: `${REPOSITORY}#${E2E_ITEM_NUMBERS.duplicateDispatch}/r1`,
  queuedWaiting: `${REPOSITORY}#9009/r1`,
  duplicateQueued: `${REPOSITORY}#${E2E_ITEM_NUMBERS.duplicateDispatch}/r2`,
  succeeded: `${REPOSITORY}#${E2E_ITEM_NUMBERS.reviewRequested}/r1`,
  failed: `${REPOSITORY}#${E2E_ITEM_NUMBERS.humanNeeded}/r1`,
  timedOut: `${REPOSITORY}#${E2E_ITEM_NUMBERS.readyForAgent}/r1`,
  silentError: `${REPOSITORY}#${E2E_ITEM_NUMBERS.silentError}/r1`,
  opencodeSucceeded: `${REPOSITORY}#9007/r1`,
  olderSucceeded: `${REPOSITORY}#${E2E_ITEM_NUMBERS.reviewRequested}/r2`,
  olderFailed: `${REPOSITORY}#${E2E_ITEM_NUMBERS.humanNeeded}/r2`,
} as const;

type FixturePipeline = 'claude' | 'codex' | 'opencode';
type FixtureState = Run['state'];

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

// A hermetic server uses one emulator database throughout the run.
// Share its connection across resets, keeping the fixture data per test.
let fixtureClient: Firestore | undefined;
function fixtureFirestore(): Firestore {
  return (fixtureClient ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  }));
}

function taskFor(input: {
  issue: number;
  title: string;
  pipeline: FixturePipeline;
  runCount: number;
  activeRunId?: string;
  updatedAt: string;
}): Task {
  return {
    task: { repo: REPOSITORY, issue: input.issue },
    ...(input.activeRunId === undefined
      ? {}
      : { activeRunId: input.activeRunId }),
    runCount: input.runCount,
    consecutiveLost: 0,
    work: {
      origin: { principal: 'github:e2e-fixture', channel: 'github' },
      spec: {
        title: input.title,
        description: 'Authoritative E2E fixture work.',
        pipeline: input.pipeline,
        target: { repo: REPOSITORY },
      },
    },
    updatedAt: input.updatedAt,
  };
}

function runFor(input: {
  runId: string;
  issue: number;
  pipeline: FixturePipeline;
  state: FixtureState;
  createdAt: string;
  updatedAt: string;
  result?: boolean;
  queue?: 'queued' | 'claimed';
}): Run {
  const initialEvent = {
    at: input.createdAt,
    to: 'pending' as const,
    by: 'request' as const,
  };
  const terminal =
    input.state === 'finished'
      ? {
          result: { ok: input.result ?? false },
          events: [
            ...[initialEvent],
            {
              at: input.updatedAt,
              to: 'finished' as const,
              by: 'report' as const,
            },
          ],
        }
      : input.state === 'canceled'
        ? {
            events: [
              ...[initialEvent],
              {
                at: input.updatedAt,
                to: 'canceled' as const,
                by: 'operator' as const,
              },
            ],
          }
        : input.state === 'running'
          ? {
              events: [
                ...[initialEvent],
                {
                  at: input.updatedAt,
                  to: 'running' as const,
                  by: 'dispatch' as const,
                },
              ],
            }
          : { events: [initialEvent] };
  return {
    runId: input.runId,
    task: { repo: REPOSITORY, issue: input.issue },
    state: input.state,
    pipeline: input.pipeline,
    requestId: `e2e-fixture:${input.runId}`,
    requestSource: 'caller',
    ...(input.queue === undefined
      ? {}
      : {
          queue:
            input.queue === 'queued'
              ? { state: 'queued' as const }
              : {
                  state: 'claimed' as const,
                  claimedAt: input.updatedAt,
                  claimedBy: 'e2e-fixture',
                  tokenHash: 'e'.repeat(64),
                },
        }),
    leaseExpiresAt: minutesFromNow(90),
    ...terminal,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

/**
 * The populated dashboard fixture is deliberately expressed as durable broker
 * Tasks and Runs. The duplicate live pair is written directly because the
 * real admission mutex correctly prevents an API client from creating that
 * anomalous state; the UI must still render it when it already exists.
 */
function populatedFixture() {
  const timestamps = {
    runningCreated: minutesAgo(13),
    runningUpdated: minutesAgo(1),
    duplicateQueued: minutesAgo(11),
    queuedWaiting: minutesAgo(2),
    succeeded: minutesAgo(41),
    failed: minutesAgo(88),
    timedOut: minutesAgo(120),
    silentError: minutesAgo(52),
    opencodeSucceeded: minutesAgo(140),
    olderSucceeded: minutesAgo(165),
    olderFailed: minutesAgo(180),
  };
  const runs = [
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.running,
      issue: E2E_ITEM_NUMBERS.duplicateDispatch,
      pipeline: 'claude',
      state: 'running',
      createdAt: timestamps.runningCreated,
      updatedAt: timestamps.runningUpdated,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.queuedWaiting,
      issue: 9009,
      pipeline: 'claude',
      state: 'pending',
      createdAt: timestamps.queuedWaiting,
      updatedAt: timestamps.queuedWaiting,
      queue: 'queued',
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.duplicateQueued,
      issue: E2E_ITEM_NUMBERS.duplicateDispatch,
      pipeline: 'claude',
      state: 'pending',
      createdAt: timestamps.duplicateQueued,
      updatedAt: timestamps.duplicateQueued,
      queue: 'queued',
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.succeeded,
      issue: E2E_ITEM_NUMBERS.reviewRequested,
      pipeline: 'claude',
      state: 'finished',
      createdAt: minutesAgo(70),
      updatedAt: timestamps.succeeded,
      result: true,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.failed,
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      pipeline: 'claude',
      state: 'finished',
      createdAt: minutesAgo(95),
      updatedAt: timestamps.failed,
      result: false,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.timedOut,
      issue: E2E_ITEM_NUMBERS.readyForAgent,
      pipeline: 'claude',
      state: 'canceled',
      createdAt: minutesAgo(240),
      updatedAt: timestamps.timedOut,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.silentError,
      issue: E2E_ITEM_NUMBERS.silentError,
      pipeline: 'claude',
      state: 'finished',
      createdAt: minutesAgo(56),
      updatedAt: timestamps.silentError,
      result: true,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.opencodeSucceeded,
      issue: 9007,
      pipeline: 'opencode',
      state: 'finished',
      createdAt: minutesAgo(150),
      updatedAt: timestamps.opencodeSucceeded,
      result: true,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.olderSucceeded,
      issue: E2E_ITEM_NUMBERS.reviewRequested,
      pipeline: 'claude',
      state: 'finished',
      createdAt: minutesAgo(180),
      updatedAt: timestamps.olderSucceeded,
      result: true,
    }),
    runFor({
      runId: E2E_ORCHESTRATOR_RUN_IDS.olderFailed,
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      pipeline: 'opencode',
      state: 'finished',
      createdAt: minutesAgo(195),
      updatedAt: timestamps.olderFailed,
      result: false,
    }),
  ];
  const tasks = [
    taskFor({
      issue: E2E_ITEM_NUMBERS.duplicateDispatch,
      title: 'feat(console): repo filter chips',
      pipeline: 'claude',
      runCount: 2,
      activeRunId: E2E_ORCHESTRATOR_RUN_IDS.running,
      updatedAt: timestamps.runningUpdated,
    }),
    taskFor({
      issue: 9009,
      title: 'chore(deps): bump the runner base image',
      pipeline: 'claude',
      runCount: 1,
      activeRunId: E2E_ORCHESTRATOR_RUN_IDS.queuedWaiting,
      updatedAt: timestamps.queuedWaiting,
    }),
    taskFor({
      issue: E2E_ITEM_NUMBERS.reviewRequested,
      title: 'feat(console): tap-icon refresh on the queue header',
      pipeline: 'claude',
      runCount: 2,
      updatedAt: timestamps.succeeded,
    }),
    taskFor({
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      title: 'Decide the retention window for archived agent transcripts',
      pipeline: 'claude',
      runCount: 2,
      updatedAt: timestamps.failed,
    }),
    taskFor({
      issue: E2E_ITEM_NUMBERS.readyForAgent,
      title: 'feat(autoscaler): drain idle scale sets',
      pipeline: 'claude',
      runCount: 1,
      updatedAt: timestamps.timedOut,
    }),
    taskFor({
      issue: E2E_ITEM_NUMBERS.silentError,
      title: 'chore(telemetry): prune expired session docs',
      pipeline: 'claude',
      runCount: 1,
      updatedAt: timestamps.silentError,
    }),
    taskFor({
      issue: 9007,
      title: 'docs: refresh the onboarding runbook',
      pipeline: 'opencode',
      runCount: 1,
      updatedAt: timestamps.opencodeSucceeded,
    }),
  ];
  return { tasks, runs };
}

async function deleteCollection(firestore: Firestore, suffix: string) {
  const snapshot = await firestore
    .collection(`${COLLECTION_PREFIX}${suffix}`)
    .get();
  await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
}

/** Clears all broker fixture state and saved settings in the hermetic emulator, including dynamic
 * E2E action runs whose ids are intentionally not known to this module. */
export async function resetE2eOrchestratorFixtures(): Promise<void> {
  const firestore = fixtureFirestore();
  await Promise.all([
    ...COLLECTIONS.map((suffix) => deleteCollection(firestore, suffix)),
    // What a test saved on Settings, with its revisions. A test that failed
    // after saving would otherwise fail its own retries.
    firestore.recursiveDelete(firestore.collection('console-settings')),
  ]);
}

export async function seedPopulatedE2eOrchestratorFixtures(
  inbox = false,
  nativeOnly = false,
): Promise<void> {
  const firestore = fixtureFirestore();
  const { tasks, runs } = populatedFixture();
  if (nativeOnly) {
    tasks.length = 0;
    runs.length = 0;
  }
  if (inbox) {
    const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const at = minutesAgo(30);
    tasks.push({
      task: { workId },
      runCount: 1,
      consecutiveLost: 0,
      updatedAt: at,
      work: {
        origin: { principal: 'user:e2e-agent-lcars-admin', channel: 'console' },
        spec: {
          title: 'Choose native decision storage',
          description: 'Implement durable storage.',
          pipeline: 'claude',
          target: { repo: REPOSITORY },
        },
      },
    });
    runs.push({
      ...runFor({
        runId: `work:${workId}/r1`,
        issue: 0,
        pipeline: 'claude',
        state: 'finished',
        createdAt: at,
        updatedAt: at,
        result: true,
      }),
      task: { workId },
      result: {
        ok: true,
        summary: 'park',
        message: 'Should native decisions use Firestore or GitHub?',
        // Deterministic summary fixture: browser evidence for rendering, not
        // evidence that a live LLM endpoint was invoked.
        humanNeededActions: [
          { text: 'Choose Firestore or GitHub for native decisions.' },
          { text: 'Reply with the storage choice to resume the agent.' },
        ],
      },
    });
    if (!nativeOnly) {
      const otherWorkId = '01J5Z3K9QX8F0N2B4V6C8D1E3H';
      tasks.push({
        task: { workId: otherWorkId },
        runCount: 1,
        consecutiveLost: 0,
        updatedAt: minutesAgo(45),
        work: {
          origin: {
            principal: 'user:e2e-agent-lcars-admin',
            channel: 'console',
          },
          spec: {
            title: 'Other repository native decision',
            description: 'An older parked conversation.',
            pipeline: 'claude',
            target: { repo: 'jlapenna/agent-lcars' },
          },
        },
      });
      runs.push({
        ...runFor({
          runId: `work:${otherWorkId}/r1`,
          issue: 0,
          pipeline: 'claude',
          state: 'finished',
          createdAt: minutesAgo(45),
          updatedAt: minutesAgo(45),
          result: true,
        }),
        task: { workId: otherWorkId },
        result: {
          ok: true,
          summary: 'park',
          message: 'Which repository policy should I use?',
        },
      });
    }
    // The human-needed GitHub anchor is deliberately represented in both
    // durable task state and the label projection, exercising deduplication.
    const githubPark = runs.find(
      (run) => run.runId === E2E_ORCHESTRATOR_RUN_IDS.failed,
    );
    if (githubPark)
      githubPark.result = {
        ok: true,
        summary: 'park',
        message: 'Which retention window?',
        humanNeededActions: [
          { text: 'Choose the retention window.' },
          { text: 'Reply with the chosen window to resume the agent.' },
        ],
      };
  }
  const anchors = nativeOnly ? [] : populatedGithubAnchorProjections();
  const batch = firestore.batch();
  for (const task of tasks) {
    batch.set(
      firestore
        .collection(`${COLLECTION_PREFIX}tasks`)
        .doc(encodeURIComponent(taskKey(task.task))),
      {
        task,
        revision: 1,
      },
    );
  }
  for (const run of runs) {
    batch.set(
      firestore
        .collection(`${COLLECTION_PREFIX}runs`)
        .doc(encodeURIComponent(run.runId)),
      run,
    );
  }
  for (const projection of anchors) {
    batch.set(
      firestore
        .collection(`${COLLECTION_PREFIX}github-anchors`)
        .doc(encodeURIComponent(taskKey(projection.anchor))),
      {
        projection,
        openUpdatedAt: projection.sourceUpdatedAt,
      },
    );
  }
  await batch.commit();
}
