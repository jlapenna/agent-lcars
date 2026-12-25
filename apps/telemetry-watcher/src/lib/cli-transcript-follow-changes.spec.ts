import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { transcriptChanges } from './cli-transcript-follow';

describe('transcriptChanges', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-follow-'));
    file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"a":1}\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('yields at once, again after an append, and ends when aborted', async () => {
    const abort = new AbortController();
    const changes = transcriptChanges(file, {
      signal: abort.signal,
      cooldownMs: 20,
    });
    expect((await changes.next()).done).toBe(false);
    const next = changes.next();
    fs.appendFileSync(file, '{"a":2}\n');
    expect((await next).done).toBe(false);
    const last = changes.next();
    abort.abort();
    expect((await last).done).toBe(true);
  });

  it('ends without yielding when its owner is already gone', async () => {
    const abort = new AbortController();
    const changes = transcriptChanges(file, {
      signal: abort.signal,
      alive: () => false,
    });
    expect((await changes.next()).done).toBe(true);
  });
});
