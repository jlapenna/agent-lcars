import { beforeEach, describe, expect, it, vi } from 'vitest';

const publish = vi.hoisted(() => vi.fn(async () => 'id'));
const readSessionDoc = vi.hoisted(() => vi.fn());
vi.mock('./agent-event-routing', () => ({
  defaultAgentEventPublisher: { publish },
}));
vi.mock('./work-sessions', () => ({ readSessionDoc }));

import { requestTranscript } from './archive-request';

const available = (uploadedAt: string) => ({ status: 'available', uploadedAt });
let id = 0;
/** A new session each time, since one is asked for once a minute. */
const ask = async (fields: Record<string, unknown>, sessionId?: string) => {
  sessionId ??= `s${(id += 1)}`;
  readSessionDoc.mockResolvedValue({
    sessionId,
    source: 'cli',
    host: 'Laforge',
    lastActivityAt: '2027-01-01T10:00:00.000Z',
    ...fields,
  });
  return requestTranscript(sessionId);
};

beforeEach(() => {
  publish.mockReset().mockResolvedValue('id');
});

describe('requestTranscript', () => {
  it('asks the host when there is newer activity, once a minute', async () => {
    const transcriptArchive = available('2027-01-01T09:00:00.000Z');
    const asked = {
      host: 'laforge',
      uploadedAt: '2027-01-01T09:00:00.000Z',
    };
    expect(await ask({ transcriptArchive }, 'same')).toEqual(asked);
    expect(await ask({ transcriptArchive }, 'same')).toEqual(asked);
    expect(publish).toHaveBeenCalledOnce();
    const [body, attributes] = publish.mock.calls[0] as unknown as [
      Buffer,
      object,
    ];
    expect(JSON.parse(String(body))).toEqual({
      sessionId: 'same',
      host: 'laforge',
      expiresAt: expect.any(String),
    });
    expect(attributes).toEqual({ host: 'laforge', source: 'archive-request' });
    expect(await ask({})).toEqual({ host: 'laforge' });
  });

  it('does not say it asked when the last request was answered', async () => {
    await ask({}, 'answered');
    const uploadedAt = '2027-01-01T09:59:00.000Z';
    expect(
      await ask({ transcriptArchive: available(uploadedAt) }, 'answered'),
    ).toEqual({ uploadedAt });
    expect(publish).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'is archived already',
      { transcriptArchive: available('2027-01-02T00:00:00.000Z') },
    ],
    ['was deleted', { transcriptArchive: { status: 'deleted' } }],
    ['ran on a runner', { source: 'issue-agent' }],
  ])('asks nothing for a session that %s', async (_name, fields) => {
    expect((await ask(fields))?.host).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not claim to have asked when it could not', async () => {
    publish.mockRejectedValue(new Error('down'));
    expect(await ask({})).toEqual({});
  });

  it('knows an unknown session', async () => {
    readSessionDoc.mockResolvedValue(undefined);
    expect(await requestTranscript('nobody')).toBeUndefined();
  });
});
