import { WORK_PARAM_TEXT_MAX_BYTES } from '@agent-lcars/dispatch-contracts';
import { WORK_ID_RE } from '@agent-lcars/orchestrator';
import type { OpenAPIV3_2 } from '@orpc/openapi';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  agentEventsContract,
  dispatchesContract,
  executorExitObservationSchema,
  GITHUB_DISPATCH_DESCRIPTION_MAX,
  itemsContract,
  runBriefSchema,
  runIntrospectionSchema,
  runsContract,
  schedulesContract,
  WORK_ID_PATTERN,
  workIdSchema,
  workReplyTextSchema,
} from './contract';
import { generateWorkOpenApi } from './openapi';

describe('WORK_ID_PATTERN', () => {
  it('is the same ULID pattern the orchestrator uses (CLI-bundle safety: no import of it here)', () => {
    expect(String(WORK_ID_PATTERN)).toBe(String(WORK_ID_RE));
    expect(workIdSchema.safeParse('01J5Z3K9QX8F0N2B4V6C8D1E3G').success).toBe(
      true,
    );
    expect(workIdSchema.safeParse('not-a-ulid').success).toBe(false);
  });
});

describe('itemsContract', () => {
  it('declares item and maintenance procedures', () => {
    expect(Object.keys(itemsContract).sort()).toEqual([
      'admitAgentRun',
      'anchorOwner',
      'cancel',
      'create',
      'get',
      'issueDispatch',
      'issueGet',
      'issueList',
      'issueOwner',
      'issueRefresh',
      'lifecycleMetrics',
      'list',
      'maintenanceTick',
      'outboxList',
      'outboxRetire',
      'recordHandoff',
      'redispatch',
      'releaseDraft',
      'releaseHandoff',
      'reply',
      'update',
    ]);
  });
});

describe('itemsContract.maintenanceTick output', () => {
  const shape = itemsContract.maintenanceTick['~orpc'].outputSchemas?.at(-1) as
    z.ZodTypeAny | undefined;
  const body = {
    lost: [],
    retried: [],
    rerouted: [],
    dispatched: [],
    reported: [],
    outboxProcessed: 0,
    outboxContinuationNeeded: false,
  };

  it('uses the actual pinned SDK output schema for strict optional recovery results', () => {
    if (shape === undefined)
      throw new Error('Expected maintenance outputSchemas entry');
    expect(shape.parse(body)).toEqual(body);
    for (const credentialRecovery of [
      { recovered: [], unresolved: [] },
      { recovered: ['completed'], unresolved: ['still-in-flight'] },
    ]) {
      expect(shape.parse({ ...body, credentialRecovery })).toEqual({
        ...body,
        credentialRecovery,
      });
    }
  });

  it('accepts aggregate credential observations while refusing identifiers and credential values', () => {
    if (!shape) throw new Error('Expected maintenance output schema');
    const jobCredentials = {
      version: 1,
      observedAt: '2026-11-05T00:00:00Z',
      configured: false,
      metadataAvailable: false,
      dependency: 'disabled',
    };
    expect(shape.parse({ ...body, jobCredentials })).toEqual({
      ...body,
      jobCredentials,
    });
    expect(
      shape.safeParse({
        ...body,
        jobCredentials: {
          ...jobCredentials,
          secret: 'private-name',
          value: 'private-value',
        },
      }).success,
    ).toBe(false);
  });

  it.each([
    { name: 'unknown top-level output', extra: { unexpected: true } },
    {
      name: 'missing recovery array',
      extra: { credentialRecovery: { recovered: [] } },
    },
    {
      name: 'nonarray recovery',
      extra: { credentialRecovery: { recovered: 'invalid', unresolved: [] } },
    },
    {
      name: 'nonstrings in recovery',
      extra: { credentialRecovery: { recovered: [], unresolved: [7] } },
    },
    {
      name: 'unknown nested recovery output',
      extra: {
        credentialRecovery: { recovered: [], unresolved: [], unexpected: true },
      },
    },
  ])(
    'rejects $name without weakening strict response validation',
    ({ extra }) => {
      if (shape === undefined)
        throw new Error('Expected maintenance outputSchemas entry');
      expect(shape.safeParse({ ...body, ...extra }).success).toBe(false);
    },
  );
});

describe('dispatchesContract.github', () => {
  it('requires an explicit GitHub anchor, spec, mode, and request id while accepting every valid GitHub body', () => {
    expect(Object.keys(dispatchesContract).sort()).toEqual([
      'github',
      'githubCancel',
      'githubRedispatch',
    ]);
    const [rawShape] = dispatchesContract.github['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    const input = {
      anchor: { repo: 'jlapenna/agent-lcars', issue: 1633 },
      spec: {
        title: 'Dispatch an anchor',
        description: 'Through Work API.',
        pipeline: 'claude',
        target: { repo: 'jlapenna/agent-lcars' },
      },
      mode: 'implement',
      requestId: 'workflow-run:123:dispatch:1633',
    };
    expect(shape?.parse(input)).toEqual({
      ...input,
      spec: { ...input.spec, priority: 'normal' },
    });
    expect(() => {
      const { requestId: _requestId, ...withoutIdempotency } = input;
      shape?.parse(withoutIdempotency);
    }).toThrow();
    expect(() => shape?.parse({ ...input, mode: 'reply' })).toThrow();
    expect(
      shape?.parse({
        ...input,
        spec: {
          ...input.spec,
          description: 'x'.repeat(GITHUB_DISPATCH_DESCRIPTION_MAX),
        },
      }),
    ).toMatchObject({
      spec: { description: 'x'.repeat(GITHUB_DISPATCH_DESCRIPTION_MAX) },
    });
    expect(
      shape?.parse({ ...input, spec: { ...input.spec, description: '' } }),
    ).toMatchObject({ spec: { description: '' } });
    expect(() =>
      shape?.parse({
        ...input,
        spec: {
          ...input.spec,
          description: 'x'.repeat(GITHUB_DISPATCH_DESCRIPTION_MAX + 1),
        },
      }),
    ).toThrow();
  });
});

describe('dispatchesContract.githubRedispatch', () => {
  it('accepts fresh run parameters without accepting a Work spec', () => {
    const [rawShape] =
      dispatchesContract.githubRedispatch['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    const input = {
      anchor: { repo: 'jlapenna/agent-lcars', issue: 1633 },
      mode: 'implement',
      context: 'deployed revision abc123',
      requestId: 'post-deploy:1633:abc123',
    };
    expect(shape?.parse(input)).toEqual(input);
    expect(() => shape?.parse({ ...input, spec: {} })).toThrow();
  });
});

describe('dispatchesContract.githubCancel', () => {
  it('takes only a GitHub anchor and an optional run fence', () => {
    const [rawShape] =
      dispatchesContract.githubCancel['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    const anchor = { repo: 'jlapenna/agent-lcars', issue: 3700 };
    expect(shape?.parse({ anchor })).toEqual({ anchor });
    const fenced = { anchor, runId: 'jlapenna/agent-lcars#3700/r3' };
    expect(shape?.parse(fenced)).toEqual(fenced);
    expect(() => shape?.parse({ anchor, mode: 'review' })).toThrow();
    expect(() =>
      shape?.parse({ anchor: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' } }),
    ).toThrow();
  });
});

describe('reply and context text', () => {
  // Retired caps: dispatch reply 8,192 and context 4,096 characters, native
  // reply 16,384. Only the runner's per-string byte budget remains.
  const fits = 'x'.repeat(WORK_PARAM_TEXT_MAX_BYTES - 2);
  const anchor = { repo: 'jlapenna/agent-lcars', issue: 1633 };

  it.each(['github', 'githubRedispatch'] as const)(
    'accepts %s reply and context up to the byte budget and refuses past it',
    (route) => {
      const [rawShape] = dispatchesContract[route]['~orpc'].inputSchemas ?? [];
      const shape = rawShape as z.ZodTypeAny | undefined;
      const input = {
        anchor,
        ...(route === 'github'
          ? {
              spec: {
                title: 'Dispatch an anchor',
                description: 'Through Work API.',
                pipeline: 'claude',
                target: { repo: 'jlapenna/agent-lcars' },
              },
            }
          : {}),
        mode: 'implement',
        requestId: 'workflow-run:123:dispatch:1633',
      };
      expect(
        shape?.parse({ ...input, reply: 'r'.repeat(65_536), context: fits }),
      ).toMatchObject({ reply: 'r'.repeat(65_536), context: fits });
      expect(() => shape?.parse({ ...input, reply: `${fits}x` })).toThrow(
        /serialized text budget/u,
      );
      expect(() => shape?.parse({ ...input, context: `${fits}x` })).toThrow(
        /serialized text budget/u,
      );
    },
  );

  it('accepts a native reply up to the byte budget and refuses past it', () => {
    expect(workReplyTextSchema.parse(fits)).toBe(fits);
    expect(workReplyTextSchema.safeParse(`${fits}x`).success).toBe(false);
    expect(workReplyTextSchema.safeParse('').success).toBe(false);
  });
});

describe('itemsContract.redispatch', () => {
  it('accepts an optional resumeSessionId and declares BAD_REQUEST', () => {
    // oRPC beta.31 exposes the zod input schema as the first element of
    // `~orpc.inputSchemas` (plural, an array) -- not a singular
    // `inputSchema` field. Statically typed as the erased `AnySchema`
    // (StandardSchemaV1), so cast back to the concrete zod type this
    // contract actually builds to call `.parse` from a test.
    const [rawShape] = itemsContract.redispatch['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    expect(shape).toBeDefined();
    const parsed = shape?.parse({
      id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
      resumeSessionId: 'sess_123',
    });
    expect(parsed).toMatchObject({ resumeSessionId: 'sess_123' });
    expect(
      shape?.parse({
        id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
      }),
    ).toEqual({ id: '01J5Z3K9QX8F0N2B4V6C8D1E3G' });
  });
});

describe('agentEventsContract', () => {
  it('takes no host from the request: the caller identity names it', () => {
    const [rawShape] =
      agentEventsContract.subscribe['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    const input = {
      sessionId: 'session-a',
      key: 'lcars:session:other',
      kinds: ['ended'],
      until: 'ended',
    };
    expect(shape?.parse(input)).toEqual(input);
    expect(shape?.safeParse({ ...input, host: 'pike' }).success).toBe(false);
    expect(
      shape?.safeParse({
        ...input,
        target: { type: 'session', sessionId: 'session-a', host: 'pike' },
      }).success,
    ).toBe(false);
  });
});

describe('agentEventsContract.reportSession', () => {
  it('takes a session kind and time, and no host', () => {
    const [rawShape] =
      agentEventsContract.reportSession['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;
    const input = {
      sessionId: 'session-a',
      kind: 'ended',
      occurredAt: '2026-11-25T12:00:00.000Z',
    };
    expect(shape?.parse(input)).toEqual(input);
    expect(shape?.safeParse({ ...input, host: 'pike' }).success).toBe(false);
    expect(shape?.safeParse({ ...input, kind: 'merged' }).success).toBe(false);
  });
});

describe('schedulesContract', () => {
  it('declares revision-checked schedule mutation procedures', () => {
    expect(Object.keys(schedulesContract).sort()).toEqual([
      'create',
      'delete',
      'disable',
      'enable',
      'get',
      'list',
      'tick',
      'update',
    ]);
  });
});

describe('runsContract', () => {
  it('declares run routes with their authentication contracts', () => {
    const paths = Object.keys(runsContract);
    expect(paths.sort()).toEqual(
      [
        'acceptSteers',
        'claim',
        'claimStatus',
        'startupPlacement',
        'placement',
        'brief',
        'introspect',
        'issueSource',
        'heartbeat',
        'exit',
        'evidence',
        'complete',
        'checkoutToken',
        'reviewerCheckoutToken',
        'submitReview',
        'parkReview',
        'resolveReviewThreads',
        'codexAuth',
        'persistCodexAuth',
        'recipeBrief',
        'jobSecrets',
        'recipeComplete',
        'invokeAgent',
        'agentRun',
      ].sort(),
    );
  });

  it('accepts only the executor identity for claim capability', () => {
    const [rawShape] = runsContract.claim['~orpc'].inputSchemas ?? [];
    const shape = rawShape as z.ZodTypeAny | undefined;

    expect(
      shape?.parse({ runner: 'autoscaler-1', placementAware: true }),
    ).toEqual({ runner: 'autoscaler-1', placementAware: true });
    expect(
      shape?.safeParse({ runner: 'autoscaler-1', placementAware: false })
        .success,
    ).toBe(false);
    expect(shape?.parse({ runner: 'autoscaler-1' })).toEqual({
      runner: 'autoscaler-1',
    });
    expect(
      shape?.safeParse({ runner: 'autoscaler-1', pipelines: ['claude'] })
        .success,
    ).toBe(false);
    expect(
      shape?.safeParse({ runner: 'autoscaler-1', unknown: true }).success,
    ).toBe(false);
  });

  it('accepts the longest legal GitHub run ID on every token-authenticated route', () => {
    const runId =
      `${'o'.repeat(39)}/${'r'.repeat(100)}` +
      `#${Number.MAX_SAFE_INTEGER}/r${Number.MAX_SAFE_INTEGER + 1}`;
    expect(runId).toHaveLength(175);

    const routes = [
      [runsContract.brief, { runId }],
      [runsContract.introspect, { runId }],
      [runsContract.heartbeat, { runId }],
      [runsContract.exit, { runId, runner: 'autoscaler-1' }],
      [runsContract.complete, { runId, outcome: 'done' }],
      [runsContract.checkoutToken, { runId }],
      [runsContract.reviewerCheckoutToken, { runId }],
      [
        runsContract.submitReview,
        {
          runId,
          commit_id: 'a'.repeat(40),
          event: 'APPROVE',
          body: 'Reviewed',
          comments: [],
        },
      ],
      [runsContract.parkReview, { runId, body: 'Blocked' }],
      [runsContract.resolveReviewThreads, { runId, threadIds: ['PRRT_1'] }],
      [runsContract.codexAuth, { runId }],
      [
        runsContract.persistCodexAuth,
        {
          runId,
          generation: '1',
          restoredSha256: 'a'.repeat(64),
          authBase64: 'YXV0aA==',
        },
      ],
    ] as const;

    for (const [route, input] of routes) {
      const [rawShape] = route['~orpc'].inputSchemas ?? [];
      const shape = rawShape as z.ZodTypeAny | undefined;
      expect(shape?.safeParse(input).success).toBe(true);
    }

    const [briefShape] = runsContract.brief['~orpc'].inputSchemas ?? [];
    expect(
      (briefShape as z.ZodTypeAny | undefined)?.safeParse({
        runId: `${runId}x`,
      }).success,
    ).toBe(false);
  });
});

describe('run introspection output', () => {
  const body = {
    version: 1,
    runId: 'octo/example#2572/r1',
    repository: 'octo/example',
    anchor: { repo: 'octo/example', issue: 2572 },
    issueUrl: 'https://github.com/octo/example/issues/2572',
    verifiedAt: '2026-10-14T03:00:00.000Z',
    validUntil: '2026-10-14T03:05:00.000Z',
  };

  it('accepts GitHub and native identities', () => {
    expect(runIntrospectionSchema.parse(body)).toEqual(body);
    const native = {
      ...body,
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      anchor: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
      issueUrl: null,
    };
    expect(runIntrospectionSchema.parse(native)).toEqual(native);
  });

  it('rejects credential fields, unbounded identities and malformed deadlines', () => {
    for (const invalid of [
      { ...body, token: 'secret' },
      { ...body, params: { context: 'private' } },
      { ...body, repository: `owner/${'r'.repeat(140)}` },
      { ...body, validUntil: 'unknown' },
      { ...body, anchor: { workId: 'not-a-work-id' } },
      { ...body, worker: null },
      { ...body, worker: { podUid: 'pod', generation: 1 } },
    ])
      expect(runIntrospectionSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('runsContract.brief resume field', () => {
  it('runBriefSchema accepts an optional resume object', () => {
    const withResume = runBriefSchema.parse({
      id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
      spec: {
        title: 't',
        description: 'd',
        pipeline: 'claude',
        target: { repo: 'octo/example' },
      },
      anchor: {
        type: 'work',
        id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
        title: 't',
        body: 'd',
        target_repo: 'octo/example',
        html_url: 'https://lcars.test/work/01J5Z3K9QX8F0N2B4V6C8D1E3G',
      },
      pipeline: 'claude',
      mode: 'implement',
      reply: '',
      replyChannel: '',
      replyPrincipal: '',
      runbook: '',
      context: '',
      attemptId: 'g1:work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      generation: 1,
      intentId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      resume: {
        sessionId: 'sess_123',
        transcriptGcsUri:
          'gs://agent-lcars-session-transcripts/runs/x/claude-code/sess_123.jsonl',
      },
    });
    expect(withResume.resume?.sessionId).toBe('sess_123');
  });

  it('accepts a GitHub issue or pull-request anchor with dispatch metadata', () => {
    const github = runBriefSchema.parse({
      anchor: {
        type: 'github',
        repo: 'octo/example',
        issue: 42,
        html_url: 'https://github.com/octo/example/issues/42',
      },
      work: {
        spec: {
          title: 'GitHub work',
          description: 'Dispatch via Work API.',
          pipeline: 'claude',
          target: { repo: 'octo/example' },
        },
      },
      pipeline: 'opencode',
      mode: 'review',
      reply: '/opencode review this',
      replyChannel: '',
      replyPrincipal: '',
      runbook: 'pr-heal',
      context: 'nightly',
      attemptId: 'g1:octo/example#42/r1',
      generation: 1,
      intentId: 'octo/example#42/r1',
    });
    expect(github.anchor.type).toBe('github');
  });
});

describe('runsContract.brief claw branch', () => {
  const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
  const spec = {
    title: 'Agent jlapenna/homelab/investigator',
    description: 'why?',
    pipeline: 'claw-investigator',
    priority: 'background',
    agent: 'jlapenna/homelab/investigator',
    sourceKey: 'adhoc:x',
  };
  const agentBrief = {
    agent: 'jlapenna/homelab/investigator',
    revision: 'a'.repeat(40),
    digest: 'b'.repeat(64),
    requireToolEvidence: true,
    message: 'why?',
    files: [],
  };
  const brief = {
    id: workId,
    spec,
    anchor: {
      type: 'work',
      id: workId,
      title: spec.title,
      body: 'why?',
      html_url: `https://lcars.test/work/${workId}`,
    },
    pipeline: 'claw-investigator',
    mode: 'claw',
    reply: '',
    replyChannel: '',
    replyPrincipal: '',
    runbook: '',
    context: '',
    attemptId: `g1:work:${workId}/r1`,
    generation: 1,
    intentId: `work:${workId}/r1`,
    claw: agentBrief,
  };

  it('carries the agent brief and no repository', () => {
    expect(runBriefSchema.parse(brief)).toEqual(brief);
  });

  it('names a harness or a mode only in the shape older launchers refuse', () => {
    const { files, ...rest } = agentBrief;
    const parses = (claw: Record<string, unknown>) =>
      runBriefSchema.safeParse({ ...brief, claw }).success;
    const versioned = (selection: Record<string, unknown>) =>
      parses({ ...rest, ...selection, definition: files });
    expect(versioned({ harness: 'claude' })).toBe(true);
    expect(versioned({ harness: 'codex', mode: 'read-only' })).toBe(true);
    expect(versioned({ mode: 'plan' })).toBe(true);
    expect(versioned({ harness: 'bash' })).toBe(false);
    expect(versioned({ mode: 'two words' })).toBe(false);
    // Never beside `files`, which a launcher from before harnesses would run.
    expect(parses({ ...agentBrief, harness: 'claude' })).toBe(false);
    expect(parses({ ...agentBrief, mode: 'plan' })).toBe(false);
    expect(parses({ ...agentBrief, definition: files })).toBe(false);
  });

  it('refuses a claw brief whose spec carries a question', () => {
    expect(
      runBriefSchema.safeParse({
        ...brief,
        spec: { ...spec, input: { question: 'why?' } },
      }).success,
    ).toBe(false);
  });

  it('refuses a claw brief without its agent brief or with another mode', () => {
    const { claw: _claw, ...withoutClaw } = brief;
    expect(runBriefSchema.safeParse(withoutClaw).success).toBe(false);
    expect(
      runBriefSchema.safeParse({ ...brief, mode: 'implement' }).success,
    ).toBe(false);
  });
});

describe('runsContract.brief crossRepo field', () => {
  it('runBriefSchema accepts an optional crossRepo boolean', () => {
    const withCrossRepo = runBriefSchema.parse({
      anchor: {
        type: 'github',
        repo: 'octo/example',
        issue: 42,
        html_url: 'https://github.com/octo/example/issues/42',
      },
      work: {
        spec: {
          title: 'GitHub work',
          description: 'Dispatch via Work API.',
          pipeline: 'claude',
          target: { repo: 'octo/example' },
        },
      },
      pipeline: 'claude',
      mode: 'implement',
      reply: '',
      replyChannel: '',
      replyPrincipal: '',
      runbook: '',
      context: '',
      attemptId: 'g1:octo/example#42/r1',
      generation: 1,
      intentId: 'octo/example#42/r1',
      crossRepo: true,
    });
    expect(withCrossRepo.crossRepo).toBe(true);

    // Omitting it entirely (every pre-#1993 caller) still parses -- it is
    // additive, not a new requirement.
    const { crossRepo: _crossRepo, ...withoutCrossRepo } = withCrossRepo;
    expect(runBriefSchema.parse(withoutCrossRepo).crossRepo).toBeUndefined();
  });
});

describe('runsContract.checkoutToken grants field', () => {
  it('accepts output with a per-owner grants array, and without one', () => {
    const [outputShape] =
      runsContract.checkoutToken['~orpc'].outputSchemas ?? [];
    const shape = outputShape as z.ZodTypeAny | undefined;

    expect(
      shape?.safeParse({
        token: 't',
        expiresAt: '2026-01-01T00:00:00.000Z',
        repository: 'jlapenna/agent-lcars',
      }).success,
    ).toBe(true);

    expect(
      shape?.safeParse({
        token: 't',
        expiresAt: '2026-01-01T00:00:00.000Z',
        repository: 'jlapenna/agent-lcars',
        grants: [
          {
            owner: 'jlapenna',
            repositories: ['agent-lcars', 'homelab'],
            token: 't-jlapenna',
            expiresAt: '2026-01-01T00:00:00.000Z',
          },
          {
            owner: 'supersprinklesracing',
            repositories: ['sprinkles'],
            token: 't-ssr',
            expiresAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }).success,
    ).toBe(true);

    // A malformed grant (missing `repositories`) is rejected, not silently
    // dropped.
    expect(
      shape?.safeParse({
        token: 't',
        expiresAt: '2026-01-01T00:00:00.000Z',
        repository: 'jlapenna/agent-lcars',
        grants: [{ owner: 'jlapenna', token: 't', expiresAt: 'x' }],
      }).success,
    ).toBe(false);
  });
});

describe('generateWorkOpenApi', () => {
  it('emits the items, dispatches, schedules, and runs REST routes with bearer and run-token security', async () => {
    const doc = (await generateWorkOpenApi()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: { securitySchemes?: Record<string, unknown> };
    };
    expect(doc.openapi).toMatch(/^3\./);
    expect(Object.keys(doc.paths).sort()).toEqual(
      [
        '/anchors/github/owner',
        '/artifacts',
        '/artifacts/{id}',
        '/claw/agents/{owner}/{repo}/{name}/runs',
        '/dispatches/github',
        '/dispatches/github/cancel',
        '/dispatches/github/redispatch',
        '/events/artifacts',
        '/events/comment-receipts',
        '/events/github',
        '/events/outline',
        '/events/outline/fallback',
        '/events/outline/observations',
        '/events/session',
        '/events/session/attention',
        '/events/session/message',
        '/events/subscriptions',
        '/events/subscriptions/{id}',
        '/handoffs',
        '/handoffs/release',
        '/interactions',
        '/issues',
        '/issues/source',
        '/issues/owner',
        '/issues/refresh',
        '/issues/dispatch',
        '/items',
        '/items/{id}',
        '/items/{id}/cancel',
        '/items/{id}/redispatch',
        '/items/{id}/release-draft',
        '/items/{id}/reply',
        '/maintenance/tick',
        '/metrics/lifecycle',
        '/outbox',
        '/outbox/{entryId}/retire',
        '/schedules',
        '/schedules/tick',
        '/schedules/{id}',
        '/schedules/{id}/disable',
        '/schedules/{id}/enable',
        '/runs/claim',
        '/runs/{runId}/artifacts',
        '/runs/{runId}/brief',
        '/runs/{runId}/introspect',
        '/runs/{runId}/issue-source',
        '/runs/{runId}/claim-status',
        '/runs/{runId}/startup-placement',
        '/runs/{runId}/heartbeat',
        '/runs/{runId}/placement',
        '/runs/{runId}/exit',
        '/runs/{runId}/evidence',
        '/runs/{runId}/complete',
        '/runs/{runId}/control/ack',
        '/runs/{runId}/checkout-token',
        '/runs/{runId}/reviewer-checkout-token',
        '/runs/{runId}/review',
        '/runs/{runId}/review-park',
        '/runs/{runId}/review-threads/resolve',
        '/runs/{runId}/job-secrets',
        '/runs/{runId}/agents/{owner}/{repo}/{name}',
        '/runs/{runId}/agent-runs/{workId}',
        '/runs/{runId}/codex-auth',
        '/runs/{runId}/recipe',
        '/workflows',
        '/workflows/{id}',
        '/workflows/{id}/cancel',
        '/inbox',
        '/inbox/item',
        '/inbox/answer',
        '/inbox/snooze',
        '/inbox/unsnooze',
        '/inbox/resolve',
        '/views',
        '/views/bridge',
        '/views/agents',
        '/views/sessions',
        '/views/sessions/{id}',
        '/views/transcript-search',
        '/views/sessions/{id}/files',
        '/views/sessions/{id}/transcript',
        '/views/shuttlebay',
        '/views/costs',
        '/views/performance',
        '/views/settings',
        '/views/tasks/{owner}/{repo}/{issue}',
      ].sort(),
    );
    expect(Object.keys(doc.paths['/items/{id}'] ?? {}).sort()).toEqual([
      'get',
      'patch',
      'put',
    ]);
    expect(doc.components.securitySchemes).toHaveProperty('bearerAuth');
    expect(doc.components.securitySchemes).toHaveProperty('runToken');
  });

  it('retains every required runId path parameter beside worker headers', async () => {
    const doc = (await generateWorkOpenApi()) as OpenAPIV3_2.OpenAPIObject;
    const operations = Object.entries(doc.paths ?? {})
      .filter(([path]) => path.includes('{runId}'))
      .flatMap(([path, item]) =>
        (['get', 'post', 'put', 'patch', 'delete'] as const).flatMap(
          (method) => {
            const operation = item?.[method];
            return operation === undefined ? [] : [{ path, method, operation }];
          },
        ),
      );
    expect(operations).toHaveLength(25);
    for (const { path, method, operation } of operations)
      expect(operation.parameters, `${method.toUpperCase()} ${path}`).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'runId',
            in: 'path',
            required: true,
          }),
        ]),
      );
    const workers = operations.filter(({ operation }) =>
      operation.security?.some(
        (scheme: Record<string, unknown>) => 'runToken' in scheme,
      ),
    );
    expect(workers).toHaveLength(21);
  });
  it('gives tick a distinct presentation: the cron tag and bearer security', async () => {
    // `tick` is a service operation guarded by the server-owned work.cron
    // scope. Its credential is therefore the same Google bearer format as
    // other Work API callers, not a GitHub workflow identity.
    const doc = (await generateWorkOpenApi()) as {
      paths: Record<
        string,
        Record<
          string,
          { tags?: string[]; security?: Record<string, unknown>[] }
        >
      >;
      components: { securitySchemes?: Record<string, unknown> };
    };
    const tick = doc.paths['/schedules/tick']?.post;
    expect(tick?.tags).toEqual(['schedules', 'cron']);
    expect(tick?.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.components.securitySchemes).not.toHaveProperty('githubOidc');
  });

  it('documents every status each route can actually answer with', async () => {
    // The failure this guards is a handler throwing a status the contract
    // never declared: it maps correctly at runtime (oRPC's
    // COMMON_ERROR_STATUSES) while the published document quietly omits
    // it, so a client generated from this file has no branch for it.
    // `redispatch` shipped exactly that way -- it re-checks the pipeline
    // grant and the target repo's control-plane membership, both 403,
    // with no FORBIDDEN in its errors map.
    const doc = (await generateWorkOpenApi()) as {
      paths: Record<
        string,
        Record<string, { responses: Record<string, unknown> }>
      >;
    };
    const statuses = Object.fromEntries(
      Object.entries(doc.paths).flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => [
          `${method.toUpperCase()} ${path}`,
          Object.keys(operation.responses).sort(),
        ]),
      ),
    );

    expect(statuses).toEqual({
      'GET /workflows': ['200', '400', '401', '403', '404', '409'],
      'PUT /workflows/{id}': ['200', '400', '401', '403', '404', '409'],
      'GET /workflows/{id}': ['200', '400', '401', '403', '404', '409'],
      'POST /workflows/{id}/cancel': ['200', '400', '401', '403', '404', '409'],

      // 201 always, replay included -- see the create meta's
      // successDescription.
      'PUT /items/{id}': ['201', '400', '403', '409'],
      'GET /items/{id}': ['200', '404'],
      'GET /items': ['200'],
      'GET /issues': ['200', '400', '403', '404', '409'],
      'GET /issues/source': ['200', '400', '403', '404', '409'],
      'GET /issues/owner': ['200', '400', '403', '404', '409'],
      'POST /issues/refresh': ['200', '400', '403', '404', '409'],
      'POST /issues/dispatch': ['200', '400', '403', '404', '409'],
      'PATCH /items/{id}': ['200', '404', '409'],
      'POST /items/{id}/cancel': ['200', '403', '404', '409'],
      'POST /claw/agents/{owner}/{repo}/{name}/runs': [
        '202',
        '403',
        '404',
        '409',
      ],
      'POST /items/{id}/redispatch': ['200', '400', '403', '404', '409'],
      'POST /items/{id}/release-draft': ['200', '403', '404', '409', '503'],
      'POST /items/{id}/reply': ['200', '403', '404', '409'],
      'POST /maintenance/tick': ['200'],
      'GET /metrics/lifecycle': ['200'],
      'GET /outbox': ['200'],
      'POST /outbox/{entryId}/retire': ['200', '409'],
      'GET /anchors/github/owner': ['200', '403'],
      'POST /dispatches/github': ['200', '400', '403', '409'],
      'POST /dispatches/github/cancel': ['200', '403', '404', '409'],
      'POST /dispatches/github/redispatch': ['200', '403', '404', '409'],
      'PUT /schedules/{id}': ['201', '400', '403', '409'],
      'GET /schedules/{id}': ['200', '404'],
      'GET /schedules': ['200'],
      'PATCH /schedules/{id}': ['200', '400', '403', '404', '409'],
      'DELETE /schedules/{id}': ['200', '403', '404', '409'],
      'POST /schedules/{id}/enable': ['200', '400', '403', '404', '409'],
      'POST /schedules/{id}/disable': ['200', '400', '403', '404', '409'],
      'POST /schedules/tick': ['200'],
      'POST /runs/claim': ['200', '401'],
      'GET /runs/{runId}/brief': ['200', '401', '409'],
      'GET /runs/{runId}/introspect': ['200', '401', '409'],
      'GET /runs/{runId}/issue-source': ['200', '401', '403', '404'],
      'GET /runs/{runId}/recipe': ['200', '401', '403', '409'],
      'POST /runs/{runId}/recipe': ['200', '401', '403', '409'],
      'POST /runs/{runId}/heartbeat': ['200', '401', '409'],
      'POST /runs/{runId}/evidence': ['200', '401'],
      'POST /runs/{runId}/startup-placement': [
        '200',
        '401',
        '403',
        '404',
        '409',
      ],
      'GET /runs/{runId}/claim-status': ['200', '401', '403', '404'],
      'POST /runs/{runId}/placement': ['200', '401', '403', '404'],
      'POST /runs/{runId}/exit': ['200', '401', '403', '404'],
      'POST /runs/{runId}/complete': ['200', '401', '409'],
      'POST /runs/{runId}/control/ack': ['200', '401'],
      'GET /runs/{runId}/job-secrets': ['200', '401', '403', '409'],
      'POST /runs/{runId}/agents/{owner}/{repo}/{name}': [
        '202',
        '401',
        '403',
        '404',
        '409',
      ],
      'GET /runs/{runId}/agent-runs/{workId}': ['200', '401', '404'],
      'GET /runs/{runId}/checkout-token': ['200', '401', '403', '409'],
      // Same shared `mintCheckoutToken` handler as `checkout-token`, so the
      // same declared answers: run token, refused App binding, claw/recipe
      // refusal, then the minted credential.
      'GET /runs/{runId}/reviewer-checkout-token': ['200', '401', '403', '409'],
      'POST /runs/{runId}/review': ['200', '401', '403', '409', '422', '502'],
      'POST /runs/{runId}/review-park': ['200', '401', '403', '409', '502'],
      'POST /runs/{runId}/review-threads/resolve': [
        '200',
        '401',
        '403',
        '409',
        '502',
      ],
      'GET /runs/{runId}/codex-auth': ['200', '401', '404', '409', '500'],
      'PUT /runs/{runId}/codex-auth': ['200', '400', '401', '409', '500'],
      // 201 always, replay included.
      'POST /events/comment-receipts': ['200', '400', '403', '409'],
      'POST /events/github': ['200', '400', '403'],
      'POST /events/outline': ['200', '403', '503'],
      'POST /events/outline/fallback': ['200', '403', '503'],
      'POST /events/outline/observations': ['200', '403'],
      'POST /events/session': ['200', '400', '403'],
      'POST /events/session/attention': ['200', '400', '403'],
      'POST /events/session/message': ['200', '400', '403'],
      'PUT /handoffs': ['200', '400', '403', '404', '409'],
      'POST /handoffs/release': ['200', '403', '409'],
      'POST /events/subscriptions': ['201', '400', '403', '409', '503'],
      'GET /events/subscriptions': ['200'],
      'DELETE /events/subscriptions/{id}': ['200', '404', '409'],
      'POST /events/artifacts': ['200', '400', '403', '409'],
      'GET /events/artifacts': ['200', '400', '403'],
      'POST /runs/{runId}/artifacts': ['200', '400', '401', '403', '409'],
      'GET /runs/{runId}/artifacts': ['200', '400', '401'],
      'POST /interactions': ['200', '400', '403', '404', '409'],
      'GET /artifacts': ['200', '400', '401', '403'],
      'GET /artifacts/{id}': ['200', '401', '403', '404'],
      'GET /inbox': ['200', '400', '401', '403', '503'],
      'GET /inbox/item': ['200', '401', '403', '404', '503'],
      'POST /inbox/answer': ['200', '400', '401', '403', '404', '409'],
      'POST /inbox/snooze': ['200', '401', '403', '404', '409', '503'],
      'POST /inbox/unsnooze': ['200', '401', '403', '503'],
      'POST /inbox/resolve': ['200', '400', '401', '403', '404', '409', '503'],
      'GET /views': ['200', '401', '403'],
      'GET /views/bridge': ['200', '400', '401', '403', '404', '503'],
      'GET /views/agents': ['200', '400', '401', '403', '404', '503'],
      'GET /views/sessions': ['200', '400', '401', '403', '404', '503'],
      'GET /views/transcript-search': [
        '200',
        '400',
        '401',
        '403',
        '404',
        '503',
      ],
      'GET /views/sessions/{id}': ['200', '400', '401', '403', '404', '503'],
      'GET /views/sessions/{id}/files': [
        '200',
        '401',
        '403',
        '404',
        '410',
        '503',
      ],
      'POST /views/sessions/{id}/transcript': [
        '200',
        '401',
        '403',
        '404',
        '503',
      ],
      'DELETE /views/sessions/{id}/transcript': [
        '200',
        '401',
        '403',
        '409',
        '503',
      ],
      'GET /views/shuttlebay': ['200', '400', '401', '403', '404', '503'],
      'GET /views/costs': ['200', '400', '401', '403', '404', '503'],
      'GET /views/performance': ['200', '400', '401', '403', '404', '503'],
      'GET /views/settings': ['200', '400', '401', '403', '404', '503'],
      'GET /views/tasks/{owner}/{repo}/{issue}': [
        '200',
        '400',
        '401',
        '403',
        '404',
        '503',
      ],
    });
  });
});

describe('generateWorkOpenApi resume additions', () => {
  it('documents 400 for redispatch', async () => {
    const doc = (await generateWorkOpenApi()) as {
      paths: Record<
        string,
        Record<string, { responses: Record<string, unknown> }>
      >;
    };
    expect(
      Object.keys(
        doc.paths['/items/{id}/redispatch']?.['post']?.responses ?? {},
      ).sort(),
    ).toEqual(['200', '400', '403', '404', '409']);
  });
});

it('validates bounded complete executor-exit partitions without accepting ambiguous or inflated cohorts', () => {
  const observation = {
    observedAt: '2026-12-31T10:00:00.000Z',
    windowSeconds: 3600,
    providers: ['claude', 'codex', 'opencode', 'agy', 'pi', 'unknown'].map(
      (pipeline) => ({ pipeline, terminal: 7, observed: 3, unknown: 4 }),
    ),
  };
  expect(executorExitObservationSchema.safeParse(observation).success).toBe(
    true,
  );
  for (const change of [
    { windowSeconds: 7200 },
    { providers: observation.providers.slice(1) },
    {
      providers: observation.providers.map((row) => ({
        ...row,
        pipeline: 'claude',
      })),
    },
    { providers: observation.providers.map((row) => ({ ...row, unknown: 5 })) },
    {
      providers: observation.providers.map((row) => ({
        ...row,
        terminal: 1000,
        observed: 1000,
        unknown: 0,
      })),
    },
  ])
    expect(
      executorExitObservationSchema.safeParse({ ...observation, ...change })
        .success,
    ).toBe(false);
});
