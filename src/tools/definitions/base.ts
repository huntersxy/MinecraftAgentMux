/**
 * Base tools (15): generic, backend-agnostic primitives. Declarative contracts
 * only; handlers are bound separately by the composition root.
 */
import { z } from 'zod';
import { defineTool } from '../core/registry.ts';
import type { AnyToolDefinition } from '../core/types.ts';
import {
  ACTION_ANNOTATIONS,
  ALL_AUDIENCES,
  CHAT_ADMIN_AUDIENCES,
  CHAT_EXECUTION,
  DESTRUCTIVE_ANNOTATIONS,
  EXCLUSIVE_EXECUTION,
  MUTATE_EXECUTION,
  READ_ANNOTATIONS,
  READ_EXECUTION,
  STOP_EXECUTION,
  WORKER_ADMIN_AUDIENCES,
  WORKER_PLUGIN_ADMIN_AUDIENCES,
  blockFaceSchema,
  positionSchema,
} from './common.ts';

/** Shared entity selector fields (at least one selector must be provided by the caller). */
function refineEntitySelector(
  value: {
    readonly entityId?: number | undefined;
    readonly player?: string | undefined;
    readonly type?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.entityId === undefined && value.player === undefined && value.type === undefined) {
    ctx.addIssue({ code: 'custom', path: ['entityId'], message: 'entityId, player or type is required' });
  }
}

export const statusTool = defineTool({
  name: 'status',
  category: 'base',
  title: 'Session and agent status',
  description:
    'Report session status: connection mode, backend, host/port, in-world state, capabilities and running tasks. Safe while disconnected; call it first when unsure whether the bot is connected.',
  inputSchema: z.object({}),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['lifecycle', 'readonly'],
});

export const connectTool = defineTool({
  name: 'connect',
  category: 'base',
  title: 'Connect to a Minecraft server',
  description:
    'Connect to a server (or reuse the matching live session) and keep it alive across turns. mode=auto probes the server and routes to mineflayer, adapted:<id> or headlessmc. Do not disconnect after each task; disconnect only when the owner explicitly asks to leave.',
  inputSchema: z.object({
    host: z.string().min(1).optional().describe('Server host (required unless hostPort is given)'),
    port: z.number().int().min(1).max(65535).optional().describe('Server port; defaults to saved config or 25565'),
    hostPort: z.string().regex(/^.+:\d{1,5}$/, 'expected "host:port"').optional()
      .describe('Alternative to host+port, e.g. "127.0.0.1:25565"'),
    username: z.string().min(1).max(32).optional().describe('Player username (offline default: AgentBot)'),
    mode: z.string().min(1).optional().describe('auto (default) | mineflayer | adapted:<id> | headlessmc'),
    version: z.string().min(1).optional().describe('Minecraft version override (default: derived from server ping)'),
    auth: z.enum(['offline', 'microsoft']).optional().describe('Authentication mode (default offline)'),
    reconnect: z.boolean().optional().describe('Reconnect even if already connected to the same server'),
    forceProbe: z.boolean().optional().describe('Ignore cached server detection and probe again'),
    timeoutMs: z.number().int().min(1000).max(660000).optional().describe('Overall connect timeout in ms'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'session' },
  execution: EXCLUSIVE_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['lifecycle'],
});

export const disconnectTool = defineTool({
  name: 'disconnect',
  category: 'base',
  title: 'Disconnect from the server',
  description:
    'Leave the current server/session. Only use when the owner explicitly asks to leave, switch servers or stop the client; never disconnect at the end of a task.',
  inputSchema: z.object({
    keepClient: z.boolean().optional().describe('headlessmc only: keep the real client running, disconnect from the server only'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  requirements: { scope: 'session' },
  execution: EXCLUSIVE_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['lifecycle'],
});

export const chatTool = defineTool({
  name: 'chat',
  category: 'base',
  title: 'Send chat or a server command',
  description:
    'Send a chat message to the server/players, or a command when the message starts with "/". Use messageBase64 for lossless non-ASCII text on legacy shells. Chat is the owner-facing voice channel and is forbidden for the Worker profile.',
  inputSchema: z.object({
    message: z.string().min(1).max(256).optional().describe('Chat message or /command (single line, max 256 chars)'),
    messageBase64: z.string().min(1).max(1024).optional()
      .describe('UTF-8 base64 encoded message (lossless transport for non-ASCII text)'),
    force: z.boolean().optional().describe('Bypass the garbled "???" guard when question marks are intentional'),
  }).superRefine((value, ctx) => {
    if (value.message === undefined && value.messageBase64 === undefined) {
      ctx.addIssue({ code: 'custom', path: ['message'], message: 'message or messageBase64 is required' });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['chat'] },
  execution: CHAT_EXECUTION,
  audiences: CHAT_ADMIN_AUDIENCES,
  toolsets: ['communication'],
});

export const waitTool = defineTool({
  name: 'wait',
  category: 'base',
  title: 'Wait',
  description:
    'Wait for a duration in milliseconds or game ticks (20 ticks = 1 second) and return the fresh state. Do not poll long-running work with wait; use background tasks and stop/wait for their results instead.',
  inputSchema: z.object({
    ms: z.number().int().min(1).max(300000).optional().describe('Wait duration in milliseconds'),
    ticks: z.number().int().min(1).max(6000).optional().describe('Wait duration in game ticks (20 ticks = 1 second)'),
  }).superRefine((value, ctx) => {
    const hasMs = value.ms !== undefined;
    const hasTicks = value.ticks !== undefined;
    if (!hasMs && !hasTicks) {
      ctx.addIssue({ code: 'custom', path: ['ms'], message: 'ms or ticks is required' });
    } else if (hasMs && hasTicks) {
      ctx.addIssue({ code: 'custom', path: ['ticks'], message: 'provide only one of ms or ticks' });
    }
  }),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['lifecycle', 'readonly'],
});

export const stopTool = defineTool({
  name: 'stop',
  category: 'base',
  title: 'Stop running actions and tasks',
  description:
    'Cancel running action(s), navigation task(s) and background work. Pass taskId to cancel only that task; omit it to stop everything. Stopping is always safe and idempotent.',
  inputSchema: z.object({
    taskId: z.string().min(1).optional().describe('Cancel only the task with this id; omit to stop all running tasks/actions'),
    reason: z.string().min(1).max(500).optional().describe('Reason recorded with the cancellation'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  requirements: { scope: 'session' },
  execution: STOP_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['lifecycle', 'control'],
});

const lookTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('position'),
    x: z.number(),
    y: z.number(),
    z: z.number(),
  }).describe('Look at a world position'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(refineEntitySelector).describe('Look at an entity selected by id, player name or type'),
]);

export const lookTool = defineTool({
  name: 'look',
  category: 'base',
  title: 'Turn the view (aim)',
  description:
    'Turn the player view: set absolute yaw/pitch or face a world position or entity (mutually exclusive). Aiming does not move the player; combine with mc_use/mc_attack/mc_dig for targeted actions.',
  inputSchema: z.object({
    yaw: z.number().optional().describe('Absolute yaw in degrees (0=south, 90=west, -90=east); normalized by the handler'),
    pitch: z.number().min(-90).max(90).optional().describe('Absolute pitch in degrees (-90=straight up, 90=straight down)'),
    target: lookTargetSchema.optional().describe('World position or entity to face; mutually exclusive with yaw/pitch'),
  }).superRefine((value, ctx) => {
    const hasAngles = value.yaw !== undefined || value.pitch !== undefined;
    const hasTarget = value.target !== undefined;
    if (hasAngles && hasTarget) {
      ctx.addIssue({ code: 'custom', path: ['target'], message: 'target cannot be combined with yaw/pitch' });
    } else if (!hasAngles && !hasTarget) {
      ctx.addIssue({ code: 'custom', path: ['yaw'], message: 'provide yaw/pitch or target' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['look'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'control'],
});

export const moveTool = defineTool({
  name: 'move',
  category: 'base',
  title: 'Local movement (open-loop)',
  description:
    'Apply local movement input for a short duration: forward/back/strafe throttles with optional jump, sneak and sprint. This is open-loop body control: it does not pathfind, avoid obstacles or guarantee arrival; use mc_goto to reach a target and mc_follow to follow a moving target.',
  inputSchema: z.object({
    forward: z.number().min(0).max(1).optional().describe('Forward throttle 0..1'),
    back: z.number().min(0).max(1).optional().describe('Backward throttle 0..1 (cannot be combined with forward)'),
    strafe: z.number().min(-1).max(1).optional().describe('Sideways throttle: +1 left, -1 right'),
    jump: z.boolean().optional().describe('Hold jump for the duration (use a short duration for a tap)'),
    sneak: z.boolean().optional().describe('Hold sneak for the duration'),
    sprint: z.boolean().optional().describe('Hold sprint for the duration'),
    allowWater: z.boolean().optional().describe('Allow swimming/moving through water instead of aborting on water contact (e.g. to escape water)'),
    emergencyEscape: z.boolean().optional().describe('Continue moving even at critically low health so the player can escape danger or reach food/shelter'),
    durationMs: z.number().int().min(50).max(60000).optional().describe('How long to hold inputs in ms (default 250 when ticks is omitted)'),
    ticks: z.number().int().min(1).max(1200).optional().describe('How long to hold inputs in game ticks (takes precedence over durationMs)'),
  }).superRefine((value, ctx) => {
    const hasThrottle = (value.forward ?? 0) > 0 || (value.back ?? 0) > 0 || (value.strafe ?? 0) !== 0;
    const hasToggle = value.jump === true || value.sneak === true || value.sprint === true;
    if (!hasThrottle && !hasToggle) {
      ctx.addIssue({
        code: 'custom',
        path: ['forward'],
        message: 'at least one movement input (forward, back, strafe, jump, sneak or sprint) is required',
      });
    }
    if ((value.forward ?? 0) > 0 && (value.back ?? 0) > 0) {
      ctx.addIssue({ code: 'custom', path: ['back'], message: 'forward and back cannot both be set' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['move'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'control'],
});

const useTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('block'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
    face: blockFaceSchema.optional().describe('Clicked block face (default backend choice)'),
  }).describe('Use/place against a block face'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(refineEntitySelector).describe('Use an item on an entity'),
  z.object({
    kind: z.literal('item'),
    item: z.string().min(1).describe('Item id/name to use from the inventory'),
  }).describe('Use a specific inventory item'),
  z.object({ kind: z.literal('held') }).describe('Use the currently held item/block'),
]);

export const useTool = defineTool({
  name: 'use',
  category: 'base',
  title: 'Use (right-click primitive)',
  description:
    'Right-click/use primitive: use the held item (default), use a specific inventory item, interact with a block face or use an item on an entity. Block targets out of reach are approached automatically. Purely mechanical: what the use does is decided by the game; holdMs controls hold duration.',
  inputSchema: z.object({
    target: useTargetSchema.optional().describe('What to use; omit to use with the currently held item (same as kind="held")'),
    holdMs: z.number().int().min(0).max(30000).optional().describe('How long to hold the use button in ms (0 = single tap)'),
    button: z.enum(['left', 'right']).optional().default('right').describe('Mouse button (default right)'),
    offhand: z.boolean().optional().describe('Use the offhand item instead of the main hand'),
    slot: z.number().int().min(0).max(45).optional().describe('Inventory/hotbar slot to use as the item source'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['use'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'control'],
});

export const attackTool = defineTool({
  name: 'attack',
  category: 'base',
  title: 'Attack an entity (left-click)',
  description:
    'Attack an entity selected by entityId, player name or entity type. Performs `times` hits with optional hold and interval; returns what was hit and the observed result. Does not choose combat strategy or auto-target threats.',
  inputSchema: z.object({
    entityId: z.number().int().optional().describe('Entity id from mc_observe'),
    player: z.string().min(1).optional().describe('Player name to attack'),
    type: z.string().min(1).optional().describe('Entity type/name to attack (e.g. "zombie"); the nearest match is used'),
    radius: z.number().min(1).max(64).optional().describe('Search radius when selecting by player/type'),
    holdMs: z.number().int().min(0).max(30000).optional().describe('How long to hold the attack button per hit in ms (0 = instant hit)'),
    times: z.number().int().min(1).max(64).optional().default(1).describe('Number of hits (default 1)'),
    intervalMs: z.number().int().min(0).max(5000).optional().describe('Pause between hits in ms'),
  }).superRefine((value, ctx) => {
    if (value.entityId === undefined && value.player === undefined && value.type === undefined) {
      ctx.addIssue({ code: 'custom', path: ['entityId'], message: 'one of entityId, player or type is required' });
    }
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['attack'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'combat', 'control'],
});

const digTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('block'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  }).describe('Dig a block at exact coordinates'),
  z.object({
    kind: z.literal('nearest'),
    block: z.string().min(1).describe('Block id/name to find and dig'),
    radius: z.number().min(1).max(64).optional().describe('Search radius in blocks'),
  }).describe('Dig the nearest matching block'),
  z.object({ kind: z.literal('look') }).describe('Dig the block under the crosshair'),
]);

export const digTool = defineTool({
  name: 'dig',
  category: 'base',
  title: 'Dig / break a block (left-click)',
  description:
    'Break a block at exact coordinates, the nearest block of a type, or the block under the crosshair (default). Automatically walks within dig reach if the target block is out of reach or occluded, equips a harvest-capable tool from inventory, and picks up dropped items (pass allowDrop:true to leave drops on ground). Refuses structural blocks. Targets one block per call.',
  inputSchema: z.object({
    target: digTargetSchema.optional().describe('Block to dig; omit for the block under the crosshair'),
    holdMs: z.number().int().min(0).max(300000).optional().describe('Maximum hold time per block in ms'),
    allowDrop: z.boolean().optional().describe('Leave drops on the ground instead of collecting them (default false: automatically walk over and collect drops after digging)'),
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['dig'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'mining', 'control'],
});

export const clickTool = defineTool({
  name: 'click',
  category: 'base',
  title: 'Click a GUI/inventory slot or element',
  description:
    'GUI click primitive. Click a container/inventory slot from mc_screen (mode click/shift/quick_move/number_key/swap/throw), close the open GUI window with mode="close", or click a native GUI element id (headless clients). Use mc_screen first to discover slots and element ids.',
  inputSchema: z.object({
    slot: z.number().int().min(0).max(255).optional().describe('Inventory/container slot index from mc_screen (omit when mode="close")'),
    elementId: z.number().int().optional().describe('Native GUI element id from mc_screen elements[] (headless clients)'),
    button: z.enum(['left', 'right', 'middle']).optional().default('left').describe('Mouse button (default left)'),
    mode: z.enum(['click', 'shift', 'quick_move', 'number_key', 'swap', 'throw', 'close']).optional().default('click')
      .describe('Slot click mode (default click): click, shift, quick_move, number_key, swap, throw, or close (closes open container/menu)'),
    key: z.number().int().min(0).max(8).optional().describe('Hotbar key 0-8 for mode="number_key" or "swap"'),
    count: z.number().int().min(1).max(64).optional().describe('For mode="throw": number of items to drop (default 1)'),
  }).superRefine((value, ctx) => {
    if (value.mode !== 'close' && value.slot === undefined && value.elementId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['slot'], message: 'slot or elementId is required' });
    }
    if ((value.mode === 'number_key' || value.mode === 'swap') && value.key === undefined) {
      ctx.addIssue({ code: 'custom', path: ['key'], message: `key is required for mode="${value.mode}"` });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['click'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['interaction', 'gui', 'control'],
});

export const screenTool = defineTool({
  name: 'screen',
  category: 'base',
  title: 'Read the current GUI/container screen',
  description:
    'Read the currently open GUI/container: screen type, title, slot list with items and (when supported) clickable elements with ids. Read-only; use mc_click with the returned slot/elementId to interact.',
  inputSchema: z.object({
    slots: z.boolean().optional().default(true).describe('Include slot details (default true); false omits the slot list'),
    minimize: z.boolean().optional().default(false).describe('Return a compact view: omit empty slots and verbose item metadata'),
    includeElements: z.boolean().optional().describe('Include clickable GUI elements when the backend exposes them'),
  }),
  annotations: READ_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['screen'] },
  execution: READ_EXECUTION,
  audiences: WORKER_PLUGIN_ADMIN_AUDIENCES,
  toolsets: ['observation', 'gui', 'readonly'],
});

export const observeTool = defineTool({
  name: 'observe',
  category: 'base',
  title: 'Observe the world, perception atlas and map',
  description:
    'Read-only perception and map tool. Use entities for nearby live mobs/players (position, health, isHostile), drops for nearby dropped items, map_image for a 2D map PNG, drone for live 3D voxel data, drone_image for a four-panel PNG, and drone_image when terrain is unclear. Other actions: state, scene (default), features, blocks (radius max 32; nearbyBlocks.positions lists up to 128 coordinates), hotspots, inspect, legend.',
  inputSchema: z.object({
    action: z.enum(['state', 'scene', 'drops', 'features', 'blocks', 'hotspots', 'inspect', 'legend', 'map_image', 'views', 'drone', 'drone_image', 'entities']).optional().default('scene'),
    radius: z.number().min(1).max(256).optional().describe('Query radius in blocks (clamped to 32 for action="blocks", 16 for scene/drops default scans)'),
    center: positionSchema.optional().describe('Query center; defaults to the player position'),
    bounds: z.object({
      min: positionSchema,
      max: positionSchema,
    }).optional().describe('Axis-aligned world bounds for map/blocks queries'),
    level: z.number().int().min(0).max(4).optional().describe('Semantic LOD level for features/map queries (0 overview .. 4 detail)'),
    placeId: z.string().min(1).optional().describe('Hotspot/place id to inspect (action="inspect")'),
    layers: z.array(z.string().min(1)).optional().describe('Map layer names for map_image (e.g. terrain, hotspots, players)'),
    blockTypes: z.array(z.string().min(1)).optional().describe('Block names to filter in blocks queries'),
    hotspotTypes: z.array(z.string().min(1)).optional().describe('Hotspot types to filter in hotspots queries'),
    limit: z.number().int().min(1).max(500).optional().describe('Maximum entries to return'),
      includeStale: z.boolean().optional().describe('Include previously observed atlas records even when not recently seen; map cache never expires by time'),
    dimension: z.string().min(1).optional().describe('Dimension scope to query; defaults to the current dimension'),
  }).superRefine((value, ctx) => {
    if (value.action === 'inspect' && value.placeId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['placeId'], message: 'placeId is required for action="inspect"' });
    }
  }),
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['observe'] },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['observation', 'perception', 'map', 'readonly'],
});

export const inventoryTool = defineTool({
  name: 'inventory',
  category: 'base',
  title: 'Inspect and manage the inventory',
  description:
    'Inventory primitive. action: summary (default: counts, tools, food, empty slots), list (slot contents), equip (hold/wear an item or smart selector), eat (consume food, auto-select when item omitted), drop (discard an exact count or stack). summary/list are read-only; equip/eat/drop modify the inventory.',
  inputSchema: z.object({
    action: z.enum(['summary', 'list', 'equip', 'eat', 'drop']).optional().default('summary')
      .describe('summary (default: counts, tools, food/foods, bestTools) | list | equip | eat (auto-selects best food when item omitted; verifies consumption) | drop'),
    item: z.string().min(1).optional().describe('Item id/name or smart selector (best_pickaxe, best_sword, best_armor, food, ...) for equip/eat/drop'),
    count: z.number().int().min(1).max(2304).optional().describe('Exact quantity for drop'),
    slot: z.number().int().min(0).max(45).optional().describe('Inventory/hotbar slot index'),
    destination: z.enum(['hand', 'offhand', 'head', 'torso', 'legs', 'feet']).optional().describe('Equip destination (auto-detected for armor pieces and shield; default hand for other items)'),
    all: z.boolean().optional().describe('For drop: drop the full stack when count is omitted'),
    holdMs: z.number().int().min(0).max(10000).optional().describe('For eat: how long to hold use in ms'),
  }).superRefine((value, ctx) => {
    if (value.action === 'equip' && value.item === undefined && value.slot === undefined) {
      ctx.addIssue({ code: 'custom', path: ['item'], message: 'equip requires item or slot' });
    }
    if (value.action === 'drop' && value.item === undefined && value.slot === undefined) {
      ctx.addIssue({ code: 'custom', path: ['item'], message: 'drop requires item or slot' });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'in-world', backendCapabilities: ['inventory'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['inventory', 'items'],
});

/** All 15 base tools in canonical order. */
export const BASE_TOOLS: readonly AnyToolDefinition[] = Object.freeze([
  statusTool,
  connectTool,
  disconnectTool,
  chatTool,
  waitTool,
  stopTool,
  lookTool,
  moveTool,
  useTool,
  attackTool,
  digTool,
  clickTool,
  screenTool,
  observeTool,
  inventoryTool,
]);
