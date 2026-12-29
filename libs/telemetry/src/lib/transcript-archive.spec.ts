import { describe, expect, it } from 'vitest';

import { parseSessionDoc } from './session-doc';
import {
  isTranscriptArchiveEnding,
  parseTranscriptArchive,
  transcriptArchiveExpiry,
  transcriptArchiveTime,
} from './transcript-archive';

const now = new Date('2027-01-10T00:00:00.000Z');
const available = {
  status: 'available',
  mainFile: 'gs://b/runs/r1/codex/s1.jsonl',
  folder: 'gs://b/runs/r1/codex/s1/',
  bytes: 10,
  sourceBytes: 12,
  uploadedAt: '2027-01-01T00:00:00.000Z',
  expiresAt: '2027-04-01T00:00:00.000Z',
} as const;

describe('transcript archive', () => {
  it('counts 90 days from the last activity', () => {
    const time = transcriptArchiveTime('2027-01-01T00:00:00.000Z', now);
    expect(transcriptArchiveExpiry(time)).toBe('2027-04-01T00:00:00.000Z');
  });

  it.each([undefined, 'not a time', '2027-01-10T00:00:00.001Z'])(
    'uses the upload time when the last activity is %s',
    (value) => {
      expect(transcriptArchiveTime(value, now)).toEqual(now);
    },
  );

  it('stops being resumable one day before it expires', () => {
    const at = (iso: string) =>
      isTranscriptArchiveEnding(available, new Date(iso));
    expect(at('2027-03-30T23:59:59.999Z')).toBe(false);
    expect(at('2027-03-31T00:00:00.000Z')).toBe(true);
    expect(isTranscriptArchiveEnding({ status: 'deleted' }, now)).toBe(true);
  });

  it('accepts the stored forms and refuses malformed ones', () => {
    expect(parseTranscriptArchive(available)).toEqual(available);
    expect(parseTranscriptArchive({ status: 'deleted', bytes: 1 })).toEqual({
      status: 'deleted',
    });
    for (const broken of [
      null,
      { status: 'pending' },
      { ...available, mainFile: 'https://b/x' },
      { ...available, bytes: -1 },
      { ...available, expiresAt: 'soon' },
    ]) {
      expect(parseTranscriptArchive(broken)).toBeUndefined();
    }
  });

  it('drops a malformed field without making the entry unreadable', () => {
    const doc = {
      sessionId: 's1',
      source: 'cli',
      agent: 'codex',
      deliverables: { prNumbers: [], commitShas: [] },
    };
    expect(
      parseSessionDoc({ ...doc, transcriptArchive: { status: 'x' } }),
    ).toEqual(doc);
    expect(
      parseSessionDoc({ ...doc, transcriptArchive: available }),
    ).toMatchObject({ transcriptArchive: available });
  });
});
