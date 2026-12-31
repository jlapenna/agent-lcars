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

function entry(line: string) {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** The record `goose-transcript.mjs` writes before a session's messages: the
 * export of that session without its conversation. */
function sessionHeader(line: string) {
  const row = entry(line);
  const id = asString(row?.['sessionId']);
  const timestamp = asString(row?.['timestamp']);
  if (
    row?.['type'] !== 'goose_session' ||
    row['version'] !== 1 ||
    !id ||
    !isSafeIdentifier(id) ||
    !timestamp ||
    !Number.isFinite(Date.parse(timestamp))
  )
    return undefined;
  const parent = asString(row['parentSessionId']);
  return {
    id,
    timestamp,
    cwd: asString(row['cwd']),
    parentSessionId: parent && isSafeIdentifier(parent) ? parent : undefined,
    session: asRecord(row['session']),
  };
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

/** A tool call in a Goose message. One the model malformed has no name. */
export function gooseToolRequest(block: Record<string, unknown> | undefined) {
  const call = asRecord(block?.['toolCall']);
  const value = asRecord(call?.['value']);
  const name = asString(value?.['name']);
  if (block?.['type'] !== 'toolRequest' || !name) return undefined;
  return { id: asString(block['id']), name, arguments: value?.['arguments'] };
}

export function gooseToolResponse(block: Record<string, unknown> | undefined) {
  const result = asRecord(block?.['toolResult']);
  if (block?.['type'] !== 'toolResponse' || !result) return undefined;
  const value = asRecord(result['value']);
  return {
    id: asString(block['id']),
    isError: result['status'] === 'error' || value?.['isError'] === true,
    content: value?.['content'] ?? asString(result['error']),
  };
}

export const gooseAdapter = transcriptAdapter({
  agent: 'goose',
  detect(lines) {
    return !!sessionHeader(lines.find((line) => line.trim()) ?? '');
  },
  open() {
    let summary: SessionSummary | undefined;
    let rejected = false;
    const pending = new Map<string, string>();
    const prs = new Map<string, QualifiedSessionPR>();
    const numbers = new Set<number>();
    const commits = new Set<string>();
    return {
      push(line) {
        if (!line.trim()) return;
        if (!summary) {
          const header = sessionHeader(line);
          if (!header) {
            rejected = true;
            return;
          }
          const usage = asRecord(header.session?.['accumulated_usage']);
          const title = asString(header.session?.['name'])?.trim();
          summary = {
            agent: 'goose',
            source: 'cli',
            sessionId: header.id,
            ...(header.parentSessionId && {
              parentSessionId: header.parentSessionId,
            }),
            cwd: header.cwd,
            startedAt: header.timestamp,
            lastActivityAt: header.timestamp,
            turns: 0,
            toolCallCounts: Object.create(null),
            ...(title && {
              title: truncateTitle(title),
              titleSource: 'inferred',
            }),
            tokens: {
              inputTokens: count(usage?.['input_tokens']),
              outputTokens: count(usage?.['output_tokens']),
              cacheReadTokens: count(usage?.['cache_read_input_tokens']),
              cacheCreationTokens: count(usage?.['cache_write_input_tokens']),
            },
            deliverables: { prNumbers: [], commitShas: [] },
          };
          return;
        }
        const row = entry(line);
        if (!row) return;
        const timestamp = asString(row['timestamp']);
        if (timestamp && Number.isFinite(Date.parse(timestamp)))
          summary.lastActivityAt = timestamp;
        const message = asRecord(row['message']);
        if (row['type'] !== 'message' || !message) return;
        const metadata = asRecord(message['metadata']);
        const model = asString(
          asRecord(metadata?.['inference'])?.['requestedModel'],
        );
        if (model) summary.model = model;
        const blocks = (asArray(message['content']) ?? []).map(asRecord);
        if (
          message['role'] === 'user' &&
          metadata?.['userVisible'] !== false &&
          blocks.some((block) => block?.['type'] === 'text')
        )
          summary.turns++;
        for (const block of blocks) {
          const call = gooseToolRequest(block);
          if (call && isSafeIdentifier(call.name)) {
            summary.toolCallCounts[call.name] =
              (summary.toolCallCounts[call.name] ?? 0) + 1;
            summary.lastToolCall = {
              name: call.name,
              timestamp: summary.lastActivityAt,
            };
            const command = asString(asRecord(call.arguments)?.['command']);
            if (
              call.name === 'shell' &&
              call.id &&
              command &&
              isDeliverableCommand(command)
            )
              pending.set(call.id, command);
          }
          const response = gooseToolResponse(block);
          if (!response?.id) continue;
          const command = pending.get(response.id);
          pending.delete(response.id);
          if (!command || response.isError) continue;
          const found = findDeliverables(response.content);
          for (const n of found.prNumbers) numbers.add(n);
          for (const sha of found.commitShas) commits.add(sha);
          if (isPRPublicationCommand(command))
            for (const pr of findQualifiedPRs(response.content))
              prs.set(JSON.stringify(pr), pr);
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
