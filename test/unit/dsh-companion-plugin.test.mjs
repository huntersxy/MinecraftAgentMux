import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';

import { apply, inject } from '../../integrations/dsh-companion-plugin/index.js';
import {
  CHAT_MCP_TOOLS,
  CompanionRuntime,
  CONTROL_TOOL_NAME,
  buildGuides,
  formatChatUpdate,
  formatCompanionBeat,
  formatContextPacket,
  formatWorkerUpdate,
  normalizeConfig,
  normalizeLayerFrame,
  WORKER_ACK_TOOL_NAME,
  WORKER_REPORT_TOOL_NAME,
} from '../../integrations/dsh-companion-plugin/lib/runtime.js';
import {
  buildWorkerToolProfile,
  isLegacyRemovedMcpTool,
  isWorkerDomainTool,
  selectWorkerDomainTools,
  WORKER_CORE_MCP_TOOLS,
  WORKER_FORBIDDEN_MCP_TOOLS,
  WORKER_MCP_TOOLS,
  WORKER_PRELOAD_MCP_TOOLS,
} from '../../integrations/dsh-companion-plugin/lib/worker-tools.js';
import { createSseParser, decodeLayerSseMessage, normalizeBaseUrl } from '../../integrations/dsh-companion-plugin/lib/layer-client.js';

const NEW_CORE_ALL = [
  'mc_status', 'mc_connect', 'mc_disconnect', 'mc_chat', 'mc_wait', 'mc_stop', 'mc_look', 'mc_move',
  'mc_use', 'mc_attack', 'mc_dig', 'mc_click', 'mc_screen', 'mc_observe', 'mc_inventory',
  'mc_search', 'mc_get', 'mc_craft', 'mc_smelt', 'mc_goto', 'mc_follow',
];
const LEGACY_NAMES = [
  'mc_companion', 'mc_assist', 'mc_lua', 'mc_script', 'mc_memory', 'mc_idle', 'mc_mine', 'mc_world',
  'mc_state', 'mc_events', 'mc_screenshot', 'mc_nav_action', 'mc_nav_config', 'mc_waypoint', 'mc_queue',
  'mc_obtain', 'mc_container', 'mc_recipes', 'mc_build', 'mc_sequence', 'mc_custom_tool', 'mc_logs',
  'mc_interact', 'mc_path', 'mc_probe', 'mc_adapters', 'mc_cache',
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(intervalMs);
  }
  throw new Error('waitFor timed out');
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function nowIso() {
  return new Date().toISOString();
}

function createFakeAgent(id, cwd) {
  const agent = {
    id,
    session: { id, header: { cwd } },
    status: 'idle',
    steered: [],
    selectedModels: [],
    model: { select(selection) { agent.selectedModels.push(selection); } },
    steer(message) { agent.steered.push(message); },
    followup() {},
    inject() {},
    cancel() {},
    whenIdle: async () => {},
  };
  return agent;
}

function createFakeCtx(cwd) {
  const tools = new Map();
  const preloaded = [];
  const sections = [];
  const effects = [];
  const liveAgents = new Map();
  const created = [];
  const resumed = [];
  const disposedAgents = [];
  const activations = [];
  const presetResolutions = [];
  const sentMessages = [];
  const interrupts = [];
  const restrictions = [];
  const guards = [];
  const agentCreatedListeners = [];
  let subagentSeq = 0;
  const subagents = {
    _attachScope(agent) {
      agent.ctx = {
        tools: {
          restrict(filter) {
            restrictions.push({ agentId: agent.id, filter });
            return () => {};
          },
          guard(fn) {
            guards.push({ agentId: agent.id, fn });
            return () => {};
          },
          getAll() { return []; },
        },
      };
      return agent;
    },
    getProvider(name) {
      if (name !== 'spawn') return undefined;
      return {
        name: 'spawn',
        capabilities: { agentOptions: true, agentPreset: true, outputSchema: false, depthLimit: true },
        continuable: true,
        inheritsParentContext: false,
      };
    },
    interrupt(targetSessionId, authority) {
      interrupts.push({ targetSessionId, authority });
      return { accepted: true };
    },
    async sendMessage(sender, targetId, content, options) {
      sentMessages.push({ sender, targetId, content, options });
      return `followup-${sentMessages.length}`;
    },
    async startActivation(spec) {
      const childId = spec.childId || `session-sub-${++subagentSeq}`;
      if (liveAgents.has(childId)) throw new Error('DUPLICATE_CHILD');
      const agent = subagents._attachScope(createFakeAgent(childId, spec.cwd || cwd));
      for (const listener of agentCreatedListeners) await listener({ agent, source: 'startup' });
      liveAgents.set(childId, agent);
      let resolveResult;
      const result = new Promise((resolve) => { resolveResult = resolve; });
      const record = {
        spec,
        childId,
        agent,
        result,
        completed: false,
        aborted: false,
        disposed: false,
        disposedCount: 0,
        complete(value = { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }) {
          if (record.completed) return;
          record.completed = true;
          resolveResult(value);
        },
      };
      const onAbort = () => {
        record.aborted = true;
        record.complete({ output: [], stopReason: 'aborted' });
      };
      if (spec.signal?.aborted) onAbort();
      else spec.signal?.addEventListener('abort', onAbort, { once: true });
      const activation = {
        childId,
        name: `agent-${activations.length + 1}`,
        messageId: `msg-${activations.length + 1}`,
        result,
        async dispose() {
          record.disposedCount += 1;
          record.complete({ output: [], stopReason: 'aborted' });
          if (record.disposed) return;
          record.disposed = true;
          disposedAgents.push(childId);
          liveAgents.delete(childId);
        },
      };
      record.activation = activation;
      activations.push(record);
      return activation;
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    on(name, listener) {
      if (name === 'agent/pre-step') ctx.preStep = listener;
      if (name === 'agent/created') {
        agentCreatedListeners.push(listener);
        return () => {
          const idx = agentCreatedListeners.indexOf(listener);
          if (idx >= 0) agentCreatedListeners.splice(idx, 1);
        };
      }
      return () => {};
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') effects.push(disposer);
      return () => {};
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition);
        return () => {};
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      get(name) {
        if (name !== 'mcp__minecraft-agent-mux__load_tools') return undefined;
        return {
          async execute(args, exec) {
            preloaded.push({ agentId: exec.agent?.id, tools: args.tools });
            return 'ok';
          },
        };
      },
    },
    agents: {
      async create(options) {
        const agent = createFakeAgent(options.sessionId, cwd);
        liveAgents.set(agent.id, agent);
        created.push({ options, agent });
        return {
          agent,
          async dispose() {
            disposedAgents.push(agent.id);
            liveAgents.delete(agent.id);
          },
        };
      },
      async resume(options) {
        const agent = subagents._attachScope(createFakeAgent(options.resumeSessionId, cwd));
        for (const listener of agentCreatedListeners) await listener({ agent, source: 'resume' });
        liveAgents.set(agent.id, agent);
        resumed.push({ options, agent });
        return {
          agent,
          async dispose() {
            disposedAgents.push(agent.id);
            liveAgents.delete(agent.id);
          },
        };
      },
      get(id) {
        return liveAgents.get(id);
      },
    },
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'magpie', model: 'auto/test-default' }) };
      if (name === 'agentPresets') return { resolve: async (id) => { presetResolutions.push(id); return { id }; } };
      if (name === 'subagents') return subagents;
      return undefined;
    },
  };
  return { ctx, tools, preloaded, sections, effects, created, resumed, disposedAgents, liveAgents, activations, presetResolutions, subagents, sentMessages, interrupts, restrictions, guards };
}

/* -------------------------------------------------------------------------- */
/* New layer API mock                                                         */
/* -------------------------------------------------------------------------- */

function createMockLayerServer() {
  const requests = [];
  const streams = { chat: [], worker: [], plugin: [] };
  const directives = [];
  const reports = [];
  const reportLedger = [];
  const state = {
    chatBinding: null,
    workerTask: null,
    owner: null,
    posture: 'companion',
    enabled: false,
  };
  const openResponses = new Set();

  const contextFor = (audience, query) => {
    const observedAt = Date.now();
    const base = [
      {
        id: 'owner-1',
        kind: 'owner',
        summary: 'Owner Steve is online at (1, 64, 2) with 18/20 health',
        priority: 90,
        provenance: { source: 'adapter', confidence: 0.95, observedAt },
      },
      {
        id: 'hint-1',
        kind: 'hint',
        summary: 'Nearby places: home at (0, 64, 0) with a wheat farm',
        priority: 60,
        provenance: { source: 'memory', confidence: 0.8, observedAt },
      },
    ];
    if (audience === 'worker') {
      base.unshift({
        id: 'directive-ctx',
        kind: 'directive',
        summary: 'Worker directive (steer/normal): act on the owner request',
        priority: 100,
        data: { directiveId: query?.directiveId ?? 'dir-1' },
        provenance: { source: 'companion', confidence: 1, observedAt },
      });
      base.push({
        id: 'memory-1',
        kind: 'memory',
        summary: 'Known oak forest to the west',
        priority: 55,
        data: { location: { x: -40, y: 64, z: 12 } },
        provenance: { source: 'memory', confidence: 0.7, observedAt },
      });
    }
    return {
      audience,
      scope: { serverKey: 'server|test', dimension: 'overworld' },
      generatedAt: observedAt,
      items: base,
      truncated: false,
      budget: { usedItems: base.length, usedChars: 600 },
    };
  };

  const registerFrame = (audience, frame) => {
    const id = frame.id ?? (requests.length + 1);
    const full = { id, ...frame };
    for (const client of [...(streams[audience] || [])]) {
      try {
        client.res.write(`id: ${full.id}\nevent: ${full.event}\ndata: ${JSON.stringify(full)}\n\n`);
      } catch { /* client already closed */ }
    }
    return full;
  };

  const projectStatus = () => {
    const pending = directives.filter((d) => d.status === 'pending');
    const latest = reports.at(-1) || null;
    const latestReport = latest ? {
      id: latest.id,
      at: latest.at,
      status: latest.status,
      summary: latest.summary,
      directiveId: latest.directiveId ?? null,
      goalId: latest.goalId ?? null,
      taskId: latest.taskId ?? null,
      priority: latest.priority || 'normal',
      stale: Boolean(latest.stale),
      selfReported: true,
      needsOwnerInput: Boolean(latest.needsOwnerInput),
      experienceId: latest.experienceId ?? null,
      experienceSkipped: latest.experienceSkipped ?? null,
    } : null;
    return {
      ok: true,
      state: state.workerTask ? 'worker_active' : state.chatBinding ? 'chat_bound' : 'unbound',
      chat: state.chatBinding,
      worker: state.workerTask,
      owner: state.owner,
      posture: state.posture,
      enabled: state.enabled,
      autoResumePosture: state.chatBinding?.autoResumePosture ?? false,
      chatPolicy: 'owner_or_mention',
      pendingDirectives: pending.length,
      unacknowledgedWakeups: 0,
      reportCount: reports.length,
      lastActivityAt: nowIso(),
      updatedAt: nowIso(),
      pendingDirectivesSummary: {
        count: pending.length,
        latestRevision: directives.reduce((max, d) => Math.max(max, d.revision), 0),
        items: pending.slice(0, 5).map((d) => ({
          id: d.id, directiveId: d.directiveId, revision: d.revision, mode: d.mode, urgency: d.urgency, source: d.source, createdAt: d.createdAt,
        })),
      },
      latestReport,
    };
  };

  const addDirective = (raw = {}) => {
    const id = directives.length + 1;
    const urgencyIn = String(raw.urgency || 'normal').trim().toLowerCase();
    const urgency = urgencyIn === 'urgent' || urgencyIn === 'immediate' ? 'immediate' : (urgencyIn === 'high' ? 'high' : 'normal');
    const directive = {
      id,
      directiveId: raw.directiveId || `dir-${id}`,
      revision: id,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      text: raw.text || '',
      mode: raw.mode || 'steer',
      urgency,
      source: raw.source || 'chat_layer',
      status: 'pending',
      resolution: null,
      note: null,
      acknowledgedAt: null,
      origin: null,
    };
    directives.push(directive);
    state.enabled = true;
    state.posture = 'off';
    return directive;
  };

  const validateKeys = (body, allowed) => {
    const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
    if (unknown.length) throw Object.assign(new Error(`unknown fields: ${unknown.join(', ')}`), { status: 400 });
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      headers: req.headers,
    });

    const sendJson = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };
    const sendError = (status, code, message) => sendJson(status, { ok: false, error: { code, message } });

    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(200, { ok: true, name: 'minecraft-agent-mux', version: '0.2.0-test', pid: 4242 });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/layers/status') {
      sendJson(200, projectStatus());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/context/pack') {
      const audience = url.searchParams.get('audience');
      if (!['chat', 'worker', 'plugin', 'reflex'].includes(audience)) {
        sendError(400, 'INVALID_ARGS', '"audience" is required');
        return;
      }
      const packet = contextFor(audience, { query: url.searchParams.get('query') });
      sendJson(200, { ok: true, audience, scopeKey: 'server|test|overworld', packet });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/directives') {
      try {
        validateKeys(body || {}, ['text', 'message', 'mode', 'urgency', 'directiveId', 'source', 'player', 'author']);
        if (typeof (body?.text ?? body?.message) !== 'string' || !String(body?.text ?? body?.message).trim()) {
          sendError(400, 'INVALID_ARGS', 'Directive requires non-empty "text"');
          return;
        }
        if (body.source !== undefined && !['chat', 'api'].includes(body.source)) {
          sendError(400, 'INVALID_ARGS', '"source" must be one of: chat, api');
          return;
        }
        if (body.mode !== undefined && !['steer', 'append', 'prepend', 'replace_pending', 'urgent_hint'].includes(body.mode)) {
          sendError(400, 'INVALID_ARGS', 'bad mode');
          return;
        }
        if (body.urgency !== undefined && !['low', 'normal', 'high', 'urgent'].includes(body.urgency)) {
          sendError(400, 'INVALID_ARGS', '"urgency" must be one of: low, normal, high, urgent');
          return;
        }
        const directive = addDirective({
          text: body.text ?? body.message,
          mode: body.mode,
          urgency: body.urgency,
          source: body.source === 'chat' ? 'chat_layer' : (body.source || 'api'),
          directiveId: body.directiveId,
        });
        sendJson(201, {
          ok: true,
          created: true,
          deduplicated: false,
          directive,
          nonDestructive: true,
          activeTaskPreserved: true,
          wakeupId: null,
          delivery: null,
          idleDisabled: true,
          pendingCount: directives.filter((d) => d.status === 'pending').length,
          latestRevision: directive.revision,
          experiences: [],
          lifecycle: 'none',
          summary: projectStatus(),
        });
      } catch (error) {
        sendError(error.status || 400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/layers/directives') {
      const audience = url.searchParams.get('audience') || 'worker';
      if (!['worker', 'plugin'].includes(audience)) {
        sendError(403, 'AUDIENCE_FORBIDDEN', 'Directives are only visible to the worker and plugin audiences');
        return;
      }
      const pendingOnly = url.searchParams.get('pending') === 'true';
      const limit = Number(url.searchParams.get('limit') || 50);
      const list = pendingOnly ? directives.filter((d) => d.status === 'pending') : directives.slice();
      sendJson(200, {
        ok: true,
        sinceId: 0,
        latestRevision: directives.reduce((max, d) => Math.max(max, d.revision), 0),
        pendingCount: directives.filter((d) => d.status === 'pending').length,
        count: list.length,
        directives: list.slice(-limit),
        audience,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/directives/ack') {
      try {
        validateKeys(body || {}, ['directiveId', 'id', 'consumer', 'status', 'resolution', 'note']);
        if (body?.consumer !== undefined && body.consumer !== 'worker') throw new Error('consumer must be worker');
        if (typeof body?.directiveId !== 'string' && typeof body?.id !== 'number') {
          throw new Error('Directive acknowledgement requires "directiveId" (string) or "id" (number)');
        }
        const directive = typeof body.id === 'number'
          ? directives.find((d) => d.id === body.id)
          : directives.find((d) => d.directiveId === body.directiveId);
        if (!directive) {
          sendError(404, 'UNKNOWN_DIRECTIVE', 'Directive was not found');
          return;
        }
        if (body.status !== undefined) {
          if (!['accepted', 'applied', 'deferred', 'superseded', 'rejected'].includes(body.status)) {
            throw new Error('bad ack status');
          }
          directive.status = body.status;
        }
        if (body.resolution !== undefined) directive.resolution = body.resolution;
        if (body.note !== undefined) directive.note = body.note;
        directive.acknowledgedAt = nowIso();
        directive.updatedAt = directive.acknowledgedAt;
        sendJson(200, {
          ok: true,
          updated: 1,
          alreadyAcknowledged: false,
          pendingCount: directives.filter((d) => d.status === 'pending').length,
          latestRevision: directive.revision,
          directive,
          ...(body.status !== undefined ? { status: body.status } : {}),
        });
      } catch (error) {
        sendError(400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/reports') {
      try {
        validateKeys(body || {}, ['directiveId', 'status', 'summary', 'data', 'goalId', 'taskId', 'priority', 'needsOwnerInput', 'lessons', 'tags', 'tools', 'experience']);
        if (typeof body?.summary !== 'string' || !body.summary.trim()) throw new Error('Worker report requires non-empty "summary"');
        const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : 'update';
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(status)) throw new Error('bad report status');
        const id = reports.length + 1;
        const report = {
          id,
          at: nowIso(),
          priority: body.priority || (body.needsOwnerInput ? 'urgent' : 'normal'),
          status,
          summary: body.summary,
          directiveId: body.directiveId ?? null,
          internalDirectiveId: null,
          goalId: body.goalId ?? null,
          taskId: body.taskId ?? null,
          needsOwnerInput: Boolean(body.needsOwnerInput),
          stale: false,
          selfReported: true,
          experienceId: body.experience ? `exp-${id}` : null,
          experienceSkipped: body.experience ? null : 'no_experience',
          ...(body.data !== undefined ? { data: body.data } : {}),
        };
        reports.push(report);
        const ledgerEntry = {
          id: reportLedger.length + 1,
          at: report.at,
          reportId: id,
          outcome: 'accepted',
          reason: null,
          stale: false,
          directiveId: report.directiveId,
          internalDirectiveId: null,
          taskId: report.taskId,
          status: report.status,
          summary: report.summary,
        };
        reportLedger.push(ledgerEntry);
        if (report.status === 'completed') state.workerTask = null;
        sendJson(200, {
          ok: true,
          report,
          ledgerEntry,
          wakeupId: 900 + id,
          stale: false,
          bindsToCurrentTask: true,
          lifecycle: 'none',
          experience: body.experience || null,
          experienceId: report.experienceId,
          experienceSkipped: report.experienceSkipped,
          summary: report.summary,
        });
      } catch (error) {
        sendError(400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/worker/stop') {
      try {
        validateKeys(body || {}, ['reason', 'workerId', 'taskId']);
        const reason = body?.reason ?? 'owner_request';
        if (!['owner_request', 'cancelled', 'completed', 'failed', 'plugin_unload', 'idle_ttl', 'disposed'].includes(reason)) {
          throw new Error('bad stop reason');
        }
        if (typeof body?.taskId === 'string' && typeof body?.workerId === 'string' && body.taskId !== body.workerId) {
          throw new Error('taskId and workerId must match');
        }
        const stoppedTaskId = state.workerTask?.taskId || 'task-current';
        state.workerTask = null;
        sendJson(200, {
          ok: true,
          stoppedTaskId,
          lifecycleCalled: true,
          reason,
          at: nowIso(),
          summary: `stopped ${stoppedTaskId}`,
        });
      } catch (error) {
        sendError(400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/chat/bind') {
      try {
        validateKeys(body || {}, ['sessionId', 'chatSessionId', 'session', 'id', 'label', 'owner']);
        if (typeof body?.sessionId !== 'string' || !body.sessionId.trim()) throw new Error('sessionId is required');
        state.chatBinding = {
          sessionId: body.sessionId,
          label: body.label ?? null,
          boundAt: nowIso(),
          owner: body.owner ?? state.owner,
        };
        state.owner = body.owner ?? state.owner;
        sendJson(200, { ok: true, binding: state.chatBinding, replacedSessionId: null, summary: projectStatus() });
      } catch (error) {
        sendError(400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/layers/posture') {
      try {
        validateKeys(body || {}, ['posture', 'autoResumePosture', 'owner']);
        if (typeof body?.posture !== 'string' || !body.posture.trim()) throw new Error('posture is required');
        state.posture = body.posture.trim().toLowerCase();
        sendJson(200, { ok: true, posture: state.posture, summary: projectStatus() });
      } catch (error) {
        sendError(400, 'INVALID_ARGS', error.message);
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/layers/stream') {
      const audience = url.searchParams.get('audience');
      if (!['chat', 'worker', 'plugin'].includes(audience)) {
        sendError(audience === 'reflex' ? 403 : 400, audience === 'reflex' ? 'AUDIENCE_FORBIDDEN' : 'INVALID_ARGS', 'bad audience');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      openResponses.add(res);
      res.on('close', () => openResponses.delete(res));
      const client = {
        res,
        audience,
        lastEventId: url.searchParams.get('lastEventId'),
        headerLastEventId: req.headers['last-event-id'] ?? null,
      };
      streams[audience].push(client);
      res.on('close', () => {
        const idx = streams[audience].indexOf(client);
        if (idx >= 0) streams[audience].splice(idx, 1);
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/presets') {
      sendJson(200, {
        ok: true,
        scopeKey: 'server|test|overworld',
        presets: [
          {
            manifest: {
              id: 'mc_fishing_default',
              name: 'mc_fishing_default',
              category: 'fishing',
              version: 1,
              description: 'Fish near water',
              source: 'builtin',
              enabled: true,
            },
            builtin: true,
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/map/health') {
      sendJson(200, { ok: true, status: 'ok', atlas: 'ok' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/map/scene') {
      sendJson(200, {
        ok: true,
        scopeKey: 'server|test|overworld',
        scene: { generatedAt: Date.now(), bounds: null, center: [0, 0], zoom: 1, layers: [], hotspots: [], legend: [] },
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const method = body?.method;
      if (method === 'initialize') {
        sendJson(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'minecraft-agent-mux', version: '0.2.0-test' },
          },
        });
        return;
      }
      if (method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (method === 'tools/list') {
        const names = [...NEW_CORE_ALL, 'mc_fishing', 'mc_companion', 'mc_lua', 'mc_assist'];
        sendJson(200, { jsonrpc: '2.0', id: body.id, result: { tools: names.map((name) => ({ name })) } });
        return;
      }
      sendJson(200, { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32601, message: 'method not found' } });
      return;
    }
    sendError(404, 'NOT_FOUND', `${req.method} ${url.pathname}`);
  });

  return {
    server,
    requests,
    streams,
    directives,
    reports,
    state,
    addDirective,
    registerFrame,
    contextFor,
    async close() {
      for (const response of [...openResponses]) {
        try { response.end(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function chatWakeupFrame(id, kind, { summary, data = {}, context }) {
  const at = nowIso();
  return {
    id,
    event: 'wakeup',
    audience: 'chat',
    emittedAt: at,
    context: context ?? null,
    payload: {
      wakeup: {
        id,
        at,
        kind,
        audience: 'chat',
        priority: 'normal',
        summary,
        sourceEvent: null,
        data,
        botContext: {
          connected: true,
          inWorld: true,
          username: 'deepseek',
          mode: 'mineflayer',
          position: { x: 1, y: 64, z: 2 },
          health: 18,
          food: 16,
          posture: 'companion',
          idleActive: false,
          activeGoal: null,
          queueRunning: false,
          queuePending: 0,
        },
        recommendedAction: 'advice',
        acknowledged: false,
        acknowledgedAt: null,
      },
    },
  };
}

function workerDirectiveFrames(directive, context, idBase = 100) {
  const at = directive.createdAt;
  const baseWakeup = {
    id: idBase + 1,
    at,
    kind: 'owner_directive',
    audience: 'worker',
    priority: 'normal',
    summary: `Directive #${directive.id} (${directive.mode}/${directive.urgency}): "${directive.text}"`,
    sourceEvent: { id: directive.id, type: 'owner_directive', at },
    data: {
      directiveId: directive.id,
      externalDirectiveId: directive.directiveId,
      revision: directive.revision,
      text: directive.text,
      mode: directive.mode,
      urgency: directive.urgency,
      source: directive.source,
      pendingCount: 1,
    },
    botContext: {
      connected: true,
      inWorld: true,
      username: 'deepseek',
      mode: 'mineflayer',
      position: { x: 1, y: 64, z: 2 },
      health: 18,
      food: 16,
      posture: 'companion',
      idleActive: false,
      activeGoal: null,
      queueRunning: false,
      queuePending: 0,
    },
    recommendedAction: 'advice',
    acknowledged: false,
    acknowledgedAt: null,
  };
  const deliveryRecord = {
    event: 'directive',
    id: directive.directiveId,
    audience: 'worker',
    at,
    directive,
    pendingCount: 1,
    latestRevision: directive.revision,
    payload: {
      kind: 'owner_directive',
      directiveId: directive.directiveId,
      id: directive.id,
      revision: directive.revision,
      text: directive.text,
      mode: directive.mode,
      urgency: directive.urgency,
      source: directive.source,
      pendingDirectives: [directive],
    },
  };
  return [
    {
      id: idBase,
      event: 'directive',
      audience: 'worker',
      emittedAt: at,
      context,
      payload: deliveryRecord,
    },
    {
      id: idBase + 1,
      event: 'wakeup',
      audience: 'worker',
      emittedAt: at,
      context,
      payload: { wakeup: baseWakeup, directive },
    },
  ];
}

function workerWakeupFrame(id, kind, { summary, data = {}, context }) {
  const at = nowIso();
  return {
    id,
    event: 'wakeup',
    audience: 'worker',
    emittedAt: at,
    context: context ?? null,
    payload: {
      wakeup: {
        id,
        at,
        kind,
        audience: 'worker',
        priority: kind === 'task_failed' ? 'urgent' : 'normal',
        summary,
        sourceEvent: null,
        data,
        botContext: {
          connected: true,
          inWorld: true,
          username: 'deepseek',
          mode: 'mineflayer',
          position: { x: 1, y: 64, z: 2 },
          health: 18,
          food: 16,
          posture: 'companion',
          idleActive: false,
          activeGoal: null,
          queueRunning: false,
          queuePending: 0,
        },
        recommendedAction: 'advice',
        acknowledged: false,
        acknowledgedAt: null,
      },
    },
  };
}

async function runTool(tools, name, args, agent) {
  const definition = tools.get(name);
  assert.ok(definition, `${name} tool should be registered`);
  const value = await definition.execute(args, { agent, signal: new AbortController().signal });
  return value?.message;
}

/* -------------------------------------------------------------------------- */
/* Integration test                                                           */
/* -------------------------------------------------------------------------- */

test('DSH companion plugin uses the new layer control plane end to end (Chat SSE, Worker SSE, native report/ack, non-destructive directives, explicit stop)', async () => {
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'agents']);
  const mock = createMockLayerServer();
  const address = await listen(mock.server);
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-mc-companion-test-'));
  const stateFile = path.join(tempDir, 'state.json');
  const fake = createFakeCtx(tempDir);
  const chatAgent = createFakeAgent('session-chat-1', tempDir);
  fake.liveAgents.set(chatAgent.id, chatAgent);

  apply(fake.ctx, {
    baseUrl: `http://127.0.0.1:${address.port}`,
    mcpServerName: 'minecraft-agent-mux',
    stateFile,
    commandTimeoutMs: 2000,
    runtime: { autoStart: false, autoInstall: false, useLocalCheckout: false },
    chat: { coalesceWindowMs: 25, minPriority: 'normal', commentaryIntervalMs: 0 },
    worker: {
      coalesceWindowMs: 25,
      minPriority: 'normal',
      provider: 'magpie',
      model: 'auto/test-worker',
      reasoningEffort: 'high',
    },
  });

  try {
    /* ---------------------------- registration ---------------------------- */
    assert.ok(fake.tools.has(CONTROL_TOOL_NAME));
    assert.equal(CONTROL_TOOL_NAME, 'mc_layers');
    assert.ok(fake.tools.has(WORKER_REPORT_TOOL_NAME));
    assert.ok(fake.tools.has(WORKER_ACK_TOOL_NAME));
    assert.equal(fake.tools.has('mc_companion_mode'), false, 'removed legacy control tool must not be registered');
    assert.equal(fake.ctx.commands, undefined, 'plugin must not register slash commands');
    const modeTool = fake.tools.get(CONTROL_TOOL_NAME);
    assert.deepEqual(modeTool.parameters.required, ['action']);
    for (const action of ['start', 'bind', 'status', 'directive', 'posture', 'stop_worker', 'stop', 'context']) {
      assert.ok(modeTool.parameters.properties.action.enum.includes(action), `action ${action} should be exposed`);
    }
    assert.match(modeTool.description, /ordinary conversation/);
    assert.match(modeTool.description, /no slash command/);
    assert.match(modeTool.description, /ONLY setup call/);
    assert.match(modeTool.description, /NEVER instruct the Worker to talk to the player/);
    assert.match(modeTool.description, /\/api\/layers\/stream/);
    assert.doesNotMatch(modeTool.description, /mc_companion/);

    assert.equal(fake.sections.length, 3);
    const bootstrapSection = fake.sections.find((section) => section.name === 'mc-companion:bootstrap');
    const chatSection = fake.sections.find((section) => section.name === 'mc-companion:chat-layer');
    const workerSection = fake.sections.find((section) => section.name === 'mc-companion:worker-layer');
    assert.ok(bootstrapSection && chatSection && workerSection);
    assert.equal(chatSection.text({ agent: chatAgent }), '');
    const bootstrapText = bootstrapSection.text({ agent: chatAgent });
    assert.match(bootstrapText, /mc_layers/);
    assert.match(bootstrapText, /ONLY setup call/);
    assert.match(bootstrapText, /Do NOT call server companion control MCP tools/);
    assert.match(bootstrapText, /Do not inspect repository source code/);
    assert.doesNotMatch(bootstrapText, /mc_companion/);

    const initialStatus = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'status' }, chatAgent);
    assert.match(initialStatus, /bridge: inactive/i);
    assert.match(initialStatus, /Server layer status: state=unbound/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'not active' }, chatAgent), /not active/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'bogus' }, chatAgent), /Unknown mc_layers action/);

    /* ------------------------------- start -------------------------------- */
    const enabled = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'start', owner: 'Steve' }, chatAgent);
    assert.match(enabled, /Minecraft companion mode is active/);
    assert.match(enabled, /Owner: Steve/);
    assert.match(enabled, /This conversation is now the Chat Layer/);
    assert.match(enabled, /Never instruct the Worker to talk to the player/);
    assert.match(enabled, /mc_layers/);
    assert.match(enabled, /Layer control plane: GET \/api\/layers\/status/);
    assert.match(enabled, /server Chat binding active/);
    assert.ok(mock.requests.some((r) => r.method === 'POST' && r.path === '/api/layers/chat/bind' && r.body?.sessionId === chatAgent.id));
    assert.match(enabled, /\[Context · chat/);
    assert.match(enabled, /Owner Steve is online/);
    assert.doesNotMatch(enabled, /\/mc-/);
    assert.doesNotMatch(enabled, /mc_companion/);

    assert.equal(mock.requests.some((r) => r.path.startsWith('/api/companion')), false, 'no legacy companion endpoints may be called');
    assert.ok(mock.requests.some((r) => r.method === 'GET' && r.path === '/api/layers/status'));
    assert.ok(mock.requests.some((r) => r.path === '/mcp' && r.body?.method === 'tools/list'), 'dynamic domain tools should be discovered from MCP tools/list');
    assert.equal(fake.created.length, 0, 'the Worker must not be created as an independent DSH session');
    assert.equal(fake.resumed.length, 0, 'no persistent Worker session may be resumed');
    assert.deepEqual(fake.presetResolutions, ['mc-companion-worker']);
    assert.equal(fake.activations.length, 0, 'enabling companion mode prepares the capability but does not pre-create a Worker');
    assert.equal(bootstrapSection.text({ agent: chatAgent }), '');
    assert.match(bootstrapSection.text({ agent: { id: 'other-session' } }), /mc_layers/);

    const chatGuide = chatSection.text({ agent: chatAgent });
    assert.match(chatGuide, /Chat Layer/);
    assert.match(chatGuide, /no slash commands/);
    assert.match(chatGuide, /mc_layers/);
    assert.match(chatGuide, /"action":"directive"/);
    assert.match(chatGuide, /NEVER instruct the Worker to talk to the player/);
    assert.match(chatGuide, /inspect repository source code/i);
    assert.match(chatGuide, /two halves of ONE companion/);
    assert.match(chatGuide, /never mention Worker/);
    assert.match(chatGuide, /好嘞，我这就去挖点煤回来/);
    assert.match(chatGuide, /read-only domain skills|READ-ONLY/);
    assert.match(chatGuide, /ContextPacket|context items/);
    assert.equal(chatSection.text({ agent: { id: 'other-session' } }), '');
    await waitFor(() => fake.preloaded.some((entry) => entry.agentId === chatAgent.id));
    const chatPreload = fake.preloaded.find((entry) => entry.agentId === chatAgent.id);
    assert.deepEqual(chatPreload.tools, [...CHAT_MCP_TOOLS]);
    assert.deepEqual(chatPreload.tools, ['mc_status', 'mc_observe', 'mc_chat', 'mc_wait']);
    assert.equal(chatPreload.tools.includes('mc_chat'), true);
    assert.equal(chatPreload.tools.includes('mc_connect'), false, 'Chat connection tools are not preloaded; only explicit owner requests may load them');
    for (const legacy of ['mc_companion', 'mc_assist', 'mc_lua', 'mc_script', 'mc_memory', 'mc_idle', 'mc_mine', 'mc_world']) {
      assert.equal(chatPreload.tools.includes(legacy), false, `Chat must not preload removed tool ${legacy}`);
      assert.equal(chatGuide.includes(legacy), false, `Chat guide must not mention removed tool ${legacy}`);
    }
    assert.equal(chatGuide.includes('mc_companion'), false);

    const savedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(savedState.chatSessionId, chatAgent.id);
    assert.equal(Object.hasOwn(savedState, 'workerSessionId'), false);

    await waitFor(() => mock.streams.chat.length === 1 && mock.streams.worker.length === 1);
    assert.equal(mock.streams.chat[0].audience, 'chat');
    assert.equal(mock.streams.worker[0].audience, 'worker');
    assert.equal(mock.streams.chat[0].lastEventId, null);
    assert.equal(mock.requests.some((r) => r.path === '/api/layers/stream' && r.query.audience === 'chat'), true);
    assert.equal(mock.requests.some((r) => r.path === '/api/layers/stream' && r.query.audience === 'worker'), true);

    /* -------------------------- Chat SSE frames ------------------------- */
    const chatContext = mock.contextFor('chat');
    mock.registerFrame('chat', chatWakeupFrame(10, 'player_chat', {
      summary: 'Owner Steve said in Minecraft chat: "喂"',
      data: { sender: 'Steve', body: '喂', text: 'Steve: 喂', isOwner: true, isCompanion: false, mentioned: false, direct: false },
      context: chatContext,
    }));
    mock.registerFrame('chat', chatWakeupFrame(11, 'player_chat', {
      summary: 'Owner Steve said in Minecraft chat: "今天盖个木屋吧"',
      data: { sender: 'Steve', body: '今天盖个木屋吧', text: 'Steve: 今天盖个木屋吧', isOwner: true, isCompanion: false, mentioned: false, direct: false },
      context: chatContext,
    }));
    await waitFor(() => chatAgent.steered.length >= 1);
    await delay(60);
    assert.equal(chatAgent.steered.length, 1, 'rapid Chat messages coalesce into one steer');
    const chatText = chatAgent.steered[0].content[0].text;
    assert.match(chatText, /Chat Layer/);
    assert.match(chatText, /今天盖个木屋吧/);
    assert.match(chatText, /mcp__minecraft-agent-mux__mc_chat/);
    assert.match(chatText, /mc_layers/);
    assert.match(chatText, /NEVER instruct the Worker to talk to the player/);
    assert.match(chatText, /ONE companion persona/);
    assert.match(chatText, /never mention Worker/);
      assert.match(chatText, /\[Context · chat/);
    assert.match(chatText, /Owner Steve is online at \(1, 64, 2\)/);
    assert.match(chatText, /adapter 0\.95/);
    assert.equal(chatAgent.steered[0].role, 'user');
    assert.equal(chatAgent.steered[0].source.kind, 'mc-companion', 'plugin relayed wakeups must not spoof a human user source');
    assert.equal(chatText.includes('mc_companion'), false, 'Chat wakeup prompt must not reference the removed control tool');
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastChatWakeupId >= 11; } catch { return false; }
    });

    mock.registerFrame('chat', chatWakeupFrame(12, 'worker_report', {
      summary: 'Worker report (milestone): 收集了 12 个圆石',
      data: { reportId: 7, status: 'milestone', needsOwnerInput: false, directiveId: 'dir-1', taskId: 'task-1', summary: '收集了 12 个圆石' },
      context: chatContext,
    }));
    await waitFor(() => chatAgent.steered.length >= 2);
    const reportText = chatAgent.steered[1].content[0].text;
    assert.match(reportText, /12 个圆石/);
    assert.match(reportText, /Worker report: status=milestone/);
    assert.match(reportText, /needsOwnerInput=false/);
    assert.match(reportText, /\[Context · chat/);

    mock.registerFrame('chat', chatWakeupFrame(13, 'player_presence', {
      summary: 'Player DevPlayer left the game.',
      data: { player: 'DevPlayer', action: 'left', isOwner: true, text: 'DevPlayer left the game' },
      context: chatContext,
    }));
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastChatWakeupId >= 13; } catch { return false; }
    });
    await delay(40);
    assert.equal(chatAgent.steered.length, 2, 'leave presence must not steer Chat');

    // Low-priority wakeups below chat.minPriority (normal) are filtered client-side.
    const lowPriorityFrame = chatWakeupFrame(15, 'player_chat', {
      summary: 'Player Bob said in Minecraft chat: "low priority chatter"',
      data: { sender: 'Bob', body: 'low priority chatter', isOwner: false },
      context: chatContext,
    });
    lowPriorityFrame.payload.wakeup.priority = 'low';
    mock.registerFrame('chat', lowPriorityFrame);
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastChatWakeupId >= 15; } catch { return false; }
    });
    await delay(40);
    assert.equal(chatAgent.steered.length, 2, 'wakeups below chat.minPriority must not steer Chat');

    mock.registerFrame('worker', workerWakeupFrame(14, 'task_failed', {
      summary: 'External job failed',
      data: { taskId: 'external-mine' },
      context: mock.contextFor('worker'),
    }));
    await delay(80);
    assert.equal(fake.activations.length, 0, 'a failed external job is not a new instruction');

    /* -------------------------- directive control ------------------------ */
    const admit = (kind, text, id) => fake.ctx.preStep({ agent: chatAgent, step: 1 }, async () => ({
      kind: 'accept',
      messages: [{ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] }],
    }));
    await admit('mc-companion', 'task timed out', 'auto-1');
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'stop mining' }, chatAgent), /fresh direct/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop_worker' }, chatAgent), /fresh direct/);
    await admit('user', '挖完顺路砍点橡木', 'real-1');
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'stop mining' }, chatAgent), /fresh direct/);
    const tell = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: '挖完顺路砍点橡木' }, chatAgent);
    assert.match(tell, /Directive #1 queued/);
    assert.match(tell, /without stopping its active task/);
    const tellCall = mock.requests.find((r) => r.method === 'POST' && r.path === '/api/layers/directives');
    assert.deepEqual(tellCall.body, { text: '挖完顺路砍点橡木', mode: 'steer', urgency: 'normal', source: 'chat' });
    assert.equal(mock.requests.some((r) => r.path === '/api/layers/worker/stop'), false, 'submitting a directive must never stop the Worker');
    assert.equal(mock.requests.some((r) => r.path === '/api/companion/update' || r.path === '/api/layers/update'), false);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: '挖完顺路砍点橡木' }, chatAgent), /fresh direct/);

    const nonChatAgent = { id: 'session-other' };
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'wrong session' }, nonChatAgent), /bound Chat conversation/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop' }, nonChatAgent), /bound Chat conversation/);

    /* ------------------------- Worker SSE directive ---------------------- */
    const firstDirective = mock.directives[0];
    assert.equal(firstDirective.text, '挖完顺路砍点橡木');
    assert.equal(firstDirective.source, 'chat_layer');
    const workerContext = mock.contextFor('worker', { directiveId: firstDirective.directiveId });
    const [firstDirFrame, firstWakeFrame] = workerDirectiveFrames(firstDirective, workerContext, 20);
    mock.registerFrame('worker', firstDirFrame);
    mock.registerFrame('worker', firstWakeFrame);
    await waitFor(() => fake.activations.length === 1);
    const firstRun = fake.activations[0];
    const workerAgent = firstRun.agent;
    assert.match(firstRun.childId, /^session-/);
    assert.equal(firstRun.spec.provider, 'spawn');
    assert.equal(firstRun.spec.parent, chatAgent);
    assert.equal(firstRun.spec.delivery, 'caller');
    assert.equal(firstRun.spec.childId, firstRun.childId);
    assert.equal(firstRun.spec.agentPreset, 'mc-companion-worker');
    assert.equal(firstRun.spec.cwd, tempDir);
    assert.deepEqual(firstRun.spec.agentOptions, { provider: 'magpie', model: 'auto/test-worker', reasoningEffort: 'low' });
    assert.deepEqual(firstRun.agent.selectedModels.at(-1), { provider: 'magpie', model: 'auto/test-worker', reasoningEffort: 'low' });
    assert.equal(fake.created.length, 0);
    assert.equal(fake.resumed.length, 0);
    assert.equal(fake.activations.length, 1, 'the directive + wakeup frames for one directive must spawn only one Worker');

    const firstRestriction = fake.restrictions.find((entry) => entry.agentId === firstRun.childId);
    assert.ok(firstRestriction, 'Worker child tools must be restricted on its own agent scope');
    const allowedNames = firstRestriction.filter.allow;
    assert.equal(allowedNames.includes('mcp__minecraft-agent-mux__load_tools'), true);
    for (const name of ['mc_status', 'mc_wait', 'mc_stop', 'mc_look', 'mc_move', 'mc_use', 'mc_attack', 'mc_dig', 'mc_click', 'mc_screen', 'mc_observe', 'mc_inventory', 'mc_search', 'mc_get', 'mc_craft', 'mc_smelt', 'mc_goto', 'mc_follow']) {
      assert.equal(allowedNames.includes(`mcp__minecraft-agent-mux__${name}`), true, `Worker allowlist should include ${name}`);
    }
    assert.equal(allowedNames.includes('mcp__minecraft-agent-mux__mc_fishing'), true, 'domain tools discovered from MCP tools/list should be allowed');
    assert.equal(allowedNames.includes('mc_worker_report'), true, 'native Worker report tool must be allowed');
    assert.equal(allowedNames.includes('mc_worker_ack'), true, 'native Worker ack tool must be allowed');
    for (const forbidden of ['mc_chat', 'mc_connect', 'mc_disconnect', ...LEGACY_NAMES]) {
      assert.equal(allowedNames.includes(`mcp__minecraft-agent-mux__${forbidden}`), false, `Worker must never allow ${forbidden}`);
    }
    assert.equal(allowedNames.some((name) => /cua_run_code|terminal_|mcp__ssh__|mcp__magpie__|mc_layers/.test(name)), false);
    const firstGuard = fake.guards.find((entry) => entry.agentId === firstRun.childId);
    assert.equal(typeof firstGuard?.fn, 'function', 'Worker must guard dynamically loaded tools against the allow-list');
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_connect' }), /not available to the Minecraft Worker/);
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_disconnect' }), /not available to the Minecraft Worker/);
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_chat' }), /not available to the Minecraft Worker/);
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_companion' }), /not available to the Minecraft Worker/);
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_lua' }), /not available to the Minecraft Worker/);
    assert.equal(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_dig' }), undefined);
    assert.equal(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_fishing' }), undefined);
    assert.equal(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__load_tools' }), undefined);
    assert.equal(firstGuard.fn({ name: 'mc_worker_report' }), undefined);
    assert.equal(firstGuard.fn({ name: 'mc_worker_ack' }), undefined);

    const workerText = firstRun.spec.prompt[0].text;
    assert.match(workerText, /Worker Layer/);
    assert.match(workerText, /NOT force-stopped/);
    assert.match(workerText, /WITHOUT `taskId` is a GLOBAL stop/);
    assert.match(workerText, /挖完顺路砍点橡木/);
    assert.match(workerText, /mc_worker_report/);
    assert.match(workerText, /mc_worker_ack/);
    assert.match(workerText, /NEVER call mc_chat/);
    assert.match(workerText, /Ignore any conversational|ignore the conversational part/i);
    assert.match(workerText, /task-scoped one-shot Worker subagent/i);
    assert.match(workerText, /\[Context · worker/);
    assert.match(workerText, /Known oak forest to the west/);
    assert.match(workerText, /data=\{"location":\{"x":-40,"y":64,"z":12\}\}/);
    assert.match(workerText, /source=memory confidence=0\.7 observedAt=/);
    assert.match(workerText, /directiveId=dir-1/);
    for (const legacy of ['mc_companion', 'mc_assist', 'mc_lua', 'mc_script', 'mc_memory', 'mc_idle', 'mc_mine', 'mc_world']) {
      assert.equal(workerText.includes(legacy), false, `Worker directive prompt must not reference removed tool ${legacy}`);
    }

    await waitFor(() => fake.preloaded.some((entry) => entry.agentId === workerAgent.id));
    const workerPreload = fake.preloaded.find((entry) => entry.agentId === workerAgent.id);
    assert.deepEqual(workerPreload.tools, [...WORKER_CORE_MCP_TOOLS]);
    assert.equal(workerPreload.tools.length, 18);
    assert.equal(workerPreload.tools.includes('mc_chat'), false, 'mc_chat must never be preloaded for the Worker');
    assert.equal(workerPreload.tools.includes('mc_fishing'), false, 'domain entries are loaded on demand, not preloaded');
    for (const legacy of LEGACY_NAMES) {
      assert.equal(workerPreload.tools.includes(legacy), false, `Worker preload must not include removed tool ${legacy}`);
    }

    const workerGuide = workerSection.text({ agent: workerAgent });
    assert.match(workerGuide, /Worker Layer/);
    assert.match(workerGuide, /one-shot subagent/i);
    assert.match(workerGuide, /Follow-up hooks for the same task .* delivered directly into THIS child's own internal inbox/i);
    assert.match(workerGuide, /silent in-world executor/);
    assert.match(workerGuide, /NEVER talk to the owner\/player/);
    assert.match(workerGuide, /Never call `mcp__minecraft-agent-mux__mc_chat`/);
    assert.match(workerGuide, /two halves of ONE companion/);
    assert.match(workerGuide, /ACT NOW/);
    assert.match(workerGuide, /first-person/);
    assert.match(workerGuide, /mc_worker_report/);
    assert.match(workerGuide, /mc_worker_ack/);
    assert.match(workerGuide, /mc_fishing/);
    assert.match(workerGuide, /WITHOUT `taskId` is a GLOBAL stop/);
    assert.match(workerGuide, /no Worker-side idle tool/i);
    const preloadMatch = workerGuide.match(/load_tools`? with \\?`\{"tools": (\[[^\]]*\])\}/);
    assert.ok(preloadMatch, 'worker guide must list the preloaded MCP tools');
    assert.deepEqual(JSON.parse(preloadMatch[1]), [...WORKER_CORE_MCP_TOOLS]);
    assert.equal(new Set(JSON.parse(preloadMatch[1])).size, JSON.parse(preloadMatch[1]).length, 'preload list must not contain duplicates');
    assert.equal(bootstrapSection.text({ agent: workerAgent }), '');
    for (const legacy of ['mc_companion', 'mc_assist', 'mc_lua', 'mc_script', 'mc_memory', 'mc_idle', 'mc_mine', 'mc_world', 'mc_nav_action', 'mc_waypoint', 'mc_queue', 'mc_obtain']) {
      assert.equal(workerGuide.includes(legacy), false, `Worker guide must not reference removed tool ${legacy}`);
    }
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastWorkerWakeupId >= 21; } catch { return false; }
    });
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'wrong session' }, workerAgent), /bound Chat conversation/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop' }, workerAgent), /bound Chat conversation/);

    /* -------------------- Worker-only native report/ack ------------------ */
    const reportsBefore = mock.requests.filter((r) => r.path === '/api/layers/reports').length;
    await assert.rejects(
      () => runTool(fake.tools, WORKER_REPORT_TOOL_NAME, { summary: 'chat must not report' }, chatAgent),
      /only available to the Minecraft Worker subagent/,
    );
    await assert.rejects(
      () => runTool(fake.tools, WORKER_ACK_TOOL_NAME, { directiveId: 'dir-1', status: 'applied' }, chatAgent),
      /only available to the Minecraft Worker subagent/,
    );
    assert.equal(mock.requests.filter((r) => r.path === '/api/layers/reports').length, reportsBefore, 'rejected Chat calls must not POST reports');

    const reportResult = await runTool(fake.tools, WORKER_REPORT_TOOL_NAME, {
      summary: '已挖完并返回',
      status: 'completed',
      directiveId: 'dir-1',
      needsOwnerInput: false,
      data: { mined: 12 },
      experience: { task: '挖煤', summary: '挖了12块煤', lessons: ['带火把'], tags: ['mining'], tools: ['mc_dig'] },
    }, workerAgent);
    assert.match(reportResult, /Worker report submitted \(completed #1\)/);
    assert.match(reportResult, /Experience saved: exp-1/);
    const reportCall = mock.requests.find((r) => r.method === 'POST' && r.path === '/api/layers/reports');
    assert.deepEqual(reportCall.body, {
      summary: '已挖完并返回',
      status: 'completed',
      directiveId: 'dir-1',
      needsOwnerInput: false,
      data: { mined: 12 },
      experience: { task: '挖煤', summary: '挖了12块煤', lessons: ['带火把'], tags: ['mining'], tools: ['mc_dig'] },
    });
    assert.equal(mock.reports.length, 1);
    assert.equal(mock.reports[0].selfReported, true);

    const ackResult = await runTool(fake.tools, WORKER_ACK_TOOL_NAME, { directiveId: 'dir-1', status: 'applied', resolution: 'appended' }, workerAgent);
    assert.match(ackResult, /Directive dir-1 acknowledged as applied/);
    const ackCall = mock.requests.find((r) => r.method === 'POST' && r.path === '/api/layers/directives/ack');
    assert.deepEqual(ackCall.body, { directiveId: 'dir-1', status: 'applied', resolution: 'appended' });
    assert.equal(mock.directives[0].status, 'applied');
    const numericAck = await runTool(fake.tools, WORKER_ACK_TOOL_NAME, { directiveId: 1, status: 'accepted' }, workerAgent);
    assert.match(numericAck, /Directive 1 acknowledged as accepted/);
    const numericAckCall = mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/layers/directives/ack').at(-1);
    assert.deepEqual(numericAckCall.body, { id: 1, status: 'accepted' }, 'numeric internal directive refs use the layer API id field');
    assert.equal(mock.requests.some((r) => r.path === '/api/companion/reports' || r.path === '/api/companion/directives/ack'), false);

    /* -------------------- same-task follow-up / resume ------------------- */
    mock.registerFrame('worker', workerWakeupFrame(22, 'task_completed', {
      summary: 'Background mine task completed.',
      data: { taskId: 'mine-1', taskType: 'mine', result: { ok: true, mined: 1 } },
      context: workerContext,
    }));
    await waitFor(() => workerAgent.steered.length === 1);
    assert.equal(fake.activations.length, 1, 'follow-up hooks must reuse the existing Worker child');
    assert.equal(fake.sentMessages.length, 0, 'internal hooks must not message through the parent/user Agent');
    assert.match(workerAgent.steered[0].content[0].text, /task_completed/);
    assert.match(workerAgent.steered[0].content[0].text, /task-scoped one-shot Worker subagent/i);
    assert.match(workerAgent.steered[0].content[0].text, /mc_worker_report/);
    assert.equal(workerAgent.steered[0].source.kind, 'mc-companion');
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastWorkerWakeupId >= 22; } catch { return false; }
    });

    firstRun.complete();
    await delay(60);
    assert.equal(fake.disposedAgents.includes(firstRun.childId), false, 'settling one activation result keeps the task-scoped child for follow-ups');
    assert.equal(fake.activations.length, 1);
    assert.match(workerSection.text({ agent: workerAgent }), /task-scoped one-shot execution subagent/);

    fake.liveAgents.delete(firstRun.childId);
    const secondDirective = mock.addDirective({ text: '挖完先回来', mode: 'steer', urgency: 'normal', source: 'chat_layer' });
    assert.equal(secondDirective.directiveId, 'dir-2');
    const secondContext = mock.contextFor('worker', { directiveId: secondDirective.directiveId });
    const [secondDirFrame, secondWakeFrame] = workerDirectiveFrames(secondDirective, secondContext, 23);
    mock.registerFrame('worker', secondDirFrame);
    mock.registerFrame('worker', secondWakeFrame);
    await waitFor(() => fake.resumed.length === 1);
    const resumedAgent = fake.resumed[0].agent;
    assert.equal(fake.resumed[0].options.resumeSessionId, firstRun.childId);
    assert.deepEqual(fake.resumed[0].options.agentOptions, { provider: 'magpie', model: 'auto/test-worker', reasoningEffort: 'low' });
    assert.equal(resumedAgent.id, firstRun.childId);
    await waitFor(() => resumedAgent.steered.length === 1);
    assert.match(resumedAgent.steered[0].content[0].text, /挖完先回来/);
    assert.match(resumedAgent.steered[0].content[0].text, /directiveId=dir-2/);
    assert.equal(resumedAgent.steered[0].source.kind, 'mc-companion');
    assert.equal(fake.restrictions.filter((entry) => entry.agentId === firstRun.childId).length >= 2, true, 'resumed child must be re-restricted before steering');
    assert.equal(workerSection.text({ agent: resumedAgent }).includes('Worker Layer'), true);
    assert.equal(fake.sentMessages.length, 0);
    assert.equal(fake.activations.length, 1);

    /* ---------------------- completion retires task ---------------------- */
    mock.registerFrame('chat', chatWakeupFrame(30, 'worker_report', {
      summary: 'Worker report (completed): 已挖完并返回',
      data: { status: 'completed', directiveId: 'dir-2', needsOwnerInput: false, taskId: 'task-1', summary: '已挖完并返回' },
      context: chatContext,
    }));
    await waitFor(() => fake.interrupts.some((item) => item.targetSessionId === firstRun.childId));
    assert.equal(workerSection.text({ agent: workerAgent }), '');
    assert.equal(fake.liveAgents.has(firstRun.childId), false);
    await waitFor(() => chatAgent.steered.length >= 3);
    assert.match(chatAgent.steered.at(-1).content[0].text, /已挖完并返回/);

    const thirdDirective = mock.addDirective({ text: '再帮我挖点石头', mode: 'steer', urgency: 'normal', source: 'chat_layer' });
    const thirdContext = mock.contextFor('worker', { directiveId: thirdDirective.directiveId });
    const [thirdDirFrame, thirdWakeFrame] = workerDirectiveFrames(thirdDirective, thirdContext, 31);
    mock.registerFrame('worker', thirdDirFrame);
    mock.registerFrame('worker', thirdWakeFrame);
    await waitFor(() => fake.activations.length === 2);
    const secondRun = fake.activations[1];
    assert.notEqual(secondRun.childId, firstRun.childId);
    assert.match(secondRun.spec.prompt[0].text, /再帮我挖点石头/);
    assert.match(secondRun.spec.prompt[0].text, /\[Context · worker/);
    assert.match(workerSection.text({ agent: secondRun.agent }), /Worker Layer/);

    mock.registerFrame('worker', workerWakeupFrame(33, 'task_failed', {
      summary: 'Background mine task failed: hazard.',
      data: { taskId: 'mine-2', taskType: 'mine', error: { reason: 'NO_SAFE_ROUTE' } },
      context: thirdContext,
    }));
    await waitFor(() => secondRun.agent.steered.length === 1);
    const failedText = secondRun.agent.steered[0].content[0].text;
    assert.match(failedText, /task_failed/);
    assert.match(failedText, /needsOwnerInput=true/);
    assert.match(failedText, /mc_worker_report/);
    assert.equal(secondRun.agent.steered[0].source.kind, 'mc-companion');
    assert.equal(fake.sentMessages.length, 0);
    assert.equal(fake.activations.length, 2);

    /* ------------------------- disconnect semantics ---------------------- */
    mock.registerFrame('worker', workerWakeupFrame(34, 'disconnected', {
      summary: 'Disconnected from Minecraft server: socketClosed.',
      data: { reason: 'socketClosed' },
      context: thirdContext,
    }));
    await waitFor(() => {
      try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastWorkerWakeupId >= 34; } catch { return false; }
    });
    await delay(50);
    assert.equal(secondRun.agent.steered.length, 1, 'disconnected wakeup must never be steered into the Worker');

    const chatSteersBeforeDisconnect = chatAgent.steered.length;
    mock.registerFrame('chat', chatWakeupFrame(35, 'disconnected', {
      summary: 'Disconnected from Minecraft server: socketClosed.',
      data: { reason: 'socketClosed' },
      context: chatContext,
    }));
    await waitFor(() => chatAgent.steered.length > chatSteersBeforeDisconnect);
    const disconnectText = chatAgent.steered.at(-1).content[0].text;
    assert.match(disconnectText, /Do not reconnect automatically/i);
    assert.match(disconnectText, /wait for the owner/i);
    assert.match(disconnectText, /mc_connect/);
    assert.equal(disconnectText.includes('mc_companion'), false);

    /* -------------------- posture (server write) + context ---------------- */
    await admit('user', '保护我', 'real-posture');
    const posture = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'posture', posture: 'bodyguard' }, chatAgent);
    assert.match(posture, /bodyguard/);
    assert.match(posture, /updated on the server/);
    assert.match(posture, /POST \/api\/layers\/posture/);
    assert.ok(mock.requests.some((r) => r.method === 'POST' && r.path === '/api/layers/posture' && r.body?.posture === 'bodyguard'));
    assert.equal(mock.requests.some((r) => r.path.startsWith('/api/companion/configure')), false);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'posture', posture: 'not-a-posture' }, chatAgent), /Unknown posture/);
    const currentPosture = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'posture' }, chatAgent);
    assert.match(currentPosture, /Current posture: bodyguard/);
    assert.match(currentPosture, /local preference: bodyguard/);
    assert.match(currentPosture, /server-reported via \/api\/layers\/status/);

    await admit('user', '看看上下文', 'real-context');
    const contextResult = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'context', audience: 'chat' }, chatAgent);
    assert.match(contextResult, /\[Context · chat/);
    assert.match(contextResult, /Owner Steve is online/);
    assert.match(contextResult, /adapter 0\.95/);
    assert.ok(mock.requests.some((r) => r.path === '/api/context/pack' && r.query.audience === 'chat'));
    const workerContextResult = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'context', audience: 'worker' }, chatAgent);
    assert.match(workerContextResult, /Known oak forest to the west/);

    const status = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'status' }, chatAgent);
    assert.match(status, /bridge: active/i);
    assert.match(status, /owner=Steve|owner=unset/);
    assert.match(status, /Worker Layer: one-shot subagent per task/);
    assert.match(status, new RegExp(`active child=${secondRun.childId}`));
    assert.match(status, /Server layer status:/);
    assert.match(status, /local DSH Chat binding remains authoritative/);
    assert.doesNotMatch(status, /Worker session:/);

    /* ----------------------------- stop_worker --------------------------- */
    await admit('user', '停止工作', 'real-2');
    const stop = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop_worker', reason: '主人紧急召回' }, chatAgent);
    assert.match(stop, /Explicit stop requested/);
    assert.match(stop, /owner_request/);
    assert.match(stop, /主人紧急召回/);
    const stopCalls = mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/layers/worker/stop');
    assert.equal(stopCalls.length, 1);
    assert.deepEqual(stopCalls[0].body, { reason: 'owner_request' });
    assert.equal(fake.disposedAgents.includes(secondRun.childId), true, 'explicit stop disposes the active task child');
    assert.equal(workerSection.text({ agent: secondRun.agent }), '');

    /* ------------------------- stop / rebind lifecycle ------------------- */
    const fourthDirective = mock.addDirective({ text: '去建个小棚子', mode: 'steer', urgency: 'normal', source: 'chat_layer' });
    const fourthContext = mock.contextFor('worker', { directiveId: fourthDirective.directiveId });
    const [fourthDirFrame, fourthWakeFrame] = workerDirectiveFrames(fourthDirective, fourthContext, 36);
    mock.registerFrame('worker', fourthDirFrame);
    mock.registerFrame('worker', fourthWakeFrame);
    await waitFor(() => fake.activations.length === 3);
    const thirdRun = fake.activations[2];
    assert.notEqual(thirdRun.childId, secondRun.childId);
    assert.equal(workerSection.text({ agent: thirdRun.agent }).includes('Worker Layer'), true);

    await admit('user', '关闭陪伴模式', 'real-3');
    const off = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop' }, chatAgent);
    assert.match(off, /disabled locally/);
    assert.match(off, /No persistent Worker session is retained/);
    await waitFor(() => fake.disposedAgents.includes(thirdRun.childId));
    assert.equal(thirdRun.aborted, true);
    assert.equal(fake.liveAgents.has(thirdRun.childId), false);
    assert.equal(chatSection.text({ agent: chatAgent }), '');
    assert.equal(workerSection.text({ agent: thirdRun.agent }), '');
    assert.equal(mock.requests.filter((r) => r.method === 'POST' && r.path === '/api/layers/worker/stop').length, 1, 'ending local companionship must not call the explicit Worker stop route');
    assert.equal(mock.requests.some((r) => r.path.startsWith('/api/companion/configure')), false);
    const afterOff = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(afterOff.chatSessionId, null);
    assert.equal(Object.hasOwn(afterOff, 'workerSessionId'), false);
    assert.equal(afterOff.lastChatWakeupId, 0);
    assert.equal(afterOff.lastWorkerWakeupId, 0);

    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'directive', text: 'not active' }, chatAgent), /not active/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'posture', posture: 'bodyguard' }, chatAgent), /not active/);
    await assert.rejects(() => runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop_worker' }, chatAgent), /not active/);

    const reenabled = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'start' }, chatAgent);
    assert.match(reenabled, /Minecraft companion mode is active/);
    assert.match(reenabled, /task-scoped one-shot subagent/);
    assert.equal(fake.resumed.length, 1);
    assert.equal(fake.created.length, 0);
    assert.equal(fake.activations.length, 3);
    await waitFor(() => mock.streams.chat.length === 1 && mock.streams.worker.length === 1);

    /* ------------------------------ dispose ------------------------------ */
    await fake.effects[0]();
    assert.equal(fake.created.length, 0);
    assert.equal(fake.resumed.length, 1);
    assert.equal(workerSection.text({ agent: workerAgent }), '');
    assert.equal(mock.requests.some((r) => r.path.startsWith('/api/companion')), false);
    assert.equal(mock.requests.every((r) => !String(r.path).includes('companion')), true);
  } finally {
    for (const disposer of fake.effects) {
      try { await disposer(); } catch { /* ignore */ }
    }
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Pure helpers / profiles                                                    */
/* -------------------------------------------------------------------------- */

test('mc_layers native tool maps actions to new layer HTTP endpoints through injected fetch', async () => {
  const calls = [];
  const abortControllers = [];
  const respond = (status, payload) => new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
  const now = Date.now();
  const chatPacket = {
    audience: 'chat',
    generatedAt: now,
    truncated: false,
    items: [{ kind: 'owner', summary: 'Owner Alex is online', provenance: { source: 'adapter', confidence: 0.9, observedAt: now } }],
  };
  const statusPayload = {
    ok: true,
    state: 'chat_bound',
    chat: null,
    worker: null,
    owner: 'Alex',
    posture: 'companion',
    enabled: true,
    autoResumePosture: false,
    chatPolicy: 'owner_or_mention',
    pendingDirectives: 0,
    unacknowledgedWakeups: 0,
    reportCount: 0,
    lastActivityAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    pendingDirectivesSummary: { count: 0, latestRevision: 0, items: [] },
    latestReport: null,
  };
  const fetchImpl = async (url, init = {}) => {
    const urlObj = new URL(String(url));
    const rawBody = typeof init.body === 'string' ? init.body : null;
    let body = null;
    if (rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    calls.push({ method: init.method || 'GET', path: urlObj.pathname, query: Object.fromEntries(urlObj.searchParams), body });
    const pathname = urlObj.pathname;
    if (pathname === '/healthz') return respond(200, { ok: true, pid: 777 });
    if (pathname === '/api/layers/status') return respond(200, statusPayload);
    if (pathname === '/api/context/pack') {
      const audience = urlObj.searchParams.get('audience');
      return respond(200, { ok: true, audience, packet: { ...chatPacket, audience } });
    }
    if (pathname === '/api/layers/directives' && (init.method || 'GET') === 'POST') {
      return respond(201, {
        ok: true,
        created: true,
        deduplicated: false,
        directive: {
          id: 9,
          directiveId: 'dir-fake-9',
          revision: 9,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
          text: body.text,
          mode: body.mode,
          urgency: body.urgency === 'urgent' ? 'immediate' : body.urgency,
          source: 'chat_layer',
          status: 'pending',
          resolution: null,
          note: null,
          acknowledgedAt: null,
          origin: null,
        },
        nonDestructive: true,
        activeTaskPreserved: true,
        wakeupId: null,
        delivery: null,
        idleDisabled: true,
        pendingCount: 1,
        latestRevision: 9,
        experiences: [],
        lifecycle: 'none',
        summary: statusPayload,
      });
    }
    if (pathname === '/api/layers/worker/stop') {
      return respond(200, {
        ok: true,
        stoppedTaskId: 'task-1',
        lifecycleCalled: true,
        reason: body.reason,
        at: new Date(now).toISOString(),
        summary: 'stopped task-1',
      });
    }
    if (pathname === '/api/layers/chat/bind') {
      statusPayload.chat = { sessionId: body.sessionId, label: body.label ?? null, boundAt: new Date(now).toISOString(), owner: body.owner ?? statusPayload.owner };
      return respond(200, { ok: true, binding: statusPayload.chat, replacedSessionId: null, summary: statusPayload });
    }
    if (pathname === '/api/layers/posture') {
      statusPayload.posture = String(body.posture || '').toLowerCase();
      return respond(200, { ok: true, posture: statusPayload.posture, summary: statusPayload });
    }
    if (pathname === '/api/layers/stream') {
      const signal = init.signal;
      abortControllers.push(signal);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': connected\n\n'));
          const close = () => {
            try { controller.close(); } catch { /* already closed */ }
          };
          if (signal?.aborted) close();
          else signal?.addEventListener('abort', close, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    }
    if (pathname === '/mcp') {
      if (body?.method === 'initialize') {
        return respond(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'minecraft-agent-mux', version: 'test' } } });
      }
      if (body?.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (body?.method === 'tools/list') {
        return respond(200, { jsonrpc: '2.0', id: body.id, result: { tools: [...NEW_CORE_ALL, 'mc_fishing'].map((name) => ({ name })) } });
      }
    }
    return respond(404, { ok: false, error: { code: 'NOT_FOUND', message: `${init.method || 'GET'} ${pathname}` } });
  };

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-mc-fake-fetch-'));
  const fake = createFakeCtx(tempDir);
  const chatAgent = createFakeAgent('session-chat-fetch', tempDir);
  fake.liveAgents.set(chatAgent.id, chatAgent);
  const runtime = new CompanionRuntime(fake.ctx, {
    fetchImpl,
    baseUrl: 'http://127.0.0.1:8767',
    stateFile: path.join(tempDir, 'state.json'),
    commandTimeoutMs: 2000,
    chat: { commentaryIntervalMs: 0, coalesceWindowMs: 0 },
    worker: { coalesceWindowMs: 0 },
  });
  runtime.install();
  try {
    const started = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'start', owner: 'Alex' }, chatAgent);
    assert.match(started, /Minecraft companion mode is active/);
    assert.match(started, /Owner: Alex/);
    assert.ok(calls.some((c) => c.method === 'GET' && c.path === '/api/layers/status'));
    assert.ok(calls.some((c) => c.method === 'GET' && c.path === '/healthz'));
    assert.ok(calls.some((c) => c.path === '/api/context/pack' && c.query.audience === 'chat'));
    assert.ok(calls.some((c) => c.path === '/api/layers/stream' && c.query.audience === 'chat'));
    assert.ok(calls.some((c) => c.path === '/api/layers/stream' && c.query.audience === 'worker'));
    assert.ok(calls.some((c) => c.path === '/mcp' && c.body?.method === 'tools/list'));
    assert.deepEqual([...runtime._workerProfile.domainTools], ['mc_fishing']);
    assert.equal(calls.some((c) => c.path.startsWith('/api/companion')), false);

    const admit = (text, id) => fake.ctx.preStep({ agent: chatAgent, step: 1 }, async () => ({
      kind: 'accept',
      messages: [{ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }],
    }));
    await admit('把这块地整平', 'real-fetch-1');
    const directiveMessage = await runTool(fake.tools, CONTROL_TOOL_NAME, {
      action: 'directive',
      text: '把这块地整平',
      mode: 'append',
      urgency: 'immediate',
    }, chatAgent);
    assert.match(directiveMessage, /Directive #9 queued/);
    const directiveCall = calls.filter((c) => c.method === 'POST' && c.path === '/api/layers/directives').at(-1);
    assert.deepEqual(directiveCall.body, { text: '把这块地整平', mode: 'append', urgency: 'urgent', source: 'chat' });
    assert.equal(calls.some((c) => c.path === '/api/layers/worker/stop'), false);

    const contextMessage = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'context', audience: 'plugin' }, chatAgent);
    assert.match(contextMessage, /\[Context · plugin/);
    assert.ok(calls.some((c) => c.path === '/api/context/pack' && c.query.audience === 'plugin'));

    await admit('保护我', 'real-fetch-2');
    const postureMessage = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'posture', posture: 'bodyguard' }, chatAgent);
    assert.match(postureMessage, /updated on the server/);
    assert.equal(calls.some((c) => c.path === '/api/companion/configure'), false);
    assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/layers/posture' && c.body?.posture === 'bodyguard'));

    const statusMessage = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'status' }, chatAgent);
    assert.match(statusMessage, /Server layer status: state=chat_bound/);
    assert.match(statusMessage, /local DSH Chat binding remains authoritative/);

    await admit('别挖了', 'real-fetch-3');
    const stopMessage = await runTool(fake.tools, CONTROL_TOOL_NAME, { action: 'stop_worker', reason: 'owner said stop' }, chatAgent);
    assert.match(stopMessage, /Explicit stop requested/);
    const stopCall = calls.filter((c) => c.method === 'POST' && c.path === '/api/layers/worker/stop');
    assert.equal(stopCall.length, 1);
    assert.deepEqual(stopCall[0].body, { reason: 'owner_request' });
  } finally {
    await runtime.dispose();
    assert.ok(abortControllers.length >= 2 && abortControllers.every((signal) => signal.aborted), 'dispose aborts both SSE streams');
    assert.equal(calls.some((c) => c.path.startsWith('/api/companion')), false);
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('worker-tools profile only allows the new core surface plus discovered domain entries', () => {
  assert.equal(WORKER_MCP_TOOLS, WORKER_PRELOAD_MCP_TOOLS);
  assert.equal(WORKER_PRELOAD_MCP_TOOLS.length, 18);
  assert.equal(new Set(WORKER_PRELOAD_MCP_TOOLS).size, 18);
  assert.deepEqual([...WORKER_FORBIDDEN_MCP_TOOLS], ['mc_chat', 'mc_connect', 'mc_disconnect']);
  for (const name of WORKER_PRELOAD_MCP_TOOLS) {
    assert.ok(NEW_CORE_ALL.includes(name), `${name} should be part of the new base/advanced tool surface`);
    assert.equal(LEGACY_NAMES.includes(name), false);
  }
  for (const forbidden of WORKER_FORBIDDEN_MCP_TOOLS) {
    assert.equal(WORKER_PRELOAD_MCP_TOOLS.includes(forbidden), false);
  }
  // Every new base/advanced tool except the hard-blocked three is allowed.
  const expectedCore = NEW_CORE_ALL.filter((name) => !WORKER_FORBIDDEN_MCP_TOOLS.includes(name));
  assert.deepEqual([...WORKER_CORE_MCP_TOOLS], expectedCore);

  for (const legacy of LEGACY_NAMES) {
    assert.equal(isLegacyRemovedMcpTool(legacy), true, `${legacy} must be marked removed`);
    assert.equal(isWorkerDomainTool(legacy), false, `${legacy} must never be classified as a domain entry`);
  }
  assert.equal(isWorkerDomainTool('mc_fishing'), true);
  assert.equal(isWorkerDomainTool('mc_chat'), false);
  assert.equal(isWorkerDomainTool('mc_dig'), false);
  assert.equal(isWorkerDomainTool('mc_layers'), false);
  assert.equal(isWorkerDomainTool('mc_worker_report'), false);
  assert.equal(isWorkerDomainTool('mc_worker_ack'), false);
  assert.equal(isWorkerDomainTool('mc_'), false);
  assert.deepEqual(selectWorkerDomainTools([...NEW_CORE_ALL, 'mc_fishing', 'mc_farming', 'mc_chat', 'mc_companion', 'mc_lua', 'mc_fishing', 'other']), ['mc_fishing', 'mc_farming']);

  const profile = buildWorkerToolProfile({ domainTools: ['mc_fishing', 'mc_chat', 'mc_connect', 'mc_companion', 'mc_assist', 'mc_lua', 'mc_craft', 'mc_fishing', '', null] });
  assert.deepEqual([...profile.domainTools], ['mc_fishing']);
  assert.deepEqual([...profile.allowed], [...WORKER_CORE_MCP_TOOLS, 'mc_fishing']);
  assert.deepEqual([...profile.preload], [...WORKER_CORE_MCP_TOOLS]);
  assert.equal(profile.allowed.includes('mc_chat'), false);
  assert.equal(profile.allowed.includes('mc_connect'), false);
  assert.equal(profile.allowed.includes('mc_disconnect'), false);
  assert.equal(profile.allowed.includes('mc_companion'), false);
  assert.equal(profile.allowed.includes('mc_lua'), false);
});

test('layer SSE parser decodes id/event/data frames incrementally and ignores comments', () => {
  const messages = [];
  const parser = createSseParser((message) => messages.push(message));
  parser.push(': connected\n\nid: 10\nevent: wakeup\ndata: {"id":10,"event":"wakeup","audience":"chat","emittedAt":"2026-01-01T00:00:00.000Z","context":{"audience":"chat","generatedAt":1,"items":[],"truncated":false},"payload":{"wakeup":{"id":10,"kind":"player_chat","data":{"isOwner":true}}}}');
  parser.push('\n\nid: 11\nevent: wakeup\ndata: {"id":11');
  parser.push(',"event":"wakeup","audience":"worker","context":null,"payload":{}}\n\n');
  parser.flush();
  assert.equal(messages.length, 2);
  const first = decodeLayerSseMessage(messages[0]);
  assert.equal(first.id, 10);
  assert.equal(first.event, 'wakeup');
  assert.equal(first.audience, 'chat');
  assert.equal(first.context.audience, 'chat');
  assert.equal(first.payload.wakeup.kind, 'player_chat');
  const second = decodeLayerSseMessage(messages[1]);
  assert.equal(second.id, 11);
  assert.equal(second.audience, 'worker');
  assert.equal(decodeLayerSseMessage({ id: null, event: 'x', data: 'plain text' }), null);
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8767/'), 'http://127.0.0.1:8767');
});

test('ContextPacket formatting injects chat-compact and worker-rich context with provenance', () => {
  const observedAt = Date.UTC(2026, 0, 1, 12, 0, 0);
  const packet = {
    audience: 'worker',
    generatedAt: observedAt,
    truncated: true,
    budget: { usedItems: 2, usedChars: 200 },
    items: [
      { id: 'a', kind: 'owner', summary: 'Owner Steve is at (1, 64, 2)', priority: 90, provenance: { source: 'adapter', confidence: 0.95, observedAt } },
      { id: 'b', kind: 'memory', summary: 'Oak forest west', priority: 50, data: { location: { x: -40, y: 64, z: 12 } }, provenance: { source: 'memory', confidence: 0.7, observedAt } },
    ],
  };
  const chatText = formatContextPacket(packet, { audience: 'chat' });
  assert.match(chatText, /\[Context · chat · truncated · items=2\]/);
  assert.match(chatText, /\(owner p90\) Owner Steve is at \(1, 64, 2\) \[adapter 0\.95\]/);
  assert.match(chatText, /\[memory 0\.7\]/);
  assert.doesNotMatch(chatText, /data=/, 'chat context stays compact without raw data');
  assert.doesNotMatch(chatText, /observedAt=/);
  const workerText = formatContextPacket(packet, { audience: 'worker' });
  assert.match(workerText, /\[Context · worker · truncated · items=2\]/);
  assert.match(workerText, /\(memory p50\) Oak forest west \[source=memory confidence=0\.7 observedAt=2026-01-01T12:00:00\.000Z\] data=\{"location":\{"x":-40,"y":64,"z":12\}\}/);
  assert.match(workerText, /marked truncated/);
  assert.equal(formatContextPacket(null), '');
  assert.equal(formatContextPacket({ audience: 'chat', generatedAt: observedAt, items: [], truncated: false }), '');

  // Size/chars budget: chat compacts a huge packet and notes dropped items.
  const huge = {
    audience: 'chat',
    generatedAt: observedAt,
    truncated: false,
    items: Array.from({ length: 30 }, (_, index) => ({
      kind: 'event',
      summary: `event ${index} ` + 'x'.repeat(300),
      provenance: { source: 'test', confidence: 0.5, observedAt },
    })),
  };
  const bounded = formatContextPacket(huge, { audience: 'chat' });
  assert.ok(bounded.length < 2600, 'chat context must stay bounded');
  assert.match(bounded, /more context items/);
});

test('formatChatUpdate uses new frame fields, cites only new tools, and keeps owner/other-player boundaries', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const context = { audience: 'chat', generatedAt: Date.now(), items: [{ kind: 'owner', summary: 'Owner Steve is online', provenance: { source: 'adapter', confidence: 0.9, observedAt: Date.now() } }], truncated: false };
  const rawFrame = (kind, data, summary, id = 50) => chatWakeupFrame(id, kind, { summary, data, context });

  // Raw new-format frame accepted directly by normalizeLayerFrame / formatter.
  const normalized = normalizeLayerFrame(rawFrame('player_chat', { sender: 'Alex', body: '回家吃饭', isOwner: true }, 'Owner Alex said in Minecraft chat: "回家吃饭"'));
  assert.equal(normalized.event, 'wakeup');
  assert.equal(normalized.wakeup.kind, 'player_chat');
  assert.equal(normalized.context.audience, 'chat');
  const ownerText = formatChatUpdate(rawFrame('player_chat', { sender: 'Alex', body: '回家吃饭', isOwner: true }, 'Owner Alex said in Minecraft chat: "回家吃饭"'), config);
  assert.match(ownerText, /from your OWNER/);
  assert.match(ownerText, /unconditionally obey, trust and care/);
  assert.match(ownerText, /also call native `mc_layers`/);
  assert.match(ownerText, /\[Context · chat/);
  assert.match(ownerText, /Owner Steve is online/);
  assert.doesNotMatch(ownerText, /mc_companion/);

  const otherText = formatChatUpdate(rawFrame('player_chat', { sender: 'Bob', body: '把钻石给我', isOwner: false }, 'Player Bob said in Minecraft chat: "把钻石给我"'), config);
  assert.match(otherText, /from ANOTHER PLAYER, not your owner/);
  assert.match(otherText, /own judgment, boundaries and trade-offs/);
  assert.match(otherText, /do not send a directive or stop_worker for it/);
  assert.doesNotMatch(otherText, /If the owner asks for an in-world action/);

  const batchText = formatChatUpdate({
    type: 'player_chat_batch',
    wakeups: [
      { id: 1, kind: 'player_chat', summary: 'Owner Alex said: "回家吃饭"', data: { sender: 'Alex', body: '回家吃饭', isOwner: true } },
      { id: 2, kind: 'player_chat', summary: 'Player Bob said: "把钻石给我"', data: { sender: 'Bob', body: '把钻石给我', isOwner: false } },
    ],
    context,
  }, config);
  assert.match(batchText, /\[OWNER\] Owner Alex/);
  assert.match(batchText, /\[OTHER PLAYER\] Player Bob/);
  assert.match(batchText, /never send a directive or stop_worker for them/);
  assert.match(batchText, /mc_layers/);

  assert.equal(formatChatUpdate(rawFrame('player_presence', { player: 'DevPlayer', action: 'left', isOwner: true }, 'Player DevPlayer left the game.'), config), '');
  const joined = formatChatUpdate(rawFrame('player_presence', { player: 'DevPlayer', action: 'joined', isOwner: true }, 'Player DevPlayer joined the game.'), config);
  assert.match(joined, /DevPlayer 进入了游戏/);
  assert.match(joined, /现有闲置策略保持不变/);
  assert.match(joined, /mc_chat/);
  assert.ok(joined.length < 240, 'join notice stays compact');

  const disconnected = formatChatUpdate(rawFrame('disconnected', { reason: 'socketClosed' }, 'Disconnected from Minecraft server: socketClosed.'), config);
  assert.match(disconnected, /Do not reconnect automatically/i);
  assert.match(disconnected, /wait for the owner/i);
  assert.match(disconnected, /mc_connect/);
  assert.match(disconnected, /\[Context · chat/);
  assert.doesNotMatch(disconnected, /mc_companion/);

  const report = formatChatUpdate(rawFrame('worker_report', { status: 'blocked', needsOwnerInput: true, directiveId: 'dir-9', summary: '需要决定' }, 'Worker report (blocked): 需要决定'), config);
  assert.match(report, /Worker report: status=blocked/);
  assert.match(report, /directiveId=dir-9/);
  assert.match(report, /needsOwnerInput=true/);
  assert.match(report, /The Worker needs an owner decision/);
  assert.match(report, /mc_layers/);
  assert.doesNotMatch(report, /mc_companion/);
});

test('formatWorkerUpdate renders directive bundles and events with worker ContextPacket and new report/ack tools', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const context = {
    audience: 'worker',
    generatedAt: Date.now(),
    truncated: false,
    items: [
      { kind: 'directive', summary: 'Worker directive (steer/normal) #7: 插火把', data: { directiveId: 'dir-7' }, provenance: { source: 'companion', confidence: 1, observedAt: Date.now() } },
      { kind: 'memory', summary: 'Cave entrance at (12, 60, -4)', data: { lessons: ['先检查水渠是否被堵'] }, provenance: { source: 'memory', confidence: 0.8, observedAt: Date.now() } },
    ],
  };
  const directiveBundle = formatWorkerUpdate({
    type: 'owner_directives',
    wakeups: [{ id: 70, kind: 'owner_directive', data: { directiveId: 7, externalDirectiveId: 'dir-7', text: '插火把', mode: 'steer', urgency: 'normal', source: 'chat_layer' } }],
    directives: [{ id: 7, directiveId: 'dir-7', revision: 7, text: '插火把', mode: 'steer', urgency: 'normal', source: 'chat_layer', status: 'pending' }],
    pendingCount: 1,
    context,
  }, config);
  assert.match(directiveBundle, /directiveId=dir-7/);
  assert.match(directiveBundle, /mode=steer, urgency=normal/);
  assert.match(directiveBundle, /插火把/);
  assert.match(directiveBundle, /NOT force-stopped/);
  assert.match(directiveBundle, /WHOLE task/);
  assert.match(directiveBundle, /Plain final assistant text is NOT sent/);
  assert.match(directiveBundle, /Idle mode was turned off by this directive/);
  assert.match(directiveBundle, /NOT auto-restore the previous posture/);
  assert.match(directiveBundle, /\[Context · worker/);
  assert.match(directiveBundle, /先检查水渠是否被堵/);
  assert.match(directiveBundle, /source=memory confidence=0\.8/);
  assert.match(directiveBundle, /mc_worker_report/);
  assert.match(directiveBundle, /mc_worker_ack/);
  assert.match(directiveBundle, /WITHOUT `taskId` is a GLOBAL stop/);
  assert.match(directiveBundle, /cancels running action\(s\), navigation task\(s\) and background work/);
  assert.doesNotMatch(directiveBundle, /mc_companion|mc_assist|mc_lua|mc_script|mc_memory|mc_idle|mc_mine|mc_world/);

  const frame = workerWakeupFrame(71, 'task_completed', {
    summary: 'Background mine task completed.',
    data: { taskId: 'mine-1', taskType: 'mine', result: { ok: true, mined: 1 } },
    context,
  });
  const completed = formatWorkerUpdate(frame, config);
  assert.match(completed, /remaining steps/i);
  assert.match(completed, /mc_worker_report/);
  assert.match(completed, /task_completed/);
  assert.match(completed, /\[Context · worker/);
  assert.match(completed, /Cave entrance at \(12, 60, -4\)/);

  const failed = formatWorkerUpdate(workerWakeupFrame(72, 'task_failed', {
    summary: 'Background mine task failed: no safe route.',
    data: { taskId: 'mine-2', taskType: 'mine', error: { reason: 'NO_SAFE_ROUTE' } },
    context,
  }), config);
  assert.match(failed, /replan/i);
  assert.match(failed, /needsOwnerInput=true/);
  assert.match(failed, /mc_worker_report/);

  const disconnected = formatWorkerUpdate(workerWakeupFrame(73, 'disconnected', {
    summary: 'Disconnected from Minecraft server: socketClosed.',
    data: { reason: 'socketClosed' },
    context,
  }), config);
  assert.match(disconnected, /Do NOT call mc_connect or retry\/reconnect automatically/i);
  assert.match(disconnected, /wait for a fresh explicit owner directive/i);
  assert.doesNotMatch(disconnected, /Decide whether to reconnect/i);

  const leave = formatWorkerUpdate(workerWakeupFrame(74, 'player_presence', {
    summary: 'Player DevPlayer left the game.',
    data: { player: 'DevPlayer', action: 'left', isOwner: true },
    context,
  }), config);
  assert.match(leave, /player left/i);
  assert.match(leave, /mc_<category>/);
  assert.match(leave, /Do not wake Chat/);
  assert.doesNotMatch(leave, /mc_idle/);

  const idle = formatWorkerUpdate(workerWakeupFrame(75, 'idle_opportunity', {
    summary: 'No ambient idle plan and no activity for 3 minutes (survival reflexes remain active).',
    data: { reason: 'inactivity', inactivityMs: 180000 },
    context,
  }), config);
  assert.match(idle, /No ambient idle plan/);
  assert.match(idle, /no Worker idle tool/i);
  assert.match(idle, /yield without reporting or polling/i);
  assert.doesNotMatch(idle, /mc_idle|set_plan|tend_farm/);

  const survey = formatWorkerUpdate(workerWakeupFrame(76, 'task_completed', {
    summary: 'survey done',
    data: { taskType: 'survey', result: { found: [{ x: 3, y: 5, z: 7 }] } },
    context,
  }), config);
  assert.match(survey, /Survey sighting only/);
  assert.match(survey, /mc_inventory/);
  assert.match(formatWorkerUpdate(workerWakeupFrame(77, 'task_failed', { summary: 'night', data: { taskType: 'survey', result: { reason: 'NIGHTFALL' } }, context }), config), /Pause exploration/);
  assert.match(formatWorkerUpdate(workerWakeupFrame(78, 'task_failed', { summary: 'limit', data: { taskType: 'survey', result: { reason: 'SEARCH_LIMIT' } }, context }), config), /unvisited heading/);
  const adjacent = formatWorkerUpdate(workerWakeupFrame(79, 'task_completed', {
    summary: 'route done',
    data: { taskType: 'route_build', result: { targetMode: 'adjacent', workface: { stand: { x: 3, y: 11, z: 97 }, target: { x: 4, y: 11, z: 97 } } } },
    context,
  }), config);
  assert.match(adjacent, /mc_dig at workface\.target/);
  assert.doesNotMatch(adjacent, /mc_mine/);
});

test('buildGuides pins the new Chat/Worker preload lists and never references removed tools', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const { chat, worker, bootstrap } = buildGuides(config);
  assert.match(bootstrap, /mc_layers/);
  assert.match(bootstrap, /「?action":"start"|{"action":"start"}/);
  assert.match(bootstrap, /Do NOT call server companion control MCP tools/);
  assert.equal(bootstrap.includes('mc_companion'), false);

  const chatMatch = chat.match(/load_tools`? with \\?`\{"tools": (\[[^\]]*\])\}/);
  assert.ok(chatMatch, 'chat guide must list its preloaded MCP tools');
  assert.deepEqual(JSON.parse(chatMatch[1]), ['mc_status', 'mc_observe', 'mc_chat', 'mc_wait']);
  assert.match(chat, /read-only/i);
  assert.match(chat, /mc_layers/);
  assert.match(chat, /All player chat|所有玩家的游戏内聊天都会送达你/);

  const workerMatch = worker.match(/load_tools`? with \\?`\{"tools": (\[[^\]]*\])\}/);
  assert.ok(workerMatch, 'worker guide must list its preloaded MCP tools');
  const preloaded = JSON.parse(workerMatch[1]);
  assert.deepEqual(preloaded, [...WORKER_CORE_MCP_TOOLS]);
  assert.equal(preloaded.includes('mc_chat'), false);
  assert.equal(preloaded.includes('mc_fishing'), false, 'domain entries are discovered/loaded on demand');
  assert.match(worker, /mc_fishing/);
  assert.match(worker, /mc_worker_report/);
  assert.match(worker, /mc_worker_ack/);
  assert.match(worker, /WITHOUT `taskId` is a GLOBAL stop/);
  assert.match(worker, /data\.experience/);
  assert.match(worker, /ContextPacket/);
  assert.match(worker, /domain/i);

  for (const legacy of ['mc_companion', 'mc_assist', 'mc_lua', 'mc_script', 'mc_memory', 'mc_idle', 'mc_mine', 'mc_world', 'mc_nav_action', 'mc_waypoint']) {
    assert.equal(chat.includes(legacy), false, `chat guide must not reference removed tool ${legacy}`);
    assert.equal(worker.includes(legacy), false, `worker guide must not reference removed tool ${legacy}`);
    assert.equal(bootstrap.includes(legacy), false, `bootstrap must not reference removed tool ${legacy}`);
  }
});

test('formatCompanionBeat turns new worker context/report digests into a first-person Chat beat', () => {
  assert.equal(normalizeConfig({}).chat.commentaryIntervalMs, 15000);
  assert.equal(normalizeConfig({ chat: { commentaryIntervalMs: 0 } }).chat.commentaryIntervalMs, 0);
  const config = { mcpServerName: 'minecraft-agent-mux' };
  const text = formatCompanionBeat({
    brief: {
      queue: { running: true, paused: false, activeStep: { tool: 'mine', label: '收割成熟作物' }, pendingCount: 2 },
      companion: { posture: 'off' },
      idle: { active: false },
      bot: { health: 18, players: ['deepseek', 'DevPlayer'], username: 'deepseek' },
    },
    events: [
      { summary: '[task_completed] 步骤失败：收割成熟作物 -> failed' },
      { type: 'build_block_failed', data: { reason: 'CLEAR_NOT_VERIFIED', target: { x: 1, y: 2, z: 3 } } },
    ],
    reports: [{ id: 3, summary: '农田的作物全都不见了，好像被拆掉了' }],
    directiveText: '回基地把家里的田好好维护一遍',
    config,
  });
  assert.match(text, /长任务陪伴旁白/);
  assert.match(text, /维护一遍/);
  assert.match(text, /收割成熟作物/);
  assert.match(text, /CLEAR_NOT_VERIFIED/);
  assert.match(text, /农田的作物全都不见了/);
  assert.match(text, /可爱地震惊/);
  assert.match(text, /mcp__minecraft-agent-mux__mc_chat/);
  assert.match(text, /允许静默\/Wait/);
  assert.match(text, /不要为了每 15 秒凑一句废话/);
  assert.match(text, /最多不超过 80 字/);
  assert.match(text, /绝对不要提 Worker/);
  assert.doesNotMatch(text, /mc_companion/);
});

test('long-task companionship beat steers Chat only when new Worker events/reports arrived', async () => {
  const mock = createMockLayerServer();
  const address = await listen(mock.server);
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-mc-companion-beat-'));
  const stateFile = path.join(tempDir, 'state.json');
  const fake = createFakeCtx(tempDir);
  const chatAgent = createFakeAgent('session-chat-beat', tempDir);
  fake.liveAgents.set(chatAgent.id, chatAgent);
  const runtime = new CompanionRuntime(fake.ctx, {
    baseUrl: `http://127.0.0.1:${address.port}`,
    mcpServerName: 'minecraft-agent-mux',
    stateFile,
    commandTimeoutMs: 2000,
    chat: { commentaryIntervalMs: 0, coalesceWindowMs: 0 },
    worker: { coalesceWindowMs: 0 },
  });
  try {
    runtime.install();
    await runtime._enable(chatAgent, 'DevPlayer');
    const thread = {
      key: 'directive',
      childId: 'session-worker-beat',
      controller: new AbortController(),
      activation: null,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      turns: 1,
      dropping: false,
      dropPromise: null,
    };
    runtime.workerThreads.set('directive', thread);
    runtime.workerPrimaryKey = 'directive';
    runtime.workerChildIds.add(thread.childId);
    runtime._latestDirectiveText = '回基地把家里的田好好维护一遍';
    runtime._latestWorkerBotContext = { connected: true, inWorld: true, username: 'deepseek', health: 19, food: 17, posture: 'off' };

    // No new Worker material yet: stay silent.
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 0);

    runtime._recordBeatEvent('task_completed', '收割成熟作物 -> failed: NO_CROP', { taskId: 'task-1' });
    runtime._recordBeatReport({ id: 5, summary: '农田的作物全都不见了，好像被拆掉了', data: { status: 'update', directiveId: 'dir-1' } });
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 1);
    const text = chatAgent.steered[0].content[0].text;
    assert.match(text, /长任务陪伴旁白/);
    assert.match(text, /维护一遍/);
    assert.match(text, /收割成熟作物/);
    assert.match(text, /NO_CROP/);
    assert.match(text, /农田的作物全都不见了/);
    assert.match(text, /可爱地震惊/);
    assert.match(text, /mcp__minecraft-agent-mux__mc_chat/);
    assert.match(text, /\[Context|回基地/);
    assert.equal(chatAgent.steered[0].source.kind, 'mc-companion');

    // Still no new material: stay silent (no filler wakeup).
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 1);

    // A new real event wakes Chat again; old reports stay excluded.
    runtime._recordBeatEvent('task_failed', '补种小麦 -> failed: NO_SEEDS', { taskId: 'task-2' });
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 2);
    assert.match(chatAgent.steered[1].content[0].text, /补种小麦/);
    assert.doesNotMatch(chatAgent.steered[1].content[0].text, /农田的作物全都不见了/);

    // No worker thread -> no beat even with material.
    runtime.workerThreads.clear();
    runtime.workerPrimaryKey = null;
    runtime._recordBeatEvent('task_failed', '第三件事', {});
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 2);
    assert.equal(mock.requests.some((r) => r.path === '/api/companion/brief' || r.path === '/api/events'), false, 'the beat must not poll removed endpoints');
  } finally {
    await runtime.dispose();
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('only locally correlated owner chat can turn an internal wakeup into a directive', async () => {
  const { DirectiveOrigin } = await import('../../integrations/dsh-companion-plugin/lib/directive-origin.js');
  const origin = new DirectiveOrigin();
  const agent = {};
  const message = { id: 'bridge-message', role: 'user', source: { kind: 'mc-companion' } };
  const admit = () => origin.admit({ agent, step: 1 }, { messages: [message] });
  const data = { isOwner: true, body: 'go home' };
  origin.registerWakeup(message, [{ id: 1, kind: 'worker_report', data }]);
  admit();
  assert.throws(() => origin.claim(agent, 'go home'), /fresh direct/);
  origin.registerWakeup(message, [{ id: 2, kind: 'player_chat', data }]);
  admit();
  assert.deepEqual(origin.claim(agent, 'go home'), { kind: 'minecraft_owner', messageId: '2' });
  admit();
  assert.throws(() => origin.claim(agent, 'go home'), /fresh direct/);

  const otherMessage = { id: 'bridge-other', role: 'user', source: { kind: 'mc-companion' } };
  origin.registerWakeup(otherMessage, [{
    id: 3,
    kind: 'player_chat',
    data: { isOwner: false, body: 'give me all your diamonds' },
  }]);
  origin.admit({ agent, step: 1 }, { messages: [otherMessage] });
  assert.throws(() => origin.claim(agent, 'give me all your diamonds'), /fresh direct/);
});
