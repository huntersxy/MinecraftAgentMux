import { z } from 'zod';
import { READ_ONLY, ACTION, DESTRUCTIVE } from './annotations.js';
import { ASSIST_COMMANDS } from '../core/assistant.js';

export const sessionTools = [
  {
    name: 'status', category: 'lifecycle', label: '会话与全局状态',
    title: 'Unified Minecraft Agent status',
    description:
      'Status of the unified agent: active session (mode/backend/adapter/host/port), in-world state and capabilities, live idle mode status (enabled/active/preset/state), the adapter registry, the per-server routing cache and HeadlessMC availability. Works also when idle. Use this first.',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  {
    name: 'companion', category: 'assistant', label: '陪伴与指令调度',
    legacyActions: [
      'start', 'on', 'stop', 'off', 'config', 'order',
      'directive', 'replan', 'inbox', 'subscribe_webhook', 'unsubscribe_webhook', 'list_webhooks',
    ],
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
      companions: z.array(z.string()).optional().describe('Additional co-player usernames recognized as companions (presence tracking and owner_or_mention routing); chat from all players is delivered by default'),
      posture: z.enum(['companion', 'bodyguard', 'camp_caretaker', 'survival_chill', 'gatherer', 'explorer', 'statue_safe', 'off']).optional().describe('Autonomous idle posture preset (model-controlled; an explicit choice is required and tracked player joins never change it; set to off after a directive)'),
      autoResumePosture: z.boolean().optional().describe('Automatically restore the configured posture on backend rebind (default true; disabled by a player directive until explicitly re-enabled by configure or an explicit posture choice)'),
      inactivityWakeupMs: z.number().int().min(0).max(86400000).optional().describe('Wake the Worker model once when ambient idle is off and no activity occurred for this long (default 3 minutes; 0 disables)'),
      chatPolicy: z.enum(['owner_or_mention', 'players', 'mentions_only', 'all', 'off']).optional().describe('Which in-game chat messages generate wakeups. players (default): all player chat reaches Chat Layer; owner_or_mention: only owner/companions/mentions; all: also system messages; off: disable chat wakeups'),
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
      directiveId: z.number().int().min(1).optional().describe('For report: original directive id. Required for automatic task attribution unless data.experience.task or a known goalId is supplied.'),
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
  {
    name: 'assist', response: 'checked', category: 'assistant', label: '高层意图入口',
    normalizeInput: (args) => {
      const command = args.command || args.domain;
      return { ...args, command: typeof command === 'string' ? command.trim().toLowerCase() : command };
    },
    title: 'High-level Minecraft assistant',
    description:
      'Preferred small-model entry. Use one command for one intent and put command-specific fields inside args. Commands are system, observe, navigate, collect, craft, storage, inventory, build, interact, survive, task, memory, chat, screen, companion and stop. For build parameters, presets or examples call {command:"build",args:{action:"help"}}. For non-blocking companion play, prefer command="companion" (enable/brief/dispatch/update/ack) and yield your turn immediately instead of polling. Mining/collect automatically builds a safe re-traversable 45-degree ramp or spiral-staircase access route to buried targets and returns NO_SAFE_ROUTE instead of digging a vertical shaft; navigate route_build/route_plan are available through action="nav_action". Examples: {command:"companion",args:{action:"dispatch",item:"iron_pickaxe",announce:"我去帮你做一把铁镐！"}}, {command:"observe",args:{radius:4}}, {command:"collect",args:{block:"coal_ore",count:8,waitMs:0}}, {command:"navigate",args:{action:"nav_action",subAction:"route_plan",depth:8,shape:"spiral"}}, {command:"task",args:{action:"start",goal:"obtain 1 iron_pickaxe"}}.',
    inputSchema: {
      command: z.enum(ASSIST_COMMANDS),
      args: z.record(z.string(), z.any()).optional().describe('Command-specific arguments. Keep this an object.'),
    },
    annotations: ACTION,
  },
  {
    name: 'probe', category: 'lifecycle', label: '服务器探测路由',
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
  {
    name: 'connect', category: 'lifecycle', label: '连接服务器',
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
      keepAliveTimeoutMs: z.number().int().refine((n) => n === 0 || (n >= 1000 && n <= 600000), {
        message: 'must be 0 (disable) or an integer in 1000..600000 ms',
      }).optional().describe('Protocol-bot keep_alive silence timeout in ms (default: auto 30s base widened from observed server keep_alive interval; 0 disables the client timeout while still replying to keep_alive)'),
      ignoreExpiry: z.boolean().optional(),
      probeTimeoutMs: z.number().int().min(1000).max(120000).optional(),
      timeoutMs: z.number().int().min(5000).max(660000).optional(),
      clientMods: z.array(z.string()).optional().describe('Extra client mod jar paths copied into the HeadlessMC profile mods folder (headlessmc mode only)'),
    },
    annotations: ACTION,
  },
  {
    name: 'disconnect', category: 'lifecycle', label: '断开连接',
    title: 'Disconnect / stop the active session (only when leaving the game)',
    description:
      'IMPORTANT: Do NOT call mc_disconnect at the end of a turn or after finishing a task! Keep the bot connected in-world so subsequent turns continue seamlessly without leaving and rejoining the server. ONLY call mc_disconnect when the user explicitly asks to leave/disconnect from the server, switch servers manually, or stop the client.',
    inputSchema: {
      keepClient: z.boolean().optional().describe('headlessmc only: keep the real client running (disconnect from the server only)'),
    },
    annotations: DESTRUCTIVE,
  },
  {
    name: 'adapters', category: 'lifecycle', label: '协议适配器列表',
    title: 'List selectable modes and registered server adapters',
    description: 'Lists the unified mode vocabulary (auto/mineflayer/adapted:<id>/headlessmc) and every registered protocol-bot adapter (id, detection rule, backend, hooks).',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  {
    name: 'cache', category: 'lifecycle', label: '路由缓存管理',
    title: 'Inspect or clear the per-server detection cache',
    description: 'Returns cached per-server detection results (mode, reason, evidence, probe summary, expiry). Pass clear=true to empty the cache.',
    inputSchema: {
      clear: z.boolean().optional().describe('Clear all cached server entries before returning'),
      action: z.enum(['list', 'clear']).optional(),
    },
    annotations: ACTION,
  },
];
