import { describe, expect, it } from 'vitest';

import { decisionSnoozeAnchorSchema } from './decision-snooze-contract';

describe('decisionSnoozeAnchorSchema', () => {
  const accepts = (anchor: string) =>
    decisionSnoozeAnchorSchema.safeParse({ anchor, signature: 's' }).success;

  it('accepts a GitHub item, a native work item and a waiting local session', () => {
    expect(accepts('agent/lcars#249')).toBe(true);
    expect(accepts('work:01J5Z3K9QX8F0N2B4V6C8D1E3G')).toBe(true);
    expect(accepts('session:11111111-2222-4333-8444-555555555555')).toBe(true);
    expect(accepts('session:rollout-2026-12-25T04.03.10:abc_def')).toBe(true);
  });

  it('refuses anything else', () => {
    for (const anchor of [
      'session:',
      'session:has space',
      'session:../escape',
      'work:short',
      'agent/lcars',
      '',
    ])
      expect(accepts(anchor)).toBe(false);
  });
});
