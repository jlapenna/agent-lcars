import { describe, expect, it } from 'vitest';

import {
  formatHandoffAnchor,
  handoffAnchorKey,
  handoffBranchSchema,
  handoffConflictSchema,
  handoffStanding,
  parseHandoffAnchor,
  recordHandoffInputSchema,
  releaseHandoffInputSchema,
  sameHandoffRecord,
} from './handoff';

const WORK = '01JZ8Q5T7W3N4R6V8X0A2C4E6G';

describe('handoff anchors', () => {
  it('reads a GitHub anchor and a Work id, and nothing else', () => {
    expect(parseHandoffAnchor('Acme/Widget#12')).toEqual({
      kind: 'github',
      repo: 'Acme/Widget',
      issue: 12,
    });
    expect(parseHandoffAnchor(WORK)).toEqual({ kind: 'work', id: WORK });
    for (const text of ['acme/widget', 'acme/widget#0', '#12', 'a b', ''])
      expect(parseHandoffAnchor(text)).toBeUndefined();
  });

  it('keys a repository without regard to case and prints it as typed', () => {
    const anchor = parseHandoffAnchor('Acme/Widget#12')!;
    expect(handoffAnchorKey(anchor)).toBe('github:acme/widget#12');
    expect(formatHandoffAnchor(anchor)).toBe('Acme/Widget#12');
    expect(handoffAnchorKey({ kind: 'work', id: WORK })).toBe(`work:${WORK}`);
    expect(formatHandoffAnchor({ kind: 'work', id: WORK })).toBe(WORK);
  });
});

describe('handoff input', () => {
  const input = {
    anchor: { kind: 'github', repo: 'acme/widget', issue: 12 },
    to: 'fleet',
    sessionId: '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d',
  };

  it('accepts a branch and commit, and neither', () => {
    expect(recordHandoffInputSchema.safeParse(input).success).toBe(true);
    expect(
      recordHandoffInputSchema.safeParse({
        ...input,
        branch: 'feat/local-fleet-handoff',
        sha: 'a'.repeat(40),
      }).success,
    ).toBe(true);
  });

  it.each([
    ['a host', { host: 'pike' }],
    ['a short commit', { sha: 'abc1234' }],
    ['another direction', { to: 'human' }],
    ['a session id with a path in it', { sessionId: '../x' }],
  ])('refuses %s', (_name, fields) => {
    expect(
      recordHandoffInputSchema.safeParse({ ...input, ...fields }).success,
    ).toBe(false);
  });

  it.each(['main', 'feat/a-b_c.d', 'renovate/node-26.x'])(
    'accepts the branch %s',
    (branch) => {
      expect(handoffBranchSchema.safeParse(branch).success).toBe(true);
    },
  );
  it.each(['', '-x', 'a..b', 'a b', 'a~1', 'a:b', 'a/', 'a.', 'a@{1}', 'a\tb'])(
    'refuses the branch %j',
    (branch) => {
      expect(handoffBranchSchema.safeParse(branch).success).toBe(false);
    },
  );
});

describe('handoffStanding', () => {
  it('holds a release for good and a takeover while its session lives', () => {
    expect(handoffStanding('fleet', undefined)).toBe(true);
    expect(handoffStanding('fleet', 'ended')).toBe(true);
    expect(handoffStanding('session', 'live')).toBe(true);
    expect(handoffStanding('session', 'blocked')).toBe(true);
    expect(handoffStanding('session', 'idle')).toBe(true);
    expect(handoffStanding('session', 'ended')).toBe(false);
    expect(handoffStanding('session', 'stale')).toBe(false);
    expect(handoffStanding('session', undefined)).toBe(false);
  });
});

describe('replacing and releasing a record', () => {
  const SESSION = '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d';
  const anchor = { kind: 'github' as const, repo: 'acme/widget', issue: 12 };

  it('takes replace as a boolean and a release with or without its session', () => {
    const input = { anchor, to: 'session', sessionId: SESSION };
    expect(
      recordHandoffInputSchema.safeParse({ ...input, replace: true }).success,
    ).toBe(true);
    expect(
      recordHandoffInputSchema.safeParse({ ...input, replace: 'yes' }).success,
    ).toBe(false);
    expect(releaseHandoffInputSchema.safeParse({ anchor }).success).toBe(true);
    expect(
      releaseHandoffInputSchema.safeParse({ anchor, sessionId: SESSION })
        .success,
    ).toBe(true);
    expect(
      releaseHandoffInputSchema.safeParse({ anchor, force: true }).success,
    ).toBe(false);
  });

  it('names why a handoff was refused', () => {
    for (const reason of ['running', 'held', 'changed'])
      expect(handoffConflictSchema.safeParse({ reason }).success).toBe(true);
    expect(
      handoffConflictSchema.safeParse({ reason: 'held', sessionId: SESSION })
        .success,
    ).toBe(true);
    expect(handoffConflictSchema.safeParse({ reason: 'other' }).success).toBe(
      false,
    );
  });

  it('tells one write from another by who wrote it, which way and when', () => {
    const record = {
      sessionId: SESSION,
      to: 'fleet' as const,
      at: '2026-12-25T12:00:00.000Z',
    };
    expect(sameHandoffRecord(undefined, undefined)).toBe(true);
    expect(sameHandoffRecord(record, undefined)).toBe(false);
    expect(sameHandoffRecord(undefined, record)).toBe(false);
    expect(sameHandoffRecord(record, { ...record })).toBe(true);
    for (const other of [
      { sessionId: 'another' },
      { to: 'session' as const },
      { at: '2026-12-25T12:00:00.001Z' },
    ])
      expect(sameHandoffRecord(record, { ...record, ...other })).toBe(false);
  });
});
