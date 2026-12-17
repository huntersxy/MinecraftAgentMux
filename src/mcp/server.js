/**
 * Unified MCP server for MinecraftAgentMux.
 *
 * Transports:
 *   - Streamable HTTP: POST/GET/DELETE http://<host>:<port>/mcp (stateful sessions with Mcp-Session-Id)
 *   - stdio: for MCP clients that spawn the process directly
 *
 * Extra HTTP endpoints (used by the bundled CLI and health checks):
 *   GET  /healthz
 *   GET  /api/status
 *   POST /api/probe      {host, port, ...}
 *   POST /api/connect    {host, port, ...}
 *   POST /api/disconnect {keepClient?}
 *   GET  /api/adapters
 *   GET  /api/cache
 *   POST /api/cache/clear
 *   POST /api/shutdown   (graceful shutdown of the MCP server + active backend)
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { registerTools } from './tools.js';
import { toAgentError } from '../core/errors.js';

export function createMcpServer(agent) {
  const server = new McpServer(
    {
      name: 'minecraft-agent-mux',
      version: agent.config.version || '0.1.0',
      description:
        'MinecraftAgentMux: unified Minecraft agent entry for Mineflayer protocol bots (vanilla/Paper/Youer), server-adapted protocol bots, and HeadlessMC real headless clients, with automatic per-server mode routing.',
    },
    {
      instructions:
        'Unified Minecraft agent with three bodies merged into one entry. Start with mc_status, then mc_probe or directly mc_connect (mode=auto) with host/port. ' +
        'Auto routing: vanilla/Paper/Youer or any server that accepts a protocol login -> mineflayer / adapted:<id> (no game client); modded NeoForge/Forge servers that reject the protocol bot -> headlessmc (real headless client launched by HeadlessMC, controlled through headlessmc-mcp/HMC-Specifics). ' +
        'Every reply includes mode/backend; unsupported capabilities return a structured UNSUPPORTED_BY_MODE error. ' +
        'Manual override: mode="mineflayer" | "adapted:<name>" | "headlessmc". Per-server decisions are cached; mc_cache clears/inspects the cache; mc_adapters lists adapters. ' +
        'Mineflayer capabilities: state/observe(blocks,entities,inventory,chat)/move/look/interact/click(slot)/chat/wait/logs. ' +
        'Baritone-grade navigation in every mode: mc_goto / mc_mine / mc_follow / mc_stop / mc_path (mineflayer = mineflayer-pathfinder with digging, scaffolding, stuck/danger recovery; headlessmc = official Baritone NeoForge mod driven via #goto/#mine/#follow/#stop/#proc/#eta with chat receipts + get_state; requires the Baritone jar auto-installed into the client profile, mine also requires the Baritone bridge warm-up mod in client-mods/baritone-bridge). ' +
        'HeadlessMC capabilities: state/observe(renderedText)/screen/click(elementId)/set_text/press_key/chat/move(key hold)/game_command/backend_raw/logs/goto/mine/follow/stop/path; screenshot is attempted but disabled in headless mode.',
    },
  );
  registerTools(server, agent);
  return server;
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function statusForError(code) {
  switch (code) {
    case 'INVALID_ARGS':
      return 400;
    case 'NOT_CONNECTED':
    case 'NOT_IN_WORLD':
    case 'MODE_NOT_AVAILABLE':
    case 'MODE_UNSUPPORTED':
    case 'UNSUPPORTED_BY_MODE':
      return 409;
    case 'SERVER_UNREACHABLE':
    case 'CONNECT_FAILED':
    case 'BACKEND_UNAVAILABLE':
    case 'HEADLESSMC_UNAVAILABLE':
    case 'HEADLESSMC_LAUNCH_FAILED':
      return 502;
    case 'TIMEOUT':
      return 504;
    default:
      return 500;
  }
}

export async function runHttpServer({ agent, config, logger }) {
  const host = config.http.host;
  const port = config.http.port;
  const sessions = new Map();
  const startedAt = Date.now();

  async function handleApi(req, res, url) {
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          name: 'minecraft-agent-mux',
          version: config.version,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          session: agent.session ? { mode: agent.session.mode, backend: agent.session.backend, host: agent.session.host, port: agent.session.port } : null,
        });
      }
      if (req.method === 'GET' && p === '/api/status') return sendJson(res, 200, { ok: true, result: await agent.status() });
      if (req.method === 'GET' && p === '/api/adapters') return sendJson(res, 200, { ok: true, result: agent.listAdapters() });
      if (req.method === 'GET' && p === '/api/cache') return sendJson(res, 200, { ok: true, result: agent.serverCache() });
      if (req.method === 'POST' && p === '/api/cache/clear') return sendJson(res, 200, { ok: true, result: agent.clearServerCache() });
      if (req.method === 'POST') {
        const raw = await readBody(req);
        let body = {};
        if (raw.length) {
          try {
            body = JSON.parse(raw.toString('utf8'));
          } catch {
            return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'Request body is not valid JSON' } });
          }
        }
        if (p === '/api/probe') return sendJson(res, 200, { ok: true, result: await agent.probe(body) });
        if (p === '/api/connect') return sendJson(res, 200, { ok: true, result: await agent.connect(body) });
        if (p === '/api/disconnect') return sendJson(res, 200, { ok: true, result: await agent.disconnect({ keepClient: !!body.keepClient }) });
        if (p === '/api/tool') {
          const name = String(body.tool || body.name || '');
          const args = body.args && typeof body.args === 'object' ? body.args : {};
          if (!name) return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'tool is required (e.g. "goto", "mine", "follow", "stop", "path", "state")' } });
          return sendJson(res, 200, { ok: true, result: await agent.dispatch(name, args) });
        }
        if (p === '/api/shutdown') {
          sendJson(res, 200, { ok: true, result: { shuttingDown: true } });
          setTimeout(() => shutdown('api-shutdown'), 150);
          return;
        }
      }
      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `No route ${req.method} ${p}` } });
    } catch (e) {
      const err = toAgentError(e);
      const ctx = { mode: agent.session?.mode, backend: agent.session?.backend };
      const payload = err.toJSON(ctx);
      return sendJson(res, statusForError(err.code), payload);
    }
  }

  async function handleMcp(req, res, body) {
    try {
      const sessionId = req.headers['mcp-session-id'];
      let transport;
      if (sessionId && sessions.has(sessionId)) {
        transport = sessions.get(sessionId);
      } else if (!sessionId && req.method === 'POST' && isInitializeRequest(body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          // Single JSON responses per POST are simpler and more robust for long-running
          // tool calls (HeadlessMC launches can take minutes) than long-lived SSE streams.
          enableJsonResponse: true,
          onsessioninitialized: (sid) => {
            sessions.set(sid, transport);
            logger.info(`MCP session initialized: ${sid}`);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
            logger.info(`MCP session closed: ${transport.sessionId}`);
          }
        };
        const server = createMcpServer(agent);
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      } else {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: missing or unknown Mcp-Session-Id (send an initialize request first).' },
          id: null,
        });
        return;
      }
      await transport.handleRequest(req, res, body);
    } catch (err) {
      logger.error('POST /mcp failed', err?.stack || String(err));
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: String(err?.message || err) }, id: null });
      }
    }
  }

  async function handleSessionRequest(req, res) {
    const sessionId = req.headers['mcp-session-id'];
    if (!sessionId || !sessions.has(sessionId)) {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Invalid or missing Mcp-Session-Id.' }, id: null });
      return;
    }
    try {
      await sessions.get(sessionId).handleRequest(req, res);
    } catch (err) {
      logger.error(`${req.method} /mcp failed`, err?.stack || String(err));
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: String(err?.message || err) }, id: null });
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    try {
      if (url.pathname === '/mcp') {
        if (req.method === 'POST') {
          const raw = await readBody(req);
          let body;
          try {
            body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
          } catch {
            return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: invalid JSON' }, id: null });
          }
          return await handleMcp(req, res, body);
        }
        if (req.method === 'GET' || req.method === 'DELETE') return await handleSessionRequest(req, res);
        res.writeHead(405, { Allow: 'GET, POST, DELETE' });
        res.end();
        return;
      }
      return await handleApi(req, res, url);
    } catch (err) {
      logger.error(`HTTP handler error ${req.method} ${url.pathname}`, err?.stack || String(err));
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: String(err?.message || err) } });
    }
  });

  let shuttingDown = false;
  async function shutdown(reason = 'shutdown') {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down MCP HTTP server (${reason})`);
    try {
      await Promise.race([agent.shutdown(), new Promise((r) => setTimeout(r, 15000))]);
    } catch (e) {
      logger.warn('agent shutdown error', e.message);
    }
    for (const t of sessions.values()) {
      try {
        await t.close();
      } catch {}
    }
    httpServer.close(() => {
      logger.info('HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  }

  // Long-running tool calls (e.g. first HeadlessMC client install/launch) may take minutes.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 66000;
  httpServer.keepAliveTimeout = 65000;

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  logger.info(`minecraft-agent-mux MCP Streamable HTTP listening on http://${host}:${port}/mcp (health: http://${host}:${port}/healthz)`);
  return { httpServer, shutdown, sessions };
}

export async function runStdioServer({ agent, logger }) {
  const server = createMcpServer(agent);
  const transport = new StdioServerTransport();
  let closing = false;
  async function close(reason) {
    if (closing) return;
    closing = true;
    logger.info(`stdio MCP closing (${reason})`);
    try {
      await Promise.race([agent.shutdown(), new Promise((r) => setTimeout(r, 12000))]);
    } catch {}
    try {
      await server.close();
    } catch {}
    process.exit(0);
  }
  process.on('SIGINT', () => close('SIGINT'));
  process.on('SIGTERM', () => close('SIGTERM'));
  process.stdin.on('end', () => close('stdin end'));
  await server.connect(transport);
  logger.info('minecraft-agent-mux MCP stdio server ready');
  return { server, close };
}
