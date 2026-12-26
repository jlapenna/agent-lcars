// @vitest-environment node
import {
  MemoryStore,
  MODEL_CALL_LEASE_MS,
  MODEL_CALL_MAX_MS,
  Orchestrator,
} from '@agent-lcars/orchestrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { summaryTitle } from './handoff-summary-work';
import { SummaryFailure } from './human-needed-summary';
import {
  admitInboxSummary as admit,
  executeSummaries as execute,
  UPSTREAM_DEFERRAL_CEILING_MS,
} from './inbox-summary-work';
import { drainOutbox } from './orchestrator-dispatch';
import type { OrchestratorRouteDeps } from './orchestrator-routes';

const admitInboxSummary = (
  runtime: OrchestratorRouteDeps,
  input: string,
  observed = JSON.parse(input).updatedAt,
) => admit(runtime, input, { source: observed });

async function executeSummaries(
  runtime: OrchestratorRouteDeps,
  generate?: Parameters<typeof execute>[1],
) {
  await runtime.drain();
  await execute(runtime, generate);
}

function fixture() {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, {
    now: () => new Date().toISOString(),
  });
  const tokenFor = vi.fn(async () => 'unused');
  const deliverOutcomeWebhook = vi.fn();
  const runtime: OrchestratorRouteDeps = {
    store,
    orchestrator,
    drain: () =>
      drainOutbox({
        store,
        orchestrator,
        tokens: { tokenFor },
        deliverOutcomeWebhook,
      }),
  };
  return { runtime, tokenFor, deliverOutcomeWebhook };
}
const context = (revision: string, number = 1) =>
  JSON.stringify({
    repo: 'owner/repo',
    number,
    updatedAt: `2026-10-25T00:00:0${revision.charCodeAt(0) - 97}.000Z`,
    revision,
    latestComment: `Choose ${revision}`,
  });

beforeEach(() => {
  vi.stubEnv(
    'AGENT_LCARS_HANDOFF_SUMMARY_URL',
    'https://summary.example.test/v1/chat/completions',
  );
  vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_API_KEY', 'test-only-key');
  vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_MODEL', 'small-summary-model');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Inbox summaries through Work', () => {
  it('does not drain unrelated outcomes while rendering or break maintenance on invalid optional configuration', async () => {
    const { runtime } = fixture();
    const drain = vi.spyOn(runtime, 'drain');
    await admitInboxSummary(runtime, context('a'));
    expect(drain).not.toHaveBeenCalled();
    vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_MODEL', '');
    await expect(execute(runtime)).resolves.toBeUndefined();
    expect(drain).not.toHaveBeenCalled();
  });

  it('writes nothing when a render shows unchanged cards again', async () => {
    const { runtime } = fixture();
    const render = (at: string) =>
      Promise.all(
        [1, 2, 3].map((number) =>
          admitInboxSummary(runtime, context('a', number), at),
        ),
      );
    await render('2026-10-25T00:00:00.000Z');

    const called = new Set<string>();
    const { store } = runtime;
    const orchestrator = vi.spyOn(runtime.orchestrator, 'request');
    runtime.store = new Proxy(store, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        called.add(String(name));
        return value.bind(target);
      },
    });
    // Waiting for its summary, then settled: neither state needs a write.
    expect(await render('2026-10-25T00:01:00.000Z')).toEqual(
      Array(3).fill({ pending: true }),
    );
    expect([...called].sort()).toEqual([
      'readRun',
      'readSourceWorkId',
      'readTask',
    ]);
    expect(orchestrator).not.toHaveBeenCalled();

    runtime.store = store;
    await executeSummaries(runtime, async () => 'Choose a.');
    orchestrator.mockClear();
    expect(await render('2026-10-25T00:02:00.000Z')).toEqual(
      Array(3).fill({ pending: false, description: 'Choose a.' }),
    );
    expect(orchestrator).not.toHaveBeenCalled();

    // A changed input is still admitted.
    await admitInboxSummary(runtime, context('b'), '2026-10-25T00:03:00.000Z');
    expect(orchestrator).toHaveBeenCalledTimes(1);
  });

  it('limits maintenance inference to one item and the remaining HTTP budget', async () => {
    vi.useFakeTimers();
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a', 1));
    await admitInboxSummary(runtime, context('a', 2));
    await runtime.drain();
    const generate = vi.fn(async () => 'Choose a.');
    const deadline = Date.now() + 20_000;
    await execute(runtime, generate, deadline);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(expect.any(String), 15_000);
    // A spent request budget leaves queued work for a later tick, without
    // consuming an attempt or requiring post-response CPU to make progress.
    vi.setSystemTime(deadline);
    await execute(runtime, generate, deadline);
    expect(generate).toHaveBeenCalledTimes(1);
    await execute(runtime, generate, Date.now() + 45_000);
    expect(generate).toHaveBeenCalledTimes(2);
    // A maintenance tick keeps its five-second settlement headroom even when
    // the background budget is larger.
    expect(generate).toHaveBeenLastCalledWith(expect.any(String), 40_000);
  });

  it('preserves the same queued attempt when claiming exhausts the request budget', async () => {
    vi.useFakeTimers();
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    await runtime.drain();
    const [queued] = await runtime.store.listQueuedRuns();
    const deadline = Date.now() + 20_000;
    const claim = runtime.store.claimQueuedRun.bind(runtime.store);
    vi.spyOn(runtime.store, 'claimQueuedRun').mockImplementationOnce(
      async (input) => {
        const run = await claim(input);
        vi.setSystemTime(deadline);
        return run;
      },
    );
    const generate = vi.fn(async () => 'Choose a.');
    await execute(runtime, generate, deadline);
    expect(generate).not.toHaveBeenCalled();
    expect(await runtime.store.listQueuedRuns()).toMatchObject([
      { runId: queued?.runId, revisionAttempt: queued?.revisionAttempt },
    ]);
    await execute(runtime, generate, Date.now() + 45_000);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
      description: 'Choose a.',
    });
  });

  it('persists the current reading aid without sending an outcome notification', async () => {
    const { runtime, tokenFor, deliverOutcomeWebhook } = fixture();
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: true,
    });
    const generate = vi.fn(async () => 'Choose a.');
    await executeSummaries(runtime, generate);
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
      description: 'Choose a.',
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(expect.any(String), 120_000);
    await runtime.drain();
    expect(tokenFor).not.toHaveBeenCalled();
    expect(deliverOutcomeWebhook).not.toHaveBeenCalled();
  });

  it('keeps only the newest queued input and never publishes the active obsolete result', async () => {
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    let finish!: (value: string) => void;
    const generate = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue('Choose c.');
    const running = executeSummaries(runtime, generate);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    await admitInboxSummary(runtime, context('b'));
    await admitInboxSummary(runtime, context('c'));
    finish('Obsolete a.');
    await running;
    await executeSummaries(runtime, generate);
    expect(
      generate.mock.calls.map(([input]) => JSON.parse(input).revision),
    ).toEqual(['a', 'c']);
    expect(await admitInboxSummary(runtime, context('c'))).toEqual({
      pending: false,
      description: 'Choose c.',
    });
    expect(
      (await admitInboxSummary(runtime, context('b'))).description,
    ).toBeUndefined();
    expect((await admitInboxSummary(runtime, context('c'))).description).toBe(
      'Choose c.',
    );
  });

  it('does not replace a newer result with a late older snapshot never previously seen', async () => {
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('c'));
    const generate = vi.fn(async () => 'Choose c.');
    await executeSummaries(runtime, generate);
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
    });
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    expect((await admitInboxSummary(runtime, context('c'))).description).toBe(
      'Choose c.',
    );
  });

  it('handles A to B to A without rerunning unchanged snapshots or accepting a delayed B', async () => {
    const { runtime } = fixture();
    const a = context('a');
    const b = JSON.stringify({ ...JSON.parse(a), latestComment: 'Choose b' });
    const generate = vi.fn(
      async (input: string) => JSON.parse(input).latestComment,
    );
    const times = [0, 1, 2, 3].map(
      (second) => `2026-10-25T01:00:0${second}.000Z`,
    );
    await admitInboxSummary(runtime, a, times[0]);
    await executeSummaries(runtime, generate);
    expect(
      (await admitInboxSummary(runtime, b, times[0])).description,
    ).toBeUndefined();
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    await admitInboxSummary(runtime, b, times[1]);
    await executeSummaries(runtime, generate);
    await admitInboxSummary(runtime, a, times[2]);
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(3);
    expect((await admitInboxSummary(runtime, a, times[3])).description).toBe(
      'Choose a',
    );
    expect(
      (await admitInboxSummary(runtime, b, times[1])).description,
    ).toBeUndefined();
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it('frees the slots of claimants that die mid-call once the call cap and margin pass', async () => {
    vi.useFakeTimers();
    const { runtime } = fixture();
    for (let number = 1; number <= 4; number++)
      await admitInboxSummary(runtime, context('a', number));
    const died = vi.fn(() => new Promise<string>(() => undefined));
    for (let worker = 0; worker < 3; worker++)
      void executeSummaries(runtime, died);
    await vi.waitFor(() => expect(died).toHaveBeenCalledTimes(3));
    const next = vi.fn(async () => 'Choose a.');
    await executeSummaries(runtime, next);
    expect(next).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + MODEL_CALL_LEASE_MS);
    const swept = await runtime.orchestrator.sweepExpired();
    expect(swept.lost).toHaveLength(3);
    expect(swept.retried).toHaveLength(3);
    await executeSummaries(runtime, next);
    expect(next).toHaveBeenCalledTimes(4);
  });

  it('keeps the claim of a call that uses its whole cap', async () => {
    vi.useFakeTimers();
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    let finish: (value: string) => void = () => undefined;
    const slow = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const pass = executeSummaries(runtime, slow);
    await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());

    vi.setSystemTime(Date.now() + MODEL_CALL_MAX_MS);
    expect((await runtime.orchestrator.sweepExpired()).lost).toEqual([]);
    const second = vi.fn(async () => 'Claimed twice.');
    await executeSummaries(runtime, second);
    expect(second).not.toHaveBeenCalled();

    finish('Choose a.');
    await pass;
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
      description: 'Choose a.',
    });
  });

  it('enforces the shared claim limit across concurrent executors and recovers queued work', async () => {
    const { runtime } = fixture();
    for (let number = 1; number <= 5; number++)
      await admitInboxSummary(runtime, context('a', number));
    const finishes: Array<(value: string) => void> = [];
    const generate = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finishes.push(resolve);
        }),
    );
    const workers = Array.from({ length: 5 }, () =>
      executeSummaries(runtime, generate),
    );
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3));
    finishes.splice(0).forEach((resolve) => resolve('Choose a.'));
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(5));
    finishes.splice(0).forEach((resolve) => resolve('Choose a.'));
    await Promise.all(workers);
    expect(await admitInboxSummary(runtime, context('a', 5))).toEqual({
      pending: false,
      description: 'Choose a.',
    });
  });

  it('names the summary after its source and keeps one linkable source key', async () => {
    const { runtime } = fixture();
    const admitted: string[] = [];
    const resolve = runtime.store.resolveSourceWorkId.bind(runtime.store);
    vi.spyOn(runtime.store, 'resolveSourceWorkId').mockImplementation(
      async (sourceKey, candidate) => {
        const workId = await resolve(sourceKey, candidate);
        admitted.push(workId);
        return workId;
      },
    );
    await admitInboxSummary(
      runtime,
      JSON.stringify({
        workId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G',
        title: 'Reconcile the parked dispatch',
        updatedAt: '2026-10-25T00:00:00.000Z',
      }),
    );
    await admitInboxSummary(
      runtime,
      JSON.stringify({
        repo: 'owner/repo',
        number: 7,
        updatedAt: '2026-10-25T00:00:00.000Z',
      }),
    );
    const specs = await Promise.all(
      admitted.map(
        async (workId) => (await runtime.store.readTask({ workId }))?.task.work,
      ),
    );
    expect(specs[0]).toMatchObject({
      origin: { principal: 'svc:inbox-summary', internal: 'summary' },
      spec: {
        title: 'Inbox summary: Reconcile the parked dispatch',
        sourceKey: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G',
      },
    });
    expect(specs[1]).toMatchObject({
      spec: { title: 'Inbox summary: owner/repo#7', sourceKey: 'owner/repo#7' },
    });
  });

  it('bounds a long source title inside the shared work title limit', () => {
    expect(
      summaryTitle('Inbox summary', '界'.repeat(400), 'owner/repo#7'),
    ).toHaveLength(256);
    expect(summaryTitle('Inbox summary', '   ', 'owner/repo#7')).toBe(
      'Inbox summary: owner/repo#7',
    );
    expect(summaryTitle('Handoff summary', undefined, 'work:a/r1')).toBe(
      'Handoff summary: work:a/r1',
    );
  });

  it('retains source fallback after finite failures instead of restarting on each render', async () => {
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    const generate = vi.fn(async () => undefined);
    await executeSummaries(runtime, generate);
    await executeSummaries(runtime, generate);
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
    });
    await executeSummaries(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it('recovers a timed-out attempt with a cached summary containing extra metadata', async () => {
    const { runtime } = fixture();
    const description = 'Investigate and resolve the failing CI checks.';
    const cached = JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({ description, pr_number: 1 }),
          },
        },
      ],
    });
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockImplementation(async () => new Response(cached));
    vi.stubGlobal('fetch', fetch);
    await admitInboxSummary(runtime, context('a'));

    await executeSummaries(runtime);
    await executeSummaries(runtime);
    await executeSummaries(runtime);

    expect(await admitInboxSummary(runtime, context('a'))).toEqual({
      pending: false,
      description,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('records a bounded reason for each failed attempt and never the source text', async () => {
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    const report = vi.spyOn(runtime.orchestrator, 'report');
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new SummaryFailure('invalid-summary'))
      .mockRejectedValueOnce(new Error('Choose a leaked into an error'))
      .mockResolvedValueOnce(undefined);
    await executeSummaries(runtime, generate);
    await executeSummaries(runtime, generate);
    await executeSummaries(runtime, generate);
    const results = report.mock.calls.map(([, result]) => result);
    expect(results).toEqual([
      { ok: false, summary: 'summary-unavailable', message: 'invalid-summary' },
      { ok: false, summary: 'summary-unavailable', message: 'internal' },
      { ok: false, summary: 'summary-unavailable', message: 'internal' },
    ]);
    expect(JSON.stringify(results)).not.toContain('Choose a');
  });

  it('defers an unavailable endpoint without spending an attempt and ends the pass', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a', 1));
    await admitInboxSummary(runtime, context('a', 2));
    await runtime.drain();
    const fetch = vi.fn(async () => new Response('down', { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    const report = vi.spyOn(runtime.orchestrator, 'report');
    await execute(runtime);
    // One probe per pass: the second queued summary is not claimed.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    const queued = await runtime.store.listQueuedRuns();
    expect(queued).toHaveLength(2);
    const deferred = queued.find((run) => run.queue?.deferredUntil);
    expect(deferred).toMatchObject({
      runId: expect.stringMatching(/\/r1$/u),
      queue: {
        state: 'queued',
        deferredUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    });
    expect(deferred?.revisionAttempt ?? 1).toBe(1);
    expect(await admitInboxSummary(runtime, context('a', 1))).toEqual({
      pending: true,
    });

    // The deferred run is skipped until its deferral passes; the other item
    // is still probed, and an outage defers it too.
    await execute(runtime);
    expect(fetch).toHaveBeenCalledTimes(2);
    await execute(runtime);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();

    // Once the route recovers, the same runs are claimed again and settle on
    // their first attempt.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const generate = vi.fn(async () => 'Choose a.');
    await execute(runtime, generate);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(report.mock.calls.map(([runId]) => runId).sort()).toEqual(
      queued.map((run) => run.runId).sort(),
    );
    expect(await runtime.store.listQueuedRuns()).toEqual([]);
    for (const number of [1, 2])
      expect(await admitInboxSummary(runtime, context('a', number))).toEqual({
        pending: false,
        description: 'Choose a.',
      });
  });

  it('settles an unavailable endpoint once the attempt is past the deferral ceiling', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 500 })),
    );
    const report = vi.spyOn(runtime.orchestrator, 'report');
    await executeSummaries(runtime);
    expect(report).not.toHaveBeenCalled();

    // Still inside the ceiling: the run defers again.
    vi.setSystemTime(Date.now() + UPSTREAM_DEFERRAL_CEILING_MS - 60_000);
    await executeSummaries(runtime);
    expect(report).not.toHaveBeenCalled();

    // Past the ceiling: the failure settles and mints the next attempt, which
    // gets its own ceiling and defers.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await executeSummaries(runtime);
    expect(report.mock.calls.map(([, result]) => result)).toEqual([
      {
        ok: false,
        summary: 'summary-unavailable',
        message: 'upstream-unavailable',
      },
    ]);
    await executeSummaries(runtime);
    expect(report).toHaveBeenCalledTimes(1);
    expect(await runtime.store.listQueuedRuns()).toMatchObject([
      {
        runId: expect.stringMatching(/\/r2$/u),
        revisionAttempt: 2,
        queue: { deferredUntil: expect.any(String) },
      },
    ]);
  });

  it.each([
    {
      reason: 'upstream-refused',
      fail: () => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response('bad key', { status: 401 })),
        );
        return undefined;
      },
    },
    {
      reason: 'invalid-summary',
      fail: () =>
        vi.fn(async () =>
          Promise.reject(new SummaryFailure('invalid-summary')),
        ),
    },
  ])(
    'settles $reason and retries it immediately within the revision budget',
    async ({ reason, fail }) => {
      const { runtime } = fixture();
      await admitInboxSummary(runtime, context('a'));
      const report = vi.spyOn(runtime.orchestrator, 'report');
      const generate = fail();
      await executeSummaries(runtime, generate);
      // The failure settles and mints its automatic retry.
      expect(await runtime.store.listQueuedRuns()).toHaveLength(0);
      await runtime.drain();
      expect(await runtime.store.listQueuedRuns()).toMatchObject([
        { runId: expect.stringMatching(/\/r2$/u), revisionAttempt: 2 },
      ]);
      await executeSummaries(runtime, generate);
      await executeSummaries(runtime, generate);
      await executeSummaries(runtime, generate);
      expect(report.mock.calls.map(([, result]) => result)).toEqual(
        Array.from({ length: 3 }, () => ({
          ok: false,
          summary: 'summary-unavailable',
          message: reason,
        })),
      );
      expect(await runtime.store.listQueuedRuns()).toEqual([]);
      expect(await admitInboxSummary(runtime, context('a'))).toEqual({
        pending: false,
      });
    },
  );

  it('replaces a deferred attempt with a revision admitted during the deferral', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new SummaryFailure('upstream-unavailable'))
      .mockImplementation(
        async (input: string) => `Choose ${JSON.parse(input).revision}.`,
      );
    await executeSummaries(runtime, generate);
    const [deferred] = await runtime.store.listQueuedRuns();
    expect(deferred?.queue?.deferredUntil).toBeDefined();
    expect(await admitInboxSummary(runtime, context('b'))).toEqual({
      pending: true,
    });
    // The obsolete deferred input never runs; the newer revision is not held
    // by the old deferral.
    expect(await runtime.store.readRun(deferred!.runId)).toMatchObject({
      state: 'canceled',
    });
    await executeSummaries(runtime, generate);
    expect(
      generate.mock.calls.map(([input]) => JSON.parse(input).revision),
    ).toEqual(['a', 'b']);
    expect(await admitInboxSummary(runtime, context('b'))).toEqual({
      pending: false,
      description: 'Choose b.',
    });
  });
  it('admits a revision that arrives while the attempt waits on an unavailable endpoint', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { runtime } = fixture();
    await admitInboxSummary(runtime, context('a'));
    const generate = vi
      .fn()
      .mockImplementationOnce(async () => {
        // The claimed attempt only records B as desired.
        expect(await admitInboxSummary(runtime, context('b'))).toEqual({
          pending: true,
        });
        throw new SummaryFailure('upstream-unavailable');
      })
      .mockImplementation(
        async (input: string) => `Choose ${JSON.parse(input).revision}.`,
      );
    const report = vi.spyOn(runtime.orchestrator, 'report');
    await executeSummaries(runtime, generate);
    expect(report).not.toHaveBeenCalled();
    // Releasing the obsolete attempt admits B at once, with no deferral; a
    // later refresh of B is a duplicate and could not do it.
    await runtime.drain();
    expect(await runtime.store.listQueuedRuns()).toMatchObject([
      { runId: expect.stringMatching(/\/r2$/u), revisionAttempt: 1 },
    ]);
    expect((await runtime.store.listQueuedRuns())[0]?.queue).toEqual({
      state: 'queued',
    });
    await executeSummaries(runtime, generate);
    expect(
      generate.mock.calls.map(([input]) => JSON.parse(input).revision),
    ).toEqual(['a', 'b']);
    expect(await admitInboxSummary(runtime, context('b'))).toEqual({
      pending: false,
      description: 'Choose b.',
    });
  });

  it('probes waiting inputs before a deferred retry across maintenance ticks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { runtime } = fixture();
    for (const number of [1, 2, 3, 4]) {
      await admitInboxSummary(runtime, context('a', number));
      vi.setSystemTime(Date.now() + 1_000);
    }
    await runtime.drain();
    const generate = vi.fn(async (input: string) => {
      void input;
      throw new SummaryFailure('upstream-unavailable');
    });
    const probed = () =>
      generate.mock.calls.map(([input]) => JSON.parse(input).number);
    // Maintenance claims one summary every five minutes.
    for (let tick = 0; tick < 6; tick++) {
      await execute(runtime, generate, Date.now() + 45_000);
      vi.setSystemTime(Date.now() + 5 * 60_000);
    }
    // The first deferral expires at minute 10, yet input 4 is probed before
    // any retry, and retries follow their eligibility order.
    expect(probed()).toEqual([1, 2, 3, 4, 1, 2]);
  });
});
