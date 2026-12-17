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

export function registerTools(server, agent) {
  /* ----------------------------- lifecycle ------------------------------ */

  server.registerTool(
    'mc_status',
    {
      title: 'Unified Minecraft Agent status',
      description:
        'Status of the unified agent: active session (mode/backend/adapter/host/port), in-world state and capabilities, the adapter registry, the per-server routing cache and HeadlessMC availability. Works also when idle. Use this first.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.status())),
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
        loginProbe: z.boolean().optional().describe('Set false to skip the real protocol login probe (ping only)'),
        useCache: z.boolean().optional().describe('Return a fresh cached auto decision if available instead of probing again'),
        ignoreExpiry: z.boolean().optional(),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.probe(args))),
  );

  server.registerTool(
    'mc_connect',
    {
      title: 'Connect to a Minecraft server (smart mode routing)',
      description:
        'Connects to host:port. mode=auto (default) probes the server and routes: vanilla/Paper/Youer or modded server accepting a protocol bot -> mineflayer or adapted:<id> (no game client); modded NeoForge/Forge server that rejects the protocol bot -> headlessmc (real headless client via HeadlessMC + hmc-mcp bridge). Manual override: mode="mineflayer" | "adapted:<name>" | "headlessmc". Per-server results are cached and cached decisions are re-probed automatically if connecting fails. Returns mode, backend, adapter, decision (reason + evidence) and capabilities.',
      inputSchema: {
        host: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        hostPort: z.string().optional().describe('Alternative to host/port: "host:port"'),
        mode: z.string().optional().describe('auto (default) | mineflayer | adapted:<name> | headlessmc'),
        username: z.string().optional().describe('Player name for offline servers (default AgentBot)'),
        version: z.string().optional().describe('Minecraft version override (default: derived from ping)'),
        auth: z.enum(['offline', 'microsoft']).optional().describe('Mineflayer auth mode (only offline is verified locally)'),
        forceProbe: z.boolean().optional().describe('Ignore the cached detection result and probe again'),
        useCache: z.boolean().optional().describe('Set false to bypass the cached auto decision'),
        loginProbe: z.boolean().optional(),
        probeTimeoutMs: z.number().int().min(1000).max(120000).optional(),
        timeoutMs: z.number().int().min(5000).max(660000).optional(),
        clientMods: z.array(z.string()).optional().describe('Extra client mod jar paths copied into the HeadlessMC profile mods folder (headlessmc mode only)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.connect(args))),
  );

  server.registerTool(
    'mc_disconnect',
    {
      title: 'Disconnect / stop the active session',
      description:
        'Disconnects the active session. Mineflayer/adapted: closes the protocol bot socket only. headlessmc: disconnects, stops the HeadlessMC real client (stop_instance + exit wait + force fallback), closes the headlessmc-mcp child process and verifies cleanup — unless keepClient=true.',
      inputSchema: {
        keepClient: z.boolean().optional().describe('headlessmc only: keep the real client running (disconnect from the server only)'),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(agent, async (args) => jsonResult(await agent.disconnect({ keepClient: !!args.keepClient }))),
  );

  server.registerTool(
    'mc_adapters',
    {
      title: 'List selectable modes and registered server adapters',
      description: 'Lists the unified mode vocabulary (auto/mineflayer/adapted:<id>/headlessmc) and every registered protocol-bot adapter (id, detection rule, backend, hooks).',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(agent.listAdapters())),
  );

  server.registerTool(
    'mc_cache',
    {
      title: 'Inspect or clear the per-server detection cache',
      description: 'Returns cached per-server detection results (mode, reason, evidence, probe summary, expiry). Pass clear=true to empty the cache.',
      inputSchema: {
        clear: z.boolean().optional().describe('Clear all cached server entries before returning'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => {
      let cleared = false;
      if (args.clear) {
        agent.clearServerCache();
        cleared = true;
      }
      return jsonResult({ cleared, ...agent.serverCache() });
    }),
  );

  /* ---------------------------- observation ----------------------------- */

  server.registerTool(
    'mc_state',
    {
      title: 'Player and world state',
      description: 'Current state of the active session. Mineflayer/adapted: position, yaw/pitch, health/food/XP, game mode, dimension, time, weather, held item, player list. headlessmc: normalized HMC metrics (player.position, health, dimension, server address, ping, TPS, players) plus raw metrics.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    wrap(agent, async () => jsonResult(await agent.dispatch('state'))),
  );

  server.registerTool(
    'mc_observe',
    {
      title: 'Composite observation snapshot',
      description:
        'One-call observation. mineflayer/adapted: state + nearbyBlocks histogram/nearest + nearbyEntities + inventory + chat. headlessmc: state + current GUI screen + renderedText captured from Minecraft\'s font renderer (HUD/chat/menus via HMC-Specifics `render`). Capabilities differ per backend; unsupported fields are omitted and noted.',
      inputSchema: {
        radius: z.number().int().min(2).max(16).optional().describe('mineflayer: block scan radius (default 8)'),
        entityRadius: z.number().int().min(1).max(64).optional().describe('mineflayer: entity scan radius (default 16)'),
        includeBlocks: z.boolean().optional(),
        includeEntities: z.boolean().optional(),
        includeInventory: z.boolean().optional(),
        chatLimit: z.number().int().min(0).max(50).optional(),
        includeRender: z.boolean().optional().describe('headlessmc: capture rendered on-screen text (default true)'),
        renderMs: z.number().int().min(50).max(2000).optional().describe('headlessmc: render capture window in ms (default 250)'),
      },
      annotations: READ_ONLY,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('observe', args))),
  );

  server.registerTool(
    'mc_screen',
    {
      title: 'Current screen / open container',
      description:
        'Returns the currently displayed screen. headlessmc: get_screen JSON (screen class + buttons/text fields with ids, texts, positions, enabled) — "screen":null means in the world. mineflayer/adapted: open container window with slots (or screen:null; bots have no rendered GUI).',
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
      description: 'Sends a chat message, or a server command when the message starts with "/". Works in every mode (mineflayer bot.chat / headlessmc HMC-Specifics chat).',
      inputSchema: {
        message: z.string().min(1).max(256).describe('Chat message or /command (max 256 chars, single line)'),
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
        ticks: z.number().int().min(1).max(1200).optional().describe('Duration in game ticks (20 ticks = 1s)'),
        durationMs: z.number().int().min(50).max(60000).optional().describe('Duration in milliseconds (alternative to ticks)'),
        yaw: z.number().optional().describe('mineflayer: look yaw (degrees) before moving'),
        pitch: z.number().optional().describe('mineflayer: look pitch (degrees) before moving'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('move', args))),
  );

  server.registerTool(
    'mc_look',
    {
      title: 'Change view direction (mineflayer/adapted)',
      description: 'Turns the bot to yaw/pitch (degrees) or towards x,y,z. Supported in mineflayer/adapted mode; returns UNSUPPORTED_BY_MODE in headlessmc mode (HMC-Specifics has no mouse-look command).',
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
      title: 'Interact with the world (mineflayer/adapted)',
      description:
        'World interaction for protocol-bot modes. action=use_item (holdTicks, offhand) | use_block (x,y,z) | dig_block (x,y,z,timeoutMs) | place_block (x,y,z,face) | attack_entity (entityId or type/name, radius) | switch_hotbar (slot 0-8) | respawn | drop_item (all). In headlessmc mode returns UNSUPPORTED_BY_MODE (use mc_click / mc_set_text / mc_press_key / mc_chat / mc_game_command).',
      inputSchema: {
        action: z.enum(['use_item', 'use_block', 'dig_block', 'break_block', 'place_block', 'attack_entity', 'switch_hotbar', 'respawn', 'drop_item']),
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        face: z.enum(['up', 'down', 'north', 'south', 'east', 'west']).optional(),
        entityId: z.number().int().optional(),
        type: z.string().optional().describe('Entity type/name to search, e.g. pig or zombie'),
        name: z.string().optional(),
        radius: z.number().min(1).max(32).optional(),
        slot: z.number().int().min(0).max(8).optional(),
        all: z.boolean().optional(),
        holdTicks: z.number().int().min(0).max(600).optional(),
        offhand: z.boolean().optional(),
        timeoutMs: z.number().int().min(500).max(60000).optional(),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => jsonResult(await agent.dispatch('interact', args))),
  );

  /* --------------------------- GUI / HMC control ------------------------ */

  server.registerTool(
    'mc_click',
    {
      title: 'Click a GUI element (headlessmc) or inventory slot (mineflayer)',
      description:
        'headlessmc: clicks a button/text field of the current screen by elementId (id from mc_screen elements[].id), optional button 0=left/1=right; returns the new screen. mineflayer/adapted: clicks an inventory/container slot by slot index (button/mode), using bot.clickWindow.',
      inputSchema: {
        elementId: z.number().int().optional().describe('headlessmc: screen element id from mc_screen'),
        id: z.number().int().optional().describe('Alias of elementId'),
        slot: z.number().int().min(0).optional().describe('mineflayer: inventory/container slot index'),
        button: z.number().int().min(0).max(1).optional().describe('0 = left, 1 = right'),
        mode: z.enum(['left', 'right', 'shift', 'quick_move', 'number_key', 'swap', 'throw']).optional().describe('mineflayer click mode'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => {
      const backendName = agent.session?.backend;
      if (backendName === 'mineflayer') return jsonResult(await agent.dispatch('click', { ...args, mode: args.mode || (args.button === 1 ? 'right' : 'left') }));
      return jsonResult(await agent.dispatch('click', args));
    }),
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
      description: 'Waits for the given ms or ticks (20 ticks = 1s) and returns the fresh state.',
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
      title: 'Go to coordinates / player (Baritone-grade pathfinding)',
      description:
        'High-level goto. mineflayer/adapted: mineflayer-pathfinder with digging, 1x1 towers, auto scaffolding blocks, parkour/sprint, lava/fire avoidance, stuck recovery (nudge + replan) and danger guards (low health / lava / drowning abort with a structured reason). headlessmc: sends Baritone `#goto <x> <z>` (or `#goto <x> <y> <z>`) to the real client and tracks position/health via get_state + chat receipts; requires the Baritone NeoForge mod loaded in the client. Starts a background task (taskId) and waits up to waitMs (default = timeoutMs). Returns structured JSON: { ok, taskId, type, state: running|completed|failed|cancelled, goal, progress, result, error:{reason,...} }. Starting a new nav task supersedes the previous one; cancel with mc_stop, inspect with mc_path.',
      inputSchema: {
        x: z.number().optional().describe('Target X (block coordinate)'),
        y: z.number().optional().describe('Target Y (optional in mineflayer GoalNear and headlessmc #goto x z)'),
        z: z.number().optional().describe('Target Z (block coordinate)'),
        target: z.string().optional().describe('mineflayer: player name or entity name to walk near (ignored in headlessmc; use mc_follow)'),
        player: z.string().optional().describe('Alias of target'),
        entityId: z.number().int().optional().describe('mineflayer: entity id to walk near'),
        type: z.string().optional().describe('mineflayer: entity type (e.g. cow, villager)'),
        range: z.number().min(0).max(32).optional().describe('mineflayer: GoalNear tolerance in blocks (default 1 for coords, 2 for entities)'),
        goal: z.enum(['near', 'xz', 'block']).optional().describe('mineflayer goal type: near (GoalNear, default when y given), xz (GoalXZ, default without y), block (GoalBlock exact)'),
        timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Task timeout (default 180000ms)'),
        waitMs: z.number().int().min(0).max(1800000).optional().describe('How long this tool call waits for completion before returning state="running" (default = timeoutMs)'),
        stuckMs: z.number().int().min(2000).max(300000).optional().describe('headlessmc/mineflayer: no-movement threshold before stuck recovery/failure (default 6000 mineflayer / 15000 headlessmc)'),
        scaffoldMin: z.number().int().min(0).max(128).optional().describe('mineflayer: target scaffolding-block supply to gather before pathing (default 8)'),
        scaffoldBudgetMs: z.number().int().min(0).max(30000).optional().describe('mineflayer: time budget for gathering scaffolding blocks (default 2200ms)'),
      },
      annotations: ACTION,
    },
    wrap(agent, async (args) => navResult(await agent.dispatch('goto', args))),
  );

  server.registerTool(
    'mc_mine',
    {
      title: 'Mine blocks: type / coordinates / region / count (Baritone-grade)',
      description:
        'High-level mining that paths to each target and collects drops. mineflayer/adapted: args block (name or array), or x,y,z for one block, or from/to region (box); count (default 1, 0 or all=true = mine all found up to max), radius (default 32), collect (default true). Returns mined count, per-item collected inventory delta and structure errors (NO_LOCATIONS / NO_PATH / PARTIAL / DANGER_* / STUCK / TIMEOUT). headlessmc: sends Baritone `#mine [quantity] <block...>` to the real client; quantity is Baritone\'s desired total inventory count (0 = all it can find); coordinate/region mining is mineflayer-only. Requires the Baritone mod + the MinecraftAgentMux Baritone bridge warm-up mod (client-mods/baritone-bridge, auto-installed) to avoid Baritone 1.11.x\'s #mine client-thread deadlock. Supports taskId/state/waitMs/mc_stop/mc_path.',
      inputSchema: {
        block: z.union([z.string(), z.array(z.string())]).optional().describe('Block name(s): "oak_log" or ["stone","coal_ore"]'),
        blocks: z.union([z.string(), z.array(z.string())]).optional().describe('Alias of block'),
        x: z.number().optional().describe('mineflayer: specific block X'),
        y: z.number().optional().describe('mineflayer: specific block Y'),
        z: z.number().optional().describe('mineflayer: specific block Z'),
        from: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('mineflayer: region min corner'),
        to: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('mineflayer: region max corner'),
        count: z.number().int().min(0).max(512).optional().describe('Number of blocks to mine (default 1; 0 = all up to max). headlessmc: Baritone quantity = desired total inventory count'),
        max: z.number().int().min(1).max(512).optional().describe('Cap when count=0/all=true (default 64)'),
        radius: z.number().min(2).max(128).optional().describe('mineflayer: block search radius (default 32)'),
        all: z.boolean().optional().describe('Mine all matching blocks up to max'),
        collect: z.boolean().optional().describe('mineflayer: walk to dropped items (default true)'),
        legitMine: z.boolean().optional().describe('headlessmc: set Baritone legitMine=true before #mine'),
        warmupTimeoutMs: z.number().int().min(5000).max(180000).optional().describe('headlessmc: how long to wait for the Baritone warm-up bridge before failing with WARMUP_REQUIRED (default 90000)'),
        scaffoldMin: z.number().int().min(0).max(128).optional().describe('mineflayer: target scaffolding-block supply to gather before mining (default 8)'),
        scaffoldBudgetMs: z.number().int().min(0).max(30000).optional().describe('mineflayer: budget for gathering scaffolding blocks before the task (default 1800ms)'),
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
