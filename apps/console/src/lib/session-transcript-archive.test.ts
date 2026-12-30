import type { SessionDoc, TranscriptArchive } from '@agent-lcars/telemetry';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agent-lcars/util-server', async (original) => ({
  ...(await original<typeof import('@agent-lcars/util-server')>()),
  getProjectId: () => 'p',
}));

import {
  resolveSessionTranscriptTarget,
  showsSharedCopy,
} from './session-transcript';

const NOW = Date.parse('2027-01-01T00:00:00.000Z');
const HOST = 'gs://p-session-archive/hosts/laforge/claude-code/s1/';
const SHARED = 'gs://p-session-transcripts/cli-consented-v1/shared.jsonl';

const archive = (
  overrides: Partial<Extract<TranscriptArchive, { status: 'available' }>> = {},
): TranscriptArchive => ({
  status: 'available',
  folder: HOST,
  mainFile: `${HOST}s1.jsonl`,
  bytes: 1,
  sourceBytes: 1,
  uploadedAt: '2026-12-30T00:00:00.000Z',
  expiresAt: '2027-03-30T00:00:00.000Z',
  ...overrides,
});

const target = (fields: Record<string, unknown>) =>
  resolveSessionTranscriptTarget(
    {
      sessionId: 's1',
      agent: 'claude-code',
      source: 'cli',
      ...fields,
    } as unknown as SessionDoc,
    NOW,
  );

describe('an archived transcript', () => {
  it('is shown for a local session that shares nothing', () => {
    expect(target({ transcriptArchive: archive() })).toMatchObject({
      status: 'eligible',
      transcriptGcsUri: `${HOST}s1.jsonl`,
    });
    expect(target({}).status).toBe('ineligible');
  });

  it('gets a new snapshot when a session that went on is uploaded again', () => {
    const snapshot = (uploadedAt: string) => {
      const found = target({ transcriptArchive: archive({ uploadedAt }) });
      return found.status === 'eligible' && found.snapshotId;
    };
    expect(snapshot('2026-12-30T00:00:00.000Z')).not.toBe(
      snapshot('2026-12-31T00:00:00.000Z'),
    );
  });

  it('comes after a shared copy, and replaces an expired one', () => {
    const shared = (expiresAt: string) => ({
      transcriptGcsUri: SHARED,
      renderable: true,
      cliTranscriptArchive: { status: 'available', expiresAt },
      transcriptArchive: archive(),
    });
    expect(target(shared('2027-01-05T00:00:00.000Z'))).toMatchObject({
      transcriptGcsUri: SHARED,
    });
    expect(target(shared('2026-12-31T00:00:00.000Z'))).toMatchObject({
      transcriptGcsUri: `${HOST}s1.jsonl`,
    });
    const shows = (expiresAt: string) =>
      showsSharedCopy(
        { source: 'cli', ...shared(expiresAt) } as unknown as SessionDoc,
        NOW,
      );
    expect(shows('2027-01-05T00:00:00.000Z')).toBe(true);
    expect(shows('2026-12-31T00:00:00.000Z')).toBe(false);
  });

  it('says when it expired or was deleted, for runners too', () => {
    const expired = archive({ expiresAt: '2026-12-31T00:00:00.000Z' });
    const runner = {
      source: 'issue-agent',
      transcriptGcsUri: 'gs://p-session-archive/runs/o/r#1/r1/claude-code/s1',
      renderable: true,
    };
    expect(target({ transcriptArchive: expired }).status).toBe('expired');
    expect(target({ ...runner, transcriptArchive: expired }).status).toBe(
      'expired',
    );
    expect(
      target({
        source: 'issue-agent',
        transcriptArchive: { status: 'deleted' },
      }),
    ).toEqual({ status: 'revoked', warning: 'The transcript was deleted.' });
  });

  it("is refused at another session's address", () => {
    const mainFile = HOST.replace('s1', 's2') + 's2.jsonl';
    expect(
      target({
        transcriptArchive: archive({
          folder: HOST.replace('s1', 's2'),
          mainFile,
        }),
      }).status,
    ).toBe('ineligible');
  });
});
