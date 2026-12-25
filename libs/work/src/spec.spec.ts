import {
  WORK_DESCRIPTION_MAX_BYTES,
  WORK_PAYLOAD_MAX_BYTES,
} from '@agent-lcars/dispatch-contracts';
import { describe, expect, it } from 'vitest';

import {
  clawWorkSpecSchema,
  isInternalWork,
  isSourceManagedWork,
  legacyInternalKind,
  PIPELINES,
  readStoredWorkSpec,
  STORED_PIPELINES,
  storedClawWorkSpec,
  WORK_INTERNAL_KINDS,
  type WorkOrigin,
  workOriginSchema,
  workPayloadSchema,
  workSpecSchema,
} from './spec';

const spec = {
  title: 'Add a health endpoint',
  description: 'Expose GET /healthz returning 200.',
  pipeline: 'claude',
  priority: 'normal',
  target: { repo: 'jlapenna/agent-lcars' },
};

describe('workSpecSchema', () => {
  it('defaults historical or omitted priority to normal and validates the closed vocabulary', () => {
    const { priority: _priority, ...old } = spec;
    expect(workSpecSchema.parse(old).priority).toBe('normal');
    for (const priority of ['urgent', 'normal', 'background']) {
      expect(workSpecSchema.parse({ ...old, priority }).priority).toBe(
        priority,
      );
    }
    expect(() =>
      workSpecSchema.parse({ ...old, priority: 'superurgent' }),
    ).toThrow();
  });
  it('keeps fallback opt-in, ordered and restricted to distinct alternative providers', () => {
    expect(workSpecSchema.parse(spec)).not.toHaveProperty('fallbackPipelines');
    expect(
      workSpecSchema.parse({
        ...spec,
        fallbackPipelines: ['opencode', 'codex'],
      }).fallbackPipelines,
    ).toEqual(['opencode', 'codex']);
    expect(
      workSpecSchema.parse({ ...spec, fallbackPipelines: [] })
        .fallbackPipelines,
    ).toEqual([]);
    for (const fallbackPipelines of [
      ['claude'],
      ['codex', 'codex'],
      ['gemini'],
      ['codex', 'opencode', 'claude'],
    ])
      expect(() =>
        workSpecSchema.parse({ ...spec, fallbackPipelines }),
      ).toThrow();
  });
  it('accepts a complete spec', () => {
    expect(workSpecSchema.parse(spec)).toEqual(spec);
  });

  it('requires pipeline and only knows the fleet pipelines', () => {
    expect(() =>
      workSpecSchema.parse({ ...spec, pipeline: undefined }),
    ).toThrow();
    expect(() =>
      workSpecSchema.parse({ ...spec, pipeline: 'gemini' }),
    ).toThrow();
    expect(PIPELINES).toEqual(['claude', 'codex', 'opencode', 'agy', 'pi']);
  });

  it('requires target.repo in owner/name form', () => {
    expect(() => workSpecSchema.parse({ ...spec, target: {} })).toThrow();
    expect(() =>
      workSpecSchema.parse({ ...spec, target: { repo: 'no-slash' } }),
    ).toThrow();
  });

  it('keeps an issue anchor out of the repository-only target', () => {
    expect(() =>
      workSpecSchema.parse({
        ...spec,
        target: { repo: 'jlapenna/agent-lcars', issue: 1652 },
      }),
    ).toThrow();
  });

  it('bounds the description only by its serialized byte budget', () => {
    // Two JSON quote bytes plus the characters fill the budget exactly.
    const fits = 'x'.repeat(WORK_DESCRIPTION_MAX_BYTES - 2);
    expect(
      workSpecSchema.parse({ ...spec, description: fits }).description,
    ).toBe(fits);
    expect(() =>
      workSpecSchema.parse({ ...spec, description: `${fits}x` }),
    ).toThrow(/byte serialized description budget/u);
  });

  it('keeps every within-budget description inside the Work payload budget', () => {
    const payload = workPayloadSchema.parse({
      origin: {
        principal: 'x'.repeat(128),
        channel: 'api',
        thread: 'y'.repeat(512),
      },
      spec: {
        ...spec,
        title: 'z'.repeat(256),
        description: 'x'.repeat(WORK_DESCRIPTION_MAX_BYTES - 2),
      },
    });
    expect(
      new TextEncoder().encode(JSON.stringify(payload)).length,
    ).toBeLessThanOrEqual(WORK_PAYLOAD_MAX_BYTES);
  });

  it('rejects unknown keys (strict)', () => {
    expect(() => workSpecSchema.parse({ ...spec, mode: 'review' })).toThrow();
  });
});

describe('workOriginSchema', () => {
  it('accepts the github channel', () => {
    expect(
      workOriginSchema.parse({
        principal: 'github:jlapenna',
        channel: 'github',
      }).channel,
    ).toBe('github');
  });

  it('accepts a slack origin carrying a thread address', () => {
    expect(
      workOriginSchema.parse({
        principal: 'svc:sprinkles-lcars-bot',
        channel: 'slack',
        thread: 'T0123/C0456/1788673935.123456',
      }).thread,
    ).toBe('T0123/C0456/1788673935.123456');
  });

  it('still accepts an origin with no thread', () => {
    expect(
      workOriginSchema.parse({ principal: 'user:jlapenna', channel: 'console' })
        .thread,
    ).toBeUndefined();
  });
});

describe('workPayloadSchema', () => {
  it('pairs origin with spec', () => {
    const payload = {
      origin: { principal: 'user:jlapenna', channel: 'api' },
      spec,
    };
    expect(workPayloadSchema.parse(payload)).toEqual(payload);
  });
});

describe('readStoredWorkSpec', () => {
  const base = { title: 'T', description: 'd' };

  it('reads each stored shape into title, pipeline and target repository', () => {
    expect(
      readStoredWorkSpec({
        ...base,
        pipeline: 'claude',
        target: { repo: 'octo/example' },
      }),
    ).toEqual({ title: 'T', pipeline: 'claude', repo: 'octo/example' });
    expect(
      readStoredWorkSpec({
        ...base,
        pipeline: 'goose',
        priority: 'background',
        target: { repo: 'octo/jobs' },
        jobOccurrence: 'a'.repeat(64),
      }),
    ).toEqual({ title: 'T', pipeline: 'goose', repo: 'octo/jobs' });
    expect(
      readStoredWorkSpec({
        ...base,
        pipeline: 'inbox-summary',
        priority: 'background',
        sourceKey: 'octo/example#1',
      }),
    ).toEqual({ title: 'T', pipeline: 'inbox-summary' });
    expect(readStoredWorkSpec({ ...base, ...clawSpec })).toEqual({
      title: 'Agent jlapenna/homelab/investigator',
      pipeline: 'claw-investigator',
    });
  });

  it('names every stored pipeline', () => {
    expect(STORED_PIPELINES).toEqual([
      'claude',
      'codex',
      'opencode',
      'agy',
      'pi',
      'goose',
      'inbox-summary',
      'handoff-summary',
    ]);
  });

  it('rejects a value matching no stored shape', () => {
    expect(readStoredWorkSpec({ ...base, pipeline: 'claude' })).toBeUndefined();
    expect(readStoredWorkSpec(undefined)).toBeUndefined();
  });
});

const clawSpec = {
  title: 'Agent jlapenna/homelab/investigator',
  description: 'A run of a repository-owned claw agent.',
  pipeline: 'claw-investigator',
  priority: 'background',
  agent: 'jlapenna/homelab/investigator',
  sourceKey: 'adhoc:01J5Z3K9QX8F0N2B4V6C8D1E3G',
};

describe('clawWorkSpecSchema', () => {
  const origin = { principal: 'user:jlapenna', channel: 'console' };

  it('stores a target-less background agent run', () => {
    expect(clawWorkSpecSchema.parse(clawSpec)).toEqual(clawSpec);
    expect(storedClawWorkSpec({ origin, spec: clawSpec })).toEqual(clawSpec);
  });

  it('is source-managed, so public mutation routes refuse it', () => {
    expect(isSourceManagedWork({ origin, spec: clawSpec })).toBe(true);
  });

  it.each([
    ['a target', { target: { repo: 'octo/example' } }],
    ['another priority', { priority: 'normal' }],
    ['a retired operation', { operation: 'investigate:v1' }],
    ['a non-claw pipeline', { pipeline: 'claude' }],
    // The immutable spec never holds a round's question.
    ['a question', { input: { question: 'q' } }],
  ])('rejects %s', (_name, change) => {
    expect(
      clawWorkSpecSchema.safeParse({ ...clawSpec, ...change }).success,
    ).toBe(false);
  });

  it('is never a public coding spec, and other shapes are never claw', () => {
    expect(workSpecSchema.safeParse(clawSpec).success).toBe(false);
    expect(storedClawWorkSpec({ origin, spec })).toBeUndefined();
    expect(storedClawWorkSpec(undefined)).toBeUndefined();
  });
});

describe('isInternalWork', () => {
  const spec = { title: 'Fix the flaky upload test', pipeline: 'codex' };
  const user: WorkOrigin = { principal: 'user:jlapenna', channel: 'console' };
  const scheduler: WorkOrigin = {
    principal: 'svc:job-scheduler',
    channel: 'cron',
  };

  it('is every item whose admitter recorded a kind, whatever it is called', () => {
    for (const internal of WORK_INTERNAL_KINDS) {
      expect(isInternalWork({ origin: { ...scheduler, internal } })).toBe(true);
    }
    // The first version of the marker, until the backfill converts it.
    expect(isInternalWork({ origin: { ...user, internal: true } })).toBe(true);
  });

  it('lists unmarked work, whatever its title, pipeline or principal', () => {
    const unmarked: { origin: WorkOrigin; spec: typeof spec }[] = [
      { origin: user, spec },
      { origin: user, spec: { ...spec, pipeline: 'goose' } },
      { origin: scheduler, spec: { ...spec, title: 'skill-evals · octo/app' } },
      { origin: scheduler, spec: { ...spec, title: 'Verify PR #7579' } },
      {
        origin: { principal: 'svc:inbox-summary', channel: 'console' },
        spec: { ...spec, pipeline: 'inbox-summary' },
      },
      { origin: { principal: 'svc:fleet-triage', channel: 'github' }, spec },
    ];
    expect(unmarked.filter(isInternalWork)).toEqual([]);
  });

  it('stores a known kind, or the first marker, and nothing else', () => {
    for (const internal of [...WORK_INTERNAL_KINDS, true]) {
      expect(workOriginSchema.safeParse({ ...user, internal }).success).toBe(
        true,
      );
    }
    expect(workOriginSchema.parse(user)).toEqual(user);
    for (const internal of [false, 'follow-up', '']) {
      expect(workOriginSchema.safeParse({ ...user, internal }).success).toBe(
        false,
      );
    }
  });

  it('reads the kind of an item stored with the first marker', () => {
    const kind = (principal: string, pipeline: string, title: string) =>
      legacyInternalKind({ origin: { principal }, spec: { title, pipeline } });
    const scheduled = (title: string) =>
      kind('svc:job-scheduler', 'codex', title);
    expect([
      kind('svc:inbox-summary', 'inbox-summary', 'Inbox summary: Verify PR #1'),
      kind('svc:handoff-summary', 'handoff-summary', 'Handoff summary: x'),
      kind('svc:fleet-triage', 'opencode', 'Triage octo/app#7'),
      scheduled('Verify PR #7579'),
      scheduled('Capture regression case for PR #7579'),
      scheduled('Correct verified defect in PR #7579'),
      scheduled('Investigate scheduled failure 01MAPHGNP8D1S6GHBSVPVMKY6S'),
      scheduled('skill-evals · octo/app'),
    ]).toEqual([
      'summary',
      'summary',
      'triage',
      'verification',
      'regression',
      'correction',
      'investigation',
      undefined,
    ]);
  });
});
