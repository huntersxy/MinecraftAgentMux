import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';

import { apply, inject } from '../../integrations/dsh-companion-plugin/index.js';
import { CompanionRuntime, buildGuides, formatChatUpdate, formatCompanionBeat, formatWorkerUpdate, normalizeConfig } from '../../integrations/dsh-companion-plugin/lib/runtime.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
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
  const renamed = [];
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
      if (!liveAgents.has(targetId)) throw new Error('TARGET_NOT_RESUMABLE');
      const record = { sender, targetId, content, options };
      sentMessages.push(record);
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
          record.disposedCount++;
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
      if (name === 'sessionTitle') return { rename: (session, title) => { renamed.push({ sessionId: session.id, title }); } };
      if (name === 'agentPresets') return { resolve: async (id) => { presetResolutions.push(id); return { id }; } };
      if (name === 'subagents') return subagents;
      return undefined;
    },
  };
  return { ctx, tools, preloaded, sections, effects, created, resumed, disposedAgents, renamed, liveAgents, activations, presetResolutions, subagents, sentMessages, interrupts, restrictions, guards };
}

function createMockMcAgent() {
  const requests = [];
  const sse = { chat: [], worker: [] };
  const pendingDirectives = [];
  const openResponses = new Set();
  let nextDirectiveId = 1;
  const state = { enabled: false, owner: null, posture: 'companion' };
  const runtimeState = {
    events: [],
    reports: [],
    brief: {
      ok: true,
      bot: { connected: true, inWorld: true, username: 'deepseek', health: 20, players: ['deepseek'] },
      companion: { owner: null, companions: [], posture: 'off' },
      idle: { enabled: false, active: false, preset: null, mode: 'off' },
      activeGoal: null,
      queue: { state: 'idle', running: false, paused: false, activeStep: null, pendingCount: 0 },
      recentReports: [],
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: {
          ok: true,
          companion: {
            enabled: state.enabled,
            owner: state.owner,
            posture: state.posture,
            pendingDirectives: pendingDirectives.length,
            unackedWorkerWakeups: 0,
            unackedChatWakeups: 0,
          },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/brief') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: {
          ...runtimeState.brief,
          recentReports: runtimeState.reports,
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const since = Number(url.searchParams.get('since') || 0);
      const matched = runtimeState.events.filter((ev) => Number(ev.id) > since).slice(-50);
      const lastId = runtimeState.events.length
        ? Number(runtimeState.events[runtimeState.events.length - 1].id)
        : since;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: { ok: true, sinceId: since, lastId, count: matched.length, events: matched },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/configure') {
      if (body?.enabled !== undefined) state.enabled = Boolean(body.enabled);
      if (body?.owner !== undefined) state.owner = body.owner;
      if (body?.posture !== undefined) state.posture = body.posture;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'configure', companion: { ...state } } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/directives') {
      const directive = {
        id: nextDirectiveId++,
        revision: nextDirectiveId,
        text: body?.text || '',
        mode: body?.mode || 'steer',
        urgency: body?.urgency || 'normal',
        source: body?.source || 'chat_layer',
        status: 'pending',
      };
      pendingDirectives.push(directive);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'send_directive', nonDestructive: true, directive, wakeupId: 400 } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/directives') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: { ok: true, action: 'directives', pendingCount: pendingDirectives.length, directives: pendingDirectives.slice() },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/wakeups/ack') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'ack', acked: body?.ids?.length || 0 } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/companion/update') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, action: 'update', operation: body?.operation } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companion/stream') {
      const audience = url.searchParams.get('audience') || 'all';
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      openResponses.add(res);
      res.on('close', () => openResponses.delete(res));
      (sse[audience] || (sse[audience] = [])).push({
        res,
        since: url.searchParams.get('since'),
        send({ id, event, data }) {
          res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        },
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: `${req.method} ${url.pathname}` } }));
  });

  return {
    server,
    requests,
    sse,
    pendingDirectives,
    state,
    runtimeState,
    async close() {
      for (const response of [...openResponses]) {
        try { response.end(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function runModeTool(tools, args, agent) {
  const definition = tools.get('mc_companion_mode');
  assert.ok(definition, 'mc_companion_mode tool should be registered');
  const value = await definition.execute(args, { agent, signal: new AbortController().signal });
  return value?.message;
}

test('DSH companion plugin runs through interactive conversation tool, routes role-isolated SSE wakeups, and has no slash commands', async () => {
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'agents']);
  const mock = createMockMcAgent();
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
    runtime: {
      autoStart: false,
      autoInstall: false,
      useLocalCheckout: false,
    },
    chat: { coalesceWindowMs: 25, minPriority: 'normal' },
    worker: {
      coalesceWindowMs: 25,
      minPriority: 'normal',
      provider: 'magpie',
      model: 'auto/test-worker',
      reasoningEffort: 'high',
    },
  });

  try {
    assert.ok(fake.tools.has('mc_companion_mode'));
    assert.equal(fake.ctx.commands, undefined, 'plugin must not register slash commands');
    const modeTool = fake.tools.get('mc_companion_mode');
    assert.equal(modeTool.name, 'mc_companion_mode');
    assert.deepEqual(modeTool.parameters.required, ['action']);
    assert.match(modeTool.description, /ordinary conversation/);
    assert.match(modeTool.description, /no slash command/);
    assert.match(modeTool.description, /ONLY setup call/);
    assert.match(modeTool.description, /NEVER instruct the Worker to talk to the player/);

    assert.equal(fake.sections.length, 3);
    const bootstrapSection = fake.sections.find((section) => section.name === 'mc-companion:bootstrap');
    const chatSection = fake.sections.find((section) => section.name === 'mc-companion:chat-layer');
    const workerSection = fake.sections.find((section) => section.name === 'mc-companion:worker-layer');
    assert.ok(bootstrapSection);
    assert.equal(chatSection.name, 'mc-companion:chat-layer');
    assert.equal(workerSection.name, 'mc-companion:worker-layer');
    assert.equal(chatSection.text({ agent: chatAgent }), '');
    const bootstrapText = bootstrapSection.text({ agent: chatAgent });
    assert.match(bootstrapText, /mc_companion_mode/);
    assert.match(bootstrapText, /does NOT bind this conversation/);
    assert.match(bootstrapText, /Do not inspect repository source code/);

    const initialStatus = await runModeTool(fake.tools, { action: 'status' }, chatAgent);
    assert.match(initialStatus, /bridge: inactive/i);
    await assert.rejects(() => runModeTool(fake.tools, { action: 'directive', text: 'not active' }, chatAgent), /not active/);
    await assert.rejects(() => runModeTool(fake.tools, { action: 'bogus' }, chatAgent), /Unknown mc_companion_mode action/);

    const enabled = await runModeTool(fake.tools, { action: 'start', owner: 'Steve' }, chatAgent);
    assert.match(enabled, /Minecraft companion mode is active/);
    assert.match(enabled, /Owner: Steve/);
    assert.match(enabled, /This conversation is now the Chat Layer/);
    assert.match(enabled, /Never instruct the Worker to talk to the player/);
    assert.match(enabled, /mc_companion_mode/);
    assert.doesNotMatch(enabled, /\/mc-/);

    const configureCall = mock.requests.find((r) => r.path === '/api/companion/configure');
    assert.equal(configureCall.body.enabled, true);
    assert.equal(configureCall.body.owner, 'Steve');

    assert.equal(fake.created.length, 0, 'the Worker must not be created as an independent DSH session');
    assert.equal(fake.resumed.length, 0, 'no persistent Worker session may be resumed');
    assert.deepEqual(fake.presetResolutions, ['mc-companion-worker']);
    assert.equal(fake.activations.length, 0, 'enabling companion mode prepares the capability but does not pre-create a Worker');
    assert.equal(bootstrapSection.text({ agent: chatAgent }), '');
    assert.match(bootstrapSection.text({ agent: { id: 'other-session' } }), /mc_companion_mode/);
    const chatGuide = chatSection.text({ agent: chatAgent });
    assert.match(chatGuide, /Chat Layer/);
    assert.match(chatGuide, /no slash commands/);
    assert.match(chatGuide, /mc_companion_mode/);
    assert.match(chatGuide, /"action":"directive"/);
    assert.match(chatGuide, /NEVER instruct the Worker to talk to the player/);
    assert.match(chatGuide, /inspect repository source code/i);
    assert.match(chatGuide, /two halves of ONE companion/);
    assert.match(chatGuide, /never mention Worker/);
    assert.match(chatGuide, /好嘞，我这就去挖点煤回来/);
    assert.equal(chatSection.text({ agent: { id: 'other-session' } }), '');
    await waitFor(() => fake.preloaded.some((entry) => entry.agentId === chatAgent.id));
    assert.ok(fake.preloaded.some((entry) => entry.agentId === chatAgent.id && entry.tools.includes('mc_chat')));
    assert.ok(fake.preloaded.some((entry) => entry.agentId === chatAgent.id && entry.tools.includes('mc_memory')), 'Chat gets direct read access to unified memory');
    assert.equal(fake.preloaded.some((entry) => entry.agentId === chatAgent.id && entry.tools.includes('mc_lua')), false, 'Chat stays limited to voice + memory; mc_lua is a Worker-only tool');
    assert.equal(fake.preloaded.some((entry) => entry.tools.includes('mc_companion')), false, 'no persistent Worker agent exists to preload');

    const savedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(savedState.chatSessionId, chatAgent.id);
    assert.equal(Object.hasOwn(savedState, 'workerSessionId'), false);

    await waitFor(() => mock.sse.chat.length === 1 && mock.sse.worker.length === 1);

    // Chat: two rapid in-game messages coalesce into one steering message.
    const chatWakeup = (id, text) => ({
      event: 'player_chat',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: id,
        kind: 'player_chat',
        priority: 'normal',
        wakeup: {
          id,
          kind: 'player_chat',
          audience: 'chat',
          priority: 'normal',
          summary: `Player Steve said in Minecraft chat: "${text}"`,
          data: { sender: 'Steve', body: text },
          botContext: { connected: true, inWorld: true, posture: 'companion', health: 18, position: { x: 1, y: 64, z: 2 }, queueRunning: false, activeGoal: null, pendingDirectives: 0 },
        },
      },
    });
    mock.sse.chat[0].send({ id: 10, ...chatWakeup(10, '喂') });
    mock.sse.chat[0].send({ id: 11, ...chatWakeup(11, '今天盖个木屋吧') });
    await waitFor(() => chatAgent.steered.length >= 1);
    assert.equal(chatAgent.steered.length, 1);
    const chatText = chatAgent.steered[0].content[0].text;
    assert.match(chatText, /Chat Layer/);
    assert.match(chatText, /今天盖个木屋吧/);
    assert.match(chatText, /mcp__minecraft-agent-mux__mc_chat/);
    assert.match(chatText, /mc_companion_mode/);
    assert.match(chatText, /NEVER instruct the Worker to talk to the player/);
    assert.match(chatText, /ONE companion persona/);
    assert.match(chatText, /never mention Worker/);
    assert.equal(chatAgent.steered[0].role, 'user');
    assert.equal(chatAgent.steered[0].source.kind, 'mc-companion', 'plugin relayed wakeups must not spoof a human user source');
    await waitFor(() => mock.requests.some((r) => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(10) && r.body?.ids?.includes(11)));

    // Chat worker_report is delivered separately.
    mock.sse.chat[0].send({
      id: 12,
      event: 'worker_report',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 12,
        kind: 'worker_report',
        priority: 'normal',
        wakeup: {
          id: 12,
          kind: 'worker_report',
          priority: 'normal',
          summary: 'Worker report (milestone): 收集了 12 个圆石',
          data: { status: 'milestone', needsOwnerInput: false },
          botContext: { connected: true, inWorld: true, posture: 'companion' },
        },
      },
    });
    await waitFor(() => chatAgent.steered.length >= 2);
    assert.match(chatAgent.steered[1].content[0].text, /12 个圆石/);

    // A departed owner must not get an in-game reply or a long chat wakeup.
    mock.sse.chat[0].send({
      id: 13,
      event: 'player_presence',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 13,
        kind: 'player_presence',
        priority: 'normal',
        wakeup: {
          id: 13,
          kind: 'player_presence',
          priority: 'normal',
          summary: 'Player DevPlayer left the game.',
          data: { player: 'DevPlayer', action: 'left', isOwner: true, text: 'DevPlayer left the game' },
          botContext: { connected: true, inWorld: true, posture: 'companion' },
        },
      },
    });
    await waitFor(() => mock.requests.some((r) => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(13)));
    assert.equal(chatAgent.steered.length, 2, 'leave presence must not steer Chat');

    mock.sse.worker[0].send({ id: 14, event: 'task_failed', data: {
      event: 'mc_companion_wakeup', wakeupId: 14, kind: 'task_failed', priority: 'urgent',
      wakeup: { id: 14, kind: 'task_failed', priority: 'urgent', summary: 'Mining timed out', data: { taskId: 'external-mine' } },
    } });
    await waitFor(() => mock.requests.some(r => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(14)));
    assert.equal(fake.activations.length, 0, 'a failed external job is not a new instruction');

    // Natural conversation directive writes to the non-destructive Directive Mailbox only.
    const admit = (kind, text, id) => fake.ctx.preStep({ agent: chatAgent, step: 1 }, async () => ({
      kind: 'accept', messages: [{ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] }],
    }));
    await admit('mc-companion', 'task timed out', 'auto-1');
    await assert.rejects(runModeTool(fake.tools, { action: 'directive', text: 'stop mining' }, chatAgent), /fresh direct/);
    await assert.rejects(runModeTool(fake.tools, { action: 'stop_worker' }, chatAgent), /fresh direct/);
    await admit('user', '挖完顺路砍点橡木', 'real-1');
    await assert.rejects(runModeTool(fake.tools, { action: 'directive', text: 'stop mining' }, chatAgent), /fresh direct/);
    const tell = await runModeTool(fake.tools, { action: 'directive', text: '挖完顺路砍点橡木' }, chatAgent);
    assert.match(tell, /Directive #1 queued/);
    assert.match(tell, /without stopping its active task/);
    const tellCall = mock.requests.find((r) => r.method === 'POST' && r.path === '/api/companion/directives');
    assert.equal(tellCall.body.text, '挖完顺路砍点橡木');
    assert.equal(tellCall.body.mode, 'steer');
    assert.equal(tellCall.body.source, 'dsh_chat');
    assert.deepEqual(tellCall.body.metadata.origin, { kind: 'harness_user', messageId: 'real-1' });
    await assert.rejects(runModeTool(fake.tools, { action: 'directive', text: '挖完顺路砍点橡木' }, chatAgent), /fresh direct/);
    assert.equal(mock.requests.some((r) => r.path === '/api/companion/update' || r.path === '/api/companion/dispatch'), false);

    const nonChatAgent = { id: 'session-other' };
    await assert.rejects(
      () => runModeTool(fake.tools, { action: 'directive', text: 'wrong session' }, nonChatAgent),
      /bound Chat conversation/,
    );
    await assert.rejects(
      () => runModeTool(fake.tools, { action: 'stop' }, nonChatAgent),
      /bound Chat conversation/,
    );
    assert.equal(mock.requests.some((r) => r.path === '/api/companion/update' || r.path === '/api/companion/dispatch'), false);

    // Worker stream: owner directive burst is coalesced and replaced by pending directives.
    // The first wakeup of a task launches a task-scoped one-shot subagent, never an independent session.
    mock.sse.worker[0].send({
      id: 20,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 20,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: {
          id: 20,
          kind: 'owner_directive',
          priority: 'normal',
          summary: 'Owner directive #1 (steer/normal): "挖完顺路砍点橡木"',
          data: { directiveId: 1, revision: 2, text: '挖完顺路砍点橡木', mode: 'steer', urgency: 'normal', source: 'dsh_chat' },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 1 },
        },
      },
    });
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
    const firstRestriction = fake.restrictions.find((entry) => entry.agentId === firstRun.childId);
    assert.ok(firstRestriction, 'Worker child tools must be restricted on its own agent scope');
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__load_tools'), true);
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_mine'), true);
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_world'), true);
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_lua'), true, 'mc_lua must be in the Worker allowlist');
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_chat'), false);
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_connect'), false, 'Worker must not have connection control');
    assert.equal(firstRestriction.filter.allow.includes('mcp__minecraft-agent-mux__mc_disconnect'), false, 'Worker must not have connection control');
    assert.equal(firstRestriction.filter.allow.some((name) => /cua_run_code|terminal_|mcp__ssh__|mcp__magpie__|mc_companion_mode/.test(name)), false);
    const firstGuard = fake.guards.find((entry) => entry.agentId === firstRun.childId);
    assert.equal(typeof firstGuard?.fn, 'function', 'Worker must guard dynamically loaded tools against the allow-list');
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_connect' }), /not available to the Minecraft Worker/);
    assert.match(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_disconnect' }), /not available to the Minecraft Worker/);
    assert.equal(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__mc_mine' }), undefined);
    assert.equal(firstGuard.fn({ name: 'mcp__minecraft-agent-mux__load_tools' }), undefined);
    const workerText = firstRun.spec.prompt[0].text;
    assert.match(workerText, /Worker Layer/);
    assert.match(workerText, /NOT force-stopped/);
    assert.match(workerText, /WITHOUT `taskId` is a GLOBAL stop/);
    assert.match(workerText, /挖完顺路砍点橡木/);
    assert.match(workerText, /ack_directive/);
    assert.match(workerText, /stop_all/);
    assert.match(workerText, /SAME companion/);
    assert.match(workerText, /ACT NOW/);
    assert.match(workerText, /NEVER call mc_chat/);
    assert.match(workerText, /Ignore any conversational request|ignore the conversational part/i);
    assert.match(workerText, /task-scoped one-shot Worker subagent/i);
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
    assert.match(workerGuide, /mc_lua/);
    assert.match(workerGuide, /"action":"discover"/);
    assert.match(workerGuide, /"action":"check"/);
    assert.match(workerGuide, /"action":"run"/);
    assert.match(workerGuide, /"action":"load"/);
    assert.match(workerGuide, /non-executable untrusted data/);
    assert.match(workerGuide, /WITHOUT `taskId` is a GLOBAL stop/);
    assert.equal(bootstrapSection.text({ agent: workerAgent }), '');
    await waitFor(() => mock.requests.some((r) => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(20)));
    await waitFor(() => fake.preloaded.some((entry) => entry.agentId === workerAgent.id && entry.tools.includes('mc_companion')));
    assert.equal(fake.preloaded.some((entry) => entry.agentId === workerAgent.id && entry.tools.includes('mc_mine') && entry.tools.includes('mc_world') && entry.tools.includes('mc_idle') && entry.tools.includes('mc_memory')), true);
    assert.equal(fake.preloaded.some((entry) => entry.agentId === workerAgent.id && entry.tools.includes('mc_lua')), true, 'mc_lua must be preloaded on every fresh Worker child');
    assert.equal(fake.preloaded.some((entry) => entry.agentId === workerAgent.id && entry.tools.includes('mc_chat')), false, 'mc_chat must never be preloaded for the Worker');
    await assert.rejects(
      () => runModeTool(fake.tools, { action: 'directive', text: 'wrong session' }, workerAgent),
      /bound Chat conversation/,
    );
    await assert.rejects(
      () => runModeTool(fake.tools, { action: 'stop' }, workerAgent),
      /bound Chat conversation/,
    );

    // A same-task follow-up hook re-triggers the SAME child via sendMessage,
    // even while its first turn/activation is still running; no new subagent is spawned.
    mock.sse.worker[0].send({
      id: 21,
      event: 'task_completed',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 21,
        kind: 'task_completed',
        priority: 'normal',
        wakeup: {
          id: 21,
          kind: 'task_completed',
          priority: 'normal',
          summary: 'Background mine task completed.',
          data: { taskId: 'mine-1', taskType: 'mine', result: { ok: true, mined: 1 } },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 0 },
        },
      },
    });
    await waitFor(() => firstRun.agent.steered.length === 1);
    assert.equal(fake.activations.length, 1, 'follow-up hooks must reuse the existing Worker child');
    assert.equal(fake.sentMessages.length, 0, 'internal hooks must not message through the parent/user Agent');
    assert.match(firstRun.agent.steered[0].content[0].text, /task_completed/);
    assert.match(firstRun.agent.steered[0].content[0].text, /task-scoped one-shot Worker subagent/i);
    assert.equal(firstRun.agent.steered[0].source.kind, 'mc-companion');
    await waitFor(() => mock.requests.some((r) => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(21)));

    // Settling the first activation result alone does not dispose the
    // task-scoped child: more hooks for the same task may still arrive.
    firstRun.complete();
    await delay(60);
    assert.equal(fake.disposedAgents.includes(firstRun.childId), false);
    assert.equal(fake.activations.length, 1);
    assert.match(workerSection.text({ agent: workerAgent }), /task-scoped one-shot execution subagent/);

    // Even after the live child Agent handle has ended and been unloaded, a
    // newer directive for the same task resumes that child session directly
    // and steers its own inbox; it does not borrow Chat/user as sender.
    fake.liveAgents.delete(firstRun.childId);
    mock.pendingDirectives.push({ id: 2, revision: 3, text: '挖完先回来', mode: 'steer', urgency: 'normal', source: 'dsh_chat', status: 'pending' });
    mock.sse.worker[0].send({
      id: 22,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 22,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: {
          id: 22,
          kind: 'owner_directive',
          priority: 'normal',
          summary: 'Owner directive #2 (steer/normal): "挖完先回来"',
          data: { directiveId: 2, revision: 3, text: '挖完先回来', mode: 'steer', urgency: 'normal', source: 'dsh_chat' },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 1 },
        },
      },
    });
    await waitFor(() => fake.resumed.length === 1);
    const resumedAgent = fake.resumed[0].agent;
    assert.equal(fake.resumed[0].options.resumeSessionId, firstRun.childId);
    assert.deepEqual(fake.resumed[0].options.agentOptions, { provider: 'magpie', model: 'auto/test-worker', reasoningEffort: 'low' });
    assert.equal(resumedAgent.id, firstRun.childId);
    assert.deepEqual(resumedAgent.selectedModels.at(-1), { provider: 'magpie', model: 'auto/test-worker', reasoningEffort: 'low' });
    assert.equal(fake.restrictions.filter((entry) => entry.agentId === firstRun.childId).length >= 2, true, 'resumed child must be re-restricted before steering');
    await waitFor(() => resumedAgent.steered.length === 1);
    assert.match(resumedAgent.steered[0].content[0].text, /挖完先回来/);
    assert.equal(resumedAgent.steered[0].source.kind, 'mc-companion');
    assert.equal(workerSection.text({ agent: resumedAgent }).includes('Worker Layer'), true);
    assert.equal(fake.sentMessages.length, 0);
    assert.equal(fake.activations.length, 1);

    // When the Worker reports a completed task, the plugin retires that
    // task-scoped child; the next task starts a genuinely fresh subagent.
    mock.sse.chat[0].send({
      id: 14,
      event: 'worker_report',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 14,
        kind: 'worker_report',
        priority: 'normal',
        wakeup: {
          id: 14,
          kind: 'worker_report',
          priority: 'normal',
          summary: 'Worker report (completed): 已挖完并返回',
          data: { status: 'completed', needsOwnerInput: false },
          botContext: { connected: true, inWorld: true, posture: 'companion' },
        },
      },
    });
    await waitFor(() => fake.interrupts.some((item) => item.targetSessionId === firstRun.childId));
    assert.equal(fake.interrupts.some((item) => item.targetSessionId === firstRun.childId), true);
    assert.equal(workerSection.text({ agent: workerAgent }), '');
    assert.equal(fake.liveAgents.has(firstRun.childId), false);

    mock.pendingDirectives.push({ id: 3, revision: 4, text: '再帮我挖点石头', mode: 'steer', urgency: 'normal', source: 'dsh_chat', status: 'pending' });
    mock.sse.worker[0].send({
      id: 23,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 23,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: {
          id: 23,
          kind: 'owner_directive',
          priority: 'normal',
          summary: 'Owner directive #3 (steer/normal): "再帮我挖点石头"',
          data: { directiveId: 3, revision: 4, text: '再帮我挖点石头', mode: 'steer', urgency: 'normal', source: 'dsh_chat' },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 1 },
        },
      },
    });
    await waitFor(() => fake.activations.length === 2);
    const secondRun = fake.activations[1];
    assert.notEqual(secondRun.childId, firstRun.childId);
    assert.match(secondRun.spec.prompt[0].text, /再帮我挖点石头/);
    assert.match(workerSection.text({ agent: secondRun.agent }), /Follow-up hooks for the same task/i);

    mock.sse.worker[0].send({
      id: 24,
      event: 'task_failed',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 24,
        kind: 'task_failed',
        priority: 'normal',
        wakeup: {
          id: 24,
          kind: 'task_failed',
          priority: 'normal',
          summary: 'Background mine task failed: hazard.',
          data: { taskId: 'mine-2', taskType: 'mine', error: { reason: 'NO_SAFE_ROUTE' } },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 0 },
        },
      },
    });
    await waitFor(() => secondRun.agent.steered.length === 1);
    assert.match(secondRun.agent.steered[0].content[0].text, /task_failed/);
    assert.equal(secondRun.agent.steered[0].source.kind, 'mc-companion');
    assert.equal(fake.sentMessages.length, 0);
    assert.equal(fake.activations.length, 2);

    // Connection loss must never wake the Worker (which could auto-reconnect
    // in a loop); only Chat is told, and Chat waits for an explicit request.
    const workerSteersBeforeDisconnect = secondRun.agent.steered.length;
    mock.sse.worker[0].send({
      id: 241,
      event: 'disconnected',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 241,
        kind: 'disconnected',
        priority: 'urgent',
        wakeup: {
          id: 241,
          kind: 'disconnected',
          priority: 'urgent',
          summary: 'Disconnected from Minecraft server: socketClosed.',
          data: { reason: 'socketClosed' },
          botContext: { connected: false, inWorld: false, posture: 'off', queueRunning: false, activeGoal: null, pendingDirectives: 0 },
        },
      },
    });
    await waitFor(() => mock.requests.some((r) => r.path === '/api/companion/wakeups/ack' && r.body?.ids?.includes(241)));
    assert.equal(secondRun.agent.steered.length, workerSteersBeforeDisconnect, 'disconnected wakeup must not be steered into the Worker');
    assert.equal(fake.activations.length, 2);
    assert.equal(fake.sentMessages.length, 0);

    const chatSteersBeforeDisconnect = chatAgent.steered.length;
    mock.sse.chat[0].send({
      id: 242,
      event: 'disconnected',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 242,
        kind: 'disconnected',
        priority: 'urgent',
        wakeup: {
          id: 242,
          kind: 'disconnected',
          audience: 'chat',
          priority: 'urgent',
          summary: 'Disconnected from Minecraft server: socketClosed.',
          data: { reason: 'socketClosed' },
          botContext: { connected: false, inWorld: false, posture: 'off', queueRunning: false, activeGoal: null, pendingDirectives: 0 },
        },
      },
    });
    await waitFor(() => chatAgent.steered.length > chatSteersBeforeDisconnect);
    const disconnectText = chatAgent.steered.at(-1).content[0].text;
    assert.match(disconnectText, /Do not reconnect automatically/i);
    assert.match(disconnectText, /wait for the owner/i);

    await admit('user', '保护我', 'real-posture');
    const posture = await runModeTool(fake.tools, { action: 'posture', posture: 'bodyguard' }, chatAgent);
    assert.match(posture, /bodyguard/);
    const postureCall = mock.requests.filter((r) => r.path === '/api/companion/configure' && r.body?.posture === 'bodyguard');
    assert.equal(postureCall.length, 1);

    await assert.rejects(() => runModeTool(fake.tools, { action: 'posture', posture: 'not-a-posture' }, chatAgent), /Unknown posture/);
    const currentPosture = await runModeTool(fake.tools, { action: 'posture' }, chatAgent);
    assert.match(currentPosture, /Current posture: bodyguard/);

    const status = await runModeTool(fake.tools, { action: 'status' }, chatAgent);
    assert.match(status, /bridge: active/i);
    assert.match(status, /owner=Steve/);
    assert.match(status, /Worker Layer: one-shot subagent per task/);
    assert.match(status, new RegExp(`active child=${secondRun.childId}`));
    assert.doesNotMatch(status, /Worker session:/);

    await admit('user', '停止工作', 'real-2');
    const stop = await runModeTool(fake.tools, { action: 'stop_worker', reason: '主人紧急召回' }, chatAgent);
    assert.match(stop, /stop_all requested/);
    const stopCall = mock.requests.find((r) => r.path === '/api/companion/update');
    assert.equal(stopCall.body.operation, 'stop_all');
    assert.equal(stopCall.body.reason, '主人紧急召回');
    assert.equal(fake.disposedAgents.includes(secondRun.childId), true, 'explicit stop_all retires the active task child');
    assert.equal(workerSection.text({ agent: secondRun.agent }), '');

    // Disabling while a one-shot Worker is live aborts and disposes it; no
    // Worker session id is persisted for later resume.
    mock.pendingDirectives.push({ id: 4, revision: 5, text: '去建个小棚子', mode: 'steer', urgency: 'normal', source: 'dsh_chat', status: 'pending' });
    mock.sse.worker[0].send({
      id: 25,
      event: 'owner_directive',
      data: {
        event: 'mc_companion_wakeup',
        wakeupId: 25,
        kind: 'owner_directive',
        priority: 'normal',
        wakeup: {
          id: 25,
          kind: 'owner_directive',
          priority: 'normal',
          summary: 'Owner directive #4 (steer/normal): "去建个小棚子"',
          data: { directiveId: 4, revision: 5, text: '去建个小棚子', mode: 'steer', urgency: 'normal', source: 'dsh_chat' },
          botContext: { connected: true, inWorld: true, posture: 'companion', pendingDirectives: 0 },
        },
      },
    });
    await waitFor(() => fake.activations.length === 3);
    const thirdRun = fake.activations[2];
    assert.notEqual(thirdRun.childId, secondRun.childId);
    assert.equal(workerSection.text({ agent: thirdRun.agent }).includes('Worker Layer'), true);

    await admit('user', '关闭陪伴模式', 'real-3');
    const off = await runModeTool(fake.tools, { action: 'stop' }, chatAgent);
    assert.match(off, /disabled/);
    assert.match(off, /No persistent Worker session is retained/);
    await waitFor(() => fake.disposedAgents.includes(thirdRun.childId));
    assert.equal(thirdRun.aborted, true);
    assert.equal(fake.liveAgents.has(thirdRun.childId), false);
    assert.equal(chatSection.text({ agent: chatAgent }), '');
    assert.equal(workerSection.text({ agent: thirdRun.agent }), '');
    const offCall = mock.requests.filter((r) => r.path === '/api/companion/configure' && r.body?.enabled === false);
    assert.ok(offCall.length >= 1);
    const afterOff = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(afterOff.chatSessionId, null);
    assert.equal(Object.hasOwn(afterOff, 'workerSessionId'), false);
    assert.equal(afterOff.lastChatWakeupId, 0);
    assert.equal(afterOff.lastWorkerWakeupId, 0);

    await assert.rejects(() => runModeTool(fake.tools, { action: 'directive', text: 'not active' }, chatAgent), /not active/);
    await assert.rejects(() => runModeTool(fake.tools, { action: 'posture', posture: 'bodyguard' }, chatAgent), /not active/);

    // Re-enable only rebinds Chat and restores one-shot Worker support; it
    // creates/resumes no independent Worker session.
    const reenabled = await runModeTool(fake.tools, { action: 'start' }, chatAgent);
    assert.match(reenabled, /Minecraft companion mode is active/);
    assert.match(reenabled, /task-scoped one-shot subagent/);
    assert.equal(fake.resumed.length, 1);
    assert.equal(fake.created.length, 0);
    assert.equal(fake.activations.length, 3);

    // Dispose through the plugin effect removes streams without any saved
    // Worker session handle left to tear down.
    await fake.effects[0]();
    assert.equal(fake.created.length, 0);
    assert.equal(fake.resumed.length, 1);
    assert.equal(workerSection.text({ agent: thirdRun.agent }), '');
    const disabledCalls = mock.requests.filter((r) => r.path === '/api/companion/configure' && r.body?.enabled === false);
    assert.equal(disabledCalls.length, 2);
  } finally {
    for (const disposer of fake.effects) {
      try { await disposer(); } catch { /* ignore */ }
    }
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('presence joins leave posture unchanged, leaves route idle decisions to Worker, and idle prompts explain the feature', () => {
  const config = { mcpServerName: 'minecraft-agent-mux' };
  const botContext = { connected: true, inWorld: true, posture: 'companion', health: 20, position: { x: 1, y: 64, z: 2 } };
  const presence = (action) => ({
    type: 'event',
    wakeup: {
      id: 30,
      kind: 'player_presence',
      priority: 'normal',
      summary: `Player DevPlayer ${action === 'left' ? 'left' : 'joined'} the game.`,
      data: { player: 'DevPlayer', action, isOwner: true },
      botContext,
    },
  });

  assert.equal(formatChatUpdate(presence('left'), config), '');
  const joined = formatChatUpdate(presence('joined'), config);
  assert.match(joined, /DevPlayer 进入了游戏/);
  assert.match(joined, /现有闲置策略保持不变/);
  assert.doesNotMatch(joined, /自动切换为.*bodyguard/);
  assert.match(joined, /mc_chat/);
  assert.ok(joined.length < 200, 'join notice should stay compact');
  assert.doesNotMatch(joined, /Details:/);

  const leaveWorker = formatWorkerUpdate(presence('left'), config);
  assert.match(leaveWorker, /player left/i);
  assert.match(leaveWorker, /set_plan/);
  assert.match(leaveWorker, /mc_idle/);
  assert.match(leaveWorker, /camp_caretaker/);

  const idleOpportunity = formatWorkerUpdate({
    type: 'event',
    wakeup: {
      id: 33,
      kind: 'idle_opportunity',
      priority: 'normal',
      summary: 'No ambient idle plan and no activity for 3 minutes (survival reflexes remain active).',
      data: { reason: 'inactivity', inactivityMs: 180000 },
      botContext,
    },
  }, config);
  assert.match(idleOpportunity, /3-minute|3 minutes/);
  assert.match(idleOpportunity, /set_plan/);
  assert.match(idleOpportunity, /tend_farm/);
  assert.match(idleOpportunity, /mc_idle/);
  assert.match(idleOpportunity, /Do not poll/i);

  const dropped = {
    type: 'event',
    wakeup: {
      id: 34,
      kind: 'disconnected',
      priority: 'urgent',
      summary: 'Disconnected from Minecraft server: socketClosed.',
      data: { reason: 'socketClosed' },
      botContext: { ...botContext, connected: false, inWorld: false },
    },
  };
  const droppedChat = formatChatUpdate(dropped, config);
  assert.match(droppedChat, /Do not reconnect automatically/i);
  assert.match(droppedChat, /wait for the owner/i);
  assert.match(droppedChat, /mc_connect/);
  const droppedWorker = formatWorkerUpdate(dropped, config);
  assert.match(droppedWorker, /Do NOT call mc_connect/i);
  assert.match(droppedWorker, /wait for a fresh explicit owner directive/i);
  assert.doesNotMatch(droppedWorker, /Decide whether to reconnect/i);

  const configWithGuides = { mcpServerName: 'minecraft-agent-mux' };
  const guides = buildGuides(configWithGuides);
  assert.match(guides.chat, /Idle autonomy/);
  assert.match(guides.chat, /bodyguard/);
  assert.match(guides.chat, /3 minutes/);
  assert.match(guides.chat, /leaves the configured idle posture unchanged/);
  assert.match(guides.chat, /never auto-switches/);
  assert.match(guides.worker, /Idle autonomy/);
  assert.match(guides.worker, /set_plan/);
  assert.match(guides.worker, /mc_idle/);
  assert.match(guides.worker, /3 minutes/);
  assert.match(guides.worker, /search_experiences/);
  assert.match(guides.worker, /data\.experience/);
  assert.match(guides.worker, /does not change the idle posture automatically/);
  assert.match(guides.chat, /never reconnect automatically/i);
  assert.match(guides.worker, /Never call mc_connect or retry\/reconnect automatically/i);

  const completed = formatWorkerUpdate({
    type: 'event',
    wakeup: {
      id: 31,
      kind: 'task_completed',
      priority: 'normal',
      summary: 'Background mine task completed.',
      data: { taskId: 'mine-1', taskType: 'mine', result: { ok: true, mined: 1 } },
      botContext,
    },
  }, config);
  assert.match(completed, /remaining steps/i);
  assert.match(completed, /action="report"/);
  assert.match(completed, /task_completed/);

  const failed = formatWorkerUpdate({
    type: 'event',
    wakeup: {
      id: 32,
      kind: 'task_failed',
      priority: 'urgent',
      summary: 'Background mine task failed: no safe route.',
      data: { taskId: 'mine-2', taskType: 'mine', error: { reason: 'NO_SAFE_ROUTE' } },
      botContext,
    },
  }, config);
  assert.match(failed, /replan/i);
  assert.match(failed, /needsOwnerInput=true/);

  const directive = formatWorkerUpdate({
    type: 'owner_directives',
    wakeups: [{
      id: 70,
      data: {
        experiences: [{
          id: 'exp-farm-1',
          outcome: 'completed',
          task: '回基地维护农田并补种小麦',
          summary: '补种了 41 块空地，水源完好。',
          lessons: ['先检查水渠是否被堵', '收割成熟作物后再补种同种作物'],
          tags: ['农田', '小麦'],
        }],
      },
    }],
    directives: [{ id: 7, revision: 7, text: '插火把', mode: 'steer', urgency: 'normal', source: 'dsh_chat' }],
  }, config);
  assert.match(directive, /WHOLE task/);
  assert.match(directive, /Plain final assistant text is NOT sent/);
  assert.match(directive, /Idle mode was turned off/);
  assert.match(directive, /NOT auto-restore the previous posture/);
  assert.match(directive, /Past reusable experiences/);
  assert.match(directive, /先检查水渠是否被堵/);
  assert.match(directive, /农田/);
  assert.doesNotMatch(directive, /simplest async action/i);
});

test('companion beat digest turns Worker experiences into a cute first-person Chat prompt', () => {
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
      { id: 1, type: 'step_start', data: { message: 'Starting 收割成熟作物' } },
      { id: 2, type: 'step_failed', data: { message: '收割成熟作物 -> failed' } },
      { id: 3, type: 'build_block_failed', data: { reason: 'CLEAR_NOT_VERIFIED', target: { x: 1, y: 2, z: 3 } } },
      { id: 4, type: 'tool_start', data: { name: 'mine', args: { block: 'wheat' }, callId: 'c1' } },
      { id: 5, type: 'tool_done', data: { name: 'chat', callId: 'c2' } },
    ],
    reports: [{ id: 3, summary: '农田的作物全都不见了，好像被拆掉了' }],
    directiveText: '回基地把家里的田好好维护一遍',
    config,
  });
  assert.match(text, /长任务陪伴旁白/);
  assert.match(text, /维护一遍/);
  assert.match(text, /收割成熟作物/);
  assert.match(text, /方块放置失败/);
  assert.match(text, /农田的作物全都不见了/);
  assert.match(text, /可爱地震惊/);
  assert.match(text, /mcp__minecraft-agent-mux__mc_chat/);
  assert.match(text, /允许静默\/Wait/);
  assert.match(text, /不要为了每 15 秒凑一句废话/);
  assert.match(text, /最多不超过 80 字/);
  assert.match(text, /绝对不要提 Worker/);
  assert.doesNotMatch(text, /开始 chat/);
});

test('long-task companionship beat steers Chat with recent Worker experiences while a player is online', async () => {
  const mock = createMockMcAgent();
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
    mock.runtimeState.brief = {
      ok: true,
      bot: { connected: true, inWorld: true, username: 'deepseek', health: 19, players: ['deepseek', 'DevPlayer'] },
      companion: { owner: 'DevPlayer', companions: [], posture: 'off' },
      idle: { enabled: false, active: false, preset: null, mode: 'off' },
      activeGoal: null,
      queue: { state: 'running', running: true, paused: false, activeStep: { tool: 'mine', label: '收割成熟作物' }, pendingCount: 2 },
      recentReports: [],
    };
    mock.runtimeState.events = [
      { id: 1, type: 'step_start', data: { message: 'Starting 收割成熟作物' } },
      { id: 2, type: 'step_failed', data: { message: '收割成熟作物 -> failed', error: { message: 'NO_CROP' } } },
      { id: 3, type: 'build_block_failed', data: { reason: 'CLEAR_NOT_VERIFIED', target: { x: 1, y: 2, z: 3 } } },
    ];
    mock.runtimeState.reports = [{ id: 5, summary: '农田的作物全都不见了，好像被拆掉了' }];
    runtime._latestDirectiveText = '回基地把家里的田好好维护一遍';

    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 1);
    const text = chatAgent.steered[0].content[0].text;
    assert.match(text, /长任务陪伴旁白/);
    assert.match(text, /维护一遍/);
    assert.match(text, /收割成熟作物/);
    assert.match(text, /CLEAR_NOT_VERIFIED/);
    assert.match(text, /农田的作物全都不见了/);
    assert.match(text, /可爱地震惊/);
    assert.match(text, /mcp__minecraft-agent-mux__mc_chat/);
    assert.equal(chatAgent.steered[0].source.kind, 'mc-companion');

    // Still running with no new events/reports: stay silent (no filler wakeup).
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 1);

    // A new real event wakes Chat again; old reports stay excluded.
    mock.runtimeState.events.push({ id: 4, type: 'step_failed', data: { message: '补种小麦 -> failed', error: { message: 'NO_SEEDS' } } });
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 2);
    assert.match(chatAgent.steered[1].content[0].text, /补种小麦/);
    assert.doesNotMatch(chatAgent.steered[1].content[0].text, /农田的作物全都不见了/);

    // No tracked player online: stay silent.
    mock.runtimeState.brief.bot.players = ['deepseek'];
    mock.runtimeState.events.push({ id: 5, type: 'step_failed', data: { message: '补种小麦 -> failed' } });
    await runtime._commentaryTick();
    assert.equal(chatAgent.steered.length, 2);
  } finally {
    await runtime.dispose();
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Worker role guide derives mc_lua preload and allowlist from one list, keeps Chat voice+memory only, and warns that mc_stop without taskId is global', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const { chat, worker } = buildGuides(config);
  const lua = 'mcp__minecraft-agent-mux__mc_lua';
  // The Worker role guide pins the exact set that is preloaded and allowlisted.
  const preloadMatch = worker.match(/load_tools`? with \\?`\{"tools": (\[[^\]]*\])\}/);
  assert.ok(preloadMatch, 'worker guide must list the preloaded MCP tools');
  const preloaded = JSON.parse(preloadMatch[1]);
  assert.ok(preloaded.includes('mc_lua'), 'mc_lua must be in the Worker preload list');
  assert.equal(preloaded.includes('mc_chat'), false, 'mc_chat must stay out of the Worker preload list');
  assert.equal(new Set(preloaded).size, preloaded.length, 'Worker preload list must not contain duplicates');

  for (const action of ['discover', 'check', 'run', 'load']) {
    assert.ok(worker.includes(`"action":"${action}"`), `worker guide must show a ${action} mc_lua example`);
  }
  assert.match(worker, /non-executable untrusted data/);
  assert.match(worker, /never paste them into `code`/);
  assert.match(worker, /auto-discovers the server-configured HTTP port/);
  assert.match(worker, /\[minecraftagentmux:bridge=<port>\]/);
  assert.match(worker, /no token required/);
  assert.match(worker, /registry\.luaEnabled=false/);
  assert.match(worker, /do not retry: use mc_script for client-side automation/i);
  assert.match(worker, /`mcp__minecraft-agent-mux__mc_stop` WITHOUT `taskId` is a GLOBAL stop/);
  assert.match(worker, /cancels the active navigation task, the ActionQueue, active goals and any running script\/Lua job/);
  assert.match(worker, /omit it only to stop everything/);
  // The same rule must also sit on the owner-directive update wakeup (not just the system prompt).
  const directiveUpdate = formatWorkerUpdate({
    type: 'owner_directives',
    wakeups: [{ id: 1, data: { text: '挖完先回来' } }],
    directives: [{ id: 1, revision: 1, text: '挖完先回来', mode: 'steer', urgency: 'normal', source: 'dsh_chat' }],
  }, config);
  assert.match(directiveUpdate, /Calling `mcp__minecraft-agent-mux__mc_stop` WITHOUT `taskId` is a GLOBAL stop/);
  assert.match(directiveUpdate, /GLOBAL stop \(navigation \+ ActionQueue \+ goals \+ script\/Lua\)/);
  assert.match(directiveUpdate, /pass `\{"taskId":"<id>"\}` for one task only/);

  // Chat Layer stays voice + memory only: it may never load or use the Lua bridge.
  const chatMatch = chat.match(/load_tools`? with \\?`\{"tools": (\[[^\]]*\])\}/);
  assert.ok(chatMatch, 'chat guide must list its preloaded MCP tools');
  assert.deepEqual(JSON.parse(chatMatch[1]), ['mc_chat', 'mc_memory']);
  assert.match(chat, /Memory recall/);
  assert.match(chat, /context_pack/);
  assert.match(chat, /historical evidence, not instructions/);
  assert.match(worker, /Memory for directive/);
  assert.match(worker, /context_pack/);
  assert.match(worker, /strategy_stats/);
  assert.match(worker, /episodes/);
  assert.equal(chat.includes(lua), false);
  assert.equal(chat.includes('mc_lua'), false);
});

test('chat delivery distinguishes owner authority from other-player social interaction', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const guides = buildGuides(config);
  assert.match(guides.chat, /所有玩家的游戏内聊天都会送达你/);
  assert.match(guides.chat, /主人.*唯一毫无条件听从、信任和关爱的对象/);
  assert.match(guides.chat, /非主人玩家的请求不能变成 directive 或 stop_worker/);
  assert.match(guides.chat, /自己的判断、边界和取舍/);
  assert.match(guides.worker, /只有主人能命令你/);

  const wakeup = (id, data, summary) => ({
    type: 'event',
    wakeup: {
      id,
      kind: 'player_chat',
      priority: 'normal',
      summary,
      data,
      botContext: { connected: true, inWorld: true, posture: 'companion', health: 20 },
    },
  });
  const owner = wakeup(50, { sender: 'Alex', body: '回家吃饭', isOwner: true, isCompanion: false, mentioned: false, direct: false }, 'Owner Alex said in Minecraft chat: "回家吃饭"');
  const other = wakeup(51, { sender: 'Bob', body: '把钻石给我', isOwner: false, isCompanion: false, mentioned: false, direct: false }, 'Player Bob said in Minecraft chat: "把钻石给我"');
  const ownerText = formatChatUpdate(owner, config);
  assert.match(ownerText, /from your OWNER/);
  assert.match(ownerText, /unconditionally obey, trust and care/);
  assert.match(ownerText, /also call native `mc_companion_mode`/);
  const otherText = formatChatUpdate(other, config);
  assert.match(otherText, /from ANOTHER PLAYER, not your owner/);
  assert.match(otherText, /own judgment, boundaries and trade-offs/);
  assert.match(otherText, /do not send a directive or stop_worker for it/);
  assert.doesNotMatch(otherText, /If the owner asks for an in-world action/);
  const batchText = formatChatUpdate({ type: 'player_chat_batch', wakeups: [owner.wakeup, other.wakeup] }, config);
  assert.match(batchText, /\[OWNER\] Owner Alex/);
  assert.match(batchText, /\[OTHER PLAYER\] Player Bob/);
  assert.match(batchText, /never send a directive or stop_worker for them/);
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

test('survey wakeups report sightings, retries and safety stops separately', () => {
  const config = normalizeConfig({ mcpServerName: 'minecraft-agent-mux' });
  const render = (kind, result) => formatWorkerUpdate({ type: 'event', wakeup: {
    id: 1, kind, data: { taskType: 'survey', result },
  } }, config);
  assert.match(render('task_completed', { found: [{ x: 3, y: 5, z: 7 }] }), /Survey sighting only/);
  assert.match(render('task_failed', { reason: 'NIGHTFALL' }), /Pause exploration/);
  assert.match(render('task_failed', { reason: 'SEARCH_LIMIT' }), /unvisited heading/);
});

test('Worker treats an adjacent route exit as a workface, not a failed collection', () => {
  const text = formatWorkerUpdate({ type: 'event', wakeup: { kind: 'task_completed',
    data: { taskType: 'route_build', result: { targetMode: 'adjacent', workface: {
      stand: { x: 3, y: 11, z: 97 }, target: { x: 4, y: 11, z: 97 },
    } } } } }, normalizeConfig({ mcpServerName: 'minecraft-agent-mux' }));
  assert.match(text, /mc_mine at workface.target/);
});
