import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { HOOK_RUNTIMES, isHookRuntime } from './lib/hook/hook-payload';
import { buildLcarsMcpServer } from './lib/mcp/mcp-server';

// `lcars-mcp.cjs`: `lcars mcp <runtime>`, the stdio MCP server a harness
// starts (docs/mcp-server.md). Its own bundle, so other commands never load
// the MCP SDK.
const runtime = process.argv[3];
if (process.argv.length !== 4 || !isHookRuntime(runtime)) {
  process.stderr.write(`usage: lcars mcp (${HOOK_RUNTIMES.join('|')})\n`);
  process.exitCode = 2;
} else {
  // stdout carries the protocol; a stray log line would corrupt it.
  console.log = console.error;
  console.info = console.error;
  serveStdio(() =>
    buildLcarsMcpServer(runtime, {
      env: process.env,
      parentPid: process.ppid,
    }),
  );
}
