// Slack caps each section block at 3,000 characters and refuses a message
// whose blocks exceed its total payload or 50-block ceiling.
export const SLACK_SECTION_LIMIT = 3_000;
export const SLACK_CONTENT_LIMIT = 9_000;
export const SLACK_MAX_BLOCKS = 50;

const CODE_FENCE_OVERHEAD = '```\n\n```'.length;

export interface SlackBudget {
  left: number;
  truncated: boolean;
}

export const createSlackBudget = (
  limit = SLACK_CONTENT_LIMIT,
): SlackBudget => ({
  left: limit,
  truncated: false,
});

export const escapeMrkdwn = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const mrkdwnSection = (text: string) => ({
  type: 'section',
  text: { type: 'mrkdwn', text, verbatim: true },
});

function safeHttpsUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    [...trimmed].some(
      (ch) => (ch.codePointAt(0) ?? 0) <= 0x20 || /\s/u.test(ch),
    )
  )
    return undefined;
  const url = URL.parse(trimmed);
  if (!url || url.protocol !== 'https:' || url.username || url.password)
    return undefined;
  return url;
}

export function formatSlackHref(url: URL): string {
  return url.href
    .replaceAll('&', '&amp;')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('|', '%7C');
}

function decodeLabelPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function formatBareUrlLabel(url: URL): string {
  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    const [owner, repo, kind, target, sub] = parts;
    if (
      owner &&
      repo &&
      (kind === 'pull' || kind === 'issues') &&
      target &&
      /^\d+$/u.test(target) &&
      parts.length <= 5
    ) {
      const base = `${owner}/${repo}#${target}`;
      if (
        url.hash.startsWith('#issuecomment-') ||
        url.hash.startsWith('#discussion_r') ||
        url.hash.startsWith('#pullrequestreview-')
      )
        return `${base} (comment)`;
      return sub ? `${base} (${sub})` : base;
    }
    if (
      owner &&
      repo &&
      kind === 'commit' &&
      target &&
      /^[0-9a-f]{7,40}$/iu.test(target) &&
      parts.length === 4
    )
      return `${owner}/${repo}@${target.slice(0, 7)}`;
    if (
      owner &&
      repo &&
      kind === 'actions' &&
      target === 'runs' &&
      sub &&
      /^\d+$/u.test(sub)
    )
      return `${owner}/${repo} run #${sub}`;
  }
  const cleanPath = decodeLabelPath(url.pathname.replace(/\/+$/u, ''));
  const full = (url.host + cleanPath).replace(/\s+/gu, ' ');
  if (full.length <= 64) return full;
  const segments = cleanPath.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (last && url.host.length + last.length + 3 <= 64)
    return `${url.host}/…/${last}`;
  return `${full.slice(0, 63)}…`;
}

const FILE_EXTENSIONS = new Set([
  'c',
  'cc',
  'cjs',
  'conf',
  'cpp',
  'css',
  'csv',
  'go',
  'h',
  'hcl',
  'html',
  'ini',
  'java',
  'js',
  'json',
  'jsx',
  'kt',
  'lock',
  'log',
  'md',
  'mdx',
  'mjs',
  'mts',
  'pdf',
  'png',
  'proto',
  'py',
  'rb',
  'rs',
  'scss',
  'sh',
  'sql',
  'svg',
  'tf',
  'toml',
  'ts',
  'tsx',
  'txt',
  'xml',
  'yaml',
  'yml',
]);

function visibleMrkdwnText(formatted: string): string {
  return formatted
    .replaceAll(/[*_~`\u200b]/gu, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim();
}

function claimedOriginHost(visibleLabel: string): string | undefined {
  if (/^https?:\/\//iu.test(visibleLabel))
    return URL.parse(visibleLabel)?.host.toLowerCase();
  const hostMatch = /^((?:[a-z0-9-]+\.)+([a-z]{2,}))(?:([/:?#])\S*)?$/iu.exec(
    visibleLabel,
  );
  if (!hostMatch) return undefined;
  const [, host = '', tld = '', suffix] = hostMatch;
  if (
    !suffix &&
    host.split('.').length === 2 &&
    FILE_EXTENSIONS.has(tld.toLowerCase())
  )
    return undefined;
  return URL.parse(`https://${visibleLabel}`)?.host.toLowerCase();
}

function formatLinkLabel(rawLabel: string, target: URL): string {
  const compact = rawLabel.replace(/\s+/gu, ' ').trim();
  if (!compact) return escapeMrkdwn(formatBareUrlLabel(target));
  const rendered = formatInline(compact, false);
  const claimed = claimedOriginHost(visibleMrkdwnText(rendered));
  return claimed && claimed !== target.host.toLowerCase()
    ? `${rendered} (${escapeMrkdwn(target.host)})`
    : rendered;
}

function slackLink(rawUrl: string, rawLabel?: string): string {
  const url = safeHttpsUrl(rawUrl);
  if (!url)
    return rawLabel !== undefined
      ? formatInline(rawLabel, false)
      : escapeMrkdwn(rawUrl);
  const label =
    rawLabel === undefined
      ? escapeMrkdwn(formatBareUrlLabel(url))
      : formatLinkLabel(rawLabel, url);
  return `<${formatSlackHref(url)}|${label}>`;
}

function findExactBacktickClose(
  text: string,
  from: number,
  ticks: number,
): number {
  let pos = from;
  while (pos < text.length) {
    if (text[pos] !== '`') {
      pos++;
      continue;
    }
    let run = 0;
    while (text[pos + run] === '`') run++;
    if (run === ticks) return pos;
    pos += run;
  }
  return -1;
}

function readBracketed(text: string, start: number): [string, number] | null {
  if (text[start] !== '[') return null;
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (text[i + ticks] === '`') ticks++;
      const close = findExactBacktickClose(text, i + ticks, ticks);
      if (close === -1) {
        i += ticks;
        continue;
      }
      i = close + ticks;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return [text.slice(start + 1, i), i + 1];
    }
    i++;
  }
  return null;
}

function readLinkDestination(
  text: string,
  start: number,
): [string, number] | null {
  if (text[start] !== '(') return null;
  let i = start + 1;
  while (i < text.length && text[i] === ' ') i++;
  if (text[i] === '<') {
    const endAngle = text.indexOf('>', i + 1);
    if (endAngle === -1) return null;
    const url = text.slice(i + 1, endAngle);
    let rest = endAngle + 1;
    while (rest < text.length && text[rest] !== ')') {
      if (text[rest] === '\n') return null;
      rest++;
    }
    return text[rest] === ')' ? [url, rest + 1] : null;
  }
  const urlStart = i;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return [text.slice(urlStart, i), i + 1];
      depth--;
    } else if (ch === ' ' || ch === '\t') {
      const url = text.slice(urlStart, i);
      let rest = i + 1;
      while (rest < text.length && (text[rest] === ' ' || text[rest] === '\t'))
        rest++;
      const quote = text[rest];
      if (quote === '"' || quote === "'") {
        const closeQuote = text.indexOf(quote, rest + 1);
        if (closeQuote === -1) return null;
        rest = closeQuote + 1;
        while (
          rest < text.length &&
          (text[rest] === ' ' || text[rest] === '\t')
        )
          rest++;
        return text[rest] === ')' ? [url, rest + 1] : null;
      }
      return null;
    }
    i++;
  }
  return null;
}

function trimBareUrl(candidate: string): string {
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1] ?? '';
    if (/[.,;:!?]/u.test(last)) {
      end--;
      continue;
    }
    if (last === ')' || last === ']') {
      const open = last === ')' ? '(' : '[';
      const slice = candidate.slice(0, end);
      const opens = [...slice].filter((c) => c === open).length;
      const closes = [...slice].filter((c) => c === last).length;
      if (closes > opens) {
        end--;
        continue;
      }
    }
    if (last === "'" || last === '"') {
      end--;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

function findClosingDelimiter(
  text: string,
  from: number,
  delimiter: string,
): number {
  let i = from;
  while (i <= text.length - delimiter.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      let ticks = 0;
      while (text[i + ticks] === '`') ticks++;
      const close = findExactBacktickClose(text, i + ticks, ticks);
      if (close === -1) {
        i += ticks;
        continue;
      }
      i = close + ticks;
      continue;
    }
    if (
      text.startsWith(delimiter, i) &&
      text[i - 1] !== ' ' &&
      (delimiter.length > 1 || text[i + 1] !== delimiter)
    )
      return i;
    i++;
  }
  return -1;
}

const isWord = (ch: string | undefined): boolean =>
  ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

const DELIMITERS = [
  ['***', '*_', '_*', false],
  ['**', '*', '*', false],
  ['__', '*', '*', true],
  ['~~', '~', '~', false],
  ['*', '_', '_', false],
  ['_', '_', '_', true],
] as const;

function formatInline(text: string, allowLinks = true): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      if (close !== -1) {
        i = close + 3;
        continue;
      }
    }
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1] ?? '';
      if (/[\\`*_{}[\]()#+\-.!~|<>]/u.test(next)) {
        out += escapeMrkdwn(next);
        i += 2;
        continue;
      }
    }
    if (text[i] === '`') {
      let ticks = 0;
      while (text[i + ticks] === '`') ticks++;
      const close = findExactBacktickClose(text, i + ticks, ticks);
      if (close !== -1) {
        let rawInner = text.slice(i + ticks, close);
        if (
          rawInner.length >= 2 &&
          rawInner.startsWith(' ') &&
          rawInner.endsWith(' ') &&
          rawInner.trim().length > 0
        )
          rawInner = rawInner.slice(1, -1);
        const inner = rawInner.replaceAll('`', 'ʼ');
        out += `\`${escapeMrkdwn(inner || ' ')}\``;
        i = close + ticks;
        continue;
      }
      out += '`'.repeat(ticks);
      i += ticks;
      continue;
    }
    if (allowLinks && (text[i] === '[' || text.startsWith('![', i))) {
      const bang = text[i] === '!';
      const labelMatch = readBracketed(text, bang ? i + 1 : i);
      const destMatch = labelMatch
        ? readLinkDestination(text, labelMatch[1])
        : null;
      if (labelMatch && destMatch) {
        out += slackLink(destMatch[0], labelMatch[0]);
        i = destMatch[1];
        continue;
      }
    }
    if (allowLinks && text.startsWith('<https://', i)) {
      const close = text.indexOf('>', i + 9);
      if (close !== -1) {
        const candidate = text.slice(i + 1, close);
        if (!/[|\s<>]/u.test(candidate) && safeHttpsUrl(candidate)) {
          out += slackLink(candidate);
          i = close + 1;
          continue;
        }
      }
    }
    if (
      allowLinks &&
      text.startsWith('https://', i) &&
      (i === 0 || !/[\w/]/u.test(text[i - 1] ?? ''))
    ) {
      const raw = /^https:\/\/[^\s<>]+/u.exec(text.slice(i))?.[0];
      const trimmed = raw ? trimBareUrl(raw) : '';
      if (trimmed && safeHttpsUrl(trimmed)) {
        out += slackLink(trimmed);
        i += trimmed.length;
        continue;
      }
    }
    let matchedDelimiter = false;
    for (const [delim, open, close, wordBound] of DELIMITERS) {
      if (
        text.startsWith(delim, i) &&
        text[i + delim.length] !== undefined &&
        text[i + delim.length] !== ' ' &&
        (!wordBound || !isWord(text[i - 1]))
      ) {
        const end = findClosingDelimiter(text, i + delim.length, delim);
        if (
          end !== -1 &&
          end > i + delim.length &&
          (!wordBound || !isWord(text[end + delim.length]))
        ) {
          out +=
            open +
            formatInline(text.slice(i + delim.length, end), allowLinks) +
            close;
          i = end + delim.length;
          matchedDelimiter = true;
          break;
        }
      }
    }
    if (matchedDelimiter) continue;
    out += escapeMrkdwn(text[i] ?? '');
    i++;
  }
  return out.replaceAll('```', '`\u200b``');
}

const sanitizeFenceContent = (code: string): string =>
  escapeMrkdwn(code.replaceAll('```', '`\u200b``'));

export const wrapCodeFence = (escapedCode: string): string =>
  `\`\`\`\n${escapedCode}\n\`\`\``;

function stripTrailingHeadingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  let hashes = end;
  while (hashes > 0 && text[hashes - 1] === '#') hashes--;
  if (
    hashes < end &&
    (hashes === 0 || text[hashes - 1] === ' ' || text[hashes - 1] === '\t')
  )
    return text.slice(0, hashes).trim();
  return text.slice(0, end);
}

function formatLine(line: string): string {
  const trimmed = line.trim();
  if (
    trimmed.length >= 3 &&
    (/^[- ]+$/u.test(trimmed) ||
      /^[* ]+$/u.test(trimmed) ||
      /^[_ ]+$/u.test(trimmed)) &&
    trimmed.replaceAll(' ', '').length >= 3
  )
    return '───';
  const heading = /^[ \t]*#{1,6}[ \t]+(\S.*)$/u.exec(line);
  if (heading) {
    const content = stripTrailingHeadingHashes(heading[1] ?? '');
    if (content) return `*${formatInline(content)}*`;
  }
  const task = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(\S.*)?$/u.exec(line);
  if (task) {
    const mark = task[2] === ' ' ? '☐' : '☑';
    return `${task[1]}${mark} ${formatInline(task[3] ?? '')}`;
  }
  const bullet = /^([ \t]*)[-*+][ \t]+(\S.*)?$/u.exec(line);
  if (bullet) return `${bullet[1]}• ${formatInline(bullet[2] ?? '')}`;
  const ordered = /^([ \t]*\d+\.)[ \t]+(\S.*)?$/u.exec(line);
  if (ordered) return `${ordered[1]} ${formatInline(ordered[2] ?? '')}`;
  if (trimmed.startsWith('>')) {
    const rest = trimmed.slice(1);
    return `&gt; ${formatInline(rest.startsWith(' ') ? rest.slice(1) : rest)}`;
  }
  return formatInline(line);
}

export function markdownToMrkdwn(markdown: string): string {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  const out: string[] = [];
  let fence: { char: string; length: number; lines: string[] } | undefined;
  let inComment = false;

  for (const line of lines) {
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/u.exec(line);
      const token = close?.[1];
      if (token && token[0] === fence.char && token.length >= fence.length) {
        out.push(wrapCodeFence(sanitizeFenceContent(fence.lines.join('\n'))));
        fence = undefined;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith('<!--')) {
      const close = trimmed.indexOf('-->', 4);
      if (close === -1) {
        inComment = true;
        continue;
      }
      if (close + 3 === trimmed.length) continue;
    }
    const open = /^[ \t]*(`{3,}|~{3,})/u.exec(line);
    const marker = open?.[1];
    const info = open ? line.slice(open[0].length) : '';
    if (marker && !(marker[0] === '`' && info.includes('`'))) {
      fence = { char: marker[0] ?? '`', length: marker.length, lines: [] };
      continue;
    }
    out.push(formatLine(line));
  }
  if (fence)
    out.push(wrapCodeFence(sanitizeFenceContent(fence.lines.join('\n'))));
  return out.join('\n');
}

/** Adjusts a cut index so it never slices inside a `<https://...>` link token,
 * an `&amp;` / `&lt;` / `&gt;` HTML entity, a UTF-16 surrogate pair, or a
 * standalone ` ``` ` code-fence marker line. */
function safeCutIndex(mrkdwn: string, maxEnd: number): number {
  if (maxEnd >= mrkdwn.length) return mrkdwn.length;
  let cut = maxEnd;
  const lastLink = mrkdwn.lastIndexOf('<https://', cut);
  if (lastLink !== -1) {
    const close = mrkdwn.indexOf('>', lastLink);
    if (close === -1 || close >= cut) cut = lastLink;
  }
  const amp = mrkdwn.lastIndexOf('&', cut - 1);
  if (amp !== -1 && cut - amp <= 5) {
    const semi = mrkdwn.indexOf(';', amp);
    if (semi >= cut) cut = amp;
  }
  const lineStart = mrkdwn.lastIndexOf('\n', Math.max(0, cut - 1)) + 1;
  if (
    cut > lineStart &&
    mrkdwn.startsWith('```', lineStart) &&
    (lineStart + 3 === mrkdwn.length || mrkdwn[lineStart + 3] === '\n') &&
    cut < lineStart + 3
  )
    cut = Math.max(0, lineStart - 1);
  if (cut > 0) {
    const code = mrkdwn.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return cut;
}

function preferredBreak(mrkdwn: string, limit: number): number {
  const safe = safeCutIndex(mrkdwn, limit);
  if (safe >= mrkdwn.length || safe <= 0) return safe;
  const floor = Math.max(1, safe - 400);
  for (const sep of ['\n\n', '\n', ' ']) {
    const idx = mrkdwn.lastIndexOf(sep, safe);
    if (idx >= floor) {
      const candidate = safeCutIndex(mrkdwn, idx);
      if (candidate >= floor) return candidate;
    }
  }
  return safe;
}

function hasUnclosedFence(chunk: string): boolean {
  let count = 0;
  for (const line of chunk.split('\n')) if (line === '```') count++;
  return count % 2 === 1;
}

function closeAndAdvanceFence(
  rawHead: string,
  rawTail: string,
  maxChunk: number,
  reopenTail: boolean,
): { head: string; tail: string } {
  let head = rawHead;
  let tail = rawTail;
  if (!hasUnclosedFence(head)) return { head, tail };
  if (head === '```' || head.endsWith('\n```')) {
    head = head === '```' ? '' : head.slice(0, -4);
    tail = `\`\`\`\n${tail}`;
    return { head, tail };
  }
  if (head.length + 4 > maxChunk) {
    const trimmedCut = safeCutIndex(head, Math.max(0, maxChunk - 4));
    tail = head.slice(trimmedCut) + tail;
    head = head.slice(0, trimmedCut);
    if (head === '```' || head.endsWith('\n```')) {
      head = head === '```' ? '' : head.slice(0, -4);
      return { head, tail: `\`\`\`\n${tail}` };
    }
  }
  if (!head) return { head: '', tail };
  head += '\n```';
  if (tail === '```') tail = '';
  else if (tail.startsWith('```\n')) tail = tail.slice(4);
  else if (tail && reopenTail) tail = `\`\`\`\n${tail}`;
  return { head, tail };
}

export function splitMrkdwn(
  mrkdwn: string,
  sectionLimit = SLACK_SECTION_LIMIT,
): string[] {
  const chunks: string[] = [];
  let rest = mrkdwn;
  while (rest.length > 0) {
    if (rest.length <= sectionLimit) {
      chunks.push(rest);
      break;
    }
    let cut = preferredBreak(rest, sectionLimit - 4);
    if (cut <= 0) cut = Math.min(rest.length, sectionLimit - 4);
    const rawHead = rest.slice(0, cut);
    const rawTail = rest.slice(cut).replace(/^[ \t]*\n/u, '');
    const { head, tail } = closeAndAdvanceFence(
      rawHead,
      rawTail,
      sectionLimit,
      true,
    );
    if (head) chunks.push(head);
    rest = tail;
  }
  return chunks;
}

export function mrkdwnSectionsFromFormatted(
  converted: string,
  budget?: SlackBudget,
): object[] {
  if (!converted) return [];
  if (!budget) return splitMrkdwn(converted).map(mrkdwnSection);
  const sections: object[] = [];
  let rest = converted;
  while (rest.length > 0) {
    if (budget.left <= 0) {
      budget.truncated = true;
      break;
    }
    const maxChunk = Math.min(SLACK_SECTION_LIMIT, budget.left);
    if (rest.length <= maxChunk) {
      sections.push(mrkdwnSection(rest));
      budget.left -= rest.length;
      break;
    }
    const reserve = Math.max(0, maxChunk - 4);
    let cut =
      maxChunk === SLACK_SECTION_LIMIT
        ? preferredBreak(rest, reserve)
        : safeCutIndex(rest, reserve);
    if (cut <= 0) {
      if (maxChunk < SLACK_SECTION_LIMIT) {
        budget.truncated = true;
        budget.left = -1;
        break;
      }
      cut = Math.min(rest.length, reserve);
    }
    const rawHead = rest.slice(0, cut);
    let rawTail = rest.slice(cut);
    if (maxChunk === SLACK_SECTION_LIMIT)
      rawTail = rawTail.replace(/^[ \t]*\n/u, '');
    const { head, tail } = closeAndAdvanceFence(
      rawHead,
      rawTail,
      maxChunk,
      maxChunk === SLACK_SECTION_LIMIT,
    );
    if (!head) {
      budget.truncated = true;
      budget.left = -1;
      break;
    }
    sections.push(mrkdwnSection(head));
    budget.left -= head.length;
    if (maxChunk < SLACK_SECTION_LIMIT && tail.length > 0) {
      budget.truncated = true;
      budget.left = -1;
      break;
    }
    rest = tail;
  }
  return sections;
}

export function markdownSections(
  markdown: string,
  budget?: SlackBudget,
): object[] {
  return mrkdwnSectionsFromFormatted(markdownToMrkdwn(markdown), budget);
}

export function codeSections(code: string, budget?: SlackBudget): object[] {
  if (!code) return [];
  const sanitized = sanitizeFenceContent(code);
  const sections: object[] = [];
  let at = 0;
  while (at < sanitized.length) {
    if (budget && budget.left <= CODE_FENCE_OVERHEAD) {
      budget.truncated = true;
      budget.left = -1;
      break;
    }
    const maxInner = Math.min(
      SLACK_SECTION_LIMIT - CODE_FENCE_OVERHEAD,
      budget ? budget.left - CODE_FENCE_OVERHEAD : Infinity,
    );
    let end = safeCutIndex(
      sanitized,
      Math.min(sanitized.length, at + maxInner),
    );
    if (end <= at) {
      if (budget && maxInner < SLACK_SECTION_LIMIT - CODE_FENCE_OVERHEAD) {
        budget.truncated = true;
        budget.left = -1;
        break;
      }
      end = Math.min(sanitized.length, at + maxInner);
    }
    const wrapped = wrapCodeFence(sanitized.slice(at, end));
    sections.push(mrkdwnSection(wrapped));
    if (budget) budget.left -= wrapped.length;
    at = end;
    if (budget && at < sanitized.length && budget.left <= CODE_FENCE_OVERHEAD) {
      budget.truncated = true;
      budget.left = -1;
      break;
    }
  }
  return sections;
}

function unescapeSlackEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function isAutolinkedFilename(url: string, label: string): boolean {
  if (!url.startsWith('http://')) return false;
  const parsed = URL.parse(url);
  if (
    !parsed ||
    parsed.protocol !== 'http:' ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    parsed.host.toLowerCase() !== label.toLowerCase()
  )
    return false;
  const parts = label.split('.');
  return (
    parts.length === 2 &&
    Boolean(parts[0]) &&
    FILE_EXTENSIONS.has((parts[1] ?? '').toLowerCase())
  );
}

function repeatsAddress(url: string, label: string): boolean {
  const cleanUrl = url.replace(/\/+$/u, '').toLowerCase();
  const cleanLabel = label.replace(/\/+$/u, '').toLowerCase();
  return (
    cleanLabel === cleanUrl ||
    `https://${cleanLabel}` === cleanUrl ||
    `http://${cleanLabel}` === cleanUrl
  );
}

function escapeMarkdownLinkLabel(label: string): string {
  return label
    .replaceAll('\\', '\\\\')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

function convertSlackToken(token: string): string {
  const pipe = token.indexOf('|');
  const target = unescapeSlackEntities(
    pipe === -1 ? token : token.slice(0, pipe),
  ).trim();
  const label =
    pipe === -1
      ? undefined
      : unescapeSlackEntities(token.slice(pipe + 1)).trim();

  if (token.startsWith('#C'))
    return label ? `#${label}` : `<${unescapeSlackEntities(token)}>`;
  if (token.startsWith('!subteam^')) return label || `@${target.slice(1)}`;
  if (token === '!here' || token === '!channel' || token === '!everyone')
    return `@${token.slice(1)}`;
  if (target.startsWith('mailto:')) {
    const email = target.slice('mailto:'.length);
    if (!label || label.toLowerCase() === email.toLowerCase()) return email;
    return `[${escapeMarkdownLinkLabel(label)}](mailto:${email})`;
  }
  if (target.startsWith('https://') || target.startsWith('http://')) {
    if (!label) return target;
    if (isAutolinkedFilename(target, label)) return label;
    if (repeatsAddress(target, label)) return target;
    const safeDestination = target
      .replaceAll('(', '%28')
      .replaceAll(')', '%29')
      .replaceAll(' ', '%20');
    return `[${escapeMarkdownLinkLabel(label)}](${safeDestination})`;
  }
  return `<${unescapeSlackEntities(token)}>`;
}

/** Normalizes Slack Events API wire text (`<url|label>`, `<url>`, auto-linked
 * filenames and `&amp;`/`&lt;`/`&gt;` entities) into standard Markdown while
 * keeping inline and fenced code intact. */
export function slackToMarkdown(slackText: string): string {
  let out = '';
  let i = 0;
  while (i < slackText.length) {
    if (slackText[i] === '`') {
      let ticks = 0;
      while (slackText[i + ticks] === '`') ticks++;
      const lineEnd = ticks >= 3 ? -1 : slackText.indexOf('\n', i + ticks);
      const searchWithin =
        lineEnd === -1 ? slackText : slackText.slice(0, lineEnd);
      const close = findExactBacktickClose(searchWithin, i + ticks, ticks);
      if (close !== -1) {
        out += unescapeSlackEntities(slackText.slice(i, close + ticks));
        i = close + ticks;
        continue;
      }
      out += '`'.repeat(ticks);
      i += ticks;
      continue;
    }
    if (slackText[i] === '<') {
      const close = slackText.indexOf('>', i + 1);
      if (close !== -1) {
        const inner = slackText.slice(i + 1, close);
        if (inner && !/[\n<>]/u.test(inner)) {
          out += convertSlackToken(inner);
          i = close + 1;
          continue;
        }
      }
    }
    if (slackText.startsWith('&lt;', i)) {
      out += '<';
      i += 4;
      continue;
    }
    if (slackText.startsWith('&gt;', i)) {
      out += '>';
      i += 4;
      continue;
    }
    if (slackText.startsWith('&amp;', i)) {
      out += '&';
      i += 5;
      continue;
    }
    out += slackText[i] ?? '';
    i++;
  }
  return out;
}
