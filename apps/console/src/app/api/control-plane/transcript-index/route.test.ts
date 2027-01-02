// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  audience: vi.fn(),
  verify: vi.fn(),
  index: vi.fn(),
}));
vi.mock('@/lib/work-auth', () => ({ googleIdTokenVerifier: mocks.audience }));
vi.mock('@/lib/transcript-index', () => ({ indexArchivedObject: mocks.index }));

import { POST } from './route';

const deliver = (
  attributes: Record<string, string> = {},
  headers: Record<string, string> = { authorization: 'Bearer token' },
  data = Buffer.from(
    JSON.stringify({
      customTime: '2027-01-01T20:00:00Z',
      updated: '2027-01-01T21:00:00Z',
    }),
  ).toString('base64'),
) =>
  POST(
    new Request('https://console.example/api/control-plane/transcript-index', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: {
          data,
          attributes: {
            eventType: 'OBJECT_FINALIZE',
            bucketId: 'agent-lcars-session-archive',
            objectId: 'hosts/pike/codex/s/s.jsonl',
            objectGeneration: '7',
            ...attributes,
          },
        },
      }),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AUTH_URL', 'https://console.example/');
  vi.stubEnv('PROJECT_ID', 'agent-lcars');
  mocks.audience.mockReturnValue(mocks.verify);
  mocks.verify.mockResolvedValue({
    email: 'transcript-index-push@agent-lcars.iam.gserviceaccount.com',
    emailVerified: true,
  });
  mocks.index.mockResolvedValue({ outcome: 'indexed' });
});

describe('POST /api/control-plane/transcript-index', () => {
  it('indexes the announced file at its last activity', async () => {
    expect((await deliver()).status).toBe(200);
    expect(mocks.audience).toHaveBeenCalledWith(
      'https://console.example/api/control-plane/transcript-index',
    );
    expect(mocks.index).toHaveBeenCalledWith({
      name: 'hosts/pike/codex/s/s.jsonl',
      uri: 'gs://agent-lcars-session-archive/hosts/pike/codex/s/s.jsonl',
      generation: '7',
      time: new Date('2027-01-01T20:00:00Z'),
    });
  });

  it('passes on a deletion, and asks again while the file is busy', async () => {
    mocks.index.mockResolvedValueOnce({ outcome: 'busy' });
    expect((await deliver({ eventType: 'OBJECT_DELETE' })).status).toBe(429);
    expect((await deliver({ eventType: 'OBJECT_DELETE' })).status).toBe(200);
    expect(mocks.index).toHaveBeenCalledTimes(2);
  });

  it('refuses any other caller', async () => {
    expect((await deliver({}, {})).status).toBe(401);
    mocks.verify.mockResolvedValueOnce({
      email: 'other@agent-lcars.iam.gserviceaccount.com',
      emailVerified: true,
    });
    expect((await deliver()).status).toBe(401);
    mocks.verify.mockRejectedValueOnce(new Error('expired'));
    expect((await deliver()).status).toBe(401);
    expect(mocks.index).not.toHaveBeenCalled();
  });

  it('acknowledges what it will never index', async () => {
    expect((await deliver({ bucketId: 'another' })).status).toBe(200);
    expect(
      (await deliver({ eventType: 'OBJECT_METADATA_UPDATE' })).status,
    ).toBe(200);
    expect(
      (
        await deliver({
          eventType: 'OBJECT_DELETE',
          overwrittenByGeneration: '8',
        })
      ).status,
    ).toBe(200);
    expect((await deliver({}, undefined, 'bm90IGpzb24=')).status).toBe(200);
    expect(mocks.index).not.toHaveBeenCalled();
  });

  it('asks for a failed file again, and takes one file at a time', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.index.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = deliver();
    await vi.waitFor(() => expect(mocks.index).toHaveBeenCalledOnce());
    expect((await deliver()).status).toBe(429);
    finish({ outcome: 'indexed' });
    expect((await first).status).toBe(200);
    mocks.index.mockRejectedValueOnce(new Error('unavailable'));
    expect((await deliver()).status).toBe(503);
    expect((await deliver()).status).toBe(200);
  });
});
