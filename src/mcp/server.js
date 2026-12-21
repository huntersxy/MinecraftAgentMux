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
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { registerTools } from './tools.js';
import { AgentError, CODES, toAgentError } from '../core/errors.js';
import { decodeJsonBody } from '../core/text-encoding.js';
import { captureWorldView, buildDashboardSnapshot } from '../core/world-view.js';

const WEB_DIR = path.resolve(fileURLToPath(new URL('../web', import.meta.url)));
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function serveWebAsset(res, relPath) {
  const clean = String(relPath || 'index.html').replace(/^\/+/, '') || 'index.html';
  const full = path.resolve(WEB_DIR, clean);
  if (!full.startsWith(WEB_DIR + path.sep) && full !== WEB_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  }
  if (!existsSync(full)) return false;
  const ext = path.extname(full).toLowerCase();
  const body = readFileSync(full);
  res.writeHead(200, {
    'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return true;
}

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
        'Preferred interface: mc_assist groups the stable actions into system, observe, navigate, collect, craft, storage, inventory, build, interact, survive, task, memory, chat, screen and stop. Use it for normal play so the model sees a small tool surface. The legacy mc_* catalogue remains available for specialised low-level work. ' +
        'Unified Minecraft agent with protocol bots (mineflayer / adapted:<id>) and real headless NeoForge clients (headlessmc + client bridge) merged behind ONE identical tool surface — you do NOT need to write different logic for different connection modes. ' +
        'SESSION PERSISTENCE: Start with mc_status to see if a session is already active; if connected, continue directly without calling mc_connect again (calling mc_connect on the same server/user/mode reuses the active session unless reconnect=true). NEVER call mc_disconnect at the end of a turn or task — keep the bot online in-world! Only call mc_disconnect when the user explicitly asks to leave the server or finish playing. ' +
        'Unified world & interaction tools (identical in both modes): mc_state, mc_observe (blocks/entities/inventory/chat), mc_screen (open container slots + GUI), mc_look, mc_move, mc_interact (use_item/use_block/dig_block/place_block/attack_entity/switch_hotbar/equip/drop_item/respawn), mc_click (slot in all modes; elementId in GUI), mc_chat, mc_wait, mc_logs. ' +
        'Baritone-grade unified navigation: mc_goto (coords / y-level / nearest block / waypoint / player / entity / invert flee), mc_mine (blocks / coords / region with unified delta count), mc_follow, mc_stop, mc_path, mc_nav_config (Baritone-style allowBreak/allowPlace/allowParkour/allowSprint/avoidHazards/avoidHostileMobs/legitMine/autoTool), mc_nav_action (explore/surface/tunnel/farm/flee/clear_area/pause/resume), mc_waypoint (save/list/goto/delete). ' +
        'Smart staged & composable shortcuts (save thinking turns): mc_craft (plan -> choose -> execute), mc_obtain (recursive full tech-tree planner & async executor, e.g. furnace -> logs->planks->table->pickaxe->cobblestone->furnace), mc_container (scan/inspect/search/withdraw/deposit with Chest Memory), mc_inventory (summary/equip/eat/drop/collect), mc_smelt, mc_world. ' +
        'Parallelism, background queue, live events & idle autonomy (zero thinking vacuum): mc_queue (background hot-editable queue: enqueue/append/prepend/replace_pending/status/pause/resume/cancel; keep moving while planning steps 2..N!), mc_sequence (supports parallel:[] fan-out, per-step lookahead:[] pre-planning during movement, and background/waitMs async launch), mc_events (poll/wait long-poll chat & game events or subscribe_webhook), mc_idle (AI-toggleable idle switch via enabled=true/false or action=enable|disable|on|off|toggle|pause|resume|stop, plus 7 curated presets: survival_chill/companion/camp_caretaker/gatherer/bodyguard/explorer/statue_safe; preempts immediately on any command), and mc_script (sandboxed async JS against unified mc SDK).',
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

  async function readJsonBody(req, routePath = '') {
    const raw = await readBody(req);
    let body = {};
    if (raw.length) {
      try {
        const decoded = decodeJsonBody(raw, req.headers['content-type']);
        body = decoded.value;
        if (decoded.encoding !== 'utf-8') {
          logger.info(`http api ${routePath} auto-decoded non-UTF-8 request body as ${decoded.encoding}`);
        }
      } catch {
        throw new AgentError(CODES.INVALID_ARGS, 'Request body is not valid JSON');
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AgentError(CODES.INVALID_ARGS, 'Expected a JSON object');
    }
    return body;
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/ui' || p === '/ui/')) {
        if (serveWebAsset(res, 'index.html')) return;
      }
      if (req.method === 'GET' && p.startsWith('/ui/')) {
        if (serveWebAsset(res, p.slice('/ui/'.length))) return;
      }
      if (req.method === 'GET' && p === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          name: 'minecraft-agent-mux',
          version: config.version,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          session: agent.backend?.connected && agent.session ? { mode: agent.session.mode, backend: agent.session.backend, host: agent.session.host, port: agent.session.port } : null,
        });
      }
      if (req.method === 'GET' && p === '/api/dashboard') {
        return sendJson(res, 200, { ok: true, result: await buildDashboardSnapshot(agent) });
      }
      if (req.method === 'GET' && p === '/api/world/view') {
        const radius = url.searchParams.has('radius') ? Number(url.searchParams.get('radius')) : undefined;
        const yDown = url.searchParams.has('yDown') ? Number(url.searchParams.get('yDown')) : undefined;
        const yUp = url.searchParams.has('yUp') ? Number(url.searchParams.get('yUp')) : undefined;
        return sendJson(res, 200, { ok: true, result: await captureWorldView(agent, { radius, yDown, yUp }) });
      }
      if (req.method === 'GET' && p === '/api/tools') {
        return sendJson(res, 200, { ok: true, result: agent.tools.snapshot({ capabilities: agent.backend?.capabilities?.() || null }) });
      }
      if (req.method === 'GET' && p === '/api/custom-tools') {
        const filterArgs = { action: 'list' };
        if (url.searchParams.get('tag')) filterArgs.tag = url.searchParams.get('tag');
        if (url.searchParams.get('kind')) filterArgs.kind = url.searchParams.get('kind');
        if (url.searchParams.has('enabled')) filterArgs.enabled = url.searchParams.get('enabled');
        if (url.searchParams.get('search') || url.searchParams.get('q')) {
          filterArgs.search = url.searchParams.get('search') || url.searchParams.get('q');
        }
        return sendJson(res, 200, { ok: true, result: await agent.handleCustomTool(filterArgs) });
      }
      if (req.method === 'GET' && p === '/api/custom-tools/export') {
        const namesParam = url.searchParams.get('names');
        const names = namesParam ? namesParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
        return sendJson(res, 200, { ok: true, result: agent.tools.exportCustomTools(names) });
      }
      if (req.method === 'GET' && p.startsWith('/api/custom-tools/')) {
        const toolName = decodeURIComponent(p.slice('/api/custom-tools/'.length));
        const tool = agent.tools.getCustomTool(toolName);
        if (!tool) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Unknown custom tool "${toolName}"` } });
        return sendJson(res, 200, { ok: true, result: { tool } });
      }
      if (req.method === 'PATCH' && p.startsWith('/api/custom-tools/')) {
        const toolName = decodeURIComponent(p.slice('/api/custom-tools/'.length));
        const body = await readJsonBody(req, p);
        const tool = agent.tools.updateCustomTool(toolName, body);
        return sendJson(res, 200, { ok: true, result: { tool } });
      }
      if (req.method === 'DELETE' && p.startsWith('/api/custom-tools/')) {
        const toolName = decodeURIComponent(p.slice('/api/custom-tools/'.length));
        const deleted = agent.tools.unregisterCustomTool(toolName);
        return sendJson(res, 200, { ok: true, result: { name: toolName, deleted } });
      }
      if (req.method === 'GET' && p === '/api/status') return sendJson(res, 200, { ok: true, result: await agent.status() });
      if (req.method === 'GET' && p === '/api/adapters') return sendJson(res, 200, { ok: true, result: agent.listAdapters() });
      if (req.method === 'GET' && p === '/api/cache') return sendJson(res, 200, { ok: true, result: agent.serverCache() });
      if (req.method === 'GET' && p === '/api/events') {
        const sinceId = Number(url.searchParams.get('since') || 0);
        const waitMs = Number(url.searchParams.get('waitMs') || 0);
        const typesParam = url.searchParams.get('types');
        const types = typesParam ? typesParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
        const filter = url.searchParams.get('filter') || null;
        const result = waitMs > 0
          ? await agent.events.wait({ sinceId, types, filter, timeoutMs: waitMs })
          : agent.events.poll({ sinceId, types, filter });
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'GET' && p === '/api/events/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        const listener = (ev) => {
          try {
            res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          } catch {
            /* ignore */
          }
        };
        agent.events.addSseListener(listener);
        const keepalive = setInterval(() => {
          try { res.write(': ping\n\n'); } catch {}
        }, 15000);
        req.on('close', () => {
          clearInterval(keepalive);
          agent.events.removeSseListener(listener);
        });
        return;
      }
      if (req.method === 'POST' && p === '/api/cache/clear') return sendJson(res, 200, { ok: true, result: agent.clearServerCache() });
      if (req.method === 'POST') {
        const body = await readJsonBody(req, p);
        if (p === '/api/probe') return sendJson(res, 200, { ok: true, result: await agent.dispatch('probe', body) });
        if (p === '/api/connect') {
          logger.info('http api /api/connect', { host: body.host, port: body.port, hostPort: body.hostPort, mode: body.mode, username: body.username, reconnect: body.reconnect });
          return sendJson(res, 200, { ok: true, result: await agent.dispatch('connect', body) });
        }
        if (p === '/api/disconnect') {
          logger.info('http api /api/disconnect', { keepClient: !!body.keepClient });
          return sendJson(res, 200, { ok: true, result: await agent.dispatch('disconnect', body) });
        }
        if (p === '/api/custom-tools') {
          const tool = agent.tools.registerCustomTool(body);
          return sendJson(res, 200, { ok: true, result: { tool } });
        }
        if (p === '/api/custom-tools/validate') {
          return sendJson(res, 200, { ok: true, result: await agent.handleCustomTool({ ...body, action: 'validate' }) });
        }
        if (p === '/api/custom-tools/import') {
          return sendJson(res, 200, { ok: true, result: agent.tools.importCustomTools(body, { overwrite: body.overwrite !== false }) });
        }
        if (p.startsWith('/api/custom-tools/') && p.endsWith('/validate')) {
          const toolName = decodeURIComponent(p.slice('/api/custom-tools/'.length, -'/validate'.length));
          return sendJson(res, 200, { ok: true, result: await agent.handleCustomTool({ action: 'validate', name: toolName, params: body }) });
        }
        if (p.startsWith('/api/custom-tools/') && p.endsWith('/run')) {
          const toolName = decodeURIComponent(p.slice('/api/custom-tools/'.length, -'/run'.length));
          logger.info(`http api /api/custom-tools/${toolName}/run`);
          return sendJson(res, 200, { ok: true, result: await agent.runCustomTool(toolName, body) });
        }
        if (p === '/api/tool') {
          const name = String(body.tool || body.name || '');
          const args = body.args === undefined ? {} : body.args;
          if (!name) return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'tool is required (e.g. "goto", "mine", "follow", "stop", "path", "state")' } });
          logger.info(`http api /api/tool ${name}`);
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
      const ctx = { mode: err.mode ?? agent.session?.mode, backend: err.backend ?? agent.session?.backend };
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
            body = raw.length ? decodeJsonBody(raw, req.headers['content-type']).value : undefined;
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
  async function close() {
    for (const t of sessions.values()) {
      try {
        await t.close();
      } catch {}
    }
    sessions.clear();
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  logger.info(`minecraft-agent-mux MCP Streamable HTTP listening on http://${host}:${port}/mcp (WebUI: http://${host}:${port}/, health: http://${host}:${port}/healthz)`);
  return { httpServer, shutdown, close, sessions };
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
