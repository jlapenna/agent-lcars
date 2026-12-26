/** Read the complete payload even when a runtime hands us a nonblocking pipe. */
export async function readHookStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  try {
    // Runtime-spawned pipes can be nonblocking. A synchronous read may
    // throw EAGAIN before the payload or EOF arrives and lose the event.
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}
