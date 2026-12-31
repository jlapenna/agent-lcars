import { describe, expect, it } from 'vitest';

import { endsWithPark, toClawRunResult, toRunResult } from './run-result';

describe('toRunResult', () => {
  it.each([
    ['comment', false],
    ['no-op', false],
    ['pull-request', false],
    ['park', true],
  ])(
    'settles a GitHub review dispatch reporting %s as ok=%s',
    (outcome, ok) => {
      expect(
        toRunResult('octo/example', outcome, undefined, undefined, {
          issue: 7,
          mode: 'review',
        }).ok,
      ).toBe(ok);
    },
  );

  it('settles a GitHub review dispatch on its review', () => {
    expect(
      toRunResult(
        'octo/example',
        'review',
        {
          kind: 'review',
          number: 7,
          id: 9,
          url: 'https://github.com/octo/example/pull/7#pullrequestreview-9',
        },
        undefined,
        { issue: 7, mode: 'review' },
      ),
    ).toMatchObject({ ok: true, summary: 'review' });
  });

  it('carries the agent final message onto the result', () => {
    expect(
      toRunResult('octo/example', 'park', undefined, 'Which database?'),
    ).toEqual({ ok: true, summary: 'park', message: 'Which database?' });
  });

  it('omits message when the runner sent none', () => {
    expect(toRunResult('octo/example', 'park', undefined, undefined)).toEqual({
      ok: true,
      summary: 'park',
    });
  });

  it('ignores a non-string message', () => {
    expect(toRunResult('octo/example', 'park', undefined, 42)).toEqual({
      ok: true,
      summary: 'park',
    });
  });
});

const commentRef = {
  kind: 'comment',
  number: 42,
  id: 99,
  url: 'https://github.com/octo/example/issues/42#issuecomment-99',
};
const reviewRef = {
  kind: 'review',
  number: 42,
  id: 100,
  url: 'https://github.com/octo/example/pull/42#pullrequestreview-100',
};

describe('verified exact artifact references', () => {
  it.each([
    [
      'pull-request',
      { kind: 'pull-request', number: 12 },
      'https://github.com/octo/example/pull/12',
    ],
    ['comment', commentRef, commentRef.url],
    ['review', reviewRef, reviewRef.url],
    ['park', commentRef, commentRef.url],
    ['no-op', commentRef, commentRef.url],
  ])('preserves the %s artifact', (outcome, reference, url) => {
    expect(
      toRunResult('octo/example', outcome, reference, undefined, {
        issue: 42,
        mode: outcome === 'review' ? 'review' : 'reply',
      }),
    ).toEqual({
      ok: true,
      summary: outcome,
      ref: url,
    });
  });
  it('retains a partial PR and its exact blocker comment', () => {
    expect(
      toRunResult(
        'octo/example',
        'park',
        {
          kind: 'pull-request',
          number: 12,
          related: [commentRef],
        },
        undefined,
        { issue: 42, mode: 'implement' },
      ),
    ).toEqual({
      ok: true,
      summary: 'park',
      ref: 'https://github.com/octo/example/pull/12',
      relatedRefs: [commentRef.url],
    });
  });
  it.each([
    { ...commentRef, url: 'javascript:alert(1)' },
    { ...commentRef, url: 'https://evil.test/issues/42#issuecomment-99' },
    {
      ...commentRef,
      url: 'https://github.com/other/repo/issues/42#issuecomment-99',
    },
    { ...commentRef, url: 'https://github.com/octo/example/issues/42' },
    {
      ...commentRef,
      url: 'https://github.com/octo/example/issues/43#issuecomment-99',
    },
    {
      ...commentRef,
      url: 'https://github.com/octo/example/issues/42#issuecomment-100',
    },
    {
      ...reviewRef,
      url: 'https://github.com/octo/example/pull/42#issuecomment-100',
    },
    { kind: 'pull-request', number: -1 },
    { kind: 'pull-request', number: 1.5 },
    { kind: 'comment', url: commentRef.url },
  ])('does not promote a malformed or unrelated reference %j', (reference) => {
    expect(
      toRunResult('octo/example', 'comment', reference, undefined, {
        issue: 42,
        mode: 'reply',
      }).ref,
    ).toBeUndefined();
  });
  it('never promotes URLs from final text or a failed verification', () => {
    expect(
      toRunResult('octo/example', 'comment', undefined, commentRef.url).ref,
    ).toBeUndefined();
    expect(
      toRunResult('octo/example', 'verification-failed', commentRef),
    ).toEqual({ ok: false, summary: 'verification-failed' });
  });
  it('allows the REST pull-request comment permalink, preserving its exact path', () => {
    const url = 'https://github.com/octo/example/pull/42#issuecomment-99';
    expect(
      toRunResult(
        'octo/example',
        'comment',
        { ...commentRef, url },
        undefined,
        { issue: 42, mode: 'reply' },
      ).ref,
    ).toBe(url);
  });
  it('does not invent links for historical or native file results', () => {
    for (const outcome of ['comment', 'review', 'park', 'no-op']) {
      expect(toRunResult('octo/example', outcome, null)).toEqual({
        ok: true,
        summary: outcome,
      });
    }
  });
});

it('keeps the PR but omits an unrelated blocker reference', () => {
  expect(
    toRunResult(
      'octo/example',
      'park',
      {
        kind: 'pull-request',
        number: 12,
        related: [
          {
            ...commentRef,
            number: 43,
            url: 'https://github.com/octo/example/issues/43#issuecomment-99',
          },
        ],
      },
      undefined,
      { issue: 42, mode: 'implement' },
    ),
  ).toEqual({
    ok: true,
    summary: 'park',
    ref: 'https://github.com/octo/example/pull/12',
  });
});
it('omits GitHub comment metadata for native work without a GitHub anchor', () => {
  expect(
    toRunResult('octo/example', 'park', commentRef, undefined, {
      mode: 'reply',
    }),
  ).toEqual({ ok: true, summary: 'park' });
});

describe('declared native report (#2845)', () => {
  const report = { mode: 'implement', report: true };

  it('settles an opted-in report whose message is the deliverable', () => {
    expect(
      toRunResult('octo/example', 'report', null, '# Findings', report),
    ).toEqual({ ok: true, summary: 'report', message: '# Findings' });
  });

  it('never attaches a GitHub reference to a report', () => {
    expect(
      toRunResult(
        'octo/example',
        'report',
        { kind: 'pull-request', number: 12 },
        '# Findings',
        report,
      ),
    ).toEqual({ ok: true, summary: 'report', message: '# Findings' });
  });

  it('records the provider exit a settled report was recovered after', () => {
    const message =
      '> Recovered after the provider exited 124 before finishing; the content may be incomplete.\n\n# Findings';
    expect(
      toRunResult('octo/example', 'report', null, message, {
        ...report,
        recoveredAfterProviderExit: 124,
      }),
    ).toEqual({
      ok: true,
      summary: 'report',
      message,
      recoveredAfterProviderExit: 124,
    });
  });

  it('records a recovered exit only on a settled report', () => {
    for (const [outcome, message, context] of [
      ['park', 'Blocked on access', report],
      ['report', ' \n ', report],
      ['report', '# Findings', { mode: 'implement' }],
    ] as const) {
      expect(
        toRunResult('octo/example', outcome, null, message, {
          ...context,
          recoveredAfterProviderExit: 1,
        }),
      ).not.toHaveProperty('recoveredAfterProviderExit');
    }
  });

  it('refuses a report without the immutable opt-in', () => {
    for (const context of [
      undefined,
      { mode: 'implement' },
      { issue: 42, mode: 'implement' },
    ]) {
      expect(
        toRunResult('octo/example', 'report', null, '# Findings', context).ok,
      ).toBe(false);
    }
  });

  it('settles an opted-in item only as a report, park or no-op', () => {
    expect(
      toRunResult('octo/example', 'park', null, 'Blocked on access', report).ok,
    ).toBe(true);
    expect(
      toRunResult('octo/example', 'no-op', null, undefined, report).ok,
    ).toBe(true);
    for (const [outcome, reference] of [
      ['pull-request', { kind: 'pull-request', number: 12 }],
      ['merged-deliverable', { kind: 'pull-request', number: 12 }],
    ] as const) {
      expect(
        toRunResult('octo/example', outcome, reference, '# Findings', report)
          .ok,
      ).toBe(false);
    }
  });

  it('refuses a blank or missing report message', () => {
    for (const message of [undefined, '', ' \n\t ', 42]) {
      expect(
        toRunResult('octo/example', 'report', null, message, report).ok,
      ).toBe(false);
    }
  });
});

describe('toClawRunResult', () => {
  it('settles a nonblank report as the successful deliverable', () => {
    expect(toClawRunResult('report', '# Findings')).toEqual({
      ok: true,
      summary: 'report',
      message: '# Findings',
    });
  });

  it.each([
    ['runner-failed', 'openclaw exited 1'],
    ['report', ' \n '],
    ['report', undefined],
    ['pull-request', 'no repository'],
    ['park', 'needs a human'],
    ['no-op', 'nothing'],
    ['setup', 'a near miss'],
    [undefined, 'no outcome'],
  ])('settles %s as a failed attempt', (outcome, message) => {
    const result = toClawRunResult(outcome, message);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('ref');
    // Only `report`, `setup-failed`, `provider-capacity` and `runner-failed`
    // are ever stored for claw work, so a reserved summary such as `park` can never make the
    // item read parked.
    expect(result.summary).toBe('runner-failed');
  });

  it('keeps setup-failed as its own failed summary, which is never replayed', () => {
    expect(
      toClawRunResult(
        'setup-failed',
        'Claw setup failed: openclaw doctor exited 1.',
      ),
    ).toEqual({
      ok: false,
      summary: 'setup-failed',
      message: 'Claw setup failed: openclaw doctor exited 1.',
    });
  });

  it('keeps provider-capacity, so an unreachable model backend opens a capacity hold', () => {
    const message =
      "Selected model backend is unreachable: OpenClaw's model call ended in HTTP 500 from LiteLLM.";
    expect(toClawRunResult('provider-capacity', message)).toEqual({
      ok: false,
      summary: 'provider-capacity',
      message,
    });
  });

  it('keeps a long report whole for out-of-line storage', () => {
    const report = 'x'.repeat(200_000);
    expect(toClawRunResult('report', report).message).toBe(report);
  });
});

it.each([
  ['Done.\n\nPARK Release hold. Resume when approved.', true],
  ['PARK Release hold', true],
  ['Tests pass.\nPARK Resume after approval.', true],
  ['PARK Hold cleared earlier.\nPR is ready.', false],
  ['The PR is a draft.', false],
  [undefined, false],
])('reads a closing PARK line from %j', (message, parked) => {
  expect(endsWithPark(message)).toBe(parked);
});
