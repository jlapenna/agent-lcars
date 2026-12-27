/** In browsers that have it: JSON text kept as written (TC39 proposal). */
const { rawJSON, isRawJSON } = JSON as {
  rawJSON?: (text: string) => object;
  isRawJSON?: (value: unknown) => boolean;
};
type Reviver = (
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

/**
 * JSON for display. A number that JavaScript would show differently, such as a
 * long id, keeps its own text, and `JSON.stringify` writes that text back.
 */
export function parseJson(text: string): unknown {
  const keepNumbers: Reviver = (_, value, context) =>
    typeof value === 'number' &&
    context?.source !== undefined &&
    context.source !== String(value) &&
    rawJSON
      ? rawJSON(context.source)
      : value;
  return JSON.parse(text, keepNumbers);
}

/** Whether a parsed value holds others, and is not a number kept as text. */
export const isContainer = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !isRawJSON?.(value);
