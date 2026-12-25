import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import { agentEventSessionIdSchema } from '@agent-lcars/work';
import { z } from 'zod';

import { HOOK_RUNTIMES } from '../hook/hook-payload';
import type { DeliveryLog } from './delivery-agent';
import {
  clearStaleSocket,
  prepareSocketDirectory,
} from './local-socket-server';
import type { AttachStream, NativeChannels } from './native-channels';

export const NOTICES_SOCKET_FILE = 'notices.sock';
const MAX_BODY_BYTES = 256 * 1024;

export function noticesSocketPath(eventsSocket: string): string {
  return path.join(path.dirname(eventsSocket), NOTICES_SOCKET_FILE);
}

const ids = z.array(z.string().min(1).max(512)).max(512);
const state = z.enum(['idle', 'working']);
const sessionId = agentEventSessionIdSchema;
const client = z.string().min(1).max(64);
const attachSchema = z.strictObject({
  sessionId,
  client,
  runtime: z.enum(HOOK_RUNTIMES),
  state,
  delivered: ids,
  submitted: ids,
});
const stateSchema = z.strictObject({ sessionId, client, state });
const ackSchema = z.strictObject({ sessionId, client, ids, ok: z.boolean() });
const detachSchema = z.strictObject({ sessionId, client });

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export interface NoticesServer {
  close(): Promise<void>;
}

/** Serves attached sessions on a socket only this user can reach. */
export async function serveNotices(
  socketPath: string,
  channels: NativeChannels,
  log: DeliveryLog,
): Promise<NoticesServer> {
  prepareSocketDirectory(path.dirname(socketPath));
  await clearStaleSocket(socketPath);

  const attach = (body: unknown, response: http.ServerResponse) => {
    const request = attachSchema.parse(body);
    const fields = { sessionId: request.sessionId, runtime: request.runtime };
    const stream: AttachStream = {
      write: (frame) => {
        response.write(`${JSON.stringify(frame)}\n`);
      },
      end: () => {
        response.end();
      },
    };
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.flushHeaders();
    response.on('error', () => undefined);
    response.once('close', () => {
      channels.closed(request.sessionId, stream);
      log({ level: 'info', msg: 'session stream closed', ...fields });
    });
    channels.attach(request, stream);
    log({ level: 'info', msg: 'session attached', ...fields });
  };

  const server = http.createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const body = await readBody(request);
      switch (request.url) {
        case '/attach':
          attach(body, response);
          return;
        case '/state': {
          const parsed = stateSchema.parse(body);
          channels.setState(parsed.sessionId, parsed.client, parsed.state);
          break;
        }
        case '/ack': {
          const parsed = ackSchema.parse(body);
          channels.acknowledge(
            parsed.sessionId,
            parsed.client,
            parsed.ids,
            parsed.ok,
          );
          break;
        }
        case '/detach': {
          const parsed = detachSchema.parse(body);
          channels.detach(parsed.sessionId, parsed.client);
          break;
        }
        default:
          response.writeHead(404).end();
          return;
      }
      response.writeHead(204).end();
    })().catch((error: unknown) => {
      log({
        level: 'warn',
        msg: 'session request refused',
        path: request.url,
        error: error instanceof Error ? error.name : 'error',
      });
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
