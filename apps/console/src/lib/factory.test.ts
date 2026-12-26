import { expect, it } from 'vitest';

import { mergeEvent, recoveryDecision } from './factory';

const head = 'a'.repeat(40);
const repo = 'example/project';
const pr = {
  merged: true,
  number: 7,
  merged_at: '2026-12-24T00:00:01Z',
  base: { ref: 'main' },
  head: { sha: head, ref: 'topic', repo: { full_name: repo } },
};
const payload = {
  action: 'closed',
  repository: { full_name: repo, default_branch: 'main' },
  pull_request: pr,
};
it('admits only same-repository default branch merges, never follow-up loops', () => {
  expect(mergeEvent(payload)?.head).toBe(head);
  for (const change of [
    { merged: false },
    { base: { ref: 'release' } },
    { head: { ...pr.head, ref: 'factory/fix-7' } },
    { head: { ...pr.head, repo: { full_name: 'guest/fork' } } },
  ]) {
    expect(
      mergeEvent({ ...payload, pull_request: { ...pr, ...change } }),
    ).toBeUndefined();
  }
});
it('waits for a verified canary and stops on any unsuccessful retry', () => {
  expect(recoveryDecision('provider-limit', 'provider', [], 3)).toBe('retry');
  expect(recoveryDecision('provider-limit', 'provider', [undefined], 3)).toBe(
    'waiting',
  );
  expect(recoveryDecision('provider-limit', 'provider', [true], 3)).toBe(
    'retry',
  );
  expect(recoveryDecision('provider-limit', 'provider', [true, false], 3)).toBe(
    'stopped',
  );
  expect(
    recoveryDecision('provider-limit', 'provider', [true, true, true], 3),
  ).toBe('recovered');
  expect(recoveryDecision('setup-failed', 'provider', [], 3)).toBe('stopped');
  expect(recoveryDecision('provider-limit', 'application', [], 3)).toBe(
    'stopped',
  );
});
