import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { readConsoleSecret } from './console-runtime-secret';
import { denied, resolveRoute } from './work-slack';

const credentials = z.object({
  botToken: z.string().min(1),
  signingSecret: z.string().min(1),
});
async function loadCredentials() {
  const raw = await readConsoleSecret('AGENT_LCARS_SLACK');
  return raw ? credentials.parse(JSON.parse(raw)) : undefined;
}
let cached:
  { load: ReturnType<typeof loadCredentials>; until: number } | undefined;
export async function slackCredentials() {
  if (!process.env['AGENT_LCARS_SLACK_POLICY']) return;
  if (process.env['AGENT_LCARS_SLACK']) return loadCredentials();
  if (!cached || Date.now() >= cached.until) {
    const load = loadCredentials();
    cached = { load, until: Date.now() + 60000 };
    void load.catch(() => {
      if (cached?.load === load) cached = undefined;
    });
  }
  return cached.load;
}

export function slackSignature(headers: Headers) {
  const timestamp = headers.get('x-slack-request-timestamp') ?? '';
  const signature = headers.get('x-slack-signature') ?? '';
  if (
    !/^\d{10}$/u.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !/^v0=[a-f0-9]{64}$/u.test(signature)
  )
    return;
  return { timestamp, signature };
}

export function signedBySlack(
  raw: Buffer,
  { timestamp, signature }: { timestamp: string; signature: string },
  secret: string,
) {
  const expected = createHmac('sha256', secret)
    .update('v0:' + timestamp + ':')
    .update(raw)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'));
}

const result = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  ts: z.string().optional(),
  channel: z
    .object({
      id: z.string(),
      name: z.string(),
      is_archived: z.boolean(),
      is_member: z.boolean(),
      is_private: z.boolean(),
      is_shared: z.boolean(),
      is_ext_shared: z.boolean().optional(),
      is_pending_ext_shared: z.boolean().optional(),
    })
    .or(z.string())
    .optional(),
});

export async function slackApi(
  token: string,
  method:
    | 'conversations.info'
    | 'reactions.add'
    | 'reactions.remove'
    | 'chat.postMessage'
    | 'chat.update'
    | 'views.open',
  body: object,
) {
  const info = method === 'conversations.info';
  const response = await fetch(
    'https://slack.com/api/' +
      method +
      (info
        ? '?' + new URLSearchParams(body as Record<string, string>).toString()
        : ''),
    {
      method: info ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json; charset=utf-8',
      },
      ...(info ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(method.startsWith('chat.') ? 8000 : 1800),
    },
  );
  // A rate-limited message was definitively rejected. Let the queue retry.
  if (response.status === 429)
    return {
      ok: false,
      error: 'ratelimited',
      ts: undefined,
      channel: undefined,
    };
  if (!response.ok) throw new Error('Slack unavailable');
  const parsed = result.safeParse(await response.json());
  if (!parsed.success) throw new Error('Unexpected Slack response');
  return parsed.data;
}

export async function privateChannel(token: string, channel: string) {
  const result = await slackApi(token, 'conversations.info', { channel });
  if (!result.ok) throw new Error('Channel lookup failed');
  const c = result.channel;
  if (
    !c ||
    typeof c === 'string' ||
    c.id !== channel ||
    !c.is_member ||
    !c.is_private ||
    c.is_archived ||
    c.is_shared ||
    c.is_ext_shared ||
    c.is_pending_ext_shared
  )
    denied();
  return c.name;
}
export async function verifyChannel(token: string, channel: string) {
  const policy = await resolveRoute(channel);
  if (
    !policy ||
    (await privateChannel(token, channel)) !==
      policy.repo.split('/')[1]?.toLowerCase()
  )
    denied();
}
