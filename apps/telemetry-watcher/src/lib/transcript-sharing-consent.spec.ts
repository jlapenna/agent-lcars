import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  consentCovers,
  executeSessionShareCommand,
  readTranscriptSharingConsent,
  SESSION_SHARE_USAGE,
} from './transcript-sharing-consent';

describe('standing transcript consent', () => {
  let dir: string;
  let filePath: string;
  let out: string[];
  let err: string[];
  const run = (args: string[], allowlist = ['acme/*']) =>
    executeSessionShareCommand(args, {
      filePath,
      allowlist,
      now: () => new Date('2026-12-25T12:00:00Z'),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-share-'));
    filePath = path.join(dir, 'config', 'transcript-sharing.json');
    out = [];
    err = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('grants consent for every allowlisted repository in an owner-only file', () => {
    expect(run(['on'])).toBe(0);
    expect(readTranscriptSharingConsent(filePath)).toEqual({
      repos: ['*'],
      grantedAt: '2026-12-25T12:00:00.000Z',
    });
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(out.join('\n')).toContain('unredacted');
  });

  it('grants consent for named repositories only when the allowlist has them', () => {
    expect(run(['on', 'acme/widget'])).toBe(0);
    const consent = readTranscriptSharingConsent(filePath);
    expect(consent?.repos).toEqual(['acme/widget']);
    expect(
      consent && consentCovers(consent, { owner: 'Acme', name: 'Widget' }),
    ).toBe(true);
    expect(
      consent && consentCovers(consent, { owner: 'acme', name: 'other' }),
    ).toBe(false);

    expect(run(['on', 'elsewhere/thing', 'not a repo'])).toBe(1);
    expect(err.at(-1)).toContain('elsewhere/thing, not a repo');
    // The refused command leaves the standing consent as it was.
    expect(readTranscriptSharingConsent(filePath)?.repos).toEqual([
      'acme/widget',
    ]);
  });

  it('refuses consent on a host with no allowlist', () => {
    expect(run(['on'], [])).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('withdraws consent, and reports status either way', () => {
    run(['on']);
    expect(run(['status'])).toBe(0);
    expect(out.at(-1)).toContain('every allowlisted repository');
    expect(run(['off'])).toBe(0);
    expect(readTranscriptSharingConsent(filePath)).toBeUndefined();
    expect(run(['off'])).toBe(0);
    run(['status']);
    expect(out.at(-1)).toBe('Session transcripts are not shared.');
  });

  it('prints usage for anything else', () => {
    expect(run([])).toBe(2);
    expect(run(['status', 'extra'])).toBe(2);
    expect(err.at(-1)).toBe(SESSION_SHARE_USAGE);
  });

  it('reads a malformed file as no consent', () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    for (const body of [
      'not json',
      '{"version":2,"repos":["*"],"grantedAt":"2026-12-25T12:00:00Z"}',
      '{"version":1,"repos":[],"grantedAt":"2026-12-25T12:00:00Z"}',
      '{"version":1,"repos":["*","acme/widget"],"grantedAt":"2026-12-25T12:00:00Z"}',
      '{"version":1,"repos":["acme"],"grantedAt":"2026-12-25T12:00:00Z"}',
      '{"version":1,"repos":["*"],"grantedAt":"soon"}',
    ]) {
      fs.writeFileSync(filePath, body);
      expect(readTranscriptSharingConsent(filePath)).toBeUndefined();
    }
  });
});
