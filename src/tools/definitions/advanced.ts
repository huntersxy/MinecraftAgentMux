/**
 * Advanced tools (6): deterministic semantic shortcuts ("golden finger"
 * actions) that compose perception, inventory, navigation and acquisition.
 * Declarative contracts only; handlers are bound separately.
 */
import { z } from 'zod';
import { defineTool } from '../core/registry.ts';
import type { AnyToolDefinition } from '../core/types.ts';
import {
  ACTION_ANNOTATIONS,
  DESTRUCTIVE_ANNOTATIONS,
  LONG_EXCLUSIVE_EXECUTION,
  MUTATE_EXECUTION,
  READ_ANNOTATIONS,
  READ_EXECUTION,
  WORKER_ADMIN_AUDIENCES,
  blockPositionSchema,
  positionSchema,
} from './common.ts';

function requireEntitySelector(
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

export const searchTool = defineTool({
  name: 'search',
  category: 'advanced',
  title: 'Search for items in containers',
  description:
    'Find where items are stored. Merges live scans of nearby containers with the persistent container index (including unloaded/remembered hits marked stale). Returns numbered result ids with item, count, container type/position, distance, source and freshness; pass an id to mc_get. Read-only: never withdraws items and never invents freshness.',
  inputSchema: z.object({
    item: z.string().min(1).describe('Item id/name to find (e.g. "iron_ingot")'),
    count: z.number().int().min(1).max(2304).optional().default(1).describe('Desired quantity (default 1)'),
    near: positionSchema.optional().describe('Search center; defaults to the current player position'),
    radius: z.number().min(1).max(256).optional().describe('Radius in blocks for live container scanning (default: backend/service default)'),
    includeUnloaded: z.boolean().optional().default(true)
      .describe('Also include persisted index hits for unloaded/out-of-range containers (default true); they are clearly marked'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of results to return'),
  }),
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['search'] },
  execution: READ_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'search', 'readonly'],
});

const getSourceSchema = z.union([
  z.enum(['auto', 'inventory', 'containers']).describe('Where to look: auto, inventory or containers'),
  z.object({
    kind: z.literal('container'),
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  }).describe('An explicit container block position'),
]);

export const getTool = defineTool({
  name: 'get',
  category: 'advanced',
  title: 'Take items from a container or inventory',
  description:
    'Move items into the inventory. Prefer a result id from mc_search: travels to that container, opens it, withdraws the requested count and verifies the inventory afterwards. Also accepts item (+ optional from) when the source is known. Target moved, quantity short or item missing -> structured failure telling you to search again; never silently takes the wrong item.',
  inputSchema: z.object({
    id: z.union([z.string().min(1), z.number().int()]).optional().describe('Result id from mc_search (preferred)'),
    item: z.string().min(1).optional().describe('Item id/name when not using a search result id'),
    count: z.number().int().min(1).max(2304).optional().default(1).describe('Quantity to take (default 1)'),
    from: getSourceSchema.optional().describe('Source: auto (default), inventory, containers or a specific container position'),
  }).superRefine((value, ctx) => {
    if (value.id === undefined && value.item === undefined) {
      ctx.addIssue({ code: 'custom', path: ['id'], message: 'id or item is required' });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['get'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'container', 'items'],
});

export const craftTool = defineTool({
  name: 'craft',
  category: 'advanced',
  title: 'Plan or craft an item',
  description:
    'Craft/acquire an item using inventory, nearby or indexed workstations and recipes. mode=plan (default) only inspects and returns actionable options (take_ready, craft_direct, withdraw_and_craft, smelt, gather_missing, ...); mode=execute runs the chosen/auto strategy, walks to the needed station and verifies the result. Missing materials return gaps and next-step suggestions.',
  inputSchema: z.object({
    item: z.string().min(1).describe('Target item id/name (e.g. "iron_pickaxe", "torch")'),
    count: z.number().int().min(1).max(2304).optional().default(1)
      .describe('Incremental quantity to acquire in this call (default 1)'),
    mode: z.enum(['plan', 'execute']).optional().default('plan')
      .describe('plan (default): inspect and return options without crafting; execute: run the strategy'),
    strategy: z.enum(['auto', 'take_ready', 'craft_direct', 'withdraw_and_craft', 'smelt', 'cancel']).optional()
      .describe('Execution strategy for mode="execute" (auto ranks feasible options; cancel ends planning)'),
    inspectChests: z.boolean().optional().default(false)
      .describe('Allow opening nearby unindexed containers while planning (default false)'),
    searchRadius: z.number().int().min(4).max(64).optional().describe('Radius in blocks for container/workstation scans'),
    allowSubCraft: z.boolean().optional().describe('Allow intermediate sub-crafts such as planks/sticks (default true)'),
    allowPlaceCraftingTable: z.boolean().optional().describe('Allow placing a crafting table from inventory when none is nearby (default true)'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['craft'] },
  execution: LONG_EXCLUSIVE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'crafting', 'workstation'],
});

export const smeltTool = defineTool({
  name: 'smelt',
  category: 'advanced',
  title: 'Plan, start, monitor or collect smelting',
  description:
    'Smelting workflow around furnaces. action: plan (inspect recipe/fuel availability and return a plan), start (load input/fuel at the furnace and smelt, waiting or returning a task), status (inspect furnace progress) or collect (take smelted output and return leftovers). Provide input (e.g. raw_iron) for plan/start, or item (desired smelted output, e.g. iron_ingot) to look up a compatible recipe. Missing input/fuel returns structured gaps.',
  inputSchema: z.object({
    action: z.enum(['plan', 'start', 'status', 'collect']).optional().default('plan')
      .describe('plan (default) | start | status | collect'),
    input: z.string().min(1).optional().describe('Item to smelt (required for plan/start, e.g. "raw_iron")'),
    item: z.string().min(1).optional().describe('Optional smelted output item id/name to narrow recipes (alternative to input for plan/start)'),
    count: z.number().int().min(1).max(2304).optional().describe('Quantity to smelt or collect'),
    fuel: z.string().min(1).optional().describe('Fuel item id/name (default: best available fuel)'),
    fuelCount: z.number().int().min(1).max(2304).optional().describe('Fuel quantity to load (default: enough for count)'),
    pos: blockPositionSchema.optional().describe('Furnace block position; omit to find/remember the nearest usable furnace'),
    timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Timeout for start/wait operations in ms'),
  }).superRefine((value, ctx) => {
    if ((value.action === 'plan' || value.action === 'start') && value.input === undefined && value.item === undefined) {
      ctx.addIssue({ code: 'custom', path: ['input'], message: `input or item is required for action="${value.action}"` });
    }
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['smelt'] },
  execution: LONG_EXCLUSIVE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['acquisition', 'smelting', 'workstation'],
});

const gotoBlockTargetSchema = z.object({
  kind: z.literal('block'),
  block: z.string().min(1).describe('Block id/name to walk to (nearest match)'),
  radius: z.number().min(1).max(128).optional().describe('Search radius in blocks'),
});

const gotoEntityTargetSchema = z.object({
  kind: z.literal('entity'),
  player: z.string().min(1).optional(),
  entityId: z.number().int().optional(),
  type: z.string().min(1).optional(),
}).superRefine(requireEntitySelector);

const gotoPlaceTargetSchema = z.object({
  kind: z.literal('place'),
  placeId: z.string().min(1).optional(),
  placeType: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
}).superRefine((value, ctx) => {
  if (value.placeId === undefined && value.placeType === undefined && value.label === undefined) {
    ctx.addIssue({ code: 'custom', path: ['placeId'], message: 'placeId, placeType or label is required' });
  }
});

const gotoWaypointTargetSchema = z.object({
  kind: z.literal('waypoint'),
  name: z.string().min(1).describe('Saved waypoint name'),
});

export const gotoTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('position'),
    x: z.number(),
    y: z.number(),
    z: z.number(),
  }).describe('Exact world position'),
  gotoBlockTargetSchema,
  gotoEntityTargetSchema,
  gotoPlaceTargetSchema,
  gotoWaypointTargetSchema,
]);

export const gotoTool = defineTool({
  name: 'goto',
  category: 'advanced',
  title: 'Go to a position, block, entity, place or waypoint',
  description:
    'One-shot arrival at a target using the navigation service: verifies arrival within range and handles obstacles/doors under existing safety rules. Targets: position, block (nearest), entity (player/id/type), perceived place/hotspot (placeId/placeType/label) or saved waypoint. Digging/placing blocks is disabled unless allowBreak/allowPlace is true. With default build protection, breaking also excludes structural blocks. Never travels across dimensions; stale/missing targets return structured failures. Use mc_follow for a moving target and mc_move only for local input.',
  inputSchema: z.object({
    target: gotoTargetSchema.describe('Destination: position | block | entity | place | waypoint'),
    range: z.number().min(0).max(32).optional().describe('Arrival tolerance in blocks (default: navigation default)'),
    timeoutMs: z.number().int().min(1000).max(3600000).optional().describe('Fail with timeout after this many ms (default 180000)'),
    dimension: z.string().min(1).optional().describe('Dimension the target belongs to; omit for the current dimension (no cross-dimension travel)'),
    allowBreak: z.boolean().optional().default(false).describe('Allow breaking blocks to open a route (default false)'),
    allowPlace: z.boolean().optional().default(false).describe('Allow placing temporary blocks to open a route (default false)'),
    background: z.boolean().optional().default(false)
      .describe('Return immediately with a taskId instead of waiting for arrival (cancel with mc_stop)'),
  }),
  annotations: { ...DESTRUCTIVE_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['goto'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'navigation'],
});

const followTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('player'),
    player: z.string().min(1).describe('Player name to follow'),
  }).describe('Follow a player'),
  z.object({
    kind: z.literal('entity'),
    entityId: z.number().int().optional(),
    player: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  }).superRefine(requireEntitySelector).describe('Follow an entity selected by id, player name or type'),
]);

export const followTool = defineTool({
  name: 'follow',
  category: 'advanced',
  title: 'Follow a player or entity',
  description:
    'Continuously follow a moving player/entity while keeping distance, until the stop condition, timeout, target loss or mc_stop. Returns a structured termination reason. Do not emulate following with repeated mc_goto calls; mc_goto is for a single destination.',
  inputSchema: z.object({
    target: followTargetSchema.describe('Moving target: kind="player" with player, or kind="entity" with entityId/player/type'),
    distance: z.number().min(1).max(64).optional().describe('Preferred follow distance in blocks (default 3)'),
    range: z.number().min(0.5).max(32).optional().describe('Distance tolerance around the preferred distance in blocks (default 2)'),
    timeoutMs: z.number().int().min(1000).max(86400000).optional().describe('Stop following after this many ms (default 180000)'),
    background: z.boolean().optional().default(false)
      .describe('Return immediately with a taskId instead of waiting for the follow to end (cancel with mc_stop)'),
  }),
  annotations: { ...ACTION_ANNOTATIONS, openWorldHint: true },
  requirements: { scope: 'in-world', backendCapabilities: ['follow'] },
  execution: MUTATE_EXECUTION,
  audiences: WORKER_ADMIN_AUDIENCES,
  toolsets: ['movement', 'navigation'],
});

/** All 6 advanced tools in canonical order. */
export const ADVANCED_TOOLS: readonly AnyToolDefinition[] = Object.freeze([
  searchTool,
  getTool,
  craftTool,
  smeltTool,
  gotoTool,
  followTool,
]);
