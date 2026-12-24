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
import { findTool, validateToolArgs } from '../tools/registry.js';
import { z } from 'zod';
import {
  COMPANION_ORCHESTRATOR_GUIDE_MD,
  MCP_SERVER_INSTRUCTIONS,
  registerCompanionPromptsAndResources,
} from './companion-guidance.js';
import { PRIORITY_RANK, matchesAudience } from '../core/companion.js';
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
        'MinecraftAgentMux: unified Minecraft agent entry for Mineflayer protocol bots (vanilla/Paper/Youer), server-adapted protocol bots, and HeadlessMC real headless clients, with automatic per-server mode routing and non-blocking async companion orchestration.',
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
    },
  );
  registerTools(server, agent);
  registerCompanionPromptsAndResources(server, agent);
  return server;
}

function attachMcpWakeupNotifications(server, agent, sessionId = undefined) {
  if (!agent?.companion?.addWakeupListener || typeof server?.sendLoggingMessage !== 'function') {
    return () => {};
  }
  return agent.companion.addWakeupListener((wakeup) => {
    if (!agent.companion.config?.notifyMcp) return;
    const minP = agent.companion.config?.minWakeupPriority || 'normal';
    if ((PRIORITY_RANK[wakeup.priority] || 0) < (PRIORITY_RANK[minP] || 2)) return;
    if (typeof server.isConnected === 'function' && !server.isConnected()) return;
    const level = wakeup.priority === 'urgent' ? 'warning' : (wakeup.priority === 'normal' ? 'notice' : 'info');
    Promise.resolve(
      server.sendLoggingMessage(
        {
          level,
          logger: 'minecraft-agent-mux.companion',
          data: {
            event: 'mc_companion_wakeup',
            id: wakeup.id,
            audience: wakeup.audience || 'both',
            priority: wakeup.priority,
            kind: wakeup.kind,
            summary: wakeup.summary,
            recommendedAction: wakeup.recommendedAction,
            botContext: wakeup.botContext,
          },
        },
        sessionId,
      ),
    ).catch(() => {
      /* client may not have an active notification stream open */
    });
  });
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

  function dispatchTool(name, args) {
    return agent.dispatch(name, validateToolArgs(name, args));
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
      // A headless client can fetch one contract without loading the complete
      // MCP catalogue or probing an action with guessed arguments.
      if (req.method === 'GET' && (p.startsWith('/api/tools/') || (p === '/api/tools' && url.searchParams.has('name')))) {
        const name = p === '/api/tools' ? url.searchParams.get('name') : p.slice('/api/tools/'.length);
        const tool = findTool(name);
        if (!tool) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown tool' } });
        const schema = z.toJSONSchema(tool.schema, { io: 'input', unrepresentable: 'any' });
        if (url.searchParams.get('compact') === '1') {
          // Preserve enums and required fields while omitting verbose descriptions.
          const fields = Object.fromEntries(Object.entries(schema.properties).map(([key, field]) =>
            [key, field.enum || field.type || field.anyOf?.map(v => v.type || v.enum) || 'any']));
          return sendJson(res, 200, { ok: true, result: { tool: tool.mcpName, required: schema.required || [], fields } });
        }
        return sendJson(res, 200, { ok: true, result: { tool: tool.mcpName, description: tool.description, inputSchema: schema } });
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
      if (req.method === 'GET' && p === '/api/companion/status') {
        return sendJson(res, 200, { ok: true, result: { ok: true, companion: agent.companion.summary() } });
      }
      if (req.method === 'GET' && p === '/api/companion/brief') {
        const wakeupLimit = url.searchParams.has('wakeupLimit') ? Number(url.searchParams.get('wakeupLimit')) : 10;
        const includeAcked = url.searchParams.get('includeAcked') === 'true';
        const audience = url.searchParams.get('audience') || null;
        return sendJson(res, 200, { ok: true, result: await agent.companion.brief({ wakeupLimit, includeAcked, audience }) });
      }
      if (req.method === 'GET' && p === '/api/companion/guide') {
        return sendJson(res, 200, { ok: true, result: { ok: true, guide: COMPANION_ORCHESTRATOR_GUIDE_MD } });
      }
      if (req.method === 'GET' && p === '/api/companion/directives') {
        const sinceId = Number(url.searchParams.get('since') || url.searchParams.get('sinceId') || 0);
        const pendingOnly = url.searchParams.get('pendingOnly') === 'true';
        const limit = Number(url.searchParams.get('limit') || 50);
        return sendJson(res, 200, { ok: true, result: agent.companion.listDirectives({ sinceId, pendingOnly, limit }) });
      }
      if (req.method === 'GET' && p === '/api/companion/reports') {
        const sinceId = Number(url.searchParams.get('since') || url.searchParams.get('sinceId') || 0);
        const limit = Number(url.searchParams.get('limit') || 20);
        return sendJson(res, 200, { ok: true, result: agent.companion.listReports({ sinceId, limit }) });
      }
      if (req.method === 'GET' && p === '/api/companion/wakeups') {
        const sinceId = Number(url.searchParams.get('since') || url.searchParams.get('sinceId') || 0);
        const unackedOnly = url.searchParams.get('unackedOnly') === 'true';
        const minPriority = url.searchParams.get('minPriority') || null;
        const audience = url.searchParams.get('audience') || null;
        const kindsParam = url.searchParams.get('kinds');
        const kinds = kindsParam ? kindsParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
        const limit = Number(url.searchParams.get('limit') || 50);
        return sendJson(res, 200, {
          ok: true,
          result: agent.companion.listWakeups({ sinceId, unackedOnly, minPriority, audience, kinds, limit }),
        });
      }
      if (req.method === 'GET' && p === '/api/companion/webhooks') {
        return sendJson(res, 200, { ok: true, result: agent.companion.listWebhooks() });
      }
      if (req.method === 'DELETE' && p.startsWith('/api/companion/webhooks/')) {
        const wid = decodeURIComponent(p.slice('/api/companion/webhooks/'.length));
        return sendJson(res, 200, { ok: true, result: agent.companion.unsubscribeWebhook({ id: wid }) });
      }
      if (req.method === 'GET' && p === '/api/companion/stream') {
        const minPriority = String(url.searchParams.get('minPriority') || 'normal').trim().toLowerCase();
        const minRank = PRIORITY_RANK[minPriority] || PRIORITY_RANK.normal;
        const audience = url.searchParams.get('audience') || 'all';
        const kindsParam = url.searchParams.get('kinds');
        const kindSet = kindsParam ? new Set(kindsParam.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
        const format = url.searchParams.get('format') === 'prompt' ? 'prompt' : 'envelope';
        const lastEventHeader = req.headers['last-event-id'];
        const sinceRaw = url.searchParams.get('since') ?? url.searchParams.get('sinceId') ?? lastEventHeader;
        const sinceId = sinceRaw !== undefined && sinceRaw !== null && sinceRaw !== '' && Number.isFinite(Number(sinceRaw))
          ? Number(sinceRaw)
          : null;

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': companion-stream-connected\n\n');

        const sendWakeup = (wakeup) => {
          if ((PRIORITY_RANK[wakeup.priority] || 0) < minRank) return;
          if (!matchesAudience(wakeup.audience, audience)) return;
          if (kindSet && !kindSet.has(wakeup.kind)) return;
          const payload = format === 'prompt'
            ? { event: 'mc_companion_wakeup', wakeupId: wakeup.id, audience: wakeup.audience || 'both', priority: wakeup.priority, kind: wakeup.kind, prompt: agent.companion.formatWakeupPrompt(wakeup), wakeup }
            : wakeup;
          try {
            res.write(`id: ${wakeup.id}\nevent: ${wakeup.kind}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            /* ignore broken pipe */
          }
        };

        if (sinceId !== null) {
          const replay = agent.companion.listWakeups({ sinceId, limit: 100 });
          for (const w of replay.wakeups) sendWakeup(w);
        }

        const unsubscribe = agent.companion.addWakeupListener(sendWakeup);
        const keepalive = setInterval(() => {
          try { res.write(': ping\n\n'); } catch {}
        }, 15000);
        req.on('close', () => {
          clearInterval(keepalive);
          unsubscribe();
        });
        return;
      }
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
        if (p === '/api/probe') return sendJson(res, 200, { ok: true, result: await dispatchTool('probe', body) });
        if (p === '/api/connect') {
          logger.info('http api /api/connect', { host: body.host, port: body.port, hostPort: body.hostPort, mode: body.mode, username: body.username, reconnect: body.reconnect });
          return sendJson(res, 200, { ok: true, result: await dispatchTool('connect', body) });
        }
        if (p === '/api/disconnect') {
          logger.info('http api /api/disconnect', { keepClient: !!body.keepClient });
          return sendJson(res, 200, { ok: true, result: await dispatchTool('disconnect', body) });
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
        if (p === '/api/companion/configure') {
          return sendJson(res, 200, { ok: true, result: await agent.companion.configure(body) });
        }
        if (p === '/api/companion/directives') {
          logger.info('http api /api/companion/directives', { mode: body.mode || 'steer', urgency: body.urgency || 'normal' });
          return sendJson(res, 200, { ok: true, result: await agent.companion.sendDirective(body) });
        }
        if (p === '/api/companion/directives/ack') {
          return sendJson(res, 200, { ok: true, result: agent.companion.ackDirective(body) });
        }
        if (p === '/api/companion/reports') {
          logger.info('http api /api/companion/reports', { status: body.status || 'update', needsOwnerInput: !!body.needsOwnerInput });
          return sendJson(res, 200, { ok: true, result: agent.companion.reportToChat(body) });
        }
        if (p === '/api/companion/dispatch') {
          logger.info('http api /api/companion/dispatch', { directive: body.directive || body.kind || null });
          return sendJson(res, 200, { ok: true, result: await agent.companion.dispatch(body) });
        }
        if (p === '/api/companion/update') {
          logger.info('http api /api/companion/update', { operation: body.operation || body.op || null });
          return sendJson(res, 200, { ok: true, result: await agent.companion.update(body) });
        }
        if (p === '/api/companion/wakeups/ack') {
          return sendJson(res, 200, { ok: true, result: agent.companion.ackWakeups(body) });
        }
        if (p === '/api/companion/webhooks') {
          return sendJson(res, 200, { ok: true, result: agent.companion.subscribeWebhook(body) });
        }
        if (p === '/api/tool') {
          const name = String(body.tool || body.name || '');
          const args = body.args === undefined ? {} : body.args;
          if (!name) return sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'tool is required (e.g. "goto", "mine", "follow", "stop", "path", "state")' } });
          logger.info(`http api /api/tool ${name}`);
          const result = await dispatchTool(name, args);
          if (result?.ok === false) {
            const cause = result.error || result.result?.error || result.failedStep?.error;
            const message = cause?.message || (typeof cause === 'string' && cause) || result.message
              || result.blocker || result.result?.blocker || result.reason || 'Task failed';
            return sendJson(res, 200, { ok: false, error: { code: cause?.code || 'ACTION_FAILED', message }, result });
          }
          return sendJson(res, 200, { ok: true, result });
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
        let detachWakeups = null;
        const server = createMcpServer(agent);
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          // Single JSON responses per POST are simpler and more robust for long-running
          // tool calls (HeadlessMC launches can take minutes) than long-lived SSE streams.
          enableJsonResponse: true,
          onsessioninitialized: (sid) => {
            sessions.set(sid, transport);
            detachWakeups = attachMcpWakeupNotifications(server, agent, sid);
            logger.info(`MCP session initialized: ${sid}`);
          },
        });
        transport.onclose = () => {
          detachWakeups?.();
          detachWakeups = null;
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
            logger.info(`MCP session closed: ${transport.sessionId}`);
          }
        };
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
  let detachWakeups = null;
  let closing = false;
  async function close(reason) {
    if (closing) return;
    closing = true;
    logger.info(`stdio MCP closing (${reason})`);
    detachWakeups?.();
    detachWakeups = null;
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
  detachWakeups = attachMcpWakeupNotifications(server, agent);
  logger.info('minecraft-agent-mux MCP stdio server ready');
  return { server, close };
}
