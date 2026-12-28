/** Stands in for an inline code span while formatting is removed. */
const CODE = '\uE000';

/** A line without its Markdown formatting. Only a matched pair around
 *  words counts as formatting. Everything else is text and stays: `_id`,
 *  `foo_bar`, `2 * 3`, a glob, `**kwargs`, anything in a code span. */
function plainLine(line: string, mode: 'queue' | 'excerpt', table: boolean) {
  if (/^\s*(?:```|~~~)/.test(line)) return '';
  const spans: string[] = [];
  return (
    line
      .replaceAll(CODE, '')
      // Block markers: headings, quotes, list bullets, numbered items.
      .replace(/^\s*(?:>\s*)+/u, '')
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/u, '')
      .replace(/^\[([ xX])\]\s+/u, (_, mark: string) =>
        mark === ' ' ? '☐ ' : '☑ ',
      )
      .replace(/`([^`]+)`/g, (_, code: string) => {
        spans.push(code);
        return CODE;
      })
      .replace(/\|/g, (pipe) => (table ? ' ' : pipe))
      .replace(/!?\[([^[\]]{0,300})\]\([^()]{0,2000}\)/g, '$1')
      .replace(/https?:\/\/\S+/g, (url) => (mode === 'queue' ? '' : url))
      .replace(
        /(?<![\p{L}\p{N}*_])(\*{1,3}|~~|_)(?=[\p{L}\p{N}\uE000])(.*?)(?<=[\p{L}\p{N}.!?:)%\uE000])\1(?![\p{L}\p{N}*_])/gu,
        '$2',
      )
      .replaceAll(CODE, () => spans.shift() ?? '')
      .trim()
  );
}

function tableRule(line: string) {
  return (
    line.includes('|') &&
    line
      .trim()
      .replace(/^\||\|$/gu, '')
      .split('|')
      .every((cell) => /^:?-+:?$/u.test(cell.trim()))
  );
}

/** Inert, single-line text for labels and excerpts. Only Work queue rows
 * suppress slash commands and bare links. Bound untrusted input before
 * matching, but strip formatting before clipping to the display limit. */
export function markdownText(
  text: string,
  mode: 'queue' | 'excerpt' = 'excerpt',
) {
  const lines = text
    .slice(0, 2000)
    // Keep inline code intact. A comment, even one cut off by the input
    // limit, separates its neighbors so they cannot form a new token.
    .split(/(`[^`\n]+`|<!--[\s\S]*?(?:-->|$))/gu)
    .map((part) => (part.startsWith('<!--') ? ' ' : part))
    .join('')
    .split('\n');
  let table = false;
  return lines
    .map((line, index) => {
      // A separator after a header distinguishes tables from shell pipes.
      if (!line.includes('|')) table = false;
      else if (!table) table = tableRule(lines[index + 1] ?? '');
      else if (tableRule(line)) return '';
      return plainLine(line, mode, table);
    })
    .filter(
      (line) =>
        mode !== 'queue' ||
        (/[\p{L}\p{N}]/u.test(line) && !/^\/[a-z][\w-]*(?:\s|$)/.test(line)),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
