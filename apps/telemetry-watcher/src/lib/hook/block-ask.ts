import { asRecord, sessionAsk } from '@agent-lcars/telemetry';

/** Claude Code asks its questions through the permission prompt of this tool. */
export const QUESTION_TOOL = 'AskUserQuestion';

/** Codex asks its questions through this tool, which does not stop it
 * (docs/hooks-telemetry-design.md §4.8, "Open questions"). */
export const OPEN_QUESTION_TOOL = 'request_user_input_async';

/** The input that says what a tool call would do, most telling first. */
const TELLING_INPUTS = [
  'command',
  'file_path',
  'path',
  'url',
  'pattern',
  'resources',
] as const;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const record = asRecord(entry);
        return record ? [record] : [];
      })
    : [];

function withOptions(question: string | undefined, options: unknown) {
  if (!question) return undefined;
  const labels = Array.isArray(options)
    ? options.flatMap(
        (option) => text(option) ?? text(asRecord(option)?.['label']) ?? [],
      )
    : [];
  return labels.length > 0
    ? `${question}\nOptions: ${labels.join(' · ')}`
    : question;
}

const joined = (parts: readonly (string | undefined)[]): string | undefined =>
  parts.filter(Boolean).join('\n\n') || undefined;

function toolInputText(input: unknown): string | undefined {
  const record = asRecord(input);
  if (!record) return text(input);
  for (const name of TELLING_INPUTS) {
    const value = record[name];
    const found = Array.isArray(value)
      ? text(value.filter((part) => typeof part === 'string').join(' '))
      : text(value);
    if (found) return found;
  }
  return Object.keys(record).length > 0 ? JSON.stringify(record) : undefined;
}

/**
 * What a blocking hook event asks (docs/hooks-telemetry-design.md §4.8, "What
 * is asked"). The fields are Claude Code's and Codex's own; the OpenCode and
 * Pi integrations report theirs under the same names, and an OpenCode form as
 * `form`.
 */
export function blockAsk(
  hookEventName: string,
  payload: Record<string, unknown>,
): string | undefined {
  const message = text(payload['message']);
  if (hookEventName === 'Elicitation') {
    const form = asRecord(payload['form']);
    return sessionAsk(
      message ??
        joined(
          records(form?.['fields']).map((field) =>
            withOptions(
              text(field['description']) ?? text(field['title']),
              field['options'],
            ),
          ),
        ) ??
        text(form?.['title']),
    );
  }
  const tool = text(payload['tool_name']);
  const input = payload['tool_input'];
  const questions = (name: 'question' | 'title') =>
    sessionAsk(
      joined(
        records(asRecord(input)?.['questions']).map((question) =>
          withOptions(text(question[name]), question['options']),
        ),
      ),
    );
  if (hookEventName === 'PostToolUse' && tool === OPEN_QUESTION_TOOL)
    return questions('title');
  if (hookEventName !== 'PermissionRequest') return undefined;
  if (tool === QUESTION_TOOL) return questions('question');
  return sessionAsk(
    message ?? [tool, toolInputText(input)].filter(Boolean).join(': '),
  );
}
