import { describe, expect, it } from 'vitest';

import { classifyPreviewStatus } from './github-stream-process';

describe('classifyPreviewStatus', () => {
  it('counts only the routine close as a reconnect', () => {
    expect(classifyPreviewStatus('Event stream closed, reconnecting.')).toBe(
      'reconnect',
    );
    expect(
      classifyPreviewStatus(
        'Event stream failed, reconnecting: connection reset by peer',
      ),
    ).toBe('error');
    expect(
      classifyPreviewStatus(
        'Could not attach the event stream, retrying: 502 Bad Gateway',
      ),
    ).toBe('error');
    expect(classifyPreviewStatus('Subscription expired')).toBe('error');
  });

  it('recognizes attachment and ignores other lines', () => {
    expect(classifyPreviewStatus('Listening for events.\n')).toBe('attached');
    expect(
      classifyPreviewStatus('Listening for events on a new subscription.'),
    ).toBe('attached');
    expect(
      classifyPreviewStatus(
        'Changes made before this point are not reported; read the current state now.',
      ),
    ).toBeUndefined();
  });
});
