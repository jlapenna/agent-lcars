import 'server-only';

import {
  PASSAGE_KINDS,
  type PassageKind,
  type SessionSource,
} from '@agent-lcars/telemetry';
import { z } from 'zod';

import { runBigQuery } from './bigquery';

/** Ranked search over the passages of archived sessions
 * (docs/transcript-search.md#ranking). */

const MAX_BYTES_READ = 60e9;
const TIMEOUT_MS = 50_000;
/** Enough to fill a page after sessions are checked against their entries. */
const SESSIONS = 200;

const COMMON_WORDS = new Set(
  'a an and are as at be because by did do does each for from go how in into is it its of on or our should so than that the them they this to up was we what when where which who why will with use uses using'.split(
    ' ',
  ),
);

export interface TranscriptSearch {
  q: string;
  days: number;
  agent?: string;
  /** A host's name, or `runner`. */
  host?: string;
  /** Sessions of hosts (`cli`) or of runners. */
  source?: SessionSource;
  kind?: PassageKind;
  tool?: string;
}

const passageSchema = z.object({
  kind: z.enum(PASSAGE_KINDS),
  tool: z.string().nullable(),
  at: z.string(),
  subagent: z.boolean(),
  excerpt: z.string(),
});
export interface FoundSession {
  sessionId: string;
  passages: z.infer<typeof passageSchema>[];
}

const wordsIn = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];

function stem(word: string): string {
  const ending = ['ing', 'ed', 'es', 's'].find(
    (end) => word.endsWith(end) && word.length - end.length >= 4,
  );
  return ending ? word.slice(0, -ending.length) : word;
}

/** The words to look for, longest first, and the phrases that must appear.
 * Undefined when there is nothing to look for. */
export function searchTerms(
  q: string,
): { words: string[]; phrases: string[] } | undefined {
  const phrases = [...q.matchAll(/"([^"]+)"/gu)].flatMap(([, phrase = '']) =>
    phrase.trim() ? [phrase.trim().toLowerCase()] : [],
  );
  const all = wordsIn(q);
  const telling = all.filter(
    (word) => word.length > 1 && !COMMON_WORDS.has(word),
  );
  const words = [
    ...new Set((telling.length > 0 ? telling : all).map(stem)),
  ].toSorted((a, b) => b.length - a.length);
  return words.length > 0 ? { words, phrases } : undefined;
}

/** The words hold only letters, marks, digits and underscores. RE2 finds word
 * boundaries in ASCII alone, so words of other scripts match anywhere. */
const pattern = (words: readonly string[]) =>
  words.every((word) => /^\w+$/u.test(word))
    ? `(?i)\\b(${words.join('|')})(?:e?s|e?d|ing|er|ion|ly)?\\b`
    : `(?i)(${words.join('|')})`;

const sql = (where: readonly string[]) => `
WITH searches AS (
  SELECT DISTINCT file, call FROM passages
  WHERE time >= TIMESTAMP(@since) AND kind = 'call'
    AND REGEXP_CONTAINS(text, r'lcars session (?:search|show)\\b')
),
saved_answers AS (
  SELECT DISTINCT session,
    REGEXP_EXTRACT(text, r'/tool-results/([^/\\s"]+\\.txt)') AS saved_as
  FROM passages JOIN searches USING (file, call)
  WHERE time >= TIMESTAMP(@since) AND kind IN ('output', 'error')
    AND STRPOS(text, '/tool-results/') > 0
),
current_files AS (
  SELECT file, MAX(revision) AS revision FROM passages GROUP BY file
),
looked AS (
  SELECT session, file, revision, position, part, time, subagent, kind, tool,
    call, text, LENGTH(text) AS size,
    ARRAY(
      SELECT AS STRUCT LOWER(match) AS word, COUNT(*) AS times
      FROM UNNEST(REGEXP_EXTRACT_ALL(text, @pattern)) AS match
      GROUP BY word
    ) AS words
  FROM passages
  WHERE ${where.join('\n    AND ')}
),
matches AS (
  SELECT * EXCEPT (text), FARM_FINGERPRINT(text) AS fingerprint,
    REGEXP_EXTRACT(file, r'/tool-results/([^/]+)$') AS saved_as,
    SUBSTR(text, GREATEST(1, IF(
      ARRAY_LENGTH(@phrases) > 0,
      STRPOS(LOWER(text), @phrases[SAFE_OFFSET(0)]),
      REGEXP_INSTR(text, @pattern)
    ) - 120), 400) AS excerpt
  FROM looked
  WHERE ARRAY_LENGTH(words) > 0
    AND NOT EXISTS (
      SELECT 1 FROM UNNEST(@phrases) AS phrase
      WHERE STRPOS(LOWER(text), phrase) = 0
    )
),
kept AS (
  SELECT matches.* FROM matches
  JOIN current_files USING (file, revision)
  LEFT JOIN searches
    ON searches.file = matches.file AND searches.call = matches.call
  LEFT JOIN saved_answers
    ON saved_answers.session = matches.session
    AND saved_answers.saved_as = matches.saved_as
  WHERE searches.file IS NULL AND saved_answers.session IS NULL
  QUALIFY ROW_NUMBER() OVER (PARTITION BY file, position, part) = 1
),
totals AS (SELECT COUNT(*) AS passages, AVG(size) AS size FROM looked),
weights AS (
  SELECT word, LN(1 + (ANY_VALUE(totals.passages) - COUNT(*) + 0.5) / (COUNT(*) + 0.5)) AS weight
  FROM kept, UNNEST(words), totals GROUP BY word
),
scored AS (
  SELECT session, file, position, part,
    ANY_VALUE(fingerprint) AS fingerprint,
    ANY_VALUE(STRUCT(kind, tool, time, subagent, excerpt)) AS passage,
    ARRAY_AGG(word) AS words,
    SUM(weight * times * 2.2 / (times + 1.2 * (0.25 + 0.75 * kept.size / totals.size)))
      * CASE ANY_VALUE(kind)
          WHEN 'user' THEN 1.3 WHEN 'assistant' THEN 1.2
          WHEN 'error' THEN 1 ELSE 0.5
        END AS score
  FROM kept, UNNEST(words) JOIN weights USING (word) CROSS JOIN totals
  GROUP BY session, file, position, part
),
shared AS (
  SELECT * REPLACE (score / (1 + 0.5 * (sessions - 1)) AS score) FROM (
    SELECT *, COUNT(DISTINCT session) OVER (PARTITION BY fingerprint) AS sessions
    FROM scored
  )
),
distinct_text AS (
  SELECT * FROM shared
  QUALIFY ROW_NUMBER() OVER (PARTITION BY session, fingerprint ORDER BY score DESC) = 1
),
ranked AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY session ORDER BY score DESC, file, position, part) AS place
  FROM distinct_text
),
sessions AS (
  SELECT session, SUM(IF(place <= 3, score * POW(0.5, place - 1), 0)) AS score,
    ARRAY_CONCAT_AGG(words) AS words,
    ARRAY_AGG(IF(place <= 3, passage, NULL) IGNORE NULLS ORDER BY place) AS passages
  FROM ranked WHERE place <= 8 GROUP BY session
)
SELECT session, TO_JSON_STRING(ARRAY(
  SELECT AS STRUCT kind, tool, FORMAT_TIMESTAMP('%FT%TZ', time) AS \`at\`, subagent, excerpt
  FROM UNNEST(passages)
))
FROM sessions
ORDER BY score * (0.3 + 0.7 * (SELECT COUNT(DISTINCT word) FROM UNNEST(words) AS word) / @wanted) DESC, session
LIMIT ${SESSIONS}`;

/** Sessions that match, best first. Undefined when `q` holds no word. */
export async function searchTranscripts({
  q,
  days,
  agent,
  host,
  source,
  kind,
  tool,
}: TranscriptSearch): Promise<FoundSession[] | undefined> {
  const terms = searchTerms(q);
  if (!terms) return undefined;
  const rows = await runBigQuery({
    sql: sql([
      'time >= TIMESTAMP(@since)',
      kind ? 'kind = @kind' : "kind != 'injected'",
      ...(agent ? ['agent = @agent'] : []),
      ...(tool ? ['LOWER(tool) = LOWER(@tool)'] : []),
      ...(source
        ? [`STARTS_WITH(file, '${source === 'cli' ? 'hosts/' : 'runs/'}')`]
        : []),
      ...(host === 'runner'
        ? ["STARTS_WITH(file, 'runs/')"]
        : host
          ? ["STARTS_WITH(file, 'hosts/')", 'place = @host']
          : []),
    ]),
    parameters: {
      since: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
      pattern: pattern(terms.words),
      phrases: terms.phrases,
      wanted: terms.words.length,
      ...(kind && { kind }),
      ...(agent && { agent }),
      ...(tool && { tool }),
      ...(host && host !== 'runner' && { host }),
    },
    maximumBytesBilled: MAX_BYTES_READ,
    timeoutMs: TIMEOUT_MS,
  });
  return rows.map(([session, passages]) => ({
    sessionId: z.string().parse(session),
    passages: z
      .array(passageSchema)
      .parse(JSON.parse(z.string().parse(passages))),
  }));
}
