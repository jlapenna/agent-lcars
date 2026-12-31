import { isDeepStrictEqual } from 'node:util';

import {
  isMap,
  isScalar,
  isSeq,
  type Node,
  parseDocument,
  Scalar,
  visit,
  type YAMLMap,
} from 'yaml';

/**
 * The admitted recipe with every declared parameter turned into a Goose
 * `file` parameter, so the worker passes each value (fixed inputs, invocation
 * parameters and the baseline) as a private file path instead of argv. Goose
 * reads the file and substitutes its contents, so templates render exactly as
 * they would with the same value as a string, without Linux's 128 KiB
 * per-argument limit.
 *
 * Goose renders the raw recipe text as a template before it parses YAML, so
 * the rewrite splices only what it changes into the original text: the
 * declaration scalars, and an `indent` filter on each bare parameter
 * reference in a block scalar (see `indentParameters`). Everything else is
 * left byte-for-byte.
 * Goose refuses defaults on file parameters and defaults on optional ones, so
 * every parameter becomes `required` without a default; admission has already
 * resolved every value the worker passes.
 */
// Template regions Goose renders: expressions and statements.
const TEMPLATE_REGION = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/gu;
/** Identifiers a template region can reference (a superset is harmless). */
function templateReferences(text: string): Set<string> {
  const names = new Set<string>();
  for (const [region] of text.matchAll(TEMPLATE_REGION))
    for (const [name] of region.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu))
      names.add(name);
  return names;
}

const TEMPLATE_STRING = String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'`;
const templateRegion = (open: string, close: string) =>
  new RegExp(
    String.raw`${open}(?:${TEMPLATE_STRING}|(?!${close})[^"'])*${close}`,
    'uy',
  );
const EXPRESSION = templateRegion(String.raw`\{\{`, String.raw`\}\}`);
const STATEMENT = templateRegion(String.raw`\{%`, String.raw`%\}`);
const REGION_OPEN = /\{[{%#]/gu;
const RAW = /^\{%[-+]?\s*raw\s*[-+]?%\}$/u;
const END_RAW = /\{%[-+]?\s*endraw\s*[-+]?%\}/gu;
const BARE_REFERENCE =
  /^\{\{([-+]?)\s*([A-Za-z_][A-Za-z0-9_]*)\s*([-+]?)\}\}$/u;

/** The end of the template region that opens at `start`, or -1 if none does. */
function regionEnd(text: string, start: number): number {
  if (text[start + 1] === '#') {
    const close = text.indexOf('#}', start + 2);
    return close < 0 ? -1 : close + 2;
  }
  const region = text[start + 1] === '{' ? EXPRESSION : STATEMENT;
  region.lastIndex = start;
  const token = region.exec(text)?.[0];
  if (token === undefined) {
    // Goose keeps an expression with an unbalanced quote (`{{ don't }}`) as
    // literal text and carries on after it.
    const close = region === EXPRESSION ? text.indexOf('}}', start + 2) : -1;
    return close < 0 ? -1 : close + 2;
  }
  if (!RAW.test(token)) return start + token.length;
  END_RAW.lastIndex = start + token.length;
  return END_RAW.test(text) ? END_RAW.lastIndex : -1;
}

/** Adds `indent` to each bare `{{ name }}`. A name inside a raw section, a
 * comment or a template string belongs to that region and stays as written.
 * An unclosed region makes the template invalid, so the scan stops there. */
function indentReferences(
  text: string,
  keys: ReadonlySet<string>,
  width: number,
): string {
  let output = '';
  let position = 0;
  for (;;) {
    REGION_OPEN.lastIndex = position;
    const start = REGION_OPEN.exec(text)?.index ?? -1;
    const end = start < 0 ? -1 : regionEnd(text, start);
    if (end < 0) return output + text.slice(position);
    const token = text.slice(start, end);
    const [, open, name, close] = BARE_REFERENCE.exec(token) ?? [];
    output +=
      text.slice(position, start) +
      (name !== undefined && keys.has(name)
        ? `{{${open} ${name} | indent(${width}) ${close}}}`
        : token);
    position = end;
  }
}

const FIRST_LINE_INDENT = /^(?:[ \t]*\r?\n)*( *)[^ \r\n]/u;

/**
 * Goose substitutes a value into the recipe text and only then parses the
 * YAML, so the second line of a multi-line value lands at column 0, ends the
 * block scalar and makes the recipe invalid (or adds recipe keys). Indenting
 * the value's later lines to the block's own indentation keeps them inside
 * it, and YAML removes that indentation again, so the prompt still receives
 * the value unchanged. The worker writes every line break YAML knows as \n
 * (`goose-executor.mjs`), the only one `indent` handles. References that
 * already use a filter are the recipe author's own choice and stay as written.
 */
function indentParameters(text: string, keys: ReadonlySet<string>): string {
  const document = parseDocument(text, { uniqueKeys: true });
  const edits: { start: number; end: number; text: string }[] = [];
  visit(document, {
    Scalar(_key, node) {
      if (
        (node.type !== Scalar.BLOCK_LITERAL &&
          node.type !== Scalar.BLOCK_FOLDED) ||
        !node.range ||
        typeof node.value !== 'string'
      )
        return;
      const [start, end] = node.range;
      const source = text.slice(start, end);
      const content = source.indexOf('\n') + 1;
      const written = FIRST_LINE_INDENT.exec(source.slice(content));
      const kept = FIRST_LINE_INDENT.exec(node.value);
      if (!written || !kept) return;
      // What YAML strips: also right for an explicit indicator (`|2`).
      const width = written[1].length - kept[1].length;
      const indent = (value: string) => indentReferences(value, keys, width);
      edits.push({ start, end, text: indent(source) });
      node.value = indent(node.value);
    },
  });
  const expected = document.toJS({ maxAliasCount: 0 });
  let indented = text;
  for (const edit of edits.sort((left, right) => right.start - left.start))
    indented =
      indented.slice(0, edit.start) + edit.text + indented.slice(edit.end);
  const rewritten = parseDocument(indented, { uniqueKeys: true });
  if (
    rewritten.errors.length ||
    !isDeepStrictEqual(rewritten.toJS({ maxAliasCount: 0 }), expected)
  )
    throw new Error('Recipe parameters cannot be passed as files');
  return indented;
}

export function fileParameterRecipe(recipeText: string): string {
  const document = parseDocument(recipeText, { uniqueKeys: true });
  if (document.errors.length) throw new Error('Invalid YAML');
  const parameters = document.get('parameters', true);
  if (!isSeq(parameters)) throw new Error('Recipe parameters must be a list');
  const edits: { start: number; end: number; text: string }[] = [];
  // Expressions inside removed defaults still count as parameter uses for
  // Goose, which refuses a declared parameter no template references.
  const preserved: string[] = [];
  const range = (node: Node | null | undefined) => {
    if (!node?.range) throw new Error('Recipe parameter without source range');
    return node.range;
  };
  for (const item of parameters.items) {
    if (!isMap(item)) throw new Error('Recipe parameter must be a mapping');
    const map = item as YAMLMap;
    for (const pair of map.items) {
      if (!isScalar(pair.key)) continue;
      const value = pair.value as Node | null;
      if (pair.key.value === 'input_type' || pair.key.value === 'requirement') {
        const [start, end] = range(value);
        edits.push({
          start,
          end,
          text: pair.key.value === 'input_type' ? 'file' : 'required',
        });
      } else if (pair.key.value === 'default') {
        let [start] = range(pair.key);
        let end = range(value)[1];
        const lineStart = recipeText.lastIndexOf('\n', start - 1) + 1;
        if (map.flow) {
          // A flow mapping separates entries with commas; drop this entry's.
          const following = /^\s*,/u.exec(recipeText.slice(end));
          if (following) end += following[0].length;
        } else {
          // Remove whole lines in a block mapping, block scalars included.
          const first = !/^[ \t]*$/u.test(recipeText.slice(lineStart, start));
          if (!first) start = lineStart;
          if (recipeText[end - 1] !== '\n') {
            const newline = recipeText.indexOf('\n', end);
            end = newline === -1 ? recipeText.length : newline + 1;
          }
          // `- default: ...` opens the item: pull the next key up onto the
          // dash so it keeps the item's indentation.
          if (first) end += /^[ \t]*/u.exec(recipeText.slice(end))![0].length;
        }
        const removed = recipeText.slice(start, end);
        if (/\{%/u.test(removed))
          throw new Error(
            'Recipe parameter defaults with template statements cannot be passed as files',
          );
        for (const [expression] of removed.matchAll(/\{\{[\s\S]*?\}\}/gu))
          preserved.push(expression.replace(/\s+/gu, ' '));
        edits.push({ start, end, text: '' });
      }
    }
  }
  let text = recipeText;
  for (const edit of edits.sort((left, right) => right.start - left.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  // Keep those references in a branch that never renders, inside a trailing
  // YAML comment: Goose's undeclared-variable analysis still sees them and the
  // rendered recipe gains only an empty comment.
  if (preserved.length)
    text = `${text}${text.endsWith('\n') ? '' : '\n'}# {% if false %}${preserved.join('')}{% endif %}\n`;
  // Goose refuses a declared parameter that no template references; the
  // rewrite must not turn a recipe Goose accepted into one it refuses.
  const before = templateReferences(recipeText);
  const after = templateReferences(text);
  for (const item of parameters.items) {
    const key = isMap(item) ? item.get('key') : undefined;
    if (typeof key === 'string' && before.has(key) && !after.has(key))
      throw new Error(
        `Recipe parameter ${key} would be unused after its defaults are removed`,
      );
  }
  // Prove the splice changed exactly the declarations and nothing else.
  const expected = document.toJS({ maxAliasCount: 0 }) as {
    parameters: Record<string, unknown>[];
  };
  expected.parameters = expected.parameters.map(
    ({ default: _default, ...parameter }) => ({
      ...parameter,
      input_type: 'file',
      requirement: 'required',
    }),
  );
  const rewritten = parseDocument(text, { uniqueKeys: true });
  if (
    rewritten.errors.length ||
    !isDeepStrictEqual(rewritten.toJS({ maxAliasCount: 0 }), expected)
  )
    throw new Error('Recipe parameters cannot be passed as files');
  const keys = new Set<string>();
  for (const item of parameters.items) {
    const key = isMap(item) ? item.get('key') : undefined;
    if (typeof key === 'string') keys.add(key);
  }
  return indentParameters(text, keys);
}

/** Appends LCARS-managed instructions (such as provisioned Outline/Garage
 *  artifact guidance) to a Goose recipe's `instructions` field by splicing
 *  only that scalar's source range (or appending a top-level block at EOF),
 *  leaving parameters, prompt, response schema, and Jinja templates elsewhere
 *  in the recipe byte-for-byte untouched. */
export function appendRecipeInstructions(
  recipeText: string,
  addition: string,
): string {
  const trimmed = addition.trim();
  if (!trimmed) return recipeText;
  const document = parseDocument(recipeText, { uniqueKeys: true });
  if (document.errors.length) throw new Error('Invalid YAML');
  const indentBlock = (text: string, spaces: number) => {
    const pad = ' '.repeat(spaces);
    return text
      .split('\n')
      .map((line) => (line.length ? `${pad}${line}` : ''))
      .join('\n');
  };
  const contents = document.contents;
  if (!isMap(contents)) throw new Error('Recipe must be a YAML mapping');
  const pair = contents.items.find(
    (entry) => isScalar(entry.key) && entry.key.value === 'instructions',
  );
  if (!pair) {
    const prefix = recipeText.endsWith('\n') ? recipeText : `${recipeText}\n`;
    return `${prefix}instructions: |\n${indentBlock(trimmed, 2)}\n`;
  }
  const valueNode = pair.value as Node | null | undefined;
  const existing = document.get('instructions');
  const combined =
    typeof existing === 'string' && existing.trim()
      ? `${existing.trimEnd()}\n\n${trimmed}`
      : trimmed;
  if (!valueNode?.range) {
    throw new Error('Recipe instructions without source range');
  }
  const [start, end] = valueNode.range;
  const lineStart = recipeText.lastIndexOf('\n', start - 1) + 1;
  const keyIndent =
    /^[ \t]*/u.exec(recipeText.slice(lineStart))?.[0].length ?? 0;
  const blockIndent = keyIndent + 2;
  const replacement = `|\n${indentBlock(combined, blockIndent)}`;
  const trailing = recipeText.slice(end);
  const needsNewline = trailing.length > 0 && !trailing.startsWith('\n');
  return (
    recipeText.slice(0, start) +
    replacement +
    (needsNewline ? '\n' : '') +
    trailing
  );
}
