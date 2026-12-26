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

export function piSessionHeader(line: string) {
  const row = entry(line);
  const id = asString(row?.['id']);
  const cwd = asString(row?.['cwd']);
  const timestamp = asString(row?.['timestamp']);
  if (
    row?.['type'] !== 'session' ||
    !id ||
    !isSafeIdentifier(id) ||
    !cwd ||
    !timestamp ||
    !Number.isFinite(Date.parse(timestamp))
  )
    return undefined;
  return { id, cwd, timestamp };
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

// A session is an append-only tree. Count each recorded invocation once,
// including work on branches the user subsequently navigated away from.
export const piAdapter = transcriptAdapter({
  agent: 'pi',
  detect(lines) {
    return !!piSessionHeader(lines.find((line) => line.trim()) ?? '');
  },
  open() {
    let summary: SessionSummary | undefined;
    const pending = new Map<string, string>();
    const prs = new Map<string, QualifiedSessionPR>();
    const numbers = new Set<number>();
    const commits = new Set<string>();
    let rejected = false;
    return {
      push(line) {
        if (!line.trim()) return;
        if (!summary) {
          const header = piSessionHeader(line);
          if (!header) {
            rejected = true;
            return;
          }
          summary = {
            agent: 'pi',
            source: 'cli',
            sessionId: header.id,
            cwd: header.cwd,
            startedAt: header.timestamp,
            lastActivityAt: header.timestamp,
            turns: 0,
            toolCallCounts: Object.create(null),
            tokens: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
            deliverables: { prNumbers: [], commitShas: [] },
          };
          return;
        }
        const row = entry(line);
        if (!row) return;
        if (row['type'] === 'session') {
          rejected = true;
          return;
        }
        const timestamp = asString(row['timestamp']);
        if (timestamp && Number.isFinite(Date.parse(timestamp)))
          summary.lastActivityAt = timestamp;
        if (row['type'] === 'session_info') {
          const name = asString(row['name'])?.trim();
          if (name) {
            summary.title = truncateTitle(name);
            summary.titleSource = 'declared';
          }
        }
        if (row['type'] !== 'message') return;
        const message = asRecord(row['message']);
        if (!message) return;
        const content = message['content'];
        const blocks = (asArray(content) ?? []).map(asRecord);
        if (message['role'] === 'user') {
          summary.turns++;
          const text =
            asString(content) ??
            asString(blocks.find((b) => b?.['type'] === 'text')?.['text']);
          if (!summary.title && text?.trim()) {
            summary.title = truncateTitle(text);
            summary.titleSource = 'inferred';
          }
        } else if (message['role'] === 'assistant') {
          const model = asString(message['model']);
          if (model) summary.model = model;
          const usage = asRecord(message['usage']);
          summary.tokens.inputTokens += count(usage?.['input']);
          summary.tokens.outputTokens += count(usage?.['output']);
          summary.tokens.cacheReadTokens += count(usage?.['cacheRead']);
          summary.tokens.cacheCreationTokens += count(usage?.['cacheWrite']);
          for (const block of blocks) {
            const name = asString(block?.['name']);
            if (
              block?.['type'] !== 'toolCall' ||
              !name ||
              !isSafeIdentifier(name)
            )
              continue;
            summary.toolCallCounts[name] =
              (summary.toolCallCounts[name] ?? 0) + 1;
            summary.lastToolCall = { name, timestamp: summary.lastActivityAt };
            const id = asString(block['id']);
            const command = asString(asRecord(block['arguments'])?.['command']);
            if (
              name === 'bash' &&
              id &&
              command &&
              isDeliverableCommand(command)
            )
              pending.set(id, command);
          }
        } else if (message['role'] === 'toolResult') {
          const id = asString(message['toolCallId']);
          if (!id) return;
          const command = pending.get(id);
          pending.delete(id);
          if (
            !command ||
            message['isError'] !== false ||
            message['toolName'] !== 'bash'
          )
            return;
          const found = findDeliverables(content);
          for (const n of found.prNumbers) numbers.add(n);
          for (const sha of found.commitShas) commits.add(sha);
          if (isPRPublicationCommand(command))
            for (const pr of findQualifiedPRs(content))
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
