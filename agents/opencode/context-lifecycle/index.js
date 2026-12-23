import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

// A working-set budget, not a per-read limit. Recent turns and instructions
// are exempt; native session history remains intact for inspection/recovery.
const READ_HISTORY_BYTES = 96_000;
// Keep policy documents, working notes, dispatch JSON, and unknown formats.
// Only reproducible source-code bodies are eligible for early eviction.
const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|go|py|rs|sh|bash|css|scss|html|vue|svelte|sql)$/i;
const SUMMARY_OUTPUT_TOKENS = 4096;
// Summaries are written with thinking off. Reasoning tokens share the summary
// ceiling, and the lane's default effort can spend all of it before writing a
// word ("Compaction summary reached the output token limit", homelab#4573).
const SUMMARY_REASONING_EFFORT = 'none';
const COMPACTION_HANDOFF_GUIDANCE =
  'Keep the handoff under 600 words. Prioritize the exact task and deliverable, active worktree/branch and claim, completed edits and test results, unresolved questions, and the next concrete action. Preserve required constraints and working-note paths. Merge previous state; omit repeated exploration history and copies of instructions already supplied in the system prompt.';

async function captureSystemInstructionFiles(text) {
  const candidates = [...text.matchAll(/^Instructions from: ([^\n]+)\n/gm)]
    .map((match) => match[1])
    .filter(isAbsolute);
  return (
    await Promise.all(
      candidates.map(async (filepath) => {
        try {
          const info = await stat(filepath);
          if (!info.isFile() || info.size > 1_048_576) return undefined;
          const body = await readFile(filepath, 'utf8');
          const trimmed = body.endsWith('\n') ? body.slice(0, -1) : body;
          return text.includes(`Instructions from: ${filepath}\n${body}`) ||
            text.includes(`Instructions from: ${filepath}\n${trimmed}`)
            ? { filepath, body }
            : undefined;
        } catch {
          return undefined;
        }
      }),
    )
  ).filter(Boolean);
}

async function currentSystemBodies(entries) {
  return (
    await Promise.all(
      (entries ?? []).map(async ({ filepath, body }) => {
        const current = await readFile(filepath, 'utf8').catch(() => undefined);
        return current === body ? body : undefined;
      }),
    )
  ).filter((body) => body !== undefined);
}

function deduplicateInstructions(reminder, loaded, systemBodies) {
  for (const filepath of loaded ?? []) {
    const header = `Instructions from: ${filepath}\n`;
    for (const rawBody of systemBodies) {
      const variants = rawBody.endsWith('\n')
        ? [rawBody, rawBody.slice(0, -1)]
        : [rawBody];
      let matched = false;
      for (const body of variants) {
        const entry = header + body;
        const index = reminder.indexOf(entry);
        if (index < 0) continue;
        // Match an entire instruction file, never a shared prefix or paragraph.
        const tail = reminder.slice(index + entry.length);
        const validBoundary =
          tail.startsWith('\n\nInstructions from: ') ||
          tail.startsWith('\n\n\nInstructions from: ') ||
          tail === '\n</system-reminder>' ||
          tail === '' ||
          tail === '\n';
        if (!validBoundary) continue;
        reminder =
          reminder.slice(0, index) +
          `[Instructions from ${filepath} are already present in the system message.]` +
          tail;
        matched = true;
        break;
      }
      if (matched) break;
    }
  }
  return reminder;
}

// OpenCode inserts a synthetic continuation after a length stop. Only
// consult the typed session history when the request ends in two empty
// assistant turns. The wire messages alone cannot distinguish a user prompt
// from a continuation or count the reasoning tokens.
async function recoverEmptyTurns(session, input) {
  const { messages, options, sessionID } = input;
  if (
    !sessionID ||
    !options ||
    !Array.isArray(messages) ||
    messages.at(-1)?.role !== 'user' ||
    messages.at(-3)?.role !== 'user'
  )
    return;
  for (const index of [-2, -4]) {
    const m = messages.at(index);
    if (
      m?.role !== 'assistant' ||
      !Array.isArray(m.content) ||
      m.content.some((p) => p.type !== 'reasoning')
    )
      return;
  }
  try {
    const history = await session.context({ sessionID });
    for (const index of [-2, -4]) {
      const m = history.at(index);
      if (
        history.at(index + 1)?.type !== 'synthetic' ||
        m?.type !== 'assistant' ||
        m.finish !== 'length' ||
        m.tokens?.output !== 0 ||
        !(m.tokens.reasoning >= 8192) ||
        m.content?.some((p) => p.type !== 'reasoning')
      )
        return;
    }
    options.reasoningEffort = 'none';
  } catch {
    // Unavailable history must not prevent a normal request.
  }
}

export default {
  id: 'context-lifecycle',
  async setup(ctx) {
    const systemFiles = new Map();
    const ac = new AbortController();

    await ctx.session.hook('context', async (input) => {
      await recoverEmptyTurns(ctx.session, input);
      const sessionID = input.sessionID;
      if (sessionID && Array.isArray(input.system)) {
        const sysText = input.system
          .map((part) => (typeof part === 'string' ? part : (part?.text ?? '')))
          .join('\n');
        const files = await captureSystemInstructionFiles(sysText);
        // Auxiliary/compaction requests may carry a different system prompt;
        // never erase the working session's instruction identity.
        if (files.length) systemFiles.set(sessionID, files);
      }

      const bodies = await currentSystemBodies(systemFiles.get(sessionID));
      const messages = input.messages ?? [];
      const assistants = messages.filter((msg) => msg?.role === 'assistant');
      const recentAssistants = new Set(assistants.slice(-2));
      const readCallMeta = new Map();
      for (const assistant of assistants) {
        if (!Array.isArray(assistant.content)) continue;
        for (const part of assistant.content) {
          if (part?.type === 'tool-call' && part.name === 'read' && part.id) {
            readCallMeta.set(part.id, {
              assistant,
              filePath: part.input?.path ?? part.input?.filePath ?? '',
            });
          }
        }
      }

      let remaining = READ_HISTORY_BYTES;
      for (const message of [...messages].reverse()) {
        if (
          message?.role === 'user' &&
          bodies.length > 0 &&
          Array.isArray(message.metadata?.instruction?.paths) &&
          Array.isArray(message.content)
        ) {
          const loaded = message.metadata.instruction.paths;
          message.content = message.content.map((part) =>
            part?.type === 'text' && typeof part.text === 'string'
              ? {
                  ...part,
                  text: deduplicateInstructions(part.text, loaded, bodies),
                }
              : part,
          );
          continue;
        }

        if (message?.role !== 'tool' || !Array.isArray(message.content)) {
          continue;
        }
        const updatedParts = [...message.content];
        for (let i = updatedParts.length - 1; i >= 0; i--) {
          const part = updatedParts[i];
          if (
            part?.type !== 'tool-result' ||
            part.name !== 'read' ||
            part.result?.type !== 'text' ||
            typeof part.result.value !== 'string'
          ) {
            continue;
          }
          const meta = readCallMeta.get(part.id);
          const filePath = meta?.filePath ?? '';
          const isRecent = meta ? recentAssistants.has(meta.assistant) : true;
          const bytes = Buffer.byteLength(part.result.value);
          const eligible = SOURCE_FILE.test(filePath);
          const keep = !eligible || isRecent || bytes <= remaining;
          if (keep && eligible) remaining = Math.max(0, remaining - bytes);
          if (!keep) {
            updatedParts[i] = {
              ...part,
              result: {
                ...part.result,
                value:
                  '[Older read content omitted from this request; retained in session history. Use the original path/offset/limit to reread only if needed.]',
              },
            };
          }
        }
        message.content = updatedParts;
      }
    });

    await ctx.session.hook('compaction', async (input) => {
      if (input.options) {
        input.options.maxTokens = Math.min(
          input.options.maxTokens ?? SUMMARY_OUTPUT_TOKENS,
          SUMMARY_OUTPUT_TOKENS,
        );
        input.options.reasoningEffort = SUMMARY_REASONING_EFFORT;
      }
      const bodies = await currentSystemBodies(
        systemFiles.get(input.sessionID),
      );
      const messages = input.messages ?? [];
      if (bodies.length > 0) {
        for (const message of messages) {
          if (
            message?.role === 'user' &&
            Array.isArray(message.metadata?.instruction?.paths) &&
            Array.isArray(message.content)
          ) {
            const loaded = message.metadata.instruction.paths;
            message.content = message.content.map((part) =>
              part?.type === 'text' && typeof part.text === 'string'
                ? {
                    ...part,
                    text: deduplicateInstructions(part.text, loaded, bodies),
                  }
                : part,
            );
          }
        }
      }
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.role === 'user' && Array.isArray(msg.content)) {
          msg.content = [
            ...msg.content,
            { type: 'text', text: `\n\n${COMPACTION_HANDOFF_GUIDANCE}` },
          ];
          return;
        }
      }
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: COMPACTION_HANDOFF_GUIDANCE }],
      });
    });

    if (typeof ctx.event?.subscribe === 'function') {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            signal: ac.signal,
          })) {
            const id = event?.data?.sessionID ?? event?.data?.info?.id;
            if (event?.type === 'session.deleted' && id) {
              systemFiles.delete(id);
            }
          }
        } catch {
          // Subscription ended on abort/shutdown.
        }
      })();
    }

    return () => {
      ac.abort();
    };
  },
};
