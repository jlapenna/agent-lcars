import * as fs from 'node:fs';

function signature(bundlePath: string): string | undefined {
  try {
    const { size, mtimeMs } = fs.statSync(bundlePath);
    return `${size}:${mtimeMs}`;
  } catch {
    return undefined;
  }
}

/**
 * Returns a check to run periodically. It answers true once the file differs
 * from what it was at the start and has held still since the check before, so
 * a bundle still being written, or missing, does not count.
 */
export function bundleReplaced(
  bundlePath: string,
  read: (bundlePath: string) => string | undefined = signature,
): () => boolean {
  const original = read(bundlePath);
  let previous = original;
  return () => {
    const current = read(bundlePath);
    const settled = current !== undefined && current === previous;
    previous = current;
    return settled && original !== undefined && current !== original;
  };
}
