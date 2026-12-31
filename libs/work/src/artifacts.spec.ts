import { describe, expect, it } from 'vitest';

import {
  artifactRecordByteLength,
  artifactRecordId,
  artifactUpsertInputSchema,
  artifactUrlValidationError,
  MAX_ARTIFACT_FILES,
  MAX_ARTIFACT_RECORD_BYTES,
  ownerIdentityKey,
  toArtifactSummary,
} from './artifacts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('artifacts contract', () => {
  describe('URL hygiene', () => {
    it('accepts clean https LAN URLs', () => {
      expect(
        artifactUrlValidationError(
          'https://outline.lan.jlapenna.net/doc/abc-123',
          'outline',
        ),
      ).toBeUndefined();
      expect(
        artifactUrlValidationError(
          'https://share.lan.jlapenna.net/share-viewer/?doc=1&att=2&name=report.html',
          'outline',
        ),
      ).toBeUndefined();
    });

    it('rejects non-https, userinfo, and oversized URLs', () => {
      expect(
        artifactUrlValidationError('http://outline.lan.jlapenna.net/doc/1'),
      ).toMatch(/https:/);
      expect(
        artifactUrlValidationError(
          'https://user:pass@outline.lan.jlapenna.net/doc/1',
        ),
      ).toMatch(/userinfo/);
      expect(
        artifactUrlValidationError(
          `https://outline.lan.jlapenna.net/${'a'.repeat(1024)}`,
        ),
      ).toMatch(/1024/);
    });

    it.each([
      'https://s3.lan.jlapenna.net/bucket/obj?X-Amz-Signature=deadbeef',
      'https://s3.lan.jlapenna.net/bucket/obj?x-amz-credential=foo',
      'https://s3.lan.jlapenna.net/bucket/obj?AWSAccessKeyId=abc',
      'https://example.com/view?token=secret',
      'https://example.com/view?API_KEY=secret',
      'https://example.com/view?sig=123',
    ])('rejects credential or presigned query parameter in %s', (url) => {
      expect(artifactUrlValidationError(url)).toMatch(/forbidden/);
    });

    it('enforces allowed origins for built-in outline provider unless registered', () => {
      const badOrigin = artifactUpsertInputSchema.safeParse({
        uri: 'lcars://artifact/outline/doc-1',
        provider: 'outline',
        externalId: 'doc-1',
        title: 'Report',
        viewerUrl: 'https://evil.example.com/doc/1',
        totalFiles: 0,
        files: [],
        source: 'cli',
      });
      expect(badOrigin.success).toBe(false);

      const registered = artifactUpsertInputSchema.safeParse({
        uri: 'lcars://artifact/x1c/job-1',
        provider: 'x1c',
        externalId: 'job-1',
        title: 'Print job',
        viewerUrl: 'https://x1c.lan.jlapenna.net/jobs/1',
        totalFiles: 0,
        files: [],
        source: 'register',
      });
      expect(registered.success).toBe(true);
    });
  });

  describe('owner identity and deterministic record IDs', () => {
    it('derives stable 64-char hex IDs across owner shapes', () => {
      const s1 = { kind: 'session' as const, host: 'pike', sessionId: 's1' };
      const w1 = {
        kind: 'work' as const,
        workId: '01J00000000000000000000001',
      };
      const g1 = {
        kind: 'github' as const,
        repo: 'JLaPenna/Agent-LCARS',
        issue: 42,
        latestRunId: 'run-1',
      };
      expect(ownerIdentityKey(s1)).toBe('session:pike:s1');
      expect(ownerIdentityKey(w1)).toBe('work:01J00000000000000000000001');
      expect(ownerIdentityKey(g1)).toBe('github:jlapenna/agent-lcars#42');

      const uri =
        'lcars://artifact/outline/11111111-2222-3333-4444-555555555555';
      expect(artifactRecordId(uri)).toMatch(/^[0-9a-f]{64}$/u);
    });
  });

  describe('bounds and schema checks', () => {
    it('rejects mismatched uri/provider/externalId, .. segments, and >32 files', () => {
      expect(
        artifactUpsertInputSchema.safeParse({
          uri: 'lcars://artifact/outline/other',
          provider: 'outline',
          externalId: 'doc-1',
          title: 'Report',
          totalFiles: 0,
          files: [],
          source: 'cli',
        }).success,
      ).toBe(false);

      expect(
        artifactUpsertInputSchema.safeParse({
          uri: 'lcars://artifact/garage/bucket/../secret',
          provider: 'garage',
          externalId: 'bucket/../secret',
          title: 'Archive',
          totalFiles: 0,
          files: [],
          source: 'cli',
        }).success,
      ).toBe(false);

      const tooMany = Array.from(
        { length: MAX_ARTIFACT_FILES + 1 },
        (_, i) => ({
          name: `file-${i}.txt`,
        }),
      );
      expect(
        artifactUpsertInputSchema.safeParse({
          uri: 'lcars://artifact/garage/bucket/prefix',
          provider: 'garage',
          externalId: 'bucket/prefix',
          title: 'Archive',
          totalFiles: tooMany.length,
          files: tooMany,
          source: 'cli',
        }).success,
      ).toBe(false);
    });

    it.each([
      [' ', false],
      ['\t\n', false],
      [' hook:x1c ', true],
    ])('accepts watch address %j: %s', (watchKey, accepted) => {
      expect(
        artifactUpsertInputSchema.safeParse({
          uri: 'lcars://artifact/outline/doc-1',
          provider: 'outline',
          externalId: 'doc-1',
          title: 'Spec',
          watchKey,
          totalFiles: 0,
          files: [],
          source: 'cli',
        }).success,
      ).toBe(accepted);
    });

    it('strips files and contentSha256 in ArtifactSummary and measures UTF-8 bytes', () => {
      const owner = { kind: 'session' as const, host: 'pike', sessionId: 's1' };
      const uri = 'lcars://artifact/outline/doc-1';
      const record = {
        id: artifactRecordId(uri),
        uri,
        provider: 'outline',
        externalId: 'doc-1',
        title: 'Spec',
        revision: 1,
        contentSha256: SHA_A,
        remoteRevision: 3,
        viewerUrl: 'https://outline.lan.jlapenna.net/doc/doc-1',
        watchKey: 'outline:doc:11111111-2222-3333-4444-555555555555',
        totalFiles: 1,
        files: [{ name: 'a.png', sha256: SHA_B }],
        owner,
        usedBy: [ownerIdentityKey(owner)],
        source: 'cli' as const,
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      expect(artifactRecordByteLength(record)).toBeLessThan(
        MAX_ARTIFACT_RECORD_BYTES,
      );
      const summary = toArtifactSummary(record);
      expect('files' in summary).toBe(false);
      expect('contentSha256' in summary).toBe(false);
      expect(summary.remoteRevision).toBe(3);
    });
  });
});
