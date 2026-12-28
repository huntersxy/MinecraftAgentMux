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
  ALL_AUDIENCES,
  CHAT_EXECUTION,
  CHAT_WORKER_ADMIN_AUDIENCES,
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
  z.enum(['auto', 'drops', 'inventory', 'containers']).describe('Where to look: auto (checks nearby ground drops then containers), drops (pick up dropped items on the ground), inventory or containers'),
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
  title: 'Pick up nearby drops or take items from a container',
  description:
    'Move items into the inventory from nearby ground drops OR containers. For ground drops: call mc_get({ from: "drops" }) to pick up all nearby safe drops automatically (or filter with item/count/radius). For containers: prefer a result id from mc_search, or pass item + from:"containers" / {kind:"container",x,y,z}. With from:"auto" (default) and item (no id), nearby matching ground drops are picked up first before checking containers. Verifies inventory delta afterwards.',
  inputSchema: z.object({
    id: z.union([z.string().min(1), z.number().int()]).optional().describe('Result id from mc_search (preferred for containers)'),
    item: z.string().min(1).optional().describe('Item id/name to pick up or withdraw (optional when from="drops" to pick up all nearby drops)'),
    count: z.number().int().min(1).max(2304).optional().default(1).describe('Quantity to take (default 1; ignored as a cap when from="drops" without item)'),
    from: getSourceSchema.optional().describe('Source: auto (default), drops (ground dropped items), containers, inventory, or a specific container position'),
    radius: z.number().min(1).max(48).optional().describe('Search radius in blocks when picking up nearby drops (default 16)'),
  }).superRefine((value, ctx) => {
    if (value.from !== 'drops' && value.id === undefined && value.item === undefined) {
      ctx.addIssue({ code: 'custom', path: ['id'], message: 'id or item is required (unless from="drops")' });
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
    recipeIndex: z.number().int().min(0).max(500).optional()
      .describe('Optional recipeIndex from mode="plan" recipes[] to execute a specific recipe'),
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
    'One-shot arrival at a position, block, entity, place or waypoint in the current dimension. If stuck or no safe path is found, call mc_observe with action drone_image to inspect the terrain and cutaway. Enable allowBreak or allowPlace only when terrain changes are authorized. Build protection still applies. Use mc_follow for a moving target and mc_move for local input.',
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

const zoneKindSchema = z.enum(['player_build', 'public_building', 'mine', 'base', 'farm', 'protected']);
const zoneOriginSchema = z.enum(['active', 'passive']);
const zoneActionSchema = z.enum(['enter', 'break', 'mine', 'place', 'place_utility', 'interact', 'take', 'store']);
const zonePolicyOverrideSchema = z.object({
  allowEnter: z.boolean().optional(),
  allowBreak: z.boolean().optional(),
  allowMine: z.boolean().optional(),
  allowPlace: z.boolean().optional(),
  allowPlaceUtility: z.boolean().optional(),
  allowInteract: z.boolean().optional(),
  allowTake: z.boolean().optional(),
  allowStore: z.boolean().optional(),
  miningPreferred: z.boolean().optional(),
}).describe('Optional per-action policy overrides');

const mineShaftConfigSchema = z.object({
  entry: positionSchema.optional().describe('Shaft entrance coordinate inside the mine zone'),
  direction: z.enum(['north', 'south', 'east', 'west']).optional().describe('Initial descending direction'),
  style: z.enum(['staircase', 'quarry', 'branch']).optional().describe('Mine excavation style (default staircase)'),
  targetY: z.number().int().min(-58).max(319).optional().describe('Target depth Y level (default 16, e.g. -54 for diamonds)'),
});

export const zoneTool = defineTool({
  name: 'zone',
  category: 'advanced',
  title: 'Manage passive/active world zones and nearby signs',
  description:
    'Manage world zones and automatically read nearby signs. Passive discovery automatically detects other players\' buildings (`player_build`) AND nearby signs (e.g. a sign saying "这是农场 闲人勿进" auto-creates a no-entry `farm` zone with allowEnter=false). Use action="mark" to label areas (e.g. `public_building` for spawn house: interact/take/store/place utility blocks OK, NO mining within 24 blocks; `mine` for a deep-shaft mining zone). Actions: list (default, includes discovered signs), mark, update, unmark/delete, check (check enter/mine/break/place/interact/take/store), scan (scan buildings + signs), mining_plan (next deep-shaft steps).',
  inputSchema: z.object({
    action: z.enum(['list', 'mark', 'update', 'unmark', 'delete', 'check', 'scan', 'mining_plan']).optional().default('list')
      .describe('list (default) | mark | update | unmark | delete | check | scan | mining_plan'),
    zoneId: z.string().min(1).optional().describe('Existing zone id (for update/unmark/delete, promoting a passive zone, or mining_plan)'),
    kind: zoneKindSchema.optional().describe('Zone kind: player_build | public_building | mine | base | farm | protected'),
    origin: zoneOriginSchema.optional().describe('Filter list by origin: active | passive'),
    label: z.string().min(1).max(120).optional().describe('Human-readable label (e.g. "出生点公共屋", "一号矿区")'),
    bounds: z.object({
      min: positionSchema,
      max: positionSchema,
    }).optional().describe('Explicit 3D bounding box for the zone'),
    center: positionSchema.optional().describe('Center coordinate (used with radius when bounds is omitted; defaults to current player position)'),
    position: positionSchema.optional().describe('Position to check/plan from (alias of center)'),
    radius: z.number().min(1).max(128).optional().describe('Horizontal radius in blocks for mark/list/scan'),
    yMin: z.number().int().min(-64).max(319).optional().describe('Optional lower Y bound when marking by center+radius'),
    yMax: z.number().int().min(-64).max(319).optional().describe('Optional upper Y bound when marking by center+radius'),
    bufferRadius: z.number().int().min(0).max(128).optional()
      .describe('Horizontal no-mining buffer radius around non-mine zones (default: public_building=24, protected/base=16, player_build=4, farm=12, mine=0; extends at most 10 blocks below foundation, setting 0 disables buffer)'),
    ownerRef: z.string().min(1).max(64).optional().describe('Optional player name associated with the zone'),
    note: z.string().max(500).optional().describe('Optional notes or instructions for AI'),
    policy: zonePolicyOverrideSchema.optional(),
    checkAction: zoneActionSchema.optional().describe('Action to check for action="check" (default "mine")'),
    blockName: z.string().min(1).optional().describe('Target block name when checking break/mine'),
    itemName: z.string().min(1).optional().describe('Item/block name being placed when checking place'),
    mineShaft: mineShaftConfigSchema.optional().describe('Deep mine shaft configuration for kind="mine"'),
    maxSteps: z.number().int().min(1).max(32).optional().describe('Number of next shaft steps to plan (action="mining_plan")'),
    targetY: z.number().int().min(-58).max(319).optional().describe('Override target Y depth for action="mining_plan"'),
    recordProgress: z.object({
      currentY: z.number().int().min(-64).max(319).optional(),
      stepsDug: z.number().int().min(0).max(10000).optional(),
      targetY: z.number().int().min(-58).max(319).optional(),
    }).optional().describe('Persist updated shaft progress during action="mining_plan"'),
  }).superRefine((value, ctx) => {
    if (value.action === 'mark' && value.kind === undefined) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind is required for action="mark"' });
    }
    if ((value.action === 'update' || value.action === 'unmark' || value.action === 'delete') && value.zoneId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['zoneId'], message: `zoneId is required for action="${value.action}"` });
    }
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: CHAT_EXECUTION,
  audiences: CHAT_WORKER_ADMIN_AUDIENCES,
  toolsets: ['perception', 'map', 'mining', 'control'],
});

export const memoryTool = defineTool({
  name: 'memory',
  category: 'advanced',
  title: 'Cross-session memory, experience and onboarding briefing',
  description:
    'Persistent cross-session memory and distilled experience RAG (shared across bots on this server even when worldId changes). Start a new session with action="briefing" for base/stations coordinates, past lessons, hazards, mine zones, custom presets and learned strategy stats. Use action="search" (query) before unfamiliar tasks, "remember" (key/category/value/note/pos) to save coordinates/routes/facts, and "remember_experience" (task/summary/lessons/tags/tools/outcome, global:true for cross-server lessons) to save verified lessons. Also supports search_experiences, experiences, forget, forget_experience, context_pack, strategy_stats, episodes, stations and stats. Read calls never preempt running movement or tasks.',
  inputSchema: z.looseObject({
    action: z.string().min(1).max(40).optional()
      .describe('briefing (default when empty) | search | context_pack | remember | recall | forget | remember_experience | search_experiences | experiences | forget_experience | strategy_stats | stations | episodes | stats'),
    query: z.string().max(500).optional().describe('Natural language search query (Chinese or English; tool names like NO_PATH/mc_dig work well)'),
    task: z.string().max(500).optional().describe('Experience task/topic title for remember_experience'),
    summary: z.string().max(2000).optional().describe('Concise experience summary for remember_experience'),
    lessons: z.array(z.string().min(1).max(500)).max(20).optional().describe('Actionable lessons for remember_experience'),
    tags: z.array(z.string().min(1).max(80)).max(20).optional().describe('Keywords for retrieval (include tool names and English keywords)'),
    tools: z.array(z.string().min(1).max(60)).max(20).optional().describe('Related mc_* tool names'),
    outcome: z.string().max(30).optional().describe('Outcome label such as completed / partial / blocked'),
    key: z.string().max(200).optional().describe('World memory key (e.g. chest:home, mine:iron-east); auto-generated for remember when omitted'),
    category: z.string().max(60).optional().describe('World memory category (station, base, mine, hazard, route, tip, general)'),
    value: z.unknown().optional().describe('Structured value for world remember'),
    note: z.string().max(1000).optional().describe('Human-readable note for world remember'),
    pos: positionSchema.optional().describe('World position associated with a fact or hazard'),
    position: positionSchema.optional().describe('Reference position for spatial ranking'),
    domains: z.union([z.array(z.string()), z.string()]).optional().describe('Restrict RAG domains: world, experience, incidents, chests'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return'),
    minScore: z.number().min(0).max(1).optional().describe('Minimum RAG score threshold'),
    global: z.boolean().optional().describe('Save lesson under cross-server global scope (same dimension) so all servers inherit it'),
    allScopes: z.boolean().optional().describe('Search/list across all scopes (default false: current server family + global lessons)'),
    id: z.string().optional().describe('Entry id for forget_experience'),
    tool: z.string().optional().describe('Tool filter for strategy_stats or episodes'),
    target: z.string().optional().describe('Target filter for strategy_stats or episodes'),
    strategy: z.string().optional().describe('Strategy filter for strategy_stats or episodes'),
    includeHistory: z.boolean().optional().describe('Include raw episode history in experiences list (default false)'),
    confirm: z.boolean().optional().describe('Confirmation flag for clear/delete actions'),
  }),
  annotations: ACTION_ANNOTATIONS,
  requirements: { scope: 'session' },
  execution: READ_EXECUTION,
  audiences: ALL_AUDIENCES,
  toolsets: ['memory', 'learning', 'context'],
});

/** All 8 advanced tools in canonical order. */
export const ADVANCED_TOOLS: readonly AnyToolDefinition[] = Object.freeze([
  searchTool,
  getTool,
  craftTool,
  smeltTool,
  gotoTool,
  followTool,
  zoneTool,
  memoryTool,
]);
