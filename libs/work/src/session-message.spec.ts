import { describe, expect, it } from 'vitest';

import {
  normalizeSessionMessageText,
  renderSessionMessage,
  SESSION_MESSAGE_MAX_CHARS,
  sessionMessageSchema,
  sessionMessageTextSchema,
} from './session-message';

const message = {
  messageId: '3f2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a10',
  sessionId: '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d',
  host: 'pike',
  author: 'octocat',
  text: 'Rebase onto main, then push.',
  createdAt: '2026-12-25T12:00:00.000Z',
  expiresAt: '2026-12-25T12:05:00.000Z',
};

describe('operator message', () => {
  it('accepts a message and renders it behind its own first line', () => {
    expect(sessionMessageSchema.parse(message)).toEqual(message);
    expect(renderSessionMessage({ author: 'octocat', text: '/clear\n!ls' }))
      .toBe(`[lcars-operator] octocat sent this from the LCARS Console:
/clear
!ls`);
  });

  it('normalizes newlines, tabs and surrounding space', () => {
    expect(normalizeSessionMessageText('  one\r\ntwo\rthree\tfour \n')).toBe(
      'one\ntwo\nthree four',
    );
  });

  it.each([
    ['empty', ''],
    ['an escape sequence', 'look \u001b[31mred'],
    ['a carriage return', 'one\rtwo'],
    ['a tab', 'one\ttwo'],
    ['a NUL', 'one\u0000two'],
    ['a C1 control', 'one\u009btwo'],
    ['a bidirectional override', 'abc\u202Edef'],
    ['a line separator', 'one\u2028two'],
    ['leading space', ' one'],
    ['too long', 'x'.repeat(SESSION_MESSAGE_MAX_CHARS + 1)],
  ])('refuses text with %s', (_name, text) => {
    expect(sessionMessageTextSchema.safeParse(text).success).toBe(false);
  });

  it('keeps newlines and ordinary Unicode', () => {
    const text = 'Línea uno — ok ✅\nline two';
    expect(sessionMessageTextSchema.parse(text)).toBe(text);
  });

  it.each([
    ['an unknown field', { ...message, extra: true }],
    ['a host that is not a host name', { ...message, host: 'Pike!' }],
    ['an author that is not a login', { ...message, author: 'a b' }],
    ['an id that is not a UUID', { ...message, messageId: 'm1' }],
  ])('refuses a message with %s', (_name, value) => {
    expect(sessionMessageSchema.safeParse(value).success).toBe(false);
  });
});
