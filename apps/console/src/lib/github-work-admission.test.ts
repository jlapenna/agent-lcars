import { MemoryStore, Orchestrator, type Run } from '@agent-lcars/orchestrator';
import type { WorkPayload } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import {
  admitGithubWork,
  cancelGithubAttempt,
  previousReviewAlternatives,
  redispatchGithubWork,
} from './github-work-admission';
import {
  initialReviewPolicy,
  readEffectiveReviewPolicy,
} from './review-policy';
const REPO = 'jlapenna/agent-lcars';
const ANCHOR = { repo: REPO, issue: 1630 };

function work(
  pipeline: 'claude' | 'codex' | 'opencode' = 'claude',
): WorkPayload {
  return {
    origin: { principal: 'github:jlapenna', channel: 'github' },
    spec: {
      title: 'Unify GitHub work admission',
      description: 'Use one server-owned admission boundary.',
      pipeline,
      target: { repo: REPO },
    },
  };
}

function fixture() {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, {
    now: () => '2026-08-31T00:00:00.000Z',
  });
  const drain = vi.fn().mockImplementation(async () => ({
    dispatched: [`${REPO}#${ANCHOR.issue}/r1`],
    reported: [],
    failed: [],
  }));
  return { store, orchestrator, drain };
}

describe('admitGithubWork', () => {
  it.each([
    'compatible',
    'intervening run',
    'changed access',
    'no archive',
    'unavailable',
    'no session',
  ] as const)(
    'preserves the Console reply and only resumes a compatible issue session (%s)',
    async (scenario) => {
      const runtime = fixture();
      const original = {
        anchor: ANCHOR,
        anchorKind: 'issue' as const,
        work: work(),
        params: { mode: 'implement' },
        requestId: 'first',
      };
      const first = await admitGithubWork(runtime, original);
      if (first.kind !== 'accepted') throw new Error('expected admission');
      await runtime.orchestrator.report(first.runId, {
        ok: true,
        summary: 'park',
      });
      const sessionDocsForRuns = vi.fn().mockImplementation(async () => {
        if (scenario === 'unavailable') return undefined;
        if (scenario === 'no session') return [];
        if (scenario === 'intervening run') {
          const other = await admitGithubWork(runtime, {
            ...original,
            requestId: 'other',
          });
          if (other.kind !== 'accepted')
            throw new Error('expected intervening admission');
          await runtime.orchestrator.report(other.runId, { ok: true });
        }
        return [
          {
            source: 'issue-agent',
            agent: 'claude-code',
            intentId: first.runId,
            sessionId: 'prior',
            transcriptGcsUri:
              scenario === 'no archive' ? undefined : 'gs://bucket/prior.jsonl',
          },
        ];
      });
      const params = {
        mode: 'reply',
        reply: 'Continue',
        ...(scenario === 'changed access' ? { crossRepo: 'true' } : {}),
      };
      const next = await admitGithubWork(
        { ...runtime, sessionDocsForRuns },
        {
          ...original,
          requestId: 'follow-up',
          expectedEffectivePipeline: 'claude',
          params,
        },
      );
      if (next.kind !== 'accepted')
        throw new Error('expected follow-up admission');
      const generation = scenario === 'intervening run' ? 3 : 2;
      expect(next.runId).toBe(`${REPO}#${ANCHOR.issue}/r${generation}`);
      expect(
        (await runtime.store.readRun(next.runId))?.sessionDecision,
      ).toEqual({
        scope: 'issue',
        reason: {
          compatible: 'resume',
          'no archive': 'missing-archive',
          'changed access': 'access-changed',
          'intervening run': 'history-changed',
          'no session': 'no-session',
          unavailable: 'telemetry-unavailable',
        }[scenario],
      });
      expect((await runtime.store.readRun(next.runId))?.params).toEqual({
        ...params,
        ...(scenario === 'compatible'
          ? {
              resumeSessionId: 'prior',
              resumeTranscriptGcsUri: 'gs://bucket/prior.jsonl',
            }
          : {}),
      });
    },
  );

  it('skips session lookup on reset and only considers the new history on the next retry', async () => {
    const sessionDocsForRuns = vi.fn().mockResolvedValue([]);
    const runtime = { ...fixture(), sessionDocsForRuns };
    const input = {
      anchor: ANCHOR,
      anchorKind: 'issue' as const,
      work: work(),
      params: { mode: 'implement' },
    };
    const first = await admitGithubWork(runtime, {
      ...input,
      requestId: 'first',
    });
    if (first.kind !== 'accepted') throw new Error('expected admission');
    await runtime.orchestrator.report(first.runId, {
      ok: true,
      summary: 'park',
    });
    const reset = await admitGithubWork(runtime, {
      ...input,
      requestId: 'reset',
      params: { mode: 'reply', reply: 'Rework', replyResumeRequested: 'false' },
    });
    if (reset.kind !== 'accepted') throw new Error('expected reset');
    expect(sessionDocsForRuns).not.toHaveBeenCalled();
    expect((await runtime.store.readRun(reset.runId))?.sessionDecision).toEqual(
      { scope: 'issue', reason: 'explicit-fresh' },
    );
    await runtime.orchestrator.report(reset.runId, {
      ok: true,
      summary: 'park',
    });
    const next = await admitGithubWork(runtime, {
      ...input,
      requestId: 'next',
    });
    expect(next.kind).toBe('accepted');
    expect(sessionDocsForRuns).toHaveBeenCalledExactlyOnceWith([reset.runId]);
  });

  it('rejects old deliveries after resume and frees an obsolete queued review for a fresh PR event', async () => {
    const runtime = fixture();
    const old = {
      anchor: ANCHOR,
      params: { mode: 'review', reviewHead: 'a'.repeat(40) },
      requestId: 'old',
      work: work(),
    };
    const admitted = await admitGithubWork(runtime, old);
    if (admitted.kind !== 'accepted') throw new Error('expected admission');
    await runtime.store.enqueueRun({
      runId: admitted.runId,
      now: '2026-08-31T00:00:00.000Z',
    });
    const cutoff = '2026-09-01T00:00:00.000Z';
    const policy = {
      ...initialReviewPolicy(),
      revision: 2,
      automaticReviewsEnabledSince: cutoff,
    };
    const reader = vi.mocked(readEffectiveReviewPolicy);
    try {
      reader.mockResolvedValue(policy);
      const fresh = {
        ...old,
        requestId: 'new',
        params: { ...old.params, reviewHead: 'b'.repeat(40) },
      };
      for (const pullRequestEventAt of [null, '2026-08-31T12:00:00.000Z']) {
        expect(
          await admitGithubWork(runtime, { ...fresh, pullRequestEventAt }),
        ).toMatchObject({ kind: 'forbidden' });
      }
      const next = await admitGithubWork(runtime, {
        ...fresh,
        pullRequestEventAt: '2026-09-01T10:00:00.000Z',
      });
      if (next.kind !== 'accepted') throw new Error('expected fresh admission');
      expect(await runtime.store.readRun(next.runId)).toMatchObject({
        params: { reviewPolicyEpoch: cutoff },
      });
      expect(await runtime.store.readRun(admitted.runId)).toMatchObject({
        state: 'canceled',
      });
    } finally {
      reader.mockImplementation(async () => initialReviewPolicy());
    }
  });
  it('authorizes only a fresh operator review label while stopped', async () => {
    vi.stubEnv('AGENT_LCARS_CODE_REVIEWS_ENABLED', 'false');
    vi.stubEnv('AGENT_LCARS_ADMIN_GITHUB_LOGINS', 'jlapenna');
    try {
      const runtime = fixture();
      const head = 'a'.repeat(40);
      const request = {
        anchor: ANCHOR,
        requestId: 'verified-label-delivery',
        params: { mode: 'review', reviewHead: head },
        work: work(),
      };
      const labelRouting = {
        mode: 'review' as const,
        trigger: 'review',
        labels: [{ name: 'review' }],
        actor: 'jlapenna',
        pullRequestDraft: false,
      };
      await expect(
        admitGithubWork(runtime, { ...request, labelRouting }),
      ).resolves.toMatchObject({ kind: 'forbidden' });

      vi.stubEnv('AGENT_LCARS_MANUAL_REVIEW_LABELS_ENABLED', 'true');
      for (const input of [
        request,
        {
          ...request,
          labelRouting: { ...labelRouting, actor: 'another-user' },
        },
        {
          ...request,
          labelRouting: { ...labelRouting, pullRequestDraft: true },
        },
        {
          ...request,
          labelRouting: {
            ...labelRouting,
            labels: [...labelRouting.labels, { name: 'status:blocked' }],
          },
        },
      ]) {
        await expect(admitGithubWork(runtime, input)).resolves.toMatchObject({
          kind: 'forbidden',
        });
      }

      expect(await runtime.store.claimPausedApproval(ANCHOR, head)).toBe(true);
      await expect(
        admitGithubWork(runtime, {
          ...request,
          requestId: 'label-during-publication',
          labelRouting,
        }),
      ).resolves.toMatchObject({ kind: 'conflict', message: 'task-busy' });
      expect(await runtime.store.listRuns(ANCHOR)).toEqual([]);
      await runtime.store.finishPausedApproval(ANCHOR, head, 10);
      const accepted = await admitGithubWork(runtime, {
        ...request,
        labelRouting,
      });
      if (accepted.kind !== 'accepted')
        throw new Error('expected review admission');
      expect(await runtime.store.readRun(accepted.runId)).toMatchObject({
        operatorReviewRequest: {
          actor: 'jlapenna',
          label: 'review',
          deliveryId: request.requestId,
          head,
        },
      });
      await expect(
        admitGithubWork(runtime, { ...request, labelRouting }),
      ).resolves.toEqual({ kind: 'duplicate', runId: accepted.runId });
      await runtime.orchestrator.report(accepted.runId, { ok: true });
      await expect(
        admitGithubWork(runtime, {
          ...request,
          requestId: 'later-label-delivery',
          labelRouting,
        }),
      ).resolves.toMatchObject({ kind: 'accepted' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('blocks review admission and redispatch while leaving implementation enabled', async () => {
    vi.stubEnv('AGENT_LCARS_CODE_REVIEWS_ENABLED', 'false');
    try {
      const runtime = fixture();
      const input = {
        anchor: ANCHOR,
        requestId: 'emergency-review-stop',
        params: { mode: 'review' },
      };
      await expect(
        admitGithubWork(runtime, { ...input, work: work() }),
      ).resolves.toMatchObject({ kind: 'forbidden' });
      await expect(
        redispatchGithubWork(runtime, {
          ...input,
          authorization: {
            grantsPrincipal: { principal: 'operator', pipelines: ['claude'] },
          },
        }),
      ).resolves.toMatchObject({ kind: 'forbidden' });
      expect(await runtime.store.listRuns(ANCHOR)).toEqual([]);
      expect(runtime.drain).not.toHaveBeenCalled();

      await expect(
        admitGithubWork(runtime, {
          ...input,
          params: { mode: 'implement' },
          work: work(),
        }),
      ).resolves.toMatchObject({ kind: 'accepted' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects an unmanaged repository even without a repository-bound caller', async () => {
    const runtime = fixture();
    const anchor = { repo: 'unmanaged/repository', issue: ANCHOR.issue };
    const payload = work();
    payload.spec.target = { repo: anchor.repo };

    await expect(
      admitGithubWork(runtime, {
        anchor,
        requestId: 'unmanaged-browser-dispatch',
        params: { mode: 'implement' },
        work: payload,
      }),
    ).resolves.toMatchObject({ kind: 'forbidden' });
    expect(await runtime.store.readTask(anchor)).toBeUndefined();
    expect(await runtime.store.listRuns(anchor)).toEqual([]);
    expect(runtime.drain).not.toHaveBeenCalled();
  });

  it.each(['implement', 'review'] as const)(
    'refuses conflicting %s label snapshots at shared admission even without interpretation',
    async (mode) => {
      const runtime = fixture();
      const namespace = mode === 'implement' ? 'agent' : 'review';
      const request = vi.spyOn(runtime.orchestrator, 'request');
      const input = (pipeline: 'claude' | 'codex') => ({
        anchor: ANCHOR,
        requestId: `conflicting-${pipeline}`,
        params: { mode },
        work: work(pipeline),
        labelRouting: {
          mode,
          trigger: `${namespace}:${pipeline}`,
          labels: [
            { name: `${namespace}:codex` },
            { name: `${namespace}:claude` },
          ],
        },
      });
      const [left, right] = await Promise.all([
        admitGithubWork(runtime, input('claude')),
        admitGithubWork(runtime, input('codex')),
      ]);
      expect(left).toEqual(right);
      expect(left).toMatchObject({
        kind: 'conflict',
        reason: 'routing-label-conflict',
        namespace,
      });
      expect(request).not.toHaveBeenCalled();
      expect(await runtime.store.readTask(ANCHOR)).toBeUndefined();
      expect(runtime.drain).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['claude', 'review'],
    ['codex', 'implement'],
  ] as const)(
    'rejects a label snapshot that disagrees with requested Work %s/%s',
    async (pipeline, mode) => {
      const runtime = fixture();
      expect(
        await admitGithubWork(runtime, {
          anchor: ANCHOR,
          requestId: 'mismatched-work',
          params: { mode },
          work: work(pipeline),
          labelRouting: {
            mode: 'implement',
            trigger: 'agent:claude',
            labels: [{ name: 'agent:claude' }],
          },
        }),
      ).toMatchObject({ kind: 'invalid' });
      expect(await runtime.store.listRuns(ANCHOR)).toEqual([]);
      expect(runtime.drain).not.toHaveBeenCalled();
    },
  );

  it('normalizes, accepts, and drains one GitHub anchor request', async () => {
    const runtime = fixture();

    await expect(
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId: 'delivery-1',
        params: { mode: 'implement' },
        work: work(),
      }),
    ).resolves.toEqual({
      kind: 'accepted',
      runId: `${REPO}#${ANCHOR.issue}/r1`,
      dispatched: true,
    });
    expect(runtime.drain).toHaveBeenCalledOnce();
  });

  it('rejects a Work target that differs from its GitHub anchor before requesting', async () => {
    const runtime = fixture();

    await expect(
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId: 'bad-target',
        params: { mode: 'implement' },
        work: {
          ...work(),
          spec: { ...work().spec, target: { repo: 'octo/example' } },
        },
      }),
    ).resolves.toMatchObject({ kind: 'invalid' });
    expect(await runtime.store.listRuns(ANCHOR)).toEqual([]);
    expect(runtime.drain).not.toHaveBeenCalled();
  });

  it('enforces signed source-repository and ordinary pipeline grants', async () => {
    const runtime = fixture();
    const authorized = {
      grantsPrincipal: {
        principal: 'github-actions:jlapenna/agent-lcars',
        pipelines: ['claude'],
      },
    };

    await expect(
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId: 'foreign-source',
        params: { mode: 'implement' },
        work: work(),
        authorization: {
          ...authorized,
          sourceRepository: 'other-org/other-repo',
        },
      }),
    ).resolves.toMatchObject({ kind: 'forbidden' });
    await expect(
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId: 'denied-pipeline',
        params: { mode: 'implement' },
        work: work('codex'),
        authorization: authorized,
      }),
    ).resolves.toMatchObject({ kind: 'forbidden' });
    expect(await runtime.store.listRuns(ANCHOR)).toEqual([]);
  });

  it('maps idempotent replays and a competing request without draining again', async () => {
    const runtime = fixture();
    const input = {
      anchor: ANCHOR,
      requestId: 'delivery-1',
      params: { mode: 'implement' },
      work: work(),
    };
    await admitGithubWork(runtime, input);

    await expect(admitGithubWork(runtime, input)).resolves.toEqual({
      kind: 'duplicate',
      runId: `${REPO}#${ANCHOR.issue}/r1`,
    });
    await expect(
      admitGithubWork(runtime, { ...input, requestId: 'delivery-2' }),
    ).resolves.toEqual({ kind: 'busy', runId: `${REPO}#${ANCHOR.issue}/r1` });
    expect(runtime.drain).toHaveBeenCalledOnce();
  });

  it('refuses a changed specification after the GitHub Task is settled', async () => {
    const runtime = fixture();
    const input = {
      anchor: ANCHOR,
      requestId: 'delivery-1',
      params: { mode: 'implement' },
      work: work(),
    };
    const first = await admitGithubWork(runtime, input);
    if (first.kind !== 'accepted') throw new Error('first admission failed');
    await runtime.orchestrator.report(first.runId, { ok: true });

    await expect(
      admitGithubWork(runtime, {
        ...input,
        requestId: 'delivery-2',
        work: work('codex'),
      }),
    ).resolves.toEqual({
      kind: 'conflict',
      message: 'GitHub Work specification is immutable once admitted',
    });
    expect(await runtime.store.listRuns(ANCHOR)).toHaveLength(1);
    expect(runtime.drain).toHaveBeenCalledOnce();
  });

  it('admits a label after the anchor text was edited, keeping the stored Work text', async () => {
    const runtime = fixture();
    const first = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'review-opened',
      params: { mode: 'review' },
      work: work(),
      workMirrorsAnchor: true,
    });
    if (first.kind !== 'accepted') throw new Error('first admission failed');
    await runtime.orchestrator.report(first.runId, { ok: true });
    const edited = {
      ...work(),
      spec: {
        ...work().spec,
        title: 'Unify GitHub work admission (edited)',
        description: 'The PR body changed after review.',
      },
    };
    const labelRouting = {
      mode: 'implement' as const,
      trigger: 'agent:claude',
      labels: [{ name: 'agent:claude' }],
      requestedAt: '2026-08-31T00:01:00.000Z',
      actor: 'jlapenna',
    };

    await expect(
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId: 'label-unmarked',
        params: { mode: 'implement' },
        work: edited,
        labelRouting,
      }),
    ).resolves.toMatchObject({ kind: 'conflict' });
    const second = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'label-applied',
      params: { mode: 'implement' },
      work: edited,
      labelRouting,
      workMirrorsAnchor: true,
    });

    expect(second).toMatchObject({ kind: 'accepted' });
    expect((await runtime.store.readTask(ANCHOR))?.task.work).toMatchObject(
      work(),
    );
  });

  it('still refuses a changed pipeline or priority when the Work mirrors its anchor', async () => {
    const runtime = fixture();
    const input = {
      anchor: ANCHOR,
      requestId: 'delivery-1',
      params: { mode: 'implement' },
      work: work(),
      workMirrorsAnchor: true,
    };
    const first = await admitGithubWork(runtime, input);
    if (first.kind !== 'accepted') throw new Error('first admission failed');
    await runtime.orchestrator.report(first.runId, { ok: true });

    for (const changed of [
      work('codex'),
      { ...work(), spec: { ...work().spec, priority: 'urgent' as const } },
    ]) {
      await expect(
        admitGithubWork(runtime, {
          ...input,
          requestId: `changed-${changed.spec.pipeline}-${String(changed.spec.priority)}`,
          work: changed,
        }),
      ).resolves.toEqual({
        kind: 'conflict',
        message: 'GitHub Work specification is immutable once admitted',
      });
    }
    expect(await runtime.store.listRuns(ANCHOR)).toHaveLength(1);
  });

  it('atomically refuses an overlapping first admission with a different immutable spec', async () => {
    const runtime = fixture();
    const request = (requestId: string, pipeline: 'claude' | 'codex') =>
      admitGithubWork(runtime, {
        anchor: ANCHOR,
        requestId,
        params: { mode: 'implement' },
        work: work(pipeline),
      });

    const [left, right] = await Promise.all([
      request('claude-first', 'claude'),
      request('codex-first', 'codex'),
    ]);
    const outcomes = [left, right];
    const accepted = outcomes.find((outcome) => outcome.kind === 'accepted');
    const conflict = outcomes.find((outcome) => outcome.kind === 'conflict');
    if (accepted === undefined || conflict === undefined) {
      throw new Error('expected one accepted admission and one conflict');
    }

    expect(conflict).toEqual({
      kind: 'conflict',
      message: 'GitHub Work specification is immutable once admitted',
    });
    const task = await runtime.store.readTask(ANCHOR);
    const run = await runtime.store.readRun(accepted.runId);
    expect(run?.pipeline).toBe((task?.task.work as WorkPayload).spec.pipeline);
    expect(await runtime.store.listRuns(ANCHOR)).toHaveLength(1);
  });
});

it.each([
  { override: undefined, expected: ['opencode'] },
  { override: [], expected: undefined },
  { override: ['claude'], expected: undefined },
])(
  'keeps the webhook fallback on a review redispatch unless overridden ($override)',
  async ({ override, expected }) => {
    const runtime = fixture();
    const first = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'webhook-review',
      params: { mode: 'review' },
      work: work('codex'),
      fallbackPipelines: ['claude', 'opencode'],
    });
    if (first.kind !== 'accepted') throw new Error('first admission failed');
    await runtime.orchestrator.report(first.runId, { ok: true });
    const review = await redispatchGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'retry-review',
      params: { mode: 'review' },
      ...(override === undefined ? {} : { fallbackPipelines: override }),
      authorization: {
        grantsPrincipal: {
          principal: 'operator',
          pipelines: ['codex', 'opencode'],
        },
      },
    });
    if (review.kind !== 'accepted') throw new Error('redispatch failed');
    const run = await runtime.store.readRun(review.runId);
    expect(run?.providerFallback?.allowedPipelines).toEqual(expected);
    expect(run?.providerFallback?.principal).toBe(
      expected === undefined ? undefined : 'operator',
    );
  },
);

it('gives a review redispatch the reviewer order after a remediation run', async () => {
  // homegit#415: a review redispatched after a remediation run had no
  // fallback and waited on claude's multi-day quota hold.
  const runtime = fixture();
  const first = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'remediation',
    params: { mode: 'implement' },
    work: work('claude'),
  });
  if (first.kind !== 'accepted') throw new Error('first admission failed');
  await runtime.orchestrator.report(first.runId, { ok: true });
  const review = await redispatchGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'review-after-remediation',
    params: { mode: 'review' },
    authorization: {
      grantsPrincipal: {
        principal: 'operator',
        pipelines: ['claude', 'codex', 'opencode'],
      },
    },
  });
  if (review.kind !== 'accepted') throw new Error('redispatch failed');
  expect(await runtime.store.readRun(review.runId)).toMatchObject({
    pipeline: 'claude',
    providerFallback: {
      principal: 'operator',
      allowedPipelines: ['codex', 'opencode'],
    },
  });
});

it('keeps the previous review primary as a fallback when redispatch uses the stored provider', async () => {
  const runtime = fixture();
  const first = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'initial-review',
    params: { mode: 'review' },
    work: work('codex'),
  });
  if (first.kind !== 'accepted') throw new Error('first admission failed');
  await runtime.orchestrator.report(first.runId, { ok: true });
  const prior = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'cross-model-review',
    params: { mode: 'review' },
    work: work('claude'),
    fallbackPipelines: ['codex'],
  });
  if (prior.kind !== 'accepted')
    throw new Error('cross-model admission failed');
  await runtime.orchestrator.report(prior.runId, { ok: true });
  const retry = await redispatchGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'retry-review',
    params: { mode: 'review' },
    authorization: {
      grantsPrincipal: {
        principal: 'operator',
        pipelines: ['codex', 'claude'],
      },
    },
  });
  if (retry.kind !== 'accepted') throw new Error('redispatch failed');
  expect(await runtime.store.readRun(retry.runId)).toMatchObject({
    pipeline: 'codex',
    providerFallback: { allowedPipelines: ['claude'] },
  });
});

it('orders review redispatch alternatives admission provider first after a round restarted on another lane', () => {
  // Admitted on claude; the restarted round ran on codex and carries the full
  // policy order in allowedPipelines. The orchestrator restarts on claude once
  // it recovers, so a redispatch must not put codex ahead of it.
  const previous = {
    params: { mode: 'review' },
    providerFallback: {
      principal: 'operator',
      allowedPipelines: ['claude', 'codex', 'opencode'],
      attemptedPipelines: ['codex'],
    },
  } as unknown as Run;
  expect(
    previousReviewAlternatives({ mode: 'review' }, previous, 'opencode', REPO),
  ).toEqual(['claude', 'codex']);
});

it('filters explicit redispatch fallback against the effective handoff provider', async () => {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(
    store,
    { now: () => '2026-08-31T00:00:00.000Z' },
    {
      pipelines: ['codex', 'opencode'],
      allowedPipelines: () => ['codex', 'opencode'],
    },
  );
  const runtime = {
    store,
    orchestrator,
    drain: vi
      .fn()
      .mockResolvedValue({ dispatched: [], reported: [], failed: [] }),
  };
  const first = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'original-provider',
    params: { mode: 'implement' },
    work: work('codex'),
  });
  if (first.kind !== 'accepted') throw new Error('first admission failed');
  await orchestrator.report(first.runId, { ok: true });
  const sessionDocsForRuns = vi.fn().mockResolvedValue([
    {
      source: 'issue-agent',
      agent: 'codex',
      intentId: first.runId,
      sessionId: 'old-provider',
      transcriptGcsUri: 'gs://bucket/codex.jsonl',
    },
  ]);
  const switched = await admitGithubWork(
    { ...runtime, sessionDocsForRuns },
    {
      anchor: ANCHOR,
      anchorKind: 'issue',
      requestId: 'switch-provider',
      params: { mode: 'implement' },
      work: work('opencode'),
      labelRouting: {
        mode: 'implement',
        trigger: 'agent:opencode',
        labels: [{ name: 'agent:opencode' }],
        actor: 'jlapenna',
        requestedAt: '2026-08-31T00:01:00.000Z',
      },
    },
  );
  if (switched.kind !== 'accepted') throw new Error('handoff failed');
  expect((await store.readRun(switched.runId))?.params).toEqual({
    mode: 'implement',
  });
  await orchestrator.report(switched.runId, { ok: true });
  const next = await redispatchGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'fallback-redispatch',
    params: { mode: 'implement' },
    fallbackPipelines: ['codex'],
    authorization: {
      grantsPrincipal: {
        principal: 'operator',
        pipelines: ['codex', 'opencode'],
      },
    },
  });
  if (next.kind !== 'accepted') throw new Error('redispatch failed');
  expect(await store.readRun(next.runId)).toMatchObject({
    pipeline: 'opencode',
    providerFallback: { allowedPipelines: ['codex'] },
  });
  const failure = await orchestrator.report(next.runId, {
    ok: false,
    summary: 'provider-limit',
  });
  expect(failure).toMatchObject({
    additionalRuns: [expect.objectContaining({ pipeline: 'codex' })],
  });
  expect((await store.readTask(ANCHOR))?.task.work).toMatchObject({
    spec: { pipeline: 'codex' },
  });
});

it('preserves an explicit reply provider after handoff while a retry follows effective intent', async () => {
  const runtime = fixture();
  const first = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'explicit-first',
    params: { mode: 'implement' },
    work: work('codex'),
  });
  if (first.kind !== 'accepted') throw new Error('first admission failed');
  await runtime.orchestrator.report(first.runId, { ok: true });
  const handoff = await runtime.orchestrator.request({
    taskId: ANCHOR,
    requestId: 'explicit-handoff',
    pipeline: 'opencode',
    labelProviderRequest: {
      requestedAt: '2026-08-31T00:01:00.000Z',
      actor: 'jlapenna',
      allowProviderChange: true,
    },
  });
  if ('refused' in handoff || handoff.run === undefined)
    throw new Error('handoff failed');
  await runtime.orchestrator.cancel(handoff.run.runId);
  const retry = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'effective-retry',
    params: { mode: 'implement' },
    work: work('codex'),
    followEffectivePipeline: true,
  });
  if (retry.kind !== 'accepted') throw new Error('retry failed');
  expect(await runtime.store.readRun(retry.runId)).toMatchObject({
    pipeline: 'opencode',
  });
  await runtime.orchestrator.cancel(retry.runId);
  const reply = await admitGithubWork(runtime, {
    anchor: ANCHOR,
    requestId: 'explicit-reply',
    params: { mode: 'reply', reply: '/codex recover' },
    work: work('codex'),
  });
  if (reply.kind !== 'accepted') throw new Error('reply failed');
  expect(await runtime.store.readRun(reply.runId)).toMatchObject({
    pipeline: 'codex',
  });
  expect((await runtime.store.readTask(ANCHOR))?.task.work).toMatchObject({
    spec: { pipeline: 'codex' },
  });
});

describe('a new-head review request and a queued review of an older head', () => {
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);
  const EVENT_AT = '2026-08-31T00:00:00.000Z';
  const newHeadReview = {
    anchor: ANCHOR,
    requestId: `pr-rereview:${ANCHOR.issue}:${NEW.slice(0, 16)}`,
    params: { mode: 'review', reviewHead: NEW },
    work: work(),
    pullRequestEventAt: EVENT_AT,
  };

  async function queued(params: Record<string, string>, requestId = 'first') {
    const runtime = fixture();
    const first = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      requestId,
      params,
      work: work(),
    });
    if (first.kind !== 'accepted') throw new Error('admission failed');
    await runtime.store.enqueueRun({ runId: first.runId, now: EVENT_AT });
    return { runtime, runId: first.runId };
  }

  const claim = (runtime: ReturnType<typeof fixture>) =>
    runtime.store.claimQueuedRun({
      pipelines: ['claude'],
      now: EVENT_AT,
      claimedBy: 'runner-1',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'hash',
    });

  it('retires the queued older-head review and admits the new head', async () => {
    const { runtime, runId } = await queued({
      mode: 'review',
      reviewHead: OLD,
    });
    const next = await admitGithubWork(runtime, newHeadReview);
    expect(next).toMatchObject({ kind: 'accepted' });
    if (next.kind !== 'accepted') throw new Error('expected admission');
    expect(next.runId).not.toBe(runId);
    const retired = await runtime.store.readRun(runId);
    expect(retired).toMatchObject({ state: 'canceled' });
    expect(JSON.stringify(retired)).toContain(
      `Superseded by a review request for ${NEW.slice(0, 12)}`,
    );
    expect(await runtime.store.readRun(next.runId)).toMatchObject({
      params: { mode: 'review', reviewHead: NEW },
    });
  });

  it('keeps a claimed older-head review', async () => {
    const { runtime, runId } = await queued({
      mode: 'review',
      reviewHead: OLD,
    });
    expect(await claim(runtime)).toMatchObject({ runId });
    await expect(admitGithubWork(runtime, newHeadReview)).resolves.toEqual({
      kind: 'busy',
      runId,
    });
  });

  it.each([
    ['implementation', { mode: 'implement' }],
    ['remediation', { mode: 'remediate' }],
    ['reply', { mode: 'reply', reply: 'please fix' }],
  ])('keeps a queued %s run', async (_label, params) => {
    const { runtime, runId } = await queued(params);
    await expect(admitGithubWork(runtime, newHeadReview)).resolves.toEqual({
      kind: 'busy',
      runId,
    });
    expect((await runtime.store.readRun(runId))?.state).not.toBe('canceled');
  });

  it('answers a replay of the same head as a duplicate', async () => {
    const { runtime, runId } = await queued(
      { mode: 'review', reviewHead: NEW },
      newHeadReview.requestId,
    );
    await expect(admitGithubWork(runtime, newHeadReview)).resolves.toEqual({
      kind: 'duplicate',
      runId,
    });
  });

  it('keeps the queued review for a request that is not a signed PR event', async () => {
    const { runtime, runId } = await queued({
      mode: 'review',
      reviewHead: OLD,
    });
    const { pullRequestEventAt: _omitted, ...sweep } = newHeadReview;
    await expect(admitGithubWork(runtime, sweep)).resolves.toEqual({
      kind: 'busy',
      runId,
    });
  });

  it.each([
    ['an event older than the queued review', '2026-08-30T23:59:00.000Z'],
    ['an event without a source clock', null],
  ])('keeps the queued review for %s', async (_label, pullRequestEventAt) => {
    const { runtime, runId } = await queued({
      mode: 'review',
      reviewHead: OLD,
    });
    await expect(
      admitGithubWork(runtime, { ...newHeadReview, pullRequestEventAt }),
    ).resolves.toEqual({ kind: 'busy', runId });
  });

  it('keeps a queued operator label review', async () => {
    const runtime = fixture();
    const admitted = await runtime.orchestrator.request({
      taskId: ANCHOR,
      requestId: 'operator-label',
      pipeline: 'claude',
      params: { mode: 'review', reviewHead: OLD },
      operatorReviewRequest: {
        actor: 'jlapenna',
        label: 'review',
        deliveryId: 'operator-label',
        head: OLD,
      },
      work: work(),
    });
    if ('refused' in admitted || admitted.run === undefined)
      throw new Error('operator review admission failed');
    const { runId } = admitted.run;
    await runtime.store.enqueueRun({ runId, now: EVENT_AT });
    await expect(admitGithubWork(runtime, newHeadReview)).resolves.toEqual({
      kind: 'busy',
      runId,
    });
  });

  it('keeps a review claimed between the refusal and the cancel', async () => {
    const { runtime, runId } = await queued({
      mode: 'review',
      reviewHead: OLD,
    });
    const cancel = runtime.orchestrator.cancelUnclaimedAttempt.bind(
      runtime.orchestrator,
    );
    vi.spyOn(runtime.orchestrator, 'cancelUnclaimedAttempt').mockImplementation(
      async (input) => {
        await claim(runtime);
        return cancel(input);
      },
    );
    await expect(admitGithubWork(runtime, newHeadReview)).resolves.toEqual({
      kind: 'busy',
      runId,
    });
    const kept = await runtime.store.readRun(runId);
    expect(kept?.state).not.toBe('canceled');
    expect(kept?.queue?.state).toBe('claimed');
  });
});

describe('cancelGithubAttempt (#3710)', () => {
  async function admitted() {
    const runtime = fixture();
    const first = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'stranded',
      params: { mode: 'review' },
      work: work('codex'),
    });
    if (first.kind !== 'accepted') throw new Error('admission failed');
    return { runtime, runId: first.runId };
  }

  it("cancels the anchor's unclaimed active attempt and allows a fresh redispatch", async () => {
    const { runtime, runId } = await admitted();
    await expect(
      cancelGithubAttempt(runtime, {
        anchor: ANCHOR,
        principal: 'operator',
        pipelines: ['codex'],
        authorization: {},
      }),
    ).resolves.toEqual({ kind: 'canceled', runId });
    expect(await runtime.store.readRun(runId)).toMatchObject({
      state: 'canceled',
    });
    expect((await runtime.store.readRun(runId))?.events.at(-1)).toMatchObject({
      intervention: { kind: 'work-api-cancel', principal: 'operator' },
    });

    const next = await redispatchGithubWork(runtime, {
      anchor: ANCHOR,
      requestId: 'after-cancel',
      params: { mode: 'review' },
      authorization: {
        grantsPrincipal: { principal: 'operator', pipelines: ['codex'] },
      },
    });
    expect(next).toMatchObject({ kind: 'accepted' });
  });

  it('refuses a claimed run, a stale run id, an unknown anchor and another repository', async () => {
    const { runtime, runId } = await admitted();
    await expect(
      cancelGithubAttempt(runtime, {
        anchor: ANCHOR,
        runId: `${REPO}#${ANCHOR.issue}/r9`,
        principal: 'operator',
        pipelines: ['codex'],
        authorization: {},
      }),
    ).resolves.toEqual({ kind: 'not-found' });
    await expect(
      cancelGithubAttempt(runtime, {
        anchor: { repo: REPO, issue: 9999 },
        principal: 'operator',
        pipelines: ['codex'],
        authorization: {},
      }),
    ).resolves.toEqual({ kind: 'not-found' });
    await expect(
      cancelGithubAttempt(runtime, {
        anchor: ANCHOR,
        principal: 'actions',
        pipelines: ['codex'],
        authorization: { sourceRepository: 'octo/other' },
      }),
    ).resolves.toMatchObject({ kind: 'forbidden' });

    await expect(
      cancelGithubAttempt(runtime, {
        anchor: ANCHOR,
        principal: 'claude-only',
        pipelines: ['claude'],
        authorization: {},
      }),
    ).resolves.toMatchObject({ kind: 'forbidden' });
    expect(await runtime.store.readRun(runId)).toMatchObject({
      state: 'pending',
    });

    await runtime.store.enqueueRun({ runId, now: '2026-08-31T00:00:00.000Z' });
    await runtime.store.claimQueuedRun({
      pipelines: ['codex'],
      now: '2026-08-31T00:00:00.000Z',
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
    });
    await expect(
      cancelGithubAttempt(runtime, {
        anchor: ANCHOR,
        runId,
        principal: 'operator',
        pipelines: ['codex'],
        authorization: {},
      }),
    ).resolves.toMatchObject({ kind: 'conflict' });
    expect(await runtime.store.readRun(runId)).toMatchObject({
      state: 'pending',
      queue: { state: 'claimed', claimedBy: 'executor' },
    });
  });
});

it.each([
  { source: 'the caller', anchorKind: 'pr' as const, stored: undefined },
  { source: 'the stored projection', anchorKind: undefined, stored: 'pr' },
  { source: 'the caller', anchorKind: 'issue' as const, stored: undefined },
])(
  'marks only pull request work for the claim order ($source: $anchorKind $stored)',
  async ({ anchorKind, stored }) => {
    const runtime = fixture();
    if (stored)
      vi.spyOn(runtime.store, 'readGithubAnchorProjection').mockResolvedValue({
        kind: stored,
      } as Awaited<ReturnType<MemoryStore['readGithubAnchorProjection']>>);
    const outcome = await admitGithubWork(runtime, {
      anchor: ANCHOR,
      ...(anchorKind && { anchorKind }),
      requestId: 'console-retry:1',
      params: { mode: 'implement' },
      work: work(),
    });
    if (outcome.kind !== 'accepted') throw new Error('expected admission');
    expect((await runtime.store.readRun(outcome.runId))?.params).toEqual(
      anchorKind === 'issue'
        ? { mode: 'implement' }
        : { mode: 'implement', pullRequestWork: 'true' },
    );
  },
);
