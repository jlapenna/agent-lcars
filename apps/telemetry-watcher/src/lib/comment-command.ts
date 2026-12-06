import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import {
  type AgentEventKey,
  type CommentReceipt,
  isCommentSource,
  parseAgentEventKey,
  parseSubscriptionAddress,
  validateSubscriptionRequest,
} from '@agent-lcars/work';
import { z } from 'zod';

import { eventsSocketPath } from './events/local-protocol';
import { OUTLINE_ORIGIN, outlineSourceApi } from './events/outline-client';
import {
  dispatchedRun,
  runEventsClient,
  type SessionEventsCommandDeps,
} from './session-events-command';
import { resolveSessionId } from './session-id';

const usage =
  'lcars comment <key-or-uri> --body-file <path> [--parent-comment-id <outline-comment-uuid>]\nPost a GitHub PR, issue, or Outline document comment and identify it to your active --exclude-self watches.';

interface Publication {
  commentId: string;
  url: string;
}

async function publishComment(
  key: AgentEventKey,
  body: string,
  operation: string,
  env: NodeJS.ProcessEnv,
  parentCommentId?: string,
): Promise<Publication> {
  if (key.source === 'outline:doc') {
    const credential = env['OUTLINE_AGENT_API_KEY'];
    if (!credential) throw new Error('OUTLINE_AGENT_API_KEY is required');
    await outlineSourceApi(credential).createComment({
      id: operation,
      documentId: key.id,
      parentCommentId,
      text: body,
    });
    return {
      commentId: operation,
      url: `${OUTLINE_ORIGIN}/doc/${key.id}?commentId=${operation}`,
    };
  }
  const [repo, number] = key.id.split('#');
  const path = `repos/${repo}/issues/${number}`;
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'POST',
        path + '/comments',
        '--input',
        '-',
        '--jq',
        '{id: (.id | tostring), issue_url}',
      ],
      { env, timeout: 30_000 },
      (error, stdout) => {
        if (error) reject(new Error('GitHub did not confirm the comment'));
        else resolve(stdout);
      },
    );
    child.stdin?.on('error', () => {
      /* execFile reports a failed writer or process. */
    });
    child.stdin?.end(JSON.stringify({ body }));
  });
  const receipt = z
    .object({
      id: z.string().regex(/^[1-9][0-9]{0,19}$/u),
      issue_url: z.string(),
    })
    .parse(JSON.parse(result));
  if (receipt.issue_url.toLowerCase() !== `https://api.github.com/${path}`)
    throw new Error('GitHub comment identity mismatch');
  const section = key.source === 'github:pr' ? 'pull' : 'issues';
  return {
    commentId: receipt.id,
    url: `https://github.com/${repo}/${section}/${number}#issuecomment-${receipt.id}`,
  };
}

export async function executeCommentCommand(
  argv: readonly string[],
  deps: SessionEventsCommandDeps,
  publish = publishComment,
): Promise<number> {
  let key: AgentEventKey;
  let bodyFile: string;
  let parentCommentId: string | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        'body-file': { type: 'string' },
        'parent-comment-id': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      deps.stdout(usage);
      return 0;
    }
    if (positionals.length !== 1 || !values['body-file'])
      throw new Error(usage);
    const address = parseSubscriptionAddress({ key: positionals[0] });
    if (!address.ok) throw new Error(address.error);
    const validated = validateSubscriptionRequest(address.value);
    if (!validated.ok) throw new Error(validated.error);
    const parsed = parseAgentEventKey(validated.value.key);
    if (!parsed.ok || !isCommentSource(parsed.value.source))
      throw new Error('Expected a GitHub PR, GitHub issue or Outline document');
    key = parsed.value;
    parentCommentId = values['parent-comment-id'];
    if (parentCommentId !== undefined) {
      if (
        key.source !== 'outline:doc' ||
        !z.uuid().safeParse(parentCommentId).success
      )
        throw new Error(
          '--parent-comment-id requires an Outline document and a comment UUID',
        );
      parentCommentId = parentCommentId.toLowerCase();
    }
    if (
      key.source.startsWith('github:') &&
      key.id
        .split('#')[0]
        .split('/')
        .some((segment) => segment === '.' || segment === '..')
    )
      throw new Error('Invalid GitHub repository');
    if (key.source === 'outline:doc' && !deps.env['OUTLINE_AGENT_API_KEY'])
      throw new Error('OUTLINE_AGENT_API_KEY is required');
    bodyFile = values['body-file'];
  } catch (error) {
    deps.stderr(error instanceof Error ? error.message : usage);
    return 2;
  }

  const run = dispatchedRun(deps.env);
  let record: (input: CommentReceipt) => Promise<{ recorded: boolean }>;
  if (run) {
    const client = runEventsClient(
      deps.env,
      run.token,
      deps.fetch ?? globalThis.fetch,
    );
    record = (input) =>
      client.commentReceipt(
        { ...input, runId: run.runId },
        { signal: AbortSignal.timeout(30_000) },
      );
  } else {
    const session = resolveSessionId(deps.env);
    const socket = eventsSocketPath(deps.env);
    if (!session.ok || !socket) {
      deps.stderr('A live LCARS session and events socket are required');
      return 1;
    }
    record = async (input) => {
      const r = await deps.call(socket, {
        version: 1,
        op: 'comment-receipt',
        sessionId: session.sessionId,
        ...input,
      });
      if (!r.ok) throw new Error(`Events socket: ${r.reason}`);
      if (!r.response.ok) throw new Error(r.response.message);
      if (!('recorded' in r.response))
        throw new Error('Unexpected comment receipt response');
      return r.response;
    };
  }
  const operation = randomUUID();
  let started = false;
  let publication: Publication | undefined;
  try {
    const body = await readFile(bodyFile, 'utf8');
    if (!body.trim()) throw new Error('Comment body is empty');
    const receipt = { key: key.key, operation };
    const reservation = await record(receipt);
    started = true;
    publication = await publish(
      key,
      body,
      operation,
      deps.env,
      parentCommentId,
    );
    deps.stdout(publication.url);
    if (reservation.recorded) {
      const confirmed = await record({
        ...receipt,
        commentId: publication.commentId,
      });
      if (!confirmed.recorded) throw new Error('Reservation no longer present');
    }
    return 0;
  } catch (error) {
    if (publication)
      deps.stderr(
        'The comment was posted. Its LCARS receipt was not confirmed. Do not repost.',
      );
    else if (started)
      deps.stderr(
        'The provider did not confirm creation. Check the target before retrying.',
      );
    else
      deps.stderr(
        error instanceof Error ? error.message : 'Comment preparation failed',
      );
    return 1;
  }
}
