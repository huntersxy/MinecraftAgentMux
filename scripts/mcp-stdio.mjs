#!/usr/bin/env node
/**
 * stdio MCP entry for MinecraftAgentMux.
 *
 * Starts (or reuses) the local HTTP/MCP application and proxies MCP tool
 * requests between stdio and its Streamable HTTP /mcp endpoint. Use this as
 * `command`/`args` in MCP clients that only speak stdio.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const host = process.env.MC_AGENT_HOST || '127.0.0.1';
const port = Number(process.env.MC_AGENT_PORT || 8767);
const baseUrl = `http://${host}:${port}`;
const healthzUrl = `${baseUrl}/healthz`;
const mcpUrl = new URL('/mcp', baseUrl);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function healthy() {
  try {
    const res = await fetch(healthzUrl, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await healthy()) return;

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'scripts', 'start-mcp.mjs'), '--host', host, '--port', String(port)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 35_000) {
    if (await healthy()) return;
    if (child.exitCode !== null && child.exitCode !== 0) {
      throw new Error(`start-mcp.mjs exited with ${child.exitCode}: ${output.trim()}`);
    }
    await sleep(300);
  }
  throw new Error(`HTTP/MCP server did not become healthy at ${healthzUrl}: ${output.trim()}`);
}

let upstream;
let bridge;
async function shutdown() {
  try { await bridge?.close(); } catch { /* ignore */ }
  try { await upstream?.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

try {
  await ensureServer();
  upstream = new Client({ name: 'minecraft-agent-mux-stdio', version: '0.1.0' });
  await upstream.connect(new StreamableHTTPClientTransport(mcpUrl));

  const info = upstream.getServerVersion();
  bridge = new Server(
    { name: info?.name ?? 'minecraft-agent-mux', version: info?.version ?? '0.1.0' },
    { capabilities: { tools: {} }, instructions: upstream.getInstructions() },
  );
  bridge.setRequestHandler(PingRequestSchema, async () => ({}));
  bridge.setRequestHandler(ListToolsRequestSchema, () => upstream.listTools());
  bridge.setRequestHandler(CallToolRequestSchema, (request) => upstream.callTool(request.params));

  const stdio = new StdioServerTransport();
  stdio.onclose = () => { void shutdown(); };
  await bridge.connect(stdio);
} catch (error) {
  process.stderr.write(`minecraft-agent-mux stdio bridge failed: ${error?.message ?? String(error)}\n`);
  await shutdown();
}
