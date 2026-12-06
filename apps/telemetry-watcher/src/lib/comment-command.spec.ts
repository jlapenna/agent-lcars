import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeCommentCommand } from './comment-command';
import type { LocalCallResult, LocalRequest } from './events/local-protocol';

describe('lcars comment', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lcars-comment-'));
    await writeFile(join(dir, 'body'), 'comment with "quotes"\nand $shell');
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  function fixture() {
    const env = {
      CLAUDE_CODE_SESSION_ID: 's1',
      XDG_RUNTIME_DIR: dir,
      PATH: dir + ':' + process.env.PATH,
      OUTLINE_AGENT_API_KEY: 'test-only',
      REQUEST_FILE: join(dir, 'posted'),
    };
    const call = vi.fn(
      async (
        _path: string,
        _input: LocalRequest,
      ): Promise<LocalCallResult> => ({
        ok: true,
        response: { ok: true, recorded: true },
      }),
    );
    return { env, call, stdout: vi.fn(), stderr: vi.fn() };
  }
  function args(key: string) {
    return [key, '--body-file', join(dir, 'body')];
  }
  it('posts a GitHub comment through gh once and confirms its returned ID', async () => {
    const f = fixture();
    await writeFile(
      join(dir, 'gh'),
      `#!/bin/sh
case "$*" in
  *"repos/example/widget/issues/71/comments"*) ;;
  *) exit 1;;
esac
cat >> "$REQUEST_FILE"
echo '{"id":"42","issue_url":"https://api.github.com/repos/example/widget/issues/71"}'
`,
      { mode: 0o700 },
    );
    expect(
      await executeCommentCommand(
        args('lcars://github/pr/Example/Widget%2371'),
        f,
      ),
    ).toBe(0);
    expect(JSON.parse(await readFile(f.env.REQUEST_FILE, 'utf8'))).toEqual({
      body: 'comment with "quotes"\nand $shell',
    });
    const begin = f.call.mock.calls[0][1];
    expect(begin).toMatchObject({
      op: 'comment-receipt',
      sessionId: 's1',
      key: 'github:pr:example/widget#71',
    });
    expect(f.call.mock.calls[1][1]).toEqual({ ...begin, commentId: '42' });
    expect(f.stdout).toHaveBeenCalledWith(
      'https://github.com/example/widget/pull/71#issuecomment-42',
    );
  });
  it('uses the Outline response and reports a lost confirmation without reposting', async () => {
    const f = fixture();
    const documentId = '59faafbc-1792-4c19-a713-ef5816034f24';
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toMatch(/\/api\/comments\.create$/);
      const input = JSON.parse(String(init.body));
      expect(input.documentId).toBe(documentId);
      return Response.json({
        data: { ...input, createdBy: { id: documentId } },
      });
    });
    vi.stubGlobal('fetch', fetch);
    f.call
      .mockResolvedValueOnce({
        ok: true,
        response: { ok: true, recorded: true },
      })
      .mockRejectedValueOnce(new Error('disconnected'));
    expect(
      await executeCommentCommand(args('outline:doc:' + documentId), f),
    ).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(f.call.mock.calls[1][1]).toMatchObject({
      commentId: JSON.parse(String(fetch.mock.calls[0][1].body)).id,
    });
    expect(f.stderr).toHaveBeenCalledWith(
      expect.stringContaining('Do not repost'),
    );
  });
  it.each([true, false])(
    'confirms the reply only when Outline returns the requested parent (matches=%s)',
    async (matches) => {
      const f = fixture();
      const doc = '59faafbc-1792-4c19-a713-ef5816034f24';
      const parent = '45984940-b8da-4863-ba2e-b2b43055d069';
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const input = JSON.parse(String(init.body));
        expect(input).toMatchObject({
          documentId: doc,
          parentCommentId: parent,
        });
        return Response.json({
          data: {
            ...input,
            parentCommentId: matches ? parent : null,
            createdBy: { id: doc },
          },
        });
      });
      vi.stubGlobal('fetch', fetch);
      const result = await executeCommentCommand(
        [...args('outline:doc:' + doc), '--parent-comment-id', parent],
        f,
      );
      expect(result).toBe(matches ? 0 : 1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(f.call).toHaveBeenCalledTimes(matches ? 2 : 1);
    },
  );

  it.each([
    ['github:issue:example/widget#71', '45984940-b8da-4863-ba2e-b2b43055d069'],
    ['outline:doc:59faafbc-1792-4c19-a713-ef5816034f24', 'invalid'],
  ])(
    'rejects an invalid reply target before reserving or posting',
    async (key, parent) => {
      const f = fixture();
      const publish = vi.fn();
      expect(
        await executeCommentCommand(
          [...args(key), '--parent-comment-id', parent],
          f,
          publish,
        ),
      ).toBe(2);
      expect(f.call).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it('uses the native run token for both receipts without a host socket', async () => {
    const f = fixture();
    const fetch = vi.fn(
      async (request: string | URL | Request, init?: RequestInit) => {
        const req = new Request(request, init);
        expect(req.headers.get('authorization')).toBe('Bearer fake-token');
        expect(new URL(req.url).pathname).toMatch(/comment-receipts$/);
        expect(await req.json()).toMatchObject({ runId: 'work:native/r1' });
        return Response.json({ recorded: true });
      },
    );
    const deps = {
      ...f,
      env: {
        LCARS_RUN_ID: 'work:native/r1',
        LCARS_RUN_TOKEN: 'fake-token',
        LCARS_CONSOLE_URL: 'https://lcars.test',
      },
      fetch,
    };
    const publish = vi.fn(async () => ({ commentId: '123', url: 'fake-url' }));
    expect(
      await executeCommentCommand(
        args('github:issue:example/widget#71'),
        deps,
        publish,
      ),
    ).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(f.call).not.toHaveBeenCalled();
  });

  it('reports an uncertain provider response without repeating the write', async () => {
    const f = fixture();
    const publish = vi.fn(async () => {
      throw new Error('connection lost');
    });
    expect(
      await executeCommentCommand(
        args('github:issue:example/widget#71'),
        f,
        publish,
      ),
    ).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(f.call).toHaveBeenCalledTimes(1);
    expect(f.stderr).toHaveBeenCalledWith(
      expect.stringContaining('Check the target'),
    );
  });
  it('does not publish if the reservation fails', async () => {
    const f = fixture();
    const publish = vi.fn();
    f.call.mockRejectedValueOnce(new Error('host unavailable'));
    expect(
      await executeCommentCommand(
        args('github:issue:example/repo#1'),
        f,
        publish,
      ),
    ).toBe(1);
    expect(publish).not.toHaveBeenCalled();
  });
});
