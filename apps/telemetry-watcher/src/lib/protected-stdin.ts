/** Reads credential input from a piped stdin, never from arguments or a TTY.
 * Iterating the stream waits for late bytes and EOF, so a nonblocking pipe
 * whose writer has not written yet is not an EAGAIN failure. This module has
 * no dependencies so its real-pipe test child starts quickly under CI load. */
export async function readProtectedStdin(maximum = 65536): Promise<string> {
  if (process.stdin.isTTY)
    throw new Error(
      'Pipe secret input on stdin; values are never accepted as arguments',
    );
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maximum) {
      process.stdin.destroy();
      throw new Error('Credential input exceeds supported size');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}
