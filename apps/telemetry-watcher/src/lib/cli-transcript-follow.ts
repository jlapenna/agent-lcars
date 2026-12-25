import * as fs from 'node:fs';
import { Readable } from 'node:stream';

import {
  CLI_TRANSCRIPT_SAFETY_MAX_BYTES,
  LIVE_TRANSCRIPT_BYTES,
  LIVE_TRANSCRIPT_LEASE_MS,
  liveTranscriptObject,
  type LiveTranscriptWindow,
  MAX_TRANSCRIPT_LINE_BYTES,
} from '@agent-lcars/telemetry';

import type {
  ArchiveSession,
  CliArchiveDependencies,
} from './cli-archive-types';
import { readTranscriptLinesFromFd } from './read-transcript-lines';

/** How often the foreground command uploads at most. */
export const FOLLOW_UPLOAD_COOLDOWN_MS = 5_000;

export interface TranscriptChangesOptions {
  /** Aborting ends the follow cleanly. */
  readonly signal: AbortSignal;
  /** The least time between two uploads. */
  readonly cooldownMs?: number;
  /** Checked on every wake; false ends the follow cleanly. */
  readonly alive?: () => boolean;
}

/** Coalesce bursts and renew an idle lease without repeatedly uploading bytes. */
export async function* transcriptChanges(
  file: string,
  {
    signal,
    cooldownMs = FOLLOW_UPLOAD_COOLDOWN_MS,
    alive = () => true,
  }: TranscriptChangesOptions,
): AsyncGenerator<void> {
  let stopped = signal.aborted;
  let dirty = true;
  let cooling = false;
  let error = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    wake?.();
  };
  const watcher = fs.watch(file, (event) => {
    if (event === 'rename') {
      stop();
      return;
    }
    dirty = true;
    if (!cooling) wake?.();
  });
  watcher.on('error', () => {
    error = true;
    stop();
  });
  signal.addEventListener('abort', stop);
  try {
    while (!stopped && alive()) {
      if (!dirty) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, LIVE_TRANSCRIPT_LEASE_MS / 3);
        });
        clearTimeout(timer);
        wake = undefined;
      }
      if (stopped || !alive()) break;
      dirty = false;
      yield;
      cooling = true;
      if (!stopped)
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, cooldownMs);
        });
      cooling = false;
      clearTimeout(timer);
      wake = undefined;
    }
    if (error) throw new Error('watch-failed');
  } finally {
    watcher.close();
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
  }
}

/** The foreground command: Ctrl-C, a termination or a lost parent stops it. */
async function* changes(file: string) {
  const parent = process.ppid;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    yield* transcriptChanges(file, {
      signal: abort.signal,
      alive: () => parent === process.ppid,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

interface FollowOptions {
  file: string;
  fd: number;
  session: ArchiveSession;
  deps: CliArchiveDependencies;
  stillConsented: (
    previous: LiveTranscriptWindow | undefined,
  ) => Promise<boolean>;
  validate: (line: string) => void;
  identify: (lines: Iterable<string>) => boolean;
}

export async function followCliTranscript({
  file,
  fd,
  session,
  deps,
  stillConsented,
  validate,
  identify,
}: FollowOptions) {
  const update = deps.updateLive;
  if (!update || !session.repo) throw new Error('live-unavailable');
  const pinned = fs.fstatSync(fd);
  const publisher = deps.id();
  let current: LiveTranscriptWindow | undefined;
  const object = (revision: string) =>
    liveTranscriptObject(session.agent, session.sessionId, revision);
  // Editors can truncate and regrow the same inode between notifications.
  // Pin the header and the previous record boundary as well as the descriptor.
  function sample(start: number, length: number) {
    const block = Buffer.alloc(length);
    if (fs.readSync(fd, block, 0, length, start) !== length)
      throw new Error('file-changed');
    return block;
  }
  const header = sample(0, Math.min(65536, pinned.size));
  let boundary = Buffer.alloc(0);
  let offset = 0;
  let truncated = false;
  let gap = false;
  const tail: Buffer[] = [];
  let bytes = 0;
  function* append() {
    for (const { line, endByteOffset } of readTranscriptLinesFromFd(fd, {
      followFrom: offset,
      maxBytes: deps.maxBytes ?? CLI_TRANSCRIPT_SAFETY_MAX_BYTES,
      maxLineBytes: deps.maxLineBytes ?? MAX_TRANSCRIPT_LINE_BYTES,
    })) {
      offset = endByteOffset;
      if (!line.trim()) continue;
      validate(line);
      const data = Buffer.from(line + '\n');
      if (data.length > LIVE_TRANSCRIPT_BYTES) {
        truncated = true;
        // Show the previous window until we have a new complete record.
        gap = true;
      } else {
        if (gap) {
          // Ordered tool results cannot be paired across a skipped record.
          tail.length = 0;
          bytes = 0;
          gap = false;
        }
        while (bytes + data.length > LIVE_TRANSCRIPT_BYTES) {
          bytes -= tail.shift()?.length ?? 0;
          truncated = true;
        }
        tail.push(data);
        bytes += data.length;
      }
      yield line;
    }
  }
  try {
    for await (const _ of (deps.changes ?? changes)(file)) {
      const stat = fs.lstatSync(file);
      if (
        stat.dev !== pinned.dev ||
        stat.ino !== pinned.ino ||
        stat.size < offset ||
        !sample(0, header.length).equals(header) ||
        !sample(offset - boundary.length, boundary.length).equals(boundary)
      )
        throw new Error('file-replaced');
      if (current && Date.parse(current.expiresAt) <= deps.now().getTime())
        throw new Error('lease-expired');
      const before = offset;
      const lines = append();
      if (!current && !identify(lines)) throw new Error('wrong-session');
      for (const _line of lines) {
        /* Validate any lines the reducer left unread. */
      }
      const changed = !current || before !== offset;
      const length = Math.min(4096, offset);
      boundary = sample(offset - length, length);
      const revision = changed || !current ? deps.id() : current.revision;
      const next: LiveTranscriptWindow = {
        publisher,
        revision,
        host: deps.host,
        agent: session.agent,
        repo: session.repo.owner + '/' + session.repo.name,
        truncated,
        expiresAt: new Date(
          deps.now().getTime() + LIVE_TRANSCRIPT_LEASE_MS,
        ).toISOString(),
      };
      const previous = current ?? session.cliTranscriptArchive?.live;
      if (changed) {
        if (!(await stillConsented(previous)))
          throw new Error('consent-changed');
        if (!bytes) throw new Error('empty-window');
        const source = Readable.from(tail);
        try {
          await deps.upload(object(revision), source, bytes);
        } finally {
          source.destroy();
        }
      }
      try {
        if (!(await update(session, previous, next)))
          throw new Error('consent-changed');
      } catch (error) {
        if (changed) await deps.remove(object(revision)).catch(() => undefined);
        throw error;
      }
      if (current && changed)
        await deps.remove(object(current.revision)).catch(() => undefined);
      const first = !current;
      current = next;
      if (first) deps.onLiveStart?.();
    }
    return { ok: true, message: 'Live sharing stopped.' };
  } finally {
    if (current) {
      await update(session, current, undefined).catch(() => false);
      await deps.remove(object(current.revision)).catch(() => undefined);
    }
  }
}
