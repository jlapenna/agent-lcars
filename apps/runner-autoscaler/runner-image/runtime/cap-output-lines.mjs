import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { pathToFileURL } from 'node:url';

// Bounds every line a direct-runner Job prints to its container log (#3949).
// The log shipper discards an oversized line whole and its projection keeps
// only 4 KiB anyway, so the producer cuts each line to that budget and says
// so. Provider transcripts and captured result files are written by the run
// itself, upstream of this wrapper, and stay complete.
export const LINE_MAX_BYTES = 4096;
// Room left at the end of a cut line for the marker below.
const MARKER_RESERVE = 128;
const NEWLINE = 0x0a;

export function truncationMarker(omittedBytes) {
  return ` …[lcars: line truncated, ${omittedBytes} bytes omitted; full output is in the run transcript]`;
}

// Back off a cut point so it never splits a UTF-8 multi-byte character.
function utf8Boundary(buffer, end) {
  let cut = Math.min(end, buffer.length);
  while (cut > 0 && cut < buffer.length && (buffer[cut] & 0xc0) === 0x80) cut--;
  return cut;
}

// Returns { push(chunk), end() }: emits whole lines through `write`, holding
// at most `maxBytes` of the current line however long it grows.
export function createLineCapper(write, maxBytes = LINE_MAX_BYTES) {
  const keepBytes = maxBytes - MARKER_RESERVE;
  if (keepBytes <= 0)
    throw new RangeError('maxBytes must exceed the marker reserve');
  let held = [];
  let heldBytes = 0;
  let lineBytes = 0;

  function hold(part) {
    lineBytes += part.length;
    if (heldBytes >= maxBytes || part.length === 0) return;
    const room = maxBytes - heldBytes;
    const kept = part.length > room ? part.subarray(0, room) : part;
    held.push(Buffer.from(kept));
    heldBytes += kept.length;
  }

  function emit(terminated) {
    if (lineBytes === 0 && !terminated) return;
    const line = Buffer.concat(held, heldBytes);
    if (lineBytes <= maxBytes) {
      write(terminated ? Buffer.concat([line, Buffer.of(NEWLINE)]) : line);
    } else {
      const cut = utf8Boundary(line, keepBytes);
      const marker = truncationMarker(lineBytes - cut);
      write(Buffer.concat([line.subarray(0, cut), Buffer.from(`${marker}\n`)]));
    }
    held = [];
    heldBytes = 0;
    lineBytes = 0;
  }

  return {
    push(chunk) {
      let start = 0;
      let newline;
      while ((newline = chunk.indexOf(NEWLINE, start)) !== -1) {
        hold(chunk.subarray(start, newline));
        emit(true);
        start = newline + 1;
      }
      if (start < chunk.length) hold(chunk.subarray(start));
    },
    // A final unterminated line keeps its missing newline unless it was cut.
    end() {
      emit(false);
    },
  };
}

// After the workload exits, a background grandchild may still hold its
// stdout/stderr open; the container used to stop at that moment, so wait
// only briefly for the pipes to drain.
const DRAIN_AFTER_EXIT_MS = 2000;

function run(command, args) {
  const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  const pending = new Set();
  const settled = [];
  for (const [source, sink] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    const capper = createLineCapper((data) => sink.write(data));
    source.on('data', (chunk) => capper.push(chunk));
    pending.add(capper);
    settled.push(
      new Promise((resolve) => {
        source.on('close', resolve);
        source.on('error', resolve);
      }).then(() => {
        pending.delete(capper);
        capper.end();
      }),
    );
  }
  let spawnFailure;
  child.on('error', (error) => {
    spawnFailure = error.code === 'ENOENT' ? 127 : 126;
  });
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) =>
      resolve(code ?? 128 + (constants.signals[signal] ?? 1)),
    );
    child.on('error', () => resolve(undefined));
  });
  exited.then(async (status) => {
    const timeout = new Promise((resolve) =>
      setTimeout(resolve, DRAIN_AFTER_EXIT_MS).unref(),
    );
    await Promise.race([Promise.all(settled), timeout]);
    for (const capper of pending) capper.end();
    const code = spawnFailure ?? status ?? 1;
    // Exit only once both sinks have flushed what was written to them.
    let flushing = 2;
    const done = () => --flushing === 0 && process.exit(code);
    process.stdout.write('', done);
    process.stderr.write('', done);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) process.exit(127);
  run(command, args);
}
