import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SessionLivenessMark } from './session-liveness-mark';

describe('SessionLivenessMark', () => {
  it.each([
    ['permission', 'needs approval'],
    ['question', 'needs answer'],
    ['auth', 'needs sign-in'],
    ['unknown', 'blocked'],
  ] as const)('names a %s block', (reason, label) => {
    render(
      <SessionLivenessMark
        session={{ liveness: 'blocked', blocked: { reason, since: 'x' } }}
        testId="mark"
      />,
    );
    expect(screen.getByTestId('mark')).toHaveTextContent(label);
  });

  it('shows a failed turn beside the liveness it left', () => {
    render(
      <SessionLivenessMark
        session={{
          liveness: 'idle',
          stopFailure: { reason: 'rate_limit', at: 'x' },
        }}
        testId="mark"
      />,
    );
    expect(screen.getByTestId('mark')).toHaveTextContent('idle');
    expect(screen.getByTestId('mark-stop-failure')).toHaveTextContent(
      'turn failed: rate limit',
    );
  });
});
