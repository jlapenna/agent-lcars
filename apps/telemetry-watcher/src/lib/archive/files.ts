import { IdempotencyStrategy, Storage } from '@google-cloud/storage';

import type { StagedFile } from './read-session';

const RESUMABLE_BYTES = 5 * 1024 * 1024;
const CHUNK_BYTES = 8 * 1024 * 1024;

export interface ArchiveFiles {
  upload(object: string, file: StagedFile, customTime: Date): Promise<void>;
  remove(object: string): Promise<void>;
}

/** The archive bucket, through a key that may create and delete files under
 * its host's folder and read nothing. */
export function archiveBucketFiles(options: {
  projectId: string;
  keyFilename: string;
  bucket: string;
}): ArchiveFiles {
  const bucket = new Storage({
    projectId: options.projectId,
    keyFilename: options.keyFilename,
    // Every upload replaces a whole file, so repeating one is safe.
    retryOptions: { idempotencyStrategy: IdempotencyStrategy.RetryAlways },
  }).bucket(options.bucket);
  return {
    upload: async (object, file, customTime) => {
      await bucket.upload(file.path, {
        destination: object,
        resumable: file.bytes > RESUMABLE_BYTES,
        ...(file.bytes > RESUMABLE_BYTES && { chunkSize: CHUNK_BYTES }),
        metadata: {
          contentType: file.contentType,
          customTime: customTime.toISOString(),
        },
      });
    },
    remove: async (object) => {
      await bucket.file(object).delete({ ignoreNotFound: true });
    },
  };
}
