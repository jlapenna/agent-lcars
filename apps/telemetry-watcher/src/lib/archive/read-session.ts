import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';

import {
  asRecord,
  getTranscriptAdapter,
  MAX_TRANSCRIPT_LINE_BYTES,
  parseClaudeSubagentPath,
  type SessionAgent,
  type SessionSummary,
} from '@agent-lcars/telemetry';

import { reduceCodexChildTranscript } from '../codex-child-transcript';
import { readTranscriptLines } from '../read-transcript-lines';
import type { GapReason } from './ledger';
import { isCompressed, type SourceFile, type SourceSession } from './sources';

/** A file that is not JSON lines is redacted whole, because a key can span
 * its lines. */
const MAX_WHOLE_FILE_BYTES = 32 * 1024 * 1024;

export class SessionGap extends Error {
  constructor(readonly reason: GapReason) {
    super(reason);
  }
}
export class StartedTooEarly extends Error {}

export interface StagedFile {
  /** Path under the session's folder in the archive. */
  name: string;
  path: string;
  bytes: number;
  contentType: string;
}

export interface ReadSession {
  summary: SessionSummary;
  /** Every working directory recorded, in subagents too. */
  cwds: string[];
  /** The main file's size, uncompressed, before secrets were removed. */
  sourceBytes: number;
  /** The main file first. Empty when nothing was staged. */
  files: StagedFile[];
  /** Claude Code subagents, by the ID their own entry has. */
  subagents: { sessionId: string; file: StagedFile }[];
}

export interface ReadSessionOptions {
  redact: (contents: Uint8Array) => Buffer;
  /** Where the redacted copy goes; absent only looks. */
  stageDirectory?: string;
  startedAfter: Date;
}

/** Each line with its delimiter, exactly as stored. */
async function* rawLines(
  chunks: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const add = (part: Buffer) => {
    pendingBytes += part.length;
    if (pendingBytes > MAX_TRANSCRIPT_LINE_BYTES)
      throw new SessionGap('too_large');
    pending.push(part);
  };
  for await (const chunk of chunks) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) break;
      add(chunk.subarray(start, newline + 1));
      yield pending.length === 1
        ? (pending[0] as Buffer)
        : Buffer.concat(pending);
      pending = [];
      pendingBytes = 0;
      start = newline + 1;
    }
    if (start < chunk.length) add(chunk.subarray(start));
  }
  if (pendingBytes > 0) yield Buffer.concat(pending);
}

/** The unescaped key, so only the record's own fields and never text that
 * quotes one. */
const CWD = /"cwd":("(?:[^"\\]|\\.)*")/gu;
const TIMESTAMP = /"timestamp":"(\d{4}-[^"]+)"/u;

function recordedCwd(agent: SessionAgent, line: string): unknown {
  let record: Record<string, unknown> | undefined;
  try {
    record = asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
  return agent === 'codex'
    ? asRecord(record?.['payload'])?.['cwd']
    : record?.['cwd'];
}

function cwdCollector(agent: SessionAgent) {
  const seen = new Set<string>();
  const cwds = new Set<string>();
  return {
    cwds,
    push(line: string): void {
      const fresh = [...line.matchAll(CWD)].filter(
        (match) => !seen.has(match[1] as string),
      );
      if (fresh.length === 0) return;
      const cwd = recordedCwd(agent, line);
      if (typeof cwd !== 'string' || cwd === '') return;
      cwds.add(cwd);
      seen.add(JSON.stringify(cwd));
    },
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function fallbackSummary(session: SourceSession): SessionSummary {
  const at = new Date(session.changedAt).toISOString();
  return {
    sessionId: session.sessionId,
    source: 'cli',
    agent: session.agent,
    startedAt: at,
    lastActivityAt: at,
    turns: 0,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
  };
}

/** Reads a session once, removing secrets, and stages the result. Throws
 * {@link SessionGap} for a session that cannot be archived,
 * {@link StartedTooEarly}, or ENOENT when a file moved meanwhile. */
export async function readSession(
  session: SourceSession,
  options: ReadSessionOptions,
): Promise<ReadSession> {
  const { redact, stageDirectory } = options;
  const collector = cwdCollector(session.agent);
  const reduction = getTranscriptAdapter(session.agent)?.open(
    session.main.path.replace(/\.zst$/u, ''),
  );
  let sourceBytes = 0;
  let startedAt: string | undefined;

  const stage = async (
    file: SourceFile,
    contents: AsyncIterable<Buffer> | Iterable<Buffer>,
    contentType: string,
  ): Promise<StagedFile> => {
    let bytes = 0;
    const counted = async function* () {
      for await (const part of contents) {
        bytes += part.length;
        yield part;
      }
    };
    const target = path.join(stageDirectory ?? '', file.name);
    if (stageDirectory) {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(
        Readable.from(counted(), { objectMode: false }),
        fs.createWriteStream(target, { mode: 0o600, flags: 'wx' }),
      );
    } else {
      for await (const _ of counted());
    }
    return { name: file.name, path: target, bytes, contentType };
  };

  const redactedLines = async function* (file: SourceFile) {
    const isMain = file === session.main;
    const input = fs.createReadStream(file.path);
    // The generator ends early on a gap, which must not leave either open.
    const chunks = isCompressed(file.path)
      ? input
          .on('error', (error) => chunks.destroy(error))
          .pipe(createZstdDecompress())
      : input;
    try {
      for await (const line of rawLines(chunks)) {
        if (isMain) sourceBytes += line.length;
        const clean = redact(line);
        const text = clean.toString('utf8');
        collector.push(text);
        if (isMain) {
          if (startedAt === undefined) {
            startedAt = TIMESTAMP.exec(text)?.[1];
            if (
              startedAt &&
              Date.parse(startedAt) < options.startedAfter.getTime()
            )
              throw new StartedTooEarly();
          }
          reduction?.push(text.trimEnd());
        }
        yield clean;
      }
    } finally {
      input.destroy();
      chunks.destroy();
    }
  };

  try {
    const main = await stage(
      session.main,
      redactedLines(session.main),
      'application/x-ndjson',
    );
    const files = [main];
    const subagents: ReadSession['subagents'] = [];
    for (const companion of session.companions) {
      if (/\.jsonl(?:\.record)?$/u.test(companion.name)) {
        const file = await stage(
          companion,
          redactedLines(companion),
          'application/x-ndjson',
        );
        files.push(file);
        const subagent = parseClaudeSubagentPath(companion.path);
        if (subagent) subagents.push({ sessionId: subagent.sessionId, file });
        continue;
      }
      if (fs.statSync(companion.path).size > MAX_WHOLE_FILE_BYTES)
        throw new SessionGap('too_large');
      files.push(
        await stage(
          companion,
          [redact(fs.readFileSync(companion.path))],
          'text/plain; charset=utf-8',
        ),
      );
    }

    let summary = reduction
      ?.read()
      .find(({ sessionId }) => sessionId === session.sessionId);
    if (session.agent === 'codex' && summary?.parentSessionId) {
      const { parentSessionId, cwd } = summary;
      // A forked thread's file starts with its parent's history, which must
      // not count again.
      const owned = stageDirectory
        ? reduceCodexChildTranscript(
            () => readTranscriptLines(main.path),
            session.sessionId,
            parentSessionId,
          )
        : undefined;
      summary = owned ?? {
        ...fallbackSummary(session),
        parentSessionId,
        ...(cwd && { cwd }),
      };
    }
    return {
      summary: summary ?? fallbackSummary(session),
      cwds: [...collector.cwds],
      sourceBytes,
      files,
      subagents,
    };
  } catch (error) {
    if (
      error instanceof SessionGap ||
      error instanceof StartedTooEarly ||
      isMissing(error)
    )
      throw error;
    const code = (error as NodeJS.ErrnoException).code;
    // A damaged compressed file, or one this account may not read.
    if (code === 'EACCES' || code === 'EPERM' || code?.startsWith('ZSTD_'))
      throw new SessionGap('unreadable');
    throw error;
  }
}
