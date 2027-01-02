#!/usr/bin/env node
// Scores `lcars session search` against known answers
// (docs/transcript-search.md#ranking).
//
//   node tools/transcript-search-eval.mjs <questions.json> [search options]
//
// The file holds [{ "question": "...", "sessions": ["<id>", ...] }]: any of the
// sessions is a right answer. It is private, so keep it out of the repository.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const [file, ...options] = process.argv.slice(2);
if (!file) {
  console.error(
    'usage: transcript-search-eval.mjs <questions.json> [search options]',
  );
  process.exit(2);
}
const run = promisify(execFile);
const queue = [...JSON.parse(readFileSync(file, 'utf8')).entries()];
const results = [];
const worker = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [index, { question, sessions }] = next;
    const startedAt = Date.now();
    const { stdout } = await run(
      'lcars',
      ['session', 'search', '--json', '--limit', '50', ...options, question],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const found = JSON.parse(stdout).data.sessions;
    results[index] = {
      place:
        found.findIndex(({ sessionId }) => sessions.includes(sessionId)) + 1,
      ms: Date.now() - startedAt,
    };
  }
};
await Promise.all(Array.from({ length: 4 }, worker));
for (const [index, { place, ms }] of results.entries())
  console.log(`${index + 1}\t${place || 'not in 50'}\t${ms} ms`);
const top = results.filter(({ place }) => place > 0 && place <= 5).length;
console.log(`in the top five: ${top} of ${results.length}`);
