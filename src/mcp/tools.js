/**
 * Unified MCP tool definitions. All tools work against the single active
 * McAgent session and return JSON (structuredContent + content[0].text).
 * Failures return isError:true with { ok:false, error:{ code, message, mode, backend, details } }.
 */
import { z } from 'zod';
import { toAgentError } from '../core/errors.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ACTION = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

// Inspired by mcpfabric's toolset profiles. Keep the full catalogue available,
// while letting small models see a focused surface without losing capabilities.
const TOOLSET_PROFILES = Object.freeze({
  // The preferred surface for small models and interactive agents. The old
  // catalogue remains available through all/build/admin and direct HTTP calls.
  assistant: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_events', 'mc_screenshot',
  ]),
  // Ultra-focused async companion surface: main agent orchestrates & yields.
  companion: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_chat', 'mc_events',
  ]),
  // Two-tier plugin Chat Layer surface: persona chat + non-destructive directive push + emergency stop.
  companion_chat: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_chat', 'mc_stop',
  ]),
  // Two-tier plugin Worker Layer surface: continuous async execution via mc_assist + directive/report bus.
  companion_worker: new Set([
    'mc_status', 'mc_companion', 'mc_assist', 'mc_stop', 'mc_events', 'mc_screenshot',
  ]),
  play: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_chat', 'mc_move', 'mc_look', 'mc_interact', 'mc_click', 'mc_wait', 'mc_logs',
    'mc_goto', 'mc_follow', 'mc_stop', 'mc_path', 'mc_world', 'mc_waypoint',
    'mc_craft', 'mc_container', 'mc_inventory', 'mc_smelt', 'mc_recipes', 'mc_events', 'mc_script',
  ]),
  build: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_assist', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_world', 'mc_goto', 'mc_mine', 'mc_stop', 'mc_path', 'mc_nav_config', 'mc_nav_action',
    'mc_interact', 'mc_inventory', 'mc_craft', 'mc_container', 'mc_smelt', 'mc_recipes', 'mc_waypoint', 'mc_build', 'mc_memory', 'mc_events', 'mc_script', 'mc_custom_tool',
  ]),
  admin: new Set([
    'mc_status', 'mc_probe', 'mc_connect', 'mc_disconnect', 'mc_adapters', 'mc_cache',
    'mc_state', 'mc_observe', 'mc_screen', 'mc_world', 'mc_chat', 'mc_events', 'mc_logs',
    'mc_game_command', 'mc_backend_raw',
  ]),
  compact: new Set([
    'mc_status', 'mc_connect', 'mc_disconnect', 'mc_companion', 'mc_assist', 'mc_state', 'mc_observe', 'mc_screen', 'mc_screenshot',
    'mc_chat', 'mc_move', 'mc_look', 'mc_interact', 'mc_wait', 'mc_goto', 'mc_mine', 'mc_stop', 'mc_path',
    'mc_world', 'mc_craft', 'mc_container', 'mc_inventory', 'mc_smelt', 'mc_recipes', 'mc_waypoint',
    'mc_queue', 'mc_sequence', 'mc_events', 'mc_idle', 'mc_script', 'mc_obtain', 'mc_logs',
  ]),
});

function resolveToolset(raw = process.env.MC_AGENT_TOOLSETS || 'all') {
  const names = String(raw).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!names.length || names.includes('all')) return { name: 'all', allowed: null };
  const allowed = new Set();
  for (const name of names) {
    const profile = TOOLSET_PROFILES[name];
    if (profile) for (const tool of profile) allowed.add(tool);
  }
  if (names.includes('readonly')) {
    // Read-only is a modifier. The catalogue annotation is evaluated when the
    // registration is attempted, so the wrapper below filters it precisely.
    return { name: names.join(','), allowed, readOnlyOnly: true };
  }
  return { name: names.join(','), allowed };
}

function stripBase64(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripBase64);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'base64') continue;
    out[k] = v && typeof v === 'object' ? stripBase64(v) : v;
  }
  return out;
}

function jsonResult(result) {
  const safe = stripBase64(result);
  return {
    content: [{ type: 'text', text: JSON.stringify(safe) }],
    structuredContent: safe,
  };
}

/**
 * Navigation tasks always return the full structured payload (taskId, state,
 * progress, result, error.reason) AND set MCP isError when the task ended in
 * failed/cancelled state (payload.ok === false), matching the repo convention
 * for failed actions (mc_interact etc.) while keeping the task metadata.
 */
function navResult(result) {
  const res = jsonResult(result);
  if (result && result.ok === false) res.isError = true;
  return res;
}

function errorResult(err, agent) {
  const e = toAgentError(err);
  const ctx = {};
  if (e.mode) ctx.mode = e.mode;
  if (e.backend) ctx.backend = e.backend;
  if (!ctx.mode && agent?.session?.mode) ctx.mode = agent.session.mode;
  if (!ctx.backend && agent?.session?.backend) ctx.backend = agent.session.backend;
  if (!ctx.mode && e.code === 'NOT_CONNECTED') ctx.mode = null;
  const payload = e.toJSON(ctx);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function wrap(agent, fn) {
  return async (args) => {
    try {
      return await fn(args ?? {});
    } catch (err) {
      if (!(err?.code && err?.name === 'AgentError')) {
        agent.logger.error('tool handler error', err?.stack || String(err));
      }
      return errorResult(err, agent);
    }
  };
}

function summarizeToolArgs(name, args) {
  if (!args || typeof args !== 'object') return undefined;
  const keys = Object.keys(args);
  if (!keys.length) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'code' && typeof v === 'string') {
      out.codeLength = v.length;
    } else if (k === 'steps' && Array.isArray(v)) {
      out.stepsCount = v.length;
      out.stepTools = v.slice(0, 8).map((s) => s?.tool).filter(Boolean);
    } else if (typeof v === 'string' && v.length > 120) {
      out[k] = `${v.slice(0, 120)}...`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function registerTools(rawServer, agent) {
  const toolset = resolveToolset(agent.config?.toolsets || process.env.MC_AGENT_TOOLSETS || 'all');
  agent.logger?.info?.(`MCP toolset=${toolset.name}${toolset.allowed ? ` (${toolset.allowed.size} tools before filters)` : ''}`);
  const server = {
    registerTool(name, meta, handler) {
      if (toolset.allowed && !toolset.allowed.has(name)) return;
      if (toolset.readOnlyOnly && meta?.annotations?.readOnlyHint !== true) return;
      return rawServer.registerTool(name, meta, async (args) => {
        const t0 = Date.now();
        const summary = summarizeToolArgs(name, args);
        agent.logger.info(`mcp tool call ${name}`, summary);
        const res = await handler(args);
        const ms = Date.now() - t0;
        const status = res?.isError ? `error:${res?.structuredContent?.error?.code || 'ERR'}` : 'ok';
        agent.logger.info(`mcp tool done ${name} -> ${status} (${ms}ms)`);
        // Piggyback unacked owner directives onto non-error tool responses so a
        // mid-turn Worker sees new steering instructions immediately without
        // force-stopping the active task. Zero overhead when no directives are pending.
        if (!res?.isError && res?.structuredContent && typeof res.structuredContent === 'object' && !Array.isArray(res.structuredContent)) {
          const skipPiggyback = name === 'mc_companion' && ['brief', 'directives', 'send_directive', 'steer', 'ack_directive', 'guide'].includes(String(args?.action || 'brief').toLowerCase());
          const pending = !skipPiggyback ? agent.companion?.pendingDirectivesSummary?.(5) : null;
          if (pending) {
            const enriched = { ...res.structuredContent, _pendingDirectives: pending };
            res.structuredContent = enriched;
            res.content = [{ type: 'text', text: JSON.stringify(enriched) }];
          }
        }
        return res;
      });
    },
  };
  /* ----------------------------- lifecycle ------------------------------ */

  server.registerTool(
    'mc_status',
    {
      title: 'Unified Minecraft Agent status',
      description:
        'Status of the unified agent: active session (mode/backend/adapter/host/port), in-world state and capabilities, live idle mode status (enabled/active/preset/state), the adapter registry, the per-server routing cache and HeadlessMC availability. Works also when idle. Use this first.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.dispatch('status'))),
  );

  server.registerTool(
    'mc_companion',
    {
      title: 'Non-blocking async companion orchestrator, directive mailbox & wakeup hub',
      description:
        'Primary interface for Companion Mode (single-agent OR two-tier Chat Layer + Worker Layer). Keeps the main Chat Agent free and responsive while the Worker/runtime executes continuously. ' +
        'Actions: ' +
        '"enable" / "configure" / "disable" (bind owner/companions, set posture & chatPolicy), ' +
        '"brief" (compact token-efficient snapshot of bot state, posture, goal/queue, pendingDirectives, recentReports, and unacked wakeups — optionally scoped by audience="chat"|"worker"), ' +
        '"send_directive" (Chat -> Worker: fast, non-destructive instruction/update written to Directive Mailbox without force-stopping the active task; turns idle mode off and disables auto-restore; Worker model decides whether to append/replace_pending/pause or explicitly force-stop, and may explicitly re-enable an idle preset later), ' +
        '"directives" / "ack_directive" (Worker reads & acknowledges handled directives with resolution + optional reportSummary), ' +
        '"report" / "reports" (Worker -> Chat: publish concise milestone/blocker report routed to audience="chat"), ' +
        '"dispatch" (guaranteed non-blocking waitMs=0 launch of goal/queue/obtain/mine/craft/build/goto/follow/posture/chat), ' +
        '"update" (hot-edit running plan: append/prepend/replace_pending/pause/resume/cancel/switch_posture/stop_all), ' +
        '"wakeups" / "ack" (read & acknowledge audience-filtered wakeups; in-game player_chat routes directly to audience="chat"), ' +
        '"subscribe" / "unsubscribe" / "subscriptions" (filtered wakeup webhooks with optional audience="chat"|"worker"|"all"), ' +
        '"guide" (return the async companion guide). ' +
        'RULE: Never poll or wait in loops; orchestrate and yield immediately.',
      inputSchema: {
        action: z.enum([
          'status', 'brief', 'enable', 'disable', 'configure',
          'send_directive', 'steer', 'directives', 'ack_directive', 'report', 'reports',
          'dispatch', 'update', 'wakeups', 'ack', 'subscribe', 'unsubscribe', 'subscriptions', 'guide',
        ]).optional().describe('Companion action (default "brief")'),
        audience: z.enum(['chat', 'worker', 'all']).optional().describe('Filter wakeups/brief/webhooks by target layer (chat | worker | all). In-game player_chat & worker_report route to "chat"; owner_directive & tactical execution events route to "worker".'),
        owner: z.string().nullable().optional().describe('Primary player username to accompany and prioritize in chat/follow'),
        companions: z.array(z.string()).optional().describe('Additional co-player usernames whose chat wakes the Chat Layer'),
        posture: z.enum(['companion', 'bodyguard', 'camp_caretaker', 'survival_chill', 'gatherer', 'explorer', 'statue_safe', 'off']).optional().describe('Autonomous idle posture preset (model-controlled; automatically set to bodyguard on tracked player join, set to off after a directive)'),
        autoResumePosture: z.boolean().optional().describe('Automatically restore the configured posture on backend rebind (default true; disabled by a player directive until explicitly re-enabled or the player rejoins)'),
        inactivityWakeupMs: z.number().int().min(0).max(86400000).optional().describe('Wake the Worker model once when ambient idle is off and no activity occurred for this long (default 3 minutes; 0 disables)'),
        chatPolicy: z.enum(['owner_or_mention', 'players', 'mentions_only', 'all', 'off']).optional().describe('Which in-game chat messages generate wakeups'),
        minWakeupPriority: z.enum(['urgent', 'normal', 'low']).optional().describe('Minimum wakeup priority for MCP notifications/filters'),
        dangerHealthThreshold: z.number().int().min(1).max(18).optional().describe('HP threshold for danger_critical wakeups (default 8)'),
        coalesceWindowMs: z.number().int().min(0).max(60000).optional().describe('Deduplication window in ms for repeated events'),
        notifyMcp: z.boolean().optional().describe('Push MCP logging notifications on wakeups (default true)'),
        stopIdle: z.boolean().optional().describe('For disable: also turn off IdleController immediately'),
        text: z.string().optional().describe('For send_directive: concise owner instruction or plan update for the Worker (non-destructive)'),
        mode: z.enum(['steer', 'append', 'replace_pending', 'urgent_hint']).optional().describe('For send_directive: advisory steering mode (default "steer"; never auto-kills running tasks)'),
        urgency: z.enum(['normal', 'high', 'immediate']).optional().describe('For send_directive: wakeup urgency hint for Worker (default "normal")'),
        source: z.string().optional().describe('For send_directive: origin label (e.g. "harness_chat", "minecraft_chat")'),
        metadata: z.record(z.string(), z.any()).optional().describe('Optional structured metadata attached to a directive'),
        pendingOnly: z.boolean().optional().describe('For directives / update(cancel): filter only pending directives or clear only pending queue steps'),
        status: z.string().optional().describe('For ack_directive (accepted|applied|deferred|superseded|rejected) or report (update|milestone|blocked|completed)'),
        resolution: z.string().optional().describe('For ack_directive: how the Worker handled the directive (e.g. appended, replaced_pending, paused, force_stopped, continued)'),
        note: z.string().optional().describe('For ack_directive: optional short note'),
        reportSummary: z.string().optional().describe('For ack_directive: optional 1-line summary automatically emitted as a worker_report to Chat'),
        summary: z.string().optional().describe('For report: concise milestone/blocker update sent from Worker to Chat'),
        priority: z.enum(['urgent', 'normal', 'low']).optional().describe('For report: report priority'),
        directiveId: z.number().int().min(1).optional().describe('For report: optional related directive id'),
        goalId: z.string().optional().describe('For report: optional related goal id'),
        needsOwnerInput: z.boolean().optional().describe('For report: set true when Worker is blocked and needs an owner decision via Chat'),
        data: z.record(z.string(), z.any()).optional().describe('For report: optional structured payload'),
        directive: z.enum(['goal', 'queue', 'obtain', 'mine', 'craft', 'build', 'goto', 'follow', 'posture', 'chat']).optional().describe('For dispatch: async directive kind (auto-inferred if omitted)'),
        goal: z.string().optional().describe('For dispatch(goal): high-level goal string'),
        item: z.string().optional().describe('For dispatch(obtain|craft): item name'),
        count: z.number().int().min(1).max(2304).optional(),
        block: z.string().optional(),
        blocks: z.union([z.array(z.string()), z.array(z.record(z.string(), z.any()))]).optional(),
        preset: z.string().optional().describe('For dispatch(build|posture): structure preset or idle posture preset'),
        blueprint: z.record(z.string(), z.any()).optional(),
        steps: z.array(z.record(z.string(), z.any())).optional().describe('For dispatch(queue) or update(append|prepend|replace_pending)'),
        step: z.record(z.string(), z.any()).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        waypoint: z.string().optional(),
        target: z.string().optional(),
        message: z.string().optional().describe('For dispatch(chat): chat message'),
        announce: z.string().optional().describe('Optional short in-game chat message sent immediately when dispatching or updating'),
        params: z.record(z.string(), z.any()).optional().describe('Extra directive parameters forwarded to the underlying async skill'),
        operation: z.enum(['append', 'prepend', 'replace_pending', 'pause', 'resume', 'cancel', 'switch_posture', 'stop_all']).optional().describe('For update: hot-edit operation on running plan'),
        reason: z.string().optional(),
        sinceId: z.number().int().min(0).optional().describe('For wakeups/directives/reports: cursor id'),
        unackedOnly: z.boolean().optional().describe('For wakeups: return only unacknowledged wakeups'),
        minPriority: z.enum(['urgent', 'normal', 'low']).optional().describe('For wakeups/subscribe: minimum priority filter'),
        kinds: z.union([z.string(), z.array(z.string())]).optional().describe('For wakeups/subscribe: filter wakeup kinds'),
        limit: z.number().int().min(1).max(200).optional(),
        wakeupLimit: z.number().int().min(1).max(50).optional().describe('For brief: max wakeups included'),
        includeAcked: z.boolean().optional().describe('For brief: include already acknowledged wakeups'),
        upToId: z.number().int().min(0).optional().describe('For ack / ack_directive: acknowledge all items with id <= upToId'),
        ids: z.array(z.number().int().min(1)).optional().describe('For ack: specific wakeup ids to acknowledge'),
        all: z.boolean().optional().describe('For ack / ack_directive: acknowledge all pending items'),
        url: z.string().optional().describe('For subscribe: http(s):// webhook URL'),
        format: z.enum(['envelope', 'prompt']).optional().describe('For subscribe: webhook payload format (envelope | prompt)'),
        secret: z.string().optional().describe('For subscribe: optional HMAC-SHA256 signing secret'),
        id: z.union([z.string(), z.number().int().min(1)]).optional().describe('For subscribe/unsubscribe (webhook id) or ack_directive (directive id)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('companion', args))),
  );

  server.registerTool(
    'mc_assist',
    {
      title: 'High-level Minecraft assistant',
      description:
        'Preferred small-model entry. Use one command for one intent and put command-specific fields inside args. Commands are system, observe, navigate, collect, craft, storage, inventory, build, interact, survive, task, memory, chat, screen, companion and stop. For non-blocking companion play, prefer command="companion" (enable/brief/dispatch/update/ack) and yield your turn immediately instead of polling. Mining/collect automatically builds a safe re-traversable 45-degree ramp or spiral-staircase access route to buried targets and returns NO_SAFE_ROUTE instead of digging a vertical shaft; navigate route_build/route_plan are available through action="nav_action". Examples: {command:"companion",args:{action:"dispatch",item:"iron_pickaxe",announce:"我去帮你做一把铁镐！"}}, {command:"observe",args:{radius:4}}, {command:"collect",args:{block:"coal_ore",count:8,waitMs:0}}, {command:"navigate",args:{action:"nav_action",subAction:"route_plan",depth:8,shape:"spiral"}}, {command:"task",args:{action:"start",goal:"obtain 1 iron_pickaxe"}}.',
      inputSchema: {
        command: z.enum(['system', 'observe', 'navigate', 'collect', 'craft', 'storage', 'inventory', 'build', 'interact', 'survive', 'task', 'memory', 'chat', 'screen', 'companion', 'stop']),
        args: z.record(z.string(), z.any()).optional().describe('Command-specific arguments. Keep this an object.'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('assist', args))),
  );

  server.registerTool(
    'mc_probe',
    {
      title: 'Probe a server and explain the mode decision',
      description:
        'Runs Server List Ping (version/protocol/MOTD/isModded/forgeData), classifies the server family (vanilla/Paper/Youer/NeoForge/Forge/Fabric) and performs a short real Mineflayer login probe. Returns evidence and the routing decision (mineflayer / adapted:<id> / headlessmc) with the reason, WITHOUT keeping a connection. Honours manual mode overrides.',
      inputSchema: {
        host: z.string().optional().describe('Server host, e.g. 127.0.0.1'),
        port: z.number().int().min(1).max(65535).optional().describe('Server port (default 25565)'),
        hostPort: z.string().optional().describe('Alternative to host/port: "host:port"'),
        mode: z.string().optional().describe('Requested mode: auto | mineflayer | adapted:<id> | headlessmc (default: per-server config or auto)'),
        version: z.string().optional().describe('Minecraft version override (default: derived from ping)'),
        username: z.string().optional(),
        auth: z.enum(['offline', 'microsoft']).optional(),
        pingTimeoutMs: z.number().int().min(100).max(120000).optional(),
        probeTimeoutMs: z.number().int().min(1000).max(120000).optional(),
        forceProbe: z.boolean().optional(),
        loginProbe: z.boolean().optional().describe('Set false to skip the real protocol login probe (ping only)'),
        useCache: z.boolean().optional().describe('Return a fresh cached auto decision if available instead of probing again'),
        ignoreExpiry: z.boolean().optional(),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('probe', args))),
  );

  server.registerTool(
    'mc_connect',
    {
      title: 'Connect to a Minecraft server (smart mode routing)',
      description:
        'Connects to host:port and keeps the session alive across turns. If already connected in-world to the same server/username/mode, reuses the existing live session (reused:true) without kicking or rejoining unless reconnect=true. mode=auto (default) probes the server and routes automatically between mineflayer, adapted:<id>, and headlessmc. Do NOT call mc_disconnect after every task — stay connected while playing.',
      inputSchema: {
        host: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        hostPort: z.string().optional().describe('Alternative to host/port: "host:port"'),
        mode: z.string().optional().describe('auto (default) | mineflayer | adapted:<name> | headlessmc'),
        username: z.string().optional().describe('Player name for offline servers (default AgentBot)'),
        version: z.string().optional().describe('Minecraft version override (default: derived from ping)'),
        auth: z.enum(['offline', 'microsoft']).optional().describe('Mineflayer auth mode (only offline is verified locally)'),
        reconnect: z.boolean().optional().describe('Set true to force disconnecting and reconnecting even if already connected to the same server'),
        forceProbe: z.boolean().optional().describe('Ignore the cached detection result and probe again'),
        useCache: z.boolean().optional().describe('Set false to bypass the cached auto decision'),
        loginProbe: z.boolean().optional(),
        pingTimeoutMs: z.number().int().min(100).max(120000).optional(),
        spawnWaitMs: z.number().int().min(1000).max(120000).optional(),
        ignoreExpiry: z.boolean().optional(),
        probeTimeoutMs: z.number().int().min(1000).max(120000).optional(),
        timeoutMs: z.number().int().min(5000).max(660000).optional(),
        clientMods: z.array(z.string()).optional().describe('Extra client mod jar paths copied into the HeadlessMC profile mods folder (headlessmc mode only)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('connect', args))),
  );

  server.registerTool(
    'mc_disconnect',
    {
      title: 'Disconnect / stop the active session (only when leaving the game)',
      description:
        'IMPORTANT: Do NOT call mc_disconnect at the end of a turn or after finishing a task! Keep the bot connected in-world so subsequent turns continue seamlessly without leaving and rejoining the server. ONLY call mc_disconnect when the user explicitly asks to leave/disconnect from the server, switch servers manually, or stop the client.',
      inputSchema: {
        keepClient: z.boolean().optional().describe('headlessmc only: keep the real client running (disconnect from the server only)'),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('disconnect', { keepClient: !!args.keepClient }))),
  );

  server.registerTool(
    'mc_adapters',
    {
      title: 'List selectable modes and registered server adapters',
      description: 'Lists the unified mode vocabulary (auto/mineflayer/adapted:<id>/headlessmc) and every registered protocol-bot adapter (id, detection rule, backend, hooks).',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.dispatch('adapters'))),
  );

  server.registerTool(
    'mc_cache',
    {
      title: 'Inspect or clear the per-server detection cache',
      description: 'Returns cached per-server detection results (mode, reason, evidence, probe summary, expiry). Pass clear=true to empty the cache.',
      inputSchema: {
        clear: z.boolean().optional().describe('Clear all cached server entries before returning'),
        action: z.enum(['list', 'clear']).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('cache', args))),
  );

  /* ---------------------------- observation ----------------------------- */

  server.registerTool(
    'mc_state',
    {
      title: 'Player and world state (unified)',
      description: 'Unified player & world state across protocol and real-client modes: position, blockPosition, yawDeg/pitchDeg, health/food/oxygen/XP, game (gameMode/dimension/difficulty), time, weather, heldItem, quickBarSlot, players.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.dispatch('state'))),
  );

  server.registerTool(
    'mc_observe',
    {
      title: 'Composite observation snapshot (unified)',
      description:
        'Unified one-call world observation across all modes: state + nearbyBlocks (counts & nearest coordinates) + nearbyEntities + inventory + recent chat. In headlessmc mode, optionally pass includeRender=true to also capture HUD/GUI renderedText.',
      inputSchema: {
        radius: z.number().int().min(2).max(16).optional().describe('Block scan radius (default 8)'),
        blockRadius: z.number().int().min(2).max(16).optional().describe('Alias of radius'),
        entityRadius: z.number().int().min(1).max(64).optional().describe('Entity scan radius (default 16)'),
        includeBlocks: z.boolean().optional(),
        includeEntities: z.boolean().optional(),
        includeInventory: z.boolean().optional(),
        chatLimit: z.number().int().min(0).max(50).optional(),
        includeRender: z.boolean().optional().describe('headlessmc optional: capture rendered on-screen text (default false when client bridge is active)'),
        renderMs: z.number().int().min(50).max(2000).optional().describe('headlessmc: render capture window in ms (default 250)'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('observe', args))),
  );

  server.registerTool(
    'mc_screen',
    {
      title: 'Current screen / open container (unified)',
      description:
        'Unified open container & GUI view across all modes: returns open, screen/menuType, title, containerSlotCount, slots (with isPlayerSlot & item), carried item, plus GUI elements[] when in headlessmc mode.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.dispatch('screen'))),
  );

  server.registerTool(
    'mc_screenshot',
    {
      title: 'Capture a screenshot (backend-dependent)',
      description:
        'Attempts a PNG screenshot. headlessmc: tries HMC-Specifics `screenshot`; HeadlessMC runs with LWJGL rendering patched out, so this normally returns a structured UNSUPPORTED_BY_MODE error with guidance (use mc_screen + mc_observe renderedText). mineflayer/adapted: always returns UNSUPPORTED_BY_MODE because protocol bots have no renderer. Never crashes; returns { isError:true, error:{ code:"UNSUPPORTED_BY_MODE", ... } }.',
      inputSchema: {
        save: z.boolean().optional().describe('Save under run/screenshots (default true when available)'),
        name: z.string().optional().describe('File name (e.g. shot.png)'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => {
      const res = await agent.dispatch('screenshot', args);
      if (res && res.base64) {
        const meta = stripBase64(res);
        return {
          content: [
            { type: 'text', text: JSON.stringify(meta) },
            { type: 'image', mimeType: 'image/png', data: res.base64 },
          ],
          structuredContent: meta,
        };
      }
      return jsonResult(res);
    }),
  );

  /* ------------------------------ actions ------------------------------- */

  server.registerTool(
    'mc_chat',
    {
      title: 'Send chat or a /command',
      description:
        'Sends a chat message, or a server command when the message starts with "/". Works in every mode (mineflayer bot.chat / headlessmc HMC-Specifics chat). Automatically blocks encoding-corrupted ???/U+FFFD messages unless force=true, and accepts messageBase64 for lossless UTF-8 transport from legacy shells.',
      inputSchema: {
        message: z.string().min(1).max(256).optional().describe('Chat message or /command (max 256 chars, single line)'),
        messageBase64: z.string().min(1).max(1024).optional().describe('Optional UTF-8 base64-encoded chat message (immune to Windows shell encoding bugs)'),
        force: z.boolean().optional().describe('Bypass garbled-chat question-mark guard if sending many "?" intentionally'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('chat', args))),
  );

  server.registerTool(
    'mc_move',
    {
      title: 'Move (backend-dependent)',
      description:
        'Moves for ticks/durationMs. mineflayer/adapted: real physics controls (forward/back, strafe left/right, jump, sprint, sneak) and returns position delta. headlessmc: holds the matching keyboard keys (w/s/a/d/space/leftcontrol/leftshift) through HMC-Specifics `key` commands and returns the position delta measured from get_state metrics.',
      inputSchema: {
        forward: z.number().min(-1).max(1).optional().describe('1 = forward, -1 = backward'),
        strafe: z.number().min(-1).max(1).optional().describe('1 = left, -1 = right'),
        jump: z.boolean().optional(),
        sprint: z.boolean().optional(),
        sneak: z.boolean().optional(),
        allowWater: z.boolean().optional().describe('Allow swimming through water. Default false stops movement on water contact.'),
        ticks: z.number().int().min(1).max(1200).optional().describe('Duration in game ticks (20 ticks = 1s)'),
        durationMs: z.number().int().min(50).max(60000).optional().describe('Duration in milliseconds (alternative to ticks)'),
        yaw: z.number().optional().describe('Minecraft yaw before moving (0 south, 90 west)'),
        pitch: z.number().optional().describe('Minecraft pitch before moving (-90 up, 90 down)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('move', args))),
  );

  server.registerTool(
    'mc_look',
    {
      title: 'Change view direction (unified)',
      description: 'Turns the player to yaw/pitch (degrees) or towards x,y,z. Works identically in mineflayer/adapted and headlessmc (via client bridge).',
      inputSchema: {
        yaw: z.number().optional(),
        pitch: z.number().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('look', args))),
  );

  server.registerTool(
    'mc_interact',
    {
      title: 'Interact with the world (unified)',
      description:
        'Unified low-level world interaction across both protocol and real-client modes. action=use_item (holdTicks, offhand) | use_block (x,y,z,face) | dig_block/break_block (x,y,z,timeoutMs) | place_block (x,y,z,face) | attack_entity (entityId or type/name, radius) | switch_hotbar (slot 0-8) | equip (item/slot, destination) | respawn | drop_item (all or count for an exact item count).',
      inputSchema: {
        action: z.enum(['use_item', 'use_block', 'dig_block', 'break_block', 'place_block', 'attack_entity', 'switch_hotbar', 'equip', 'respawn', 'drop_item']),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        face: z.enum(['up', 'down', 'north', 'south', 'east', 'west']).optional(),
        facing: z.enum(['north', 'south', 'east', 'west']).optional().describe('For place_block: desired block orientation, verified after placement'),
        entityId: z.number().int().optional(),
        type: z.string().optional().describe('Entity type/name to search, e.g. pig or zombie'),
        name: z.string().optional(),
        radius: z.number().min(1).max(32).optional(),
        slot: z.number().int().min(0).max(45).optional(),
        item: z.string().optional().describe('For equip: item name (e.g. iron_pickaxe)'),
        destination: z.enum(['hand', 'offhand', 'head', 'torso', 'legs', 'feet']).optional().describe('For equip: destination slot'),
        all: z.boolean().optional().describe('For drop_item: drop the whole held stack when count is omitted'),
        count: z.number().int().min(1).max(2304).optional().describe('For drop_item: exact number of items to drop (takes precedence over all)'),
        holdTicks: z.number().int().min(0).max(600).optional(),
        offhand: z.boolean().optional(),
        timeoutMs: z.number().int().min(500).max(60000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('interact', args))),
  );

  /* --------------------------- GUI / container click -------------------- */

  server.registerTool(
    'mc_click',
    {
      title: 'Click a container/inventory slot (unified) or GUI element',
      description:
        'Unified slot clicking across all modes: pass slot + mode (left/right/shift/quick_move/number_key/swap/throw) to click any inventory or container slot. In headlessmc mode, can also pass elementId to click a native GUI button.',
      inputSchema: {
        slot: z.number().int().min(0).optional().describe('Inventory/container slot index (works in all modes)'),
        elementId: z.number().int().optional().describe('headlessmc GUI widget id from mc_screen elements[].id'),
        id: z.number().int().optional().describe('Alias of elementId'),
        button: z.number().int().min(0).max(8).optional().describe('0 = left, 1 = right, 0..8 for swap/number_key'),
        mode: z.enum(['left', 'right', 'shift', 'quick_move', 'number_key', 'swap', 'throw']).optional().describe('Container slot click mode'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('click', args))),
  );

  server.registerTool(
    'mc_set_text',
    {
      title: 'Set a GUI text field (headlessmc)',
      description: 'Sets the text of a text field of the current screen by elementId (from mc_screen). headlessmc only; mineflayer/adapted returns UNSUPPORTED_BY_MODE.',
      inputSchema: {
        elementId: z.number().int().optional(),
        id: z.number().int().optional().describe('Alias of elementId'),
        text: z.string(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('set_text', args))),
  );

  server.registerTool(
    'mc_press_key',
    {
      title: 'Press a key in the real client (headlessmc)',
      description: 'Presses a key in the real HeadlessMC client through HMC-Specifics `key` (e.g. "escape", "enter", "key w -indefinite", "key w -release"). headlessmc only; mineflayer/adapted returns UNSUPPORTED_BY_MODE.',
      inputSchema: { key: z.string().min(1) },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('press_key', args))),
  );

  server.registerTool(
    'mc_game_command',
    {
      title: 'Run a raw in-game command (headlessmc)',
      description: 'Runs any HMC-Specifics command inside the real client via headlessmc-mcp game_command, e.g. "metrics tps ping", "render 200 -t", "respawn now", "key w -indefinite", "help", "screenshot". Returns raw output and parsed JSON when possible. headlessmc only.',
      inputSchema: {
        command: z.string().min(1),
        timeoutSeconds: z.number().int().min(1).max(300).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('game_command', args))),
  );

  server.registerTool(
    'mc_wait',
    {
      title: 'Wait',
      description: 'Waits for the given ms or ticks (20 ticks = 1s) and returns the fresh state. AVOID using mc_wait to wait for background tasks or poll in Companion Mode — dispatch asynchronously via mc_companion(action="dispatch") and yield your turn instead.',
      inputSchema: {
        ms: z.number().int().min(1).max(120000).optional(),
        ticks: z.number().int().min(1).max(1200).optional(),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('wait', args))),
  );

  server.registerTool(
    'mc_logs',
    {
      title: 'Logs (chat / instance log)',
      description:
        'mineflayer/adapted: recent chat/server messages captured by the bot. headlessmc: latest lines of the real client log via headlessmc-mcp instance_log (+ headlessmc-mcp stderr tail). Optional regex filter (headlessmc).',
      inputSchema: {
        lines: z.number().int().min(1).max(500).optional().describe('How many lines (default 50-80)'),
        filter: z.string().optional().describe('headlessmc: regex filter for instance_log'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('logs', args))),
  );

  /* --------------------------- navigation (Baritone-grade) ------------------ */

  server.registerTool(
    'mc_goto',
    {
      title: 'Go to coordinates / block / waypoint / entity (unified Baritone-grade)',
      description:
        'Unified Baritone-grade pathfinding across all modes (digging, bridging, pillaring, parkour, hazard avoidance, stuck/danger guards). Supports: x,y,z or x,z coordinates, y-only level (goal="y"), nearest block type (block="crafting_table"), saved waypoint name (waypoint="home"), player/entity (target/player/entityId/type), or fleeing away (goal="invert", distance). Starts a background task (taskId) and waits up to waitMs. Cancel with mc_stop, inspect with mc_path, tune with mc_nav_config.',
      inputSchema: {
        x: z.number().optional().describe('Target X (block coordinate)'),
        y: z.number().optional().describe('Target Y (optional; can be passed alone with goal="y")'),
        z: z.number().optional().describe('Target Z (block coordinate)'),
        block: z.string().optional().describe('Walk to nearest block of this type, e.g. "crafting_table", "chest", "oak_log"'),
        waypoint: z.string().optional().describe('Saved waypoint name (from mc_waypoint)'),
        target: z.string().optional().describe('Player name or entity name to walk near'),
        player: z.string().optional().describe('Alias of target'),
        entityId: z.number().int().optional().describe('Entity id to walk near'),
        type: z.string().optional().describe('Entity type (e.g. cow, villager)'),
        range: z.number().min(0).max(32).optional().describe('Arrival tolerance in blocks'),
        distance: z.number().min(1).max(64).optional().describe('For goal="invert": flee distance in blocks'),
        radius: z.number().min(2).max(128).optional().describe('For block search: search radius (default 48)'),
        goal: z.enum(['near', 'xz', 'block', 'y', 'invert']).optional().describe('Goal type: near, xz, block, y (elevation), invert (flee away)'),
        timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Task timeout (default 180000ms)'),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('How long this tool call waits before returning state="running"'),
        stuckMs: z.number().int().min(2000).max(300000).optional().describe('No-movement threshold before stuck recovery/failure'),
        allowBreak: z.boolean().optional().describe('Allow pathfinding to dig blocks. Set false for read-only movement.'),
        allowPlace: z.boolean().optional().describe('Allow pathfinding to place temporary blocks. Set false for interaction approaches.'),
        progressive: z.boolean().optional().describe('When a distant target is in unloaded chunks, walk short segments to warm the route before the final path.'),
        progressiveStep: z.number().int().min(8).max(32).optional().describe('Horizontal distance of each progressive warmup segment.'),
        progressiveThreshold: z.number().int().min(8).max(64).optional().describe('Stop warmup when this many horizontal blocks remain.'),
        progressiveMaxSteps: z.number().int().min(1).max(64).optional(),
        progressiveSegmentTimeoutMs: z.number().int().min(3000).max(30000).optional(),
        hazardDetourRadius: z.number().int().min(4).max(16).optional().describe('Horizontal radius used for a short detour around a detected hazard.'),
        hazardDetourTimeoutMs: z.number().int().min(4000).max(30000).optional(),
        scaffoldMin: z.number().int().min(0).max(128).optional(),
        scaffoldBudgetMs: z.number().int().min(0).max(30000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => navResult(await agent.dispatch('goto', args))),
  );

  server.registerTool(
    'mc_mine',
    {
      title: 'Mine blocks: type / coordinates / region / count (unified Baritone-grade)',
      description:
        'Unified Baritone-grade mining across all modes: specify block name(s), a specific x,y,z block, or a 3D from/to region. count defaults to delta semantics (mine N additional blocks/items; set countMode="total" for total inventory target, or count=0/all=true to mine all found). Auto-equips best tool, avoids lava hazards, and collects drops. Buried targets are reached by a validated, re-traversable 45-degree ramp or spiral-staircase access route; implicit free-digging/1x1 vertical shafts are refused with NO_SAFE_ROUTE instead of being attempted.',
      inputSchema: {
        block: z.union([z.string(), z.array(z.string())]).optional().describe('Block name(s): "oak_log" or ["stone","coal_ore"]'),
        blocks: z.union([z.string(), z.array(z.string())]).optional().describe('Alias of block'),
        x: z.number().optional().describe('Specific block X'),
        y: z.number().optional().describe('Specific block Y'),
        z: z.number().optional().describe('Specific block Z'),
        from: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('Region min corner'),
        to: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('Region max corner'),
        count: z.number().int().min(0).max(512).optional().describe('Number of blocks to mine (default 1; 0 = all up to max)'),
        countMode: z.enum(['delta', 'total']).optional().describe('delta (default: mine N more) | total (target total inventory count)'),
        max: z.number().int().min(1).max(512).optional().describe('Cap when count=0/all=true (default 64)'),
        radius: z.number().min(2).max(128).optional().describe('Block search radius (default 32)'),
        all: z.boolean().optional().describe('Mine all matching blocks up to max'),
        collect: z.boolean().optional().describe('Walk to dropped items (default true)'),
        legitMine: z.boolean().optional().describe('Only mine exposed/visible blocks'),
        allowPlace: z.boolean().optional().describe('Allow temporary path scaffolding. Set false to preserve terrain while mining.'),
        routeShape: z.enum(['auto', 'ramp', 'spiral']).optional().describe('Access route shape: auto (default; picks safe ramp/spiral), ramp (45-degree descending stair), spiral (3x3 spiral staircase around a preserved centre pillar)'),
        routeWidth: z.number().int().min(1).max(3).optional().describe('Ramp/drift tread width (1-3 blocks, default from nav_config)'),
        resumeTaskId: z.string().optional().describe('Resume a previous partial/timed-out mc_mine task (continues remaining count & skips blacklisted unreachable positions)'),
        perBlockTimeoutMs: z.number().int().min(2000).max(30000).optional().describe('Per-block approach timeout before fast-skipping (default 8000ms)'),
        fastFailPartialMs: z.number().int().min(800).max(15000).optional().describe('Fast-fail partial/unreachable path threshold (default 2000ms)'),
        warmupTimeoutMs: z.number().int().min(5000).max(180000).optional(),
        scaffoldMin: z.number().int().min(0).max(128).optional(),
        scaffoldBudgetMs: z.number().int().min(0).max(30000).optional(),
        timeoutMs: z.number().int().min(1000).max(1800000).optional(),
        waitMs: z.number().int().min(0).max(1800000).optional(),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(agent, async (args) => navResult(await agent.dispatch('mine', args))),
  );

  server.registerTool(
    'mc_follow',
    {
      title: 'Follow a player or entity (Baritone-grade)',
      description:
        'Follows a player/entity at stopDistance (default 3). mineflayer/adapted: dynamic GoalFollow with the same Movements/danger/stuck guards; completes on timeout (endedBy=timeout) or when once=true reaches stopDistance, or on TARGET_LOST / danger / mc_stop. headlessmc: sends `#set followRadius <stopDistance>` + Baritone `#follow player <name>` (or `#follow entity <type>`) to the real client; follows until timeoutMs (default 60000, completes endedBy=timeout) or mc_stop. Starts a background task with taskId; default waitMs=5000 (returns state="running").',
      inputSchema: {
        target: z.string().optional().describe('Player name or entity name'),
        player: z.string().optional().describe('Alias of target (player name)'),
        username: z.string().optional().describe('Alias of target (player name)'),
        entityId: z.number().int().optional().describe('mineflayer: entity id'),
        type: z.string().optional().describe('headlessmc: entity type for `#follow entity <type>`; mineflayer: entity type name'),
        stopDistance: z.number().min(1).max(32).optional().describe('Stop/follow distance in blocks (default 3)'),
        distance: z.number().min(1).max(32).optional().describe('Alias of stopDistance'),
        once: z.boolean().optional().describe('mineflayer: complete as soon as stopDistance is reached'),
        timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Task timeout (default 60000ms)'),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('How long to block before returning state="running" (default 5000ms)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => navResult(await agent.dispatch('follow', args))),
  );

  server.registerTool(
    'mc_stop',
    {
      title: 'Stop / cancel a navigation task',
      description:
        'Cancels the active goto/mine/follow task (or a specific taskId): mineflayer clears pathfinder goals, stops digging, releases movement keys and deactivates items; headlessmc sends Baritone `#stop` (also clears externally started Baritone pathing) and cancels the tracked task. Returns { ok, stopped, taskId, state, ... }.',
      inputSchema: {
        taskId: z.string().optional().describe('Only cancel this task id (default: active task)'),
        cancelReason: z.string().optional(),
        reason: z.string().optional().describe('Alias of cancelReason'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('stop', args))),
  );

  server.registerTool(
    'mc_path',
    {
      title: 'Navigation task status / path progress',
      description:
        'Reports the active or given task (taskId) and live path/progress: state, position, distanceToGoal, pathfinder path summary (length/next nodes/toBreak/toPlace) and stuck attempts in mineflayer mode; in headlessmc mode reports the task snapshot, client state and parsed Baritone `#proc`/`#eta` receipts (Baritone #path only starts pathing, it is not a status query). Also lists recent finished tasks.',
      inputSchema: {
        taskId: z.string().optional().describe('Task id to inspect (default: active task)'),
        probe: z.boolean().optional().describe('headlessmc: send #proc/#eta for live process status (default true)'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('path', args))),
  );

  server.registerTool(
    'mc_nav_config',
    {
      title: 'Get or update Baritone-grade navigation settings (unified)',
      description:
        'Reads (empty args) or updates unified Baritone-style navigation settings across both protocol and real-client modes: allowBreak, allowPlace, allowParkour, allowSprint, canOpenDoors, maxFallHeight, avoidHazards, avoidHostileMobs, hostileAvoidRadius, dontCreateFlow, dontMineUnderFallingBlock, legitMine, autoTool, digCost, placeCost, dangerHealth, stuckMs, maxStuckRecoveries, blocksToAvoidBreaking, routeShape (auto|ramp|spiral), routeWidth, routeHeadroom, routeSearchRadius, protectRoutes.',
      inputSchema: {
        allowBreak: z.boolean().optional(),
        allowPlace: z.boolean().optional(),
        allow1by1towers: z.boolean().optional().describe('Allow 1x1 vertical pillaring (default false to prevent premature self-blocking)'),
        allowParkour: z.boolean().optional(),
        allowSprint: z.boolean().optional(),
        canOpenDoors: z.boolean().optional(),
        maxFallHeight: z.number().int().min(1).max(20).optional(),
        avoidHazards: z.boolean().optional(),
        avoidHostileMobs: z.boolean().optional(),
        hostileAvoidRadius: z.number().min(0).max(32).optional(),
        dontCreateFlow: z.boolean().optional(),
        dontMineUnderFallingBlock: z.boolean().optional(),
        protectBuilds: z.boolean().optional().describe('Protect player houses/structures, remembered build zones & non-tree log pillars from mining/digging (default true)'),
        buildProtectionMargin: z.number().int().min(0).max(32).optional().describe('Horizontal exclusion margin (blocks) around remembered houses/pens/farms (default 6)'),
        noVerticalShaft: z.boolean().optional().describe('Deprecated compatibility flag; structured routes are always enforced and implicit free-digging vertical shafts are refused'),
        routeShape: z.enum(['auto', 'ramp', 'spiral']).optional().describe('Default structured access route shape'),
        routeWidth: z.number().int().min(1).max(3).optional().describe('Default ramp/drift width (1-3)'),
        routeHeadroom: z.number().int().min(2).max(3).optional().describe('Default headroom above treads (2-3)'),
        routeSearchRadius: z.number().int().min(4).max(64).optional().describe('Surface/entrance search radius around the target'),
        protectRoutes: z.boolean().optional().describe('Protect completed/remembered route floors, treads and centre pillars from mining'),
        legitMine: z.boolean().optional(),
        autoTool: z.boolean().optional(),
        digCost: z.number().min(0.1).max(100).optional(),
        placeCost: z.number().min(0.1).max(100).optional(),
        dangerHealth: z.number().min(0).max(19).optional(),
        stuckMs: z.number().int().min(2000).max(120000).optional(),
        maxStuckRecoveries: z.number().int().min(0).max(10).optional(),
        blocksToAvoidBreaking: z.array(z.string()).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('nav_config', args))),
  );

  server.registerTool(
    'mc_nav_action',
    {
      title: 'Baritone-style autonomous navigation actions (unified)',
      description:
        'Unified Baritone-style autonomous actions across all modes: explore (explore outward), surface (climb/dig safely to sky surface), tunnel (safe horizontal tunnel), staircase_mine (validated 45-degree ramp or 3x3 spiral staircase mine; use shape=ramp|spiral|auto; never a 1x1 vertical pit), route_plan (read-only plan with rejections), route_build (build a structured access route asynchronously), route_resume (continue a persisted route), route_list, route_forget, farm (harvest mature crops & replant), flee/invert (retreat away from danger/hostiles), clear_area (clear explicit 3D box; approach is still route-safe), pause, resume.',
      inputSchema: {
        action: z.enum(['explore', 'surface', 'tunnel', 'staircase_mine', 'route_plan', 'route_build', 'route_resume', 'route_list', 'route_forget', 'farm', 'flee', 'invert', 'clear_area', 'pause', 'resume']),
        x: z.number().optional().describe('For flee/invert: threat X; for route_plan/route_build: target block X'),
        y: z.number().optional().describe('For flee/invert: threat Y; for route_plan/route_build: target block Y'),
        z: z.number().optional().describe('For flee/invert: threat Z; for route_plan/route_build: target block Z'),
        originX: z.number().optional().describe('For explore: origin X'),
        originZ: z.number().optional().describe('For explore: origin Z'),
        distance: z.number().min(1).max(96).optional().describe('For flee/explore: distance in blocks'),
        radius: z.number().min(2).max(64).optional().describe('For surface/farm: search radius'),
        height: z.number().int().min(2).max(5).optional().describe('For tunnel: height (default 2)'),
        width: z.number().int().min(1).max(5).optional().describe('For tunnel: width (default 1)'),
        depth: z.number().int().min(1).max(64).optional().describe('For tunnel: depth; for staircase_mine/route_build: descent depth in blocks'),
        direction: z.enum(['north', 'south', 'east', 'west']).optional().describe('For tunnel/ramp: cardinal direction (default facing/best valid)'),
        shape: z.enum(['auto', 'ramp', 'spiral']).optional().describe('For staircase_mine/route_build: route shape (staircase_mine defaults to ramp for compatibility)'),
        layout: z.enum(['auto', 'ramp', 'spiral']).optional().describe('Alias of shape'),
        toY: z.number().int().optional().describe('For staircase_mine/route_build: target feet Y level'),
        routeId: z.string().optional().describe('For route_resume/route_forget: persisted route id'),
        headroom: z.number().int().min(2).max(3).optional().describe('For route_build: vertical clearance above each tread'),
        targetMode: z.enum(['adjacent', 'stand']).optional().describe('For route_plan/route_build: adjacent workface (default) or stand on target cell'),
        maxDrift: z.number().int().min(1).max(128).optional(),
        limit: z.number().int().min(1).max(128).optional(),
        from: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For clear_area: min corner'),
        to: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For clear_area: max corner'),
        block: z.union([z.string(), z.array(z.string())]).optional().describe('For clear_area: optional block filter'),
        blocks: z.union([z.string(), z.array(z.string())]).optional().describe('Alias for block'),
        max: z.number().int().min(1).max(512).optional(),
        maxPathfinderClimb: z.number().int().min(1).max(64).optional().describe('For surface: skip distant pathfinder targets above this climb height'),
        maxSteps: z.number().int().min(4).max(80).optional().describe('For surface: maximum natural staircase steps in one slice'),
        maxPillarSteps: z.number().int().min(4).max(160).optional().describe('For surface: maximum assisted scaffold steps in one slice'),
        allowPillar: z.boolean().optional().describe('For surface: allow legitimate scaffold placement for recovery'),
        preferVerticalPillar: z.boolean().optional().describe('For surface: prefer a vertical pillar before assisted side steps'),
        staircaseBudgetMs: z.number().int().min(2000).max(12000).optional().describe('For surface: time budget reserved for natural staircase attempts'),
        timeoutMs: z.number().int().min(1000).max(1800000).optional(),
        waitMs: z.number().int().min(0).max(1800000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => navResult(await agent.dispatch('nav_action', args))),
  );

  server.registerTool(
    'mc_waypoint',
    {
      title: 'Manage named waypoints (unified)',
      description:
        'Persistent per-server/dimension named waypoints (modeled after Baritone #wp). Actions: set_home (save/update "home" waypoint & link idle home), home (walk to "home"), save (defaults to current player position), list, get, delete, goto.',
      inputSchema: {
        action: z.enum(['set_home', 'home', 'save', 'list', 'get', 'delete', 'goto']),
        name: z.string().optional().describe('Waypoint name (e.g. "home", "mine", "chest_room")'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        tag: z.string().optional(),
        note: z.string().optional(),
        allDimensions: z.boolean().optional(),
        range: z.number().min(0).max(32).optional(),
        timeoutMs: z.number().int().min(1000).max(1800000).optional(),
        waitMs: z.number().int().min(0).max(1800000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('waypoint', args))),
  );

  /* ------------------ Smart Staged & Composable Shortcuts ----------------- */

  server.registerTool(
    'mc_craft',
    {
      title: 'Smart craft / acquire planner & executor (unified)',
      description:
        'Staged smart crafting & acquisition across all modes. count is the incremental amount to acquire in this call (default 1; up to 2304, so batch plank/fence crafting from logs works even when the inventory already holds more than count). Default mode="plan": checks inventory, nearby chests (via Chest Memory + optional inspectChests=true to open unindexed chests), recipes (including sub-crafts like gold_block->gold_ingot, log->planks->stick), smelting, and nearby crafting_table/furnace, then returns concrete actionable options[] (take_ready / craft_direct / withdraw_and_craft / smelt / inspect_more_chests / gather_missing / cancel). Pass mode="execute" and strategy (or strategy="auto") to carry out your chosen option with full step-by-step trace and accurate requestedCount/beforeCount/afterCount/acquiredCount/remaining.',
      inputSchema: {
        item: z.string().min(1).describe('Target item name, e.g. "golden_apple", "iron_pickaxe", "torch"'),
        count: z.number().int().min(1).max(2304).optional().describe('Incremental item count to acquire in this call (default 1, delta semantics)'),
        mode: z.enum(['plan', 'execute']).optional().describe('plan (default: inspect & return options) | execute (run chosen strategy)'),
        strategy: z.enum(['auto', 'take_ready', 'craft_direct', 'withdraw_and_craft', 'smelt', 'cancel']).optional().describe('Execution strategy when mode="execute" (default "auto")'),
        searchRadius: z.number().int().min(4).max(48).optional().describe('Radius to scan for chests & workstations (default 24)'),
        inspectChests: z.boolean().optional().describe('Walk to & peek into nearby unindexed chests during planning (default false)'),
        maxChestsToInspect: z.number().int().min(1).max(12).optional().describe('Max unindexed chests to inspect if inspectChests=true (default 4)'),
        allowSubCraft: z.boolean().optional().describe('Allow intermediate sub-crafting like planks/sticks/blocks->ingots (default true)'),
        allowPlaceCraftingTable: z.boolean().optional().describe('Place a crafting_table from inventory if none nearby (default true)'),
        recipeIndex: z.number().int().min(0).optional().describe('Specific recipeIndex from plan.recipes'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('craft', args))),
  );

  server.registerTool(
    'mc_container',
    {
      title: 'Smart chest / container operations with Chest Memory (unified)',
      description:
        'Unified storage operations across all modes backed by persistent Chest Memory. Actions: scan (find nearby chests/barrels/shulkers + known contents), inspect (walk to & index container(s)), search (find item across inventory + chests, optionally inspectUnindexed=true), withdraw/take (walk & withdraw items), deposit/store (walk & deposit items or allExcept keep-list).',
      inputSchema: {
        action: z.enum(['scan', 'inspect', 'search', 'withdraw', 'take', 'deposit', 'store']),
        x: z.number().optional().describe('Specific container X'),
        y: z.number().optional().describe('Specific container Y'),
        z: z.number().optional().describe('Specific container Z'),
        item: z.string().optional().describe('Single item name (for search/withdraw/deposit)'),
        count: z.number().int().min(1).max(2304).optional().describe('Count for single item'),
        items: z.array(z.union([z.string(), z.object({ item: z.string(), count: z.number().int().min(1).optional() })])).optional().describe('Multiple items (strings for search; {item,count} for withdraw/deposit)'),
        allExcept: z.array(z.string()).optional().describe('For deposit: deposit everything except these item names'),
        radius: z.number().int().min(2).max(48).optional().describe('Search radius (default 24)'),
        limit: z.number().int().min(1).max(16).optional().describe('For inspect: max containers to open (default 4)'),
        force: z.boolean().optional().describe('For inspect: re-inspect already indexed containers'),
        inspectUnindexed: z.boolean().optional().describe('For search: auto-inspect nearby unindexed containers first'),
        timeoutMs: z.number().int().min(2000).max(180000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('container', args))),
  );

  server.registerTool(
    'mc_inventory',
    {
      title: 'Inventory, smart equipment, eating & drop pickup (unified)',
      description:
        'Unified inventory & survival shortcuts across all modes. Actions: summary (items, counts, bestTools, foods, emptySlots), equip (item name OR smart selector: best_pickaxe/best_axe/best_shovel/best_sword/best_armor/shield/torch/food), eat (auto-eat best food or specified item), drop (drop item; item+count drops exactly that many, item alone drops one stack), collect (walk over & pick up nearby dropped item entities).',
      inputSchema: {
        action: z.enum(['summary', 'list', 'equip', 'eat', 'drop', 'collect']),
        item: z.string().optional().describe('Item name or smart selector (best_pickaxe, best_sword, best_armor, shield, food, ...)'),
        count: z.number().int().min(1).max(2304).optional().describe('For drop: exact item count to drop; takes precedence over all and never drops extra items'),
        slot: z.number().int().min(0).max(45).optional(),
        destination: z.enum(['hand', 'offhand', 'head', 'torso', 'legs', 'feet']).optional(),
        all: z.boolean().optional().describe('For drop when count is omitted: drop full held stack (default true)'),
        holdTicks: z.number().int().min(10).max(100).optional().describe('For eat: ticks to hold use_item (default 38)'),
        radius: z.number().int().min(2).max(32).optional().describe('For collect: drop pickup radius (default 12)'),
        max: z.number().int().min(1).max(16).optional().describe('For collect: max drops to visit'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('inventory', args))),
  );

  server.registerTool(
    'mc_smelt',
    {
      title: 'Furnace / smelting workflow (unified)',
      description:
        'Unified furnace smelting shortcuts across all modes. Actions: plan (find furnaces, smelting recipes & fuels), start (load input & fuel into nearest/target furnace), status (inspect furnace slots), collect (take smelted output from furnace).',
      inputSchema: {
        action: z.enum(['plan', 'start', 'status', 'collect']),
        item: z.string().optional().describe('Desired smelted output item, e.g. "gold_ingot", "iron_ingot"'),
        input: z.string().optional().describe('Explicit raw input item, e.g. "raw_gold"'),
        fuel: z.string().optional().describe('Explicit fuel item, e.g. "coal"'),
        count: z.number().int().min(1).max(64).optional().describe('Optional max input items to load into this furnace'),
        fuelCount: z.number().int().min(1).max(64).optional().describe('Optional max fuel items to load into this furnace'),
        allowPlaceFurnace: z.boolean().optional().describe('Allow placing a furnace from inventory if none is nearby (default false)'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        radius: z.number().int().min(4).max(48).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('smelt', args))),
  );

  server.registerTool(
    'mc_recipes',
    {
      title: 'Recipe lookup (unified)',
      description: 'Read crafting and smelting recipes for one item from the active backend and modded registry.',
      inputSchema: {
        item: z.string().min(1).describe('Item name, including a mod namespace when needed, such as ae2:controller'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('recipes', args))),
  );

  server.registerTool(
    'mc_world',
    {
      title: 'World search, sleep, combat & auto-approach block actions (unified)',
      description:
        'Unified world utility shortcuts across all modes. Actions: describe_scene (one planning pulse with exact nearby block states/properties, entities, hazards, interactables and line of sight), find_blocks (sorted coordinates), blocks_at (including block properties and stateId), raycast (crosshair line-of-sight hit), region_scan (bounded cuboid with block states), inspect_entrance (door clearance, standing columns and level gap), render_structure (line3d black-background white-outline isometric render by default, or plan for a top/side audit, with pink structures, block orientation, fence connections, gate state and entities), enter_pen (open a gate, manually cross into an inside coordinate, close it, and verify the final gate state), find_entities (filter by hostile/player/item/type), sleep (find & sleep in nearest bed), use_block (auto-approach + interact), place_block (equip + auto-approach + optional yaw/pitch orientation + place), combat_engage (tactical combat: auto-equips best weapon & offhand shield, supports hostile=true auto-targeting, weapon-accurate attack cooldowns, creeper hit-and-backstep kiting, shield blocking vs ranged mobs, and low-health auto-flee).',
      inputSchema: {
        action: z.enum(['describe_scene', 'find_blocks', 'blocks_at', 'raycast', 'region_scan', 'inspect_entrance', 'render_structure', 'enter_pen', 'modded_registry', 'find_entities', 'sleep', 'use_block', 'place_block', 'combat_engage']),
        block: z.union([z.string(), z.array(z.string())]).optional(),
        blocks: z.union([z.string(), z.array(z.string())]).optional(),
        positions: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })).optional().describe('For blocks_at: list of block coordinates to inspect'),
        query: z.string().optional().describe('For modded_registry: substring search over modded block/item/entity/recipe names'),
        kind: z.enum(['all', 'blocks', 'items', 'entities', 'recipes']).optional().describe('For modded_registry: filter category'),
        mod: z.string().optional().describe('For modded_registry: filter by mod namespace, e.g. "farmersdelight"'),
        item: z.union([z.string(), z.boolean()]).optional().describe('For place_block: block item to equip & place; for find_entities: true to filter dropped items'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        from: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For region_scan: one cuboid corner'),
        to: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For region_scan: opposite cuboid corner'),
        includeAir: z.boolean().optional().describe('For region_scan: include air blocks'),
        maxBlocks: z.number().int().min(1).max(200000).optional().describe('For region_scan: maximum volume'),
        origin: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For raycast: ray origin'),
        direction: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For raycast: direction vector'),
        maxDistance: z.number().min(0.1).max(256).optional().describe('For raycast: maximum distance'),
        yaw: z.number().optional().describe('For raycast or place_block: facing yaw'),
        pitch: z.number().optional().describe('For raycast or place_block: facing pitch'),
        face: z.enum(['up', 'down', 'north', 'south', 'east', 'west']).optional(),
        facing: z.enum(['north', 'south', 'east', 'west']).optional().describe('For place_block: desired block orientation, verified after placement'),
        skipApproach: z.boolean().optional().describe('For place_block: skip automatic approach because the caller already chose a safe standing position'),
        insideX: z.number().optional().describe('For enter_pen: inside target X'),
        insideY: z.number().optional().describe('For enter_pen: inside target Y'),
        insideZ: z.number().optional().describe('For enter_pen: inside target Z'),
        expectedFacing: z.enum(['north', 'south', 'east', 'west']).optional().describe('For enter_pen: expected gate facing'),
        insideTolerance: z.number().min(0.5).max(5).optional().describe('For enter_pen: accepted distance from inside point'),
        ticks: z.number().int().min(6).max(120).optional().describe('For enter_pen: manual crossing duration'),
        style: z.enum(['line3d', 'plan']).optional().describe('For render_structure: line3d (default) or plan'),
        minY: z.number().int().optional().describe('For render_structure: minimum Y layer to sample'),
        maxY: z.number().int().optional().describe('For render_structure: maximum Y layer to sample'),
        maxStep: z.number().int().min(0).max(4).optional().describe('For inspect_entrance: maximum walkable step height'),
        allowTerrainModification: z.boolean().optional().describe('For combat_engage: allow digging/placing while approaching target'),
        type: z.string().optional(),
        name: z.string().optional(),
        entityId: z.number().int().optional(),
        hostile: z.boolean().optional(),
        player: z.boolean().optional(),
        kill: z.boolean().optional().describe('For combat_engage: keep attacking until target dies or timeout/danger'),
        autoEquip: z.boolean().optional().describe('For combat_engage: auto-equip best sword/axe and offhand shield (default true)'),
        useShield: z.boolean().optional().describe('For combat_engage: raise offhand shield against ranged enemies when equipped (default true)'),
        autoFlee: z.boolean().optional().describe('For combat_engage: automatically flee away from nearby threats when health <= dangerHealth (default true)'),
        maxHits: z.number().int().min(1).max(40).optional(),
        dangerHealth: z.number().min(1).max(18).optional(),
        radius: z.number().int().min(1).max(64).optional(),
        yDown: z.number().int().min(1).max(6).optional().describe('For describe_scene: exact scan depth below the player'),
        yUp: z.number().int().min(1).max(8).optional().describe('For describe_scene: exact scan height above the player'),
        includeInventory: z.boolean().optional().describe('For describe_scene: include the inventory snapshot, default true'),
        includeView: z.boolean().optional().describe('For describe_scene: include the compact WebUI voxel view'),
        maxCount: z.number().int().min(1).max(200).optional().describe('For modded_registry: maximum returned entries per category, default 100'),
        timeoutMs: z.number().int().min(1000).max(120000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('world', args))),
  );

  server.registerTool(
    'mc_build',
    {
      title: 'Verified blueprint builder & parametric presets',
      description:
        'Plans, site-prepares, builds, validates, and verifies local JSON blueprints or parametric presets (starter_shelter/house, animal_pen/ranch, crop_farm, workstation_hub/camp, bridge, staircase_entrance). Automatically runs structural playability validation (bed headroom/clearance, chest lid clearance, fence-gate alignment, interior lighting) and registers completed structures + embedded workstations in WorldMemory so mining protects the build zone and future crafting/smelting reuses stations.',
      inputSchema: {
        action: z.enum(['presets', 'plan', 'verify', 'prepare_site', 'execute', 'repair']).optional(),
        preset: z.string().optional().describe('Parametric preset id or alias: starter_shelter (house), animal_pen (ranch), crop_farm (farm), workstation_hub (camp), bridge, staircase_entrance'),
        name: z.string().optional().describe('Optional structure name for WorldMemory protection zone'),
        origin: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('Origin coordinate for preset generation'),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        width: z.number().int().min(1).max(32).optional(),
        depth: z.number().int().min(1).max(32).optional(),
        height: z.number().int().min(3).max(16).optional(),
        interiorHeight: z.number().int().min(3).max(8).optional(),
        length: z.number().int().min(3).max(64).optional(),
        radius: z.number().int().min(2).max(4).optional(),
        facing: z.enum(['north', 'south', 'east', 'west']).optional(),
        direction: z.enum(['north', 'south', 'east', 'west']).optional(),
        material: z.string().optional(),
        wall: z.string().optional(),
        floor: z.string().optional(),
        roof: z.string().optional(),
        door: z.string().optional(),
        bed: z.string().optional(),
        fence: z.string().optional(),
        gate: z.string().optional(),
        torch: z.string().optional(),
        includeStations: z.boolean().optional(),
        fenced: z.boolean().optional(),
        fillMaterial: z.string().optional().describe('For prepare_site: optional block item used to fill foundation dips'),
        protectionMargin: z.number().int().min(0).max(32).optional().describe('Horizontal mining-exclusion margin around the built structure'),
        strictValidation: z.boolean().optional().describe('Refuse execute when validateBlueprint reports structural errors'),
        rememberStructure: z.boolean().optional().describe('Auto-register built structure & stations in WorldMemory (default true)'),
        options: z.record(z.string(), z.any()).optional().describe('Additional preset options'),
        blueprint: z.record(z.string(), z.any()).optional().describe('Blueprint object with blocks[] and optional origin/relative flag'),
        blocks: z.array(z.record(z.string(), z.any())).optional().describe('Absolute or relative block entries'),
        maxBlocks: z.number().int().min(1).max(4096).optional(),
        requireMaterials: z.boolean().optional(),
        replaceMismatched: z.boolean().optional(),
        stopOnError: z.boolean().optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('build', args))),
  );

  server.registerTool(
    'mc_memory',
    {
      title: 'Unified RAG-enhanced Memory Hub (world, experience, incidents, chests)',
      description:
        'Unified persistent memory module combining WorldMemory (facts, stations, protected structures, routes), ExperienceMemory (reusable task lessons), IncidentMemory (deaths, damage, confirmed risks), and ChestMemory (inspected containers) behind a shared Hybrid RAG Engine (BM25 + CJK bigrams + optional OpenAI-compatible vector embeddings + RRF + spatial/recency boosts). ' +
        'Unified RAG actions: search / rag_search / query (cross-domain semantic & lexical search across world/experience/incidents/chests with optional domains[] filter and prompt-ready contextBlock), context_pack (compact grouped RAG bundle for a task), stats / rag_status, reindex. ' +
        'World actions: remember, recall, forget, snapshot, stations, structures, is_protected. Incident actions: incidents, deaths, recent, candidates, risks, risk_at. Experience actions: remember_experience, search_experiences, experiences, forget_experience, experience_stats.',
      inputSchema: {
        action: z.enum(['search', 'rag_search', 'query', 'retrieve', 'context_pack', 'stats', 'rag_status', 'reindex', 'remember', 'recall', 'forget', 'snapshot', 'stations', 'structures', 'is_protected', 'incidents', 'deaths', 'recent', 'candidates', 'risks', 'risk_at', 'remember_experience', 'search_experiences', 'experiences', 'forget_experience', 'experience_stats']).optional(),
        domains: z.array(z.enum(['world', 'experience', 'incidents', 'chests'])).optional().describe('For search/rag_search/reindex: restrict to specific memory domains (default all 4)'),
        minScore: z.number().min(0).max(2).optional().describe('For search/rag_search: minimum relevance score threshold (default 0.05)'),
        key: z.string().optional(),
        category: z.string().optional(),
        kind: z.string().optional().describe('For structures: optional structure kind filter'),
        name: z.string().optional().describe('For stations: filter by block name'),
        names: z.array(z.string()).optional().describe('For stations: filter by block names'),
        margin: z.number().int().min(0).max(32).optional().describe('For is_protected: fallback exclusion margin'),
        value: z.any().optional(),
        note: z.string().optional(),
        pos: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
        query: z.string().optional(),
        ttlMs: z.number().int().min(1).optional(),
        withinMs: z.number().int().min(1).optional().describe('For deaths: lookback window in milliseconds'),
        limit: z.number().int().min(1).max(500).optional(),
        allScopes: z.boolean().optional(),
        position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('For risk_at / is_protected / stations: reference position'),
        radius: z.number().min(0.1).max(256).optional().describe('For risk_at / stations: search radius around position'),
        minConfidence: z.number().min(0).max(1).optional().describe('For risk_at: minimum evidence confidence'),
        task: z.string().optional().describe('For experience memory: task/directive text this experience belongs to'),
        summary: z.string().optional().describe('For remember_experience: concise outcome/lesson summary'),
        lessons: z.union([z.string(), z.array(z.string())]).optional().describe('For remember_experience: reusable lessons/pitfalls'),
        tags: z.array(z.string()).optional().describe('For remember_experience/search_experiences: topic tags'),
        tools: z.array(z.string()).optional().describe('For remember_experience: tools/strategies that helped'),
        outcome: z.enum(['completed', 'failed', 'blocked', 'partial']).optional().describe('For remember_experience: task outcome'),
        id: z.string().optional().describe('For forget_experience: experience entry id'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('memory', args))),
  );

  server.registerTool(
    'mc_obtain',
    {
      title: 'Recursive multi-step tech-tree obtain planner & executor (unified)',
      description:
        'Full dependency-tree skill (e.g. mc_obtain("furnace") auto-plans: chop logs -> planks -> crafting_table -> sticks -> wooden_pickaxe -> mine stone -> craft furnace, reusing any tools/chests/workstations already available!). Default mode="plan" returns the ordered steps[] for inspection; mode="execute" enqueues all steps onto the background ActionQueue (default waitMs=0 returns immediately with jobId so the bot keeps working while you monitor or hot-edit remaining steps via mc_queue).',
      inputSchema: {
        item: z.string().min(1).describe('Target item name, e.g. "furnace", "iron_pickaxe", "golden_apple", "torch"'),
        count: z.number().int().min(1).max(64).optional().describe('Desired count (default 1)'),
        mode: z.enum(['plan', 'execute']).optional().describe('plan (default) | execute (enqueue onto background ActionQueue)'),
        searchRadius: z.number().int().min(4).max(48).optional(),
        inspectChests: z.boolean().optional().describe('Inspect unindexed nearby chests before planning'),
        maxChestsToInspect: z.number().int().min(1).max(12).optional(),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('For mode="execute": how long to wait before returning running queue status (default 0 = non-blocking)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('obtain', args))),
  );

  server.registerTool(
    'mc_queue',
    {
      title: 'Hot-editable background action queue with parallel & lookahead steps (unified)',
      description:
        'Eliminates thinking dead-time: enqueue multi-step plans that run continuously in the background while returning immediately (waitMs=0). While step 1 is running (e.g. walking/mining), you can concurrently inspect status, run read-only planning, append more steps, prepend urgent steps, or replace_pending steps 2..N WITHOUT interrupting the active step! Each step can also include parallel:[] or lookahead:[] read/planning calls that run concurrently during movement and feed $steps.<id>.* into later steps.',
      inputSchema: {
        action: z.enum(['enqueue', 'append', 'prepend', 'insert', 'replace_pending', 'status', 'pause', 'resume', 'cancel', 'clear', 'wait']),
        steps: z.array(z.record(z.string(), z.any())).optional().describe('Array of steps ({ id?, label?, tool, args?, lookahead?, parallel?, onError?, retries?, when? })'),
        step: z.record(z.string(), z.any()).optional().describe('Single step shorthand'),
        index: z.number().int().min(0).optional().describe('For insert: target pending index'),
        pendingOnly: z.boolean().optional().describe('For cancel/clear: only clear pending steps, keep active step running'),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('Optional wait duration (default 0 for enqueue)'),
        until: z.enum(['idle', 'next_step']).optional().describe('For wait: wait until next_step or full idle'),
        stopOnDanger: z.boolean().optional().describe('Auto-pause queue if health <= dangerHealth (default true)'),
        dangerHealth: z.number().min(1).max(18).optional(),
        resetContext: z.boolean().optional(),
        reason: z.string().optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('queue', args))),
  );

  server.registerTool(
    'mc_events',
    {
      title: 'Real-time game events, chat waiter & webhook push (unified)',
      description:
        'Low-level live event hub capturing raw chat, death, respawn, health_low, queue progress/pause/idle, and idle actions across all modes. Actions: poll (instant unread events since sinceId), wait (long-poll — AVOID calling wait in loops during Companion Mode because it occupies the main agent turn; prefer mc_companion + /api/companion/stream or filtered wakeup webhooks so the agent yields immediately!), subscribe_webhook / unsubscribe_webhook / list_webhooks.',
      inputSchema: {
        action: z.enum(['poll', 'wait', 'subscribe_webhook', 'unsubscribe_webhook', 'list_webhooks']),
        sinceId: z.number().int().min(0).optional().describe('Cursor from previous response lastId'),
        types: z.union([z.string(), z.array(z.string())]).optional().describe('Filter event types, e.g. ["chat","queue_paused","health_low"]'),
        filter: z.string().optional().describe('Regex or substring filter against chat/event text'),
        limit: z.number().int().min(1).max(200).optional(),
        timeoutMs: z.number().int().min(100).max(120000).optional().describe('For wait: long-poll timeout (default 30000ms)'),
        url: z.string().optional().describe('For subscribe_webhook: http(s):// callback URL'),
        id: z.string().optional().describe('Webhook id'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('events', args))),
  );

  server.registerTool(
    'mc_idle',
    {
      title: 'Two-layer idle autonomy: always-on survival reflexes & Worker-designed IdlePlan (unified)',
      description:
        'Two-layer idle autonomy: Layer A keeps survival reflexes (auto-eat, auto-respawn, respawn safety, drowning escape, hazard escape, under-attack defense) active even when ambient idle is off (configurable via action="reflexes"); ' +
        'Layer B runs either a Worker-designed progression-aware IdlePlan (action="plan_context" to inspect inventory/facilities, action="behaviors" to list building blocks, action="set_plan" to submit weighted activities such as gather_nearby, tend_farm, collect_furnace, inspect_chest, explore, auto_sleep, wander, follow_player, custom_tool) or a one-click starter preset (action="presets"). ' +
        'AI switch: enabled=true/false or action="enable"|"disable"|"on"|"off"|"toggle"|"pause"|"resume"|"start"|"stop". Immediately preempts and yields whenever any explicit tool or queue runs.',
      inputSchema: {
        enabled: z.boolean().optional().describe('Master AI switch for Layer B ambient idle: true to enable (restores saved plan/config or defaults to survival_chill), false to disable while preserving config & Layer A survival reflexes'),
        action: z.enum(['status', 'enable', 'disable', 'on', 'off', 'toggle', 'start', 'stop', 'pause', 'resume', 'presets', 'list_presets', 'set_home', 'set_plan', 'save_plan', 'list_plans', 'load_plan', 'delete_plan', 'plan_context', 'behaviors', 'reflexes']).optional().describe('Control action: set_plan (Worker dynamic IdlePlan, supports inline ad-hoc script & persist=true), save_plan/list_plans/load_plan/delete_plan (persist & reload plans on disk), plan_context (compact progression digest), behaviors (list building blocks), reflexes (configure Layer A survival reflexes), enable/disable/toggle/stop/status/presets/set_home'),
        persist: z.boolean().optional().describe('For set_plan: persist this IdlePlan to disk (<stateDir>/idle-plans.json) for reuse across restarts'),
        planName: z.string().optional().describe('Name for saving, loading, or deleting a persisted IdlePlan (e.g. "early_game", "farm_loop")'),
        name: z.string().optional().describe('Alias for planName in save_plan / load_plan / delete_plan'),
        preset: z.enum(['survival_chill', 'companion', 'camp_caretaker', 'gatherer', 'bodyguard', 'explorer', 'statue_safe', 'off']).optional().describe('One-click starter idle preset template'),
        plan: z.object({
          name: z.string().optional().describe('Optional persistent plan name (auto-persists to disk when provided)'),
          summary: z.string().optional().describe('Short summary of the Worker-designed idle plan'),
          anchor: z.object({
            type: z.enum(['home', 'current', 'home_or_current', 'player', 'position']).optional(),
            homeWaypoint: z.string().optional(),
            target: z.string().optional(),
            radius: z.number().int().min(2).max(64).optional(),
            preferSurface: z.boolean().optional(),
            position: z.object({ x: z.number(), y: z.number().optional(), z: z.number() }).optional(),
          }).optional(),
          activities: z.array(z.union([
            z.string(),
            z.object({
              behavior: z.string().describe('Behavior building block ID (e.g. gather_nearby, tend_farm, collect_drops, collect_furnace, inspect_chest, auto_sleep, night_safety, follow_player, explore, wander, look_around, self_defense, script, custom_tool)'),
              weight: z.number().min(1).max(10).optional().describe('Relative selection weight (1-10)'),
              cooldownMs: z.number().int().min(1000).max(600000).optional(),
              params: z.record(z.string(), z.any()).optional().describe('Behavior-specific parameters (for behavior="script": { code|steps, name?, saveAs?, persist?: true, timeoutMs?, maxCalls?, args? }; for gather_nearby/tend_farm/etc.: blocks, radius, maxPerRun, replant, origin, target)'),
            }),
          ])).min(1).describe('Ordered/weighted list of behavior building blocks for this idle session'),
          replanWhen: z.object({
            inventoryFreeSlotsLte: z.number().int().min(0).max(35).optional().describe('Trigger idle_replan_needed when empty inventory slots <= N (default 3)'),
            maxDurationMs: z.number().int().min(60000).max(7200000).optional().describe('Trigger replan after this duration (default 30m)'),
            maxNoopTicks: z.number().int().min(3).max(120).optional().describe('Trigger replan after N consecutive ticks with no available work (default 12)'),
          }).optional(),
        }).optional().describe('Worker-designed IdlePlan for action="set_plan"'),
        reflexes: z.object({
          enabled: z.boolean().optional(),
          autoRespawn: z.boolean().optional(),
          respawnSafety: z.boolean().optional(),
          drowningEscape: z.boolean().optional(),
          autoEat: z.boolean().optional(),
          hazardEscape: z.boolean().optional(),
          underAttackDefense: z.boolean().optional(),
        }).optional().describe('Layer A always-on survival reflex toggles'),
        mode: z.enum(['off', 'follow', 'guard', 'wander', 'free']).optional(),
        target: z.string().optional().describe('Player name to follow in follow/companion/bodyguard (optional in presets: auto-picks nearest player)'),
        homeWaypoint: z.string().optional().describe('Saved waypoint name to anchor idle area (auto-uses saved "home" waypoint if present)'),
        x: z.number().optional().describe('Optional X coordinate for action="set_home"'),
        y: z.number().optional().describe('Optional Y coordinate for action="set_home"'),
        z: z.number().optional().describe('Optional Z coordinate for action="set_home"'),
        stopDistance: z.number().int().min(1).max(24).optional().describe('Follow stop distance (default 4)'),
        radius: z.number().int().min(2).max(64).optional().describe('Activity/leash radius around home/anchor (default 12)'),
        autoEat: z.boolean().optional().describe('Auto-eat food when hungry/injured while idle'),
        autoRespawn: z.boolean().optional().describe('Auto-respawn on death'),
        autoEquip: z.boolean().optional().describe('Auto-equip best armor & upgrades when idle'),
        autoSleep: z.boolean().optional().describe('Auto-sleep in nearby bed at night/thunderstorm in the Overworld while idle'),
        preferSurface: z.boolean().optional().describe('Climb out to open-sky surface (or surface home) instead of idling underground in caves'),
        intervalMs: z.number().int().min(1000).max(30000).optional(),
        actionCooldownMs: z.number().int().min(1000).max(120000).optional().describe('Minimum interval between ambient idle actions'),
        idleDelayMs: z.number().int().min(0).max(60000).optional().describe('Grace period after explicit commands finish before idle autonomy resumes (default 3000ms)'),
        activities: z.array(z.enum(['self_defense', 'follow_player', 'collect_drops', 'collect_furnace', 'inspect_chest', 'tend_farm', 'auto_sleep', 'night_safety', 'gather_nearby', 'explore', 'look_around', 'wander', 'script', 'custom_tool'])).optional().describe('Custom activity whitelist overriding preset defaults'),
        gatherBlocks: z.array(z.string()).optional().describe('Custom block names for gather_nearby (e.g. ["oak_log","iron_ore","create:zinc_ore"])'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('idle', args))),
  );

  /* ------------------ Composable Sequence & Script Sandbox ---------------- */

  server.registerTool(
    'mc_sequence',
    {
      title: 'Run a composable multi-step pipeline with parallel & lookahead support (unified)',
      description:
        'Chains multiple unified tool calls with "$prev.<path>" / "$steps.<id>.<path>" interpolation, conditional branching (when), parallel:[] concurrent read/plan groups, per-step lookahead:[] concurrent pre-planning during movement, retries, dryRun, danger guard, and optional background/waitMs async execution via ActionQueue.',
      inputSchema: {
        steps: z.array(
          z.object({
            id: z.string().optional().describe('Optional step id for referencing via $steps.<id>.*'),
            label: z.string().optional(),
            tool: z.string().optional().describe('Unified tool name (required unless parallel[] is provided)'),
            args: z.record(z.string(), z.any()).optional(),
            parallel: z.array(z.record(z.string(), z.any())).optional().describe('Run these read/plan sub-steps concurrently in Promise.all'),
            lookahead: z.array(z.record(z.string(), z.any())).optional().describe('Run these read/plan steps concurrently WHILE this physical step executes'),
            onError: z.enum(['stop', 'continue', 'retry', 'pause']).optional(),
            retries: z.number().int().min(0).max(5).optional(),
            when: z.union([
              z.string(),
              z.object({
                path: z.string(),
                equals: z.any().optional(),
                notEquals: z.any().optional(),
                exists: z.boolean().optional(),
                gt: z.number().optional(),
                gte: z.number().optional(),
                lt: z.number().optional(),
                lte: z.number().optional(),
              }),
            ]).optional(),
          }),
        ).min(1).max(50),
        background: z.boolean().optional().describe('Enqueue onto background ActionQueue and return immediately with jobId'),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('Run asynchronously via ActionQueue and wait up to waitMs before returning running status'),
        dryRun: z.boolean().optional().describe('Validate and preview steps without executing'),
        stopOnDanger: z.boolean().optional().describe('Abort/pause sequence if player health drops to <= dangerHealth (default true)'),
        dangerHealth: z.number().min(1).max(18).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('sequence', args))),
  );

  server.registerTool(
    'mc_script',
    {
      title: 'Run custom async JavaScript against the unified mc SDK (sandboxed)',
      description:
        'Preserves full AI programmability across both protocol and real-client modes. Runs an async JavaScript body inside a restricted VM sandbox with a unified `mc` SDK (mc.state, mc.observe, mc.goto, mc.mine, mc.follow, mc.stop, mc.navConfig, mc.navAction, mc.craft, mc.container, mc.inventory, mc.smelt, mc.world, mc.waypoint, mc.sequence, mc.interact, mc.look, mc.move, mc.chat, mc.sleep, mc.log, mc.call) and `args` (params). Cancel anytime with mc_stop. Returns { ok, result, logs, callsCount, trace, elapsedMs }.',
      inputSchema: {
        code: z.string().min(1).max(32768).describe('Async JS body, e.g. "const plan = await mc.craft({ item: \'golden_apple\' }); return plan.recommendedOption;"'),
        params: z.record(z.string(), z.any()).optional().describe('Optional JSON parameters passed as `args` inside the script'),
        timeoutMs: z.number().int().min(1000).max(300000).optional().describe('Hard execution timeout (default 60000ms)'),
        maxCalls: z.number().int().min(1).max(500).optional().describe('Max mc tool calls allowed in this script (default 100)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('script', args))),
  );

  server.registerTool(
    'mc_custom_tool',
    {
      title: 'Persistent custom tool registry & runner',
      description:
        'Manage and execute reusable persistent custom tools (sandboxed JS `script` or parameterized `$params.*` `sequence` pipelines) stored in `<stateDir>/custom-tools.json`. Actions: list, get, register, update, enable, disable, delete, validate (syntax check / sequence dry-run), run, export, import.',
      inputSchema: {
        action: z.enum(['list', 'get', 'register', 'update', 'enable', 'disable', 'delete', 'validate', 'run', 'export', 'import']).optional(),
        name: z.string().optional().describe('Custom tool name (matches /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)'),
        names: z.array(z.string()).optional().describe('For export: optional subset of tool names'),
        title: z.string().optional(),
        description: z.string().optional(),
        kind: z.enum(['script', 'sequence']).optional(),
        enabled: z.boolean().optional(),
        code: z.string().optional().describe('For kind=script: async JS body with mc.* SDK and args'),
        steps: z.array(z.record(z.string(), z.any())).optional().describe('For kind=sequence: 1..50 pipeline steps (supports $params.*, $steps.*, $prev.*)'),
        defaultArgs: z.record(z.string(), z.any()).optional().describe('Default runtime arguments merged before execution'),
        paramsSchema: z.record(z.string(), z.any()).optional().describe('Declarative parameter schema: { key: { type, required, default, description, enum, min, max } }'),
        params: z.record(z.string(), z.any()).optional().describe('For run/validate: runtime parameters passed to the tool'),
        patch: z.record(z.string(), z.any()).optional().describe('For update: partial fields to merge into an existing custom tool'),
        tags: z.array(z.string()).optional(),
        tag: z.string().optional().describe('For list: filter by tag'),
        search: z.string().optional().describe('For list: substring filter across name/title/description/tags'),
        timeoutMs: z.number().int().min(1000).max(300000).optional(),
        maxCalls: z.number().int().min(1).max(500).optional(),
        allowDisabled: z.boolean().optional(),
        overwrite: z.boolean().optional().describe('For import: overwrite existing tools with the same name (default true)'),
        tools: z.array(z.record(z.string(), z.any())).optional().describe('For import: array of custom tool definitions'),
        payload: z.record(z.string(), z.any()).optional().describe('For import: exported JSON pack { tools: [...] }'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('custom_tool', args))),
  );

  server.registerTool(
    'mc_backend_raw',
    {
      title: 'Raw backend tool passthrough (headlessmc-mcp)',
      description:
        'Calls a headlessmc-mcp tool directly on the running bridge (get_state, get_screen, click, set_text, press_key, chat, connect, disconnect, wait_for, game_command, instance_log, list_instances, hmc, ...). For advanced diagnostics and HeadlessMC management. headlessmc only.',
      inputSchema: {
        tool: z.string().min(1),
        args: z.record(z.string(), z.any()).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('raw', args))),
  );
}
