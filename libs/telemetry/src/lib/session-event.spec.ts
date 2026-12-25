import { describe, expect, it } from 'vitest';

import { livenessForSessionEvent, SESSION_EVENT_KINDS } from './session-event';

describe('livenessForSessionEvent', () => {
  it('maps every event kind to the liveness it asserts', () => {
    const expected: Record<string, string> = {
      start: 'live',
      prompt: 'live',
      tool: 'live',
      heartbeat: 'live',
      stop: 'idle',
      'stop-failed': 'idle',
      blocked: 'blocked',
      end: 'ended',
    };
    for (const kind of SESSION_EVENT_KINDS) {
      expect(livenessForSessionEvent(kind)).toBe(expected[kind]);
    }
  });
});
