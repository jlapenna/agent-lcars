/** The longest `SessionBlock.ask` stored (docs/hooks-telemetry-design.md §4.8). */
export const SESSION_ASK_MAX = 1000;

// Everything a terminal could act on, but not the newlines between lines.
const ESCAPE_SEQUENCES = new RegExp(
  String.raw`\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)`,
  'gu',
);
const CONTROL_CHARACTERS = /[^\P{Cc}\n\t]/gu;

/** What a session asks as bounded plain text, or undefined when it is empty. */
export function sessionAsk(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value
    .slice(0, SESSION_ASK_MAX * 8)
    .replace(/\r\n?/gu, '\n')
    .replace(ESCAPE_SEQUENCES, '')
    .replace(CONTROL_CHARACTERS, '')
    .trim();
  if (!text) return undefined;
  const characters = [...text];
  return characters.length <= SESSION_ASK_MAX
    ? text
    : `${characters
        .slice(0, SESSION_ASK_MAX - 1)
        .join('')
        .trimEnd()}…`;
}
