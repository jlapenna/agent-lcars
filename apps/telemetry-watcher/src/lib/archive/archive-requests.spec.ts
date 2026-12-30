import { beforeEach, describe, expect, it } from 'vitest';

import { ArchiveRequests } from './archive-requests';

let now: number;
let requests: ArchiveRequests;
const ask = (sessionId: string) =>
  requests.add(
    JSON.stringify({
      sessionId,
      host: 'laforge',
      expiresAt: new Date(now + 300_000).toISOString(),
    }),
  );

beforeEach(() => {
  now = Date.parse('2027-01-01T00:00:00.000Z');
  requests = new ArchiveRequests(() => now);
});

describe('ArchiveRequests', () => {
  it('tries a session again only while it keeps changing', () => {
    ask('a');
    ask('b');
    requests.add('not a request');
    const asked = requests.due();
    expect([...asked]).toEqual(['a', 'b']);
    requests.tried(asked, now, new Set(['b']));
    expect(requests.due().size).toBe(0);
    now += 5_000;
    expect([...requests.due()]).toEqual(['b']);
    now += 300_000;
    expect(requests.due().size).toBe(0);
  });

  it('keeps a request that came while the session was uploaded', () => {
    ask('a');
    const asked = requests.due();
    const startedAt = now;
    now += 1_000;
    ask('a');
    requests.tried(asked, startedAt, new Set());
    expect([...requests.due()]).toEqual(['a']);
  });

  it('ends a wait when a request comes', async () => {
    const waited = requests.wait(10_000, () => new Promise(() => undefined));
    ask('a');
    await waited;
    expect([...requests.due()]).toEqual(['a']);
  });
});
