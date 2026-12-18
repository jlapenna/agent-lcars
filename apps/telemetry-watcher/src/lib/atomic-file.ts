import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Flushes a directory's entries, so a rename or new file in it survives a
 * crash. */
export function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replaces `filePath` with `body` so a reader sees the old file or the new
 * one, never a partial write, and a crash keeps one of the two.
 *
 * The parent is created owner-only. The body is written and flushed to a
 * temporary file beside the target, set to exactly `mode` (the umask would
 * otherwise narrow it), renamed into place, and the directory is flushed.
 * A failed write removes its temporary file.
 */
export function writeFileAtomic(
  filePath: string,
  body: string,
  mode = 0o600,
): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(temporaryPath, body, { mode, flush: true });
    fs.chmodSync(temporaryPath, mode);
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
      // Already gone or never created.
    }
    throw error;
  }
  fsyncDirectory(directory);
}

/** {@link writeFileAtomic} for one JSON document, newline-terminated. */
export function writeJsonAtomic(
  filePath: string,
  value: unknown,
  mode = 0o600,
): void {
  writeFileAtomic(filePath, `${JSON.stringify(value)}\n`, mode);
}
