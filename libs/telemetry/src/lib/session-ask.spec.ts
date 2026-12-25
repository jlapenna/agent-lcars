import { describe, expect, it } from 'vitest';

import { SESSION_ASK_MAX, sessionAsk } from './session-ask';

describe('sessionAsk', () => {
  it('keeps lines and drops terminal control text', () => {
    expect(
      sessionAsk(' \u001b[31mWhich?\u001b[0m\r\n\u001b]0;title\u0007A\u0000 '),
    ).toBe('Which?\nA');
  });

  it('bounds the text without splitting a character', () => {
    const ask = sessionAsk('😀'.repeat(SESSION_ASK_MAX + 1)) ?? '';
    expect([...ask]).toHaveLength(SESSION_ASK_MAX);
    expect(ask.endsWith('😀…')).toBe(true);
  });

  it.each([undefined, 3, '', ' \n '])('has nothing for %j', (value) => {
    expect(sessionAsk(value)).toBeUndefined();
  });
});
