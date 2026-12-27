import {
  findDeliverables,
  findQualifiedPRs,
  isDeliverableCommand,
  isPRPublicationCommand,
} from './deliverables';
import { transcriptAdapter } from './transcript-adapter-types';
import type { QualifiedSessionPR, SessionSummary } from './types';
import {
  asArray,
  asRecord,
  asString,
  isSafeIdentifier,
  truncateTitle,
} from './unknown-value';

/** The record `lcars session openclaw read` writes before a session's events.
 * OpenClaw's own header has the same shape as Pi's. */
export const OPENCLAW_SESSION_RECORD = 'openclaw_session';

function entry(line: string) {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function sessionRecord(line: string) {
  const row = entry(line);
  const id = asString(row?.['sessionId']);
  if (
    row?.['type'] !== OPENCLAW_SESSION_RECORD ||
    row['version'] !== 1 ||
    !id ||
    !isSafeIdentifier(id)
  )
    return undefined;
  return { id, title: asString(row['title'])?.trim() };
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

/** A tool that ran inside another tool, which OpenClaw records whole. */
export function openclawNestedTool(message: Record<string, unknown>) {
  if (
    message['role'] !== 'custom' ||
    message['customType'] !== 'openclaw.nested-tool.v1'
  )
    return undefined;
  const details = asRecord(message['details']);
  const name = asString(details?.['toolName']);
  if (!details || !name) return undefined;
  return {
    name,
    callId: asString(details['toolCallId']),
    input: details['input'],
    content: asRecord(details['result'])?.['content'],
    isError: details['isError'] === true,
  };
}

/** A rewrite of history re-appends messages the transcript already holds. */
export function isOpenclawCopy(row: Record<string, unknown>): boolean {
  return asString(row['supersedesEntryId']) !== undefined;
}

export const openclawAdapter = transcriptAdapter({
  agent: 'openclaw',
  detect(lines) {
    return !!sessionRecord(lines.find((line) => line.trim()) ?? '');
  },
  open() {
    let record: ReturnType<typeof sessionRecord>;
    let summary: SessionSummary | undefined;
    let promptedByPerson = false;
    let rejected = false;
    const pending = new Map<string, string>();
    const prs = new Map<string, QualifiedSessionPR>();
    const numbers = new Set<number>();
    const commits = new Set<string>();

    function called(into: SessionSummary, name: string) {
      if (!isSafeIdentifier(name)) return;
      into.toolCallCounts[name] = (into.toolCallCounts[name] ?? 0) + 1;
      into.lastToolCall = { name, timestamp: into.lastActivityAt };
    }
    function returned(command: string | undefined, content: unknown) {
      if (!command || !isDeliverableCommand(command)) return;
      const found = findDeliverables(content);
      for (const n of found.prNumbers) numbers.add(n);
      for (const sha of found.commitShas) commits.add(sha);
      if (isPRPublicationCommand(command))
        for (const pr of findQualifiedPRs(content))
          prs.set(JSON.stringify(pr), pr);
    }
    const commandOf = (name: string, input: unknown) =>
      name === 'exec' ? asString(asRecord(input)?.['command']) : undefined;

    return {
      push(line) {
        if (!line.trim()) return;
        if (!record) {
          record = sessionRecord(line);
          rejected ||= !record;
          return;
        }
        const row = entry(line);
        if (!row) return;
        const timestamp = asString(row['timestamp']);
        const dated = !!timestamp && Number.isFinite(Date.parse(timestamp));
        if (!summary) {
          if (
            row['type'] !== 'session' ||
            row['id'] !== record.id ||
            !timestamp ||
            !dated
          ) {
            rejected = true;
            return;
          }
          summary = {
            agent: 'openclaw',
            source: 'cli',
            sessionId: record.id,
            cwd: asString(row['cwd']),
            startedAt: timestamp,
            lastActivityAt: timestamp,
            turns: 0,
            toolCallCounts: Object.create(null),
            tokens: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
            deliverables: { prNumbers: [], commitShas: [] },
            ...(record.title && {
              title: truncateTitle(record.title),
              titleSource: 'generated' as const,
            }),
          };
          return;
        }
        if (row['type'] === 'session') {
          rejected = true;
          return;
        }
        if (timestamp && dated) summary.lastActivityAt = timestamp;
        const message = asRecord(row['message']);
        if (row['type'] !== 'message' || !message || isOpenclawCopy(row))
          return;
        const content = message['content'];
        const blocks = (asArray(content) ?? []).map(asRecord);
        const role = message['role'];
        const nested = openclawNestedTool(message);
        if (nested) {
          called(summary, nested.name);
          if (!nested.isError)
            returned(commandOf(nested.name, nested.input), nested.content);
        } else if (role === 'user') {
          summary.turns++;
          const text =
            asString(content) ??
            asString(blocks.find((b) => b?.['type'] === 'text')?.['text']);
          // Heartbeats and hooks prompt too; a person's words name it better.
          const person =
            asRecord(message['provenance'])?.['kind'] !== 'internal_system';
          if (
            text?.trim() &&
            summary.titleSource !== 'generated' &&
            (!summary.title || (person && !promptedByPerson))
          ) {
            summary.title = truncateTitle(text);
            summary.titleSource = 'inferred';
            promptedByPerson = person;
          }
        } else if (role === 'assistant') {
          const model = asString(message['model']);
          if (model && message['provider'] !== 'openclaw')
            summary.model = model;
          const usage = asRecord(message['usage']);
          summary.tokens.inputTokens += count(usage?.['input']);
          summary.tokens.outputTokens += count(usage?.['output']);
          summary.tokens.cacheReadTokens += count(usage?.['cacheRead']);
          summary.tokens.cacheCreationTokens += count(usage?.['cacheWrite']);
          for (const block of blocks) {
            const name = asString(block?.['name']);
            if (block?.['type'] !== 'toolCall' || !name) continue;
            called(summary, name);
            const id = asString(block['id']);
            const command = commandOf(name, block['arguments']);
            if (id && command) pending.set(id, command);
          }
        } else if (role === 'toolResult') {
          const id = asString(message['toolCallId']);
          if (!id) return;
          if (message['isError'] === false) returned(pending.get(id), content);
          pending.delete(id);
        }
      },
      read() {
        if (!summary || rejected) return [];
        summary.deliverables = {
          prNumbers: [...numbers],
          commitShas: [...commits],
          ...(prs.size && { qualifiedPRs: [...prs.values()] }),
        };
        return [summary];
      },
      rejected: () => rejected,
    };
  },
});
