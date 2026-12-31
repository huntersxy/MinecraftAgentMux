/**
 * Adapters from the new tool-layer argument/result contracts to the migrated
 * domain services (`NavigationService`, `SearchService`, `CraftService`,
 * `SmeltService`, `InventoryService`) and service handlers.
 *
 * Mapping rules (kept deliberately mechanical and side-effect free):
 *  - `mc_goto` / `mc_follow`: tool args map onto `GotoArgs` / `FollowArgs`.
 *    `mc_follow`'s `distance`/`range` express preferred distance + tolerance,
 *    while `NavigationService` supports a single stop radius; the adapter maps
 *    `distance = preferred` and `range = clamp(preferred + tolerance, 1, 32)`.
 *  - `mc_search` / `mc_get`: args pass through to `SearchService` under the
 *    names it already understands. `get.from` `auto`/`containers` are omitted
 *    (the service resolves containers itself), a `{kind:"container"}` target is
 *    flattened to `{x,y,z}`, numeric ids are stringified, and `from:"inventory"`
 *    (unsupported by the search service) returns a structured `GetResult`
 *    failure instead of silently taking from a container.
 *  - `mc_craft` / `mc_smelt`: parsed tool defaults are forwarded explicitly;
 *    `smelt.pos` is flattened to `x,y,z` (the service's explicit-position shape).
 *  - Service results (including structured `ok:false` failures, cancellation
 *    and timeout payloads) are returned untouched. No timestamp-based
 *    filtering/expiry is applied anywhere in this layer.
 */
import type { z } from 'zod';
import type { ActionContext, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import type {
  FollowArgs,
  FollowTarget,
  GotoArgs,
  NavigationTarget,
  NavigationTaskResult,
} from '../../modules/navigation/index.ts';
import type { GetResult, SearchResult } from '../../modules/acquisition/index.ts';
import type { PresetToolInvoker } from '../../modules/automation/index.ts';
import type {
  ToolAudience,
  ToolCallContext,
  ToolCaller,
  ToolHandler,
  ToolRuntime,
} from '../../tools/core/index.ts';
import type {
  craftTool,
  followTool,
  getTool,
  gotoTool,
  inventoryTool,
  searchTool,
  smeltTool,
} from '../../tools/definitions/index.ts';
import { bindingUnavailable, toActionContext } from './session-tool-host.ts';

/* -------------------------------------------------------------------------- */
/* Structural service ports used by the bindings                              */
/* -------------------------------------------------------------------------- */

/** Structural view of `NavigationService` consumed by `mc_goto` / `mc_follow`. */
export interface NavigationToolService {
  goto(args: GotoArgs, ctx: ActionContext): Promise<NavigationTaskResult>;
  follow(args: FollowArgs, ctx: ActionContext): Promise<NavigationTaskResult>;
}

/** Structural view of `SearchService` consumed by `mc_search` / `mc_get`. */
export interface SearchToolService {
  search(args: unknown, ctx: ActionContext): Promise<SearchResult>;
  get(args: unknown, ctx: ActionContext): Promise<GetResult>;
}

/** Structural view of ground dropped-item listing & pickup used by `mc_get`. */
export interface DropPickupRequest {
  readonly item?: string;
  readonly count?: number;
  readonly radius?: number;
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  readonly maxDrops?: number;
  readonly allowWaterPickup?: boolean;
}

export interface DropPickupService {
  listDrops(
    request: { readonly item?: string; readonly radius?: number; readonly limit?: number },
    ctx: ActionContext,
  ): Promise<{ readonly total: number; readonly totalCount: number; readonly drops: readonly Record<string, unknown>[] }>;
  collectDrops(request: DropPickupRequest, ctx: ActionContext): Promise<Record<string, unknown>>;
}

/** Structural view of `CraftService` / `createAcquisitionService`. */
export interface CraftToolService {
  craft(args: unknown, ctx: ActionContext): Promise<unknown>;
}

/** Structural view of `SmeltService` / `createAcquisitionService`. */
export interface SmeltToolService {
  smelt(args: unknown, ctx: ActionContext): Promise<unknown>;
}

/** Structural view of `InventoryService.inventory`. */
export interface InventoryToolService {
  inventory(args: unknown, ctx: ActionContext): Promise<unknown>;
}

/* -------------------------------------------------------------------------- */
/* Argument types derived from the frozen tool definitions                    */
/* -------------------------------------------------------------------------- */

export type GotoToolArgs = z.infer<(typeof gotoTool)['inputSchema']>;
export type FollowToolArgs = z.infer<(typeof followTool)['inputSchema']>;
export type SearchToolArgs = z.infer<(typeof searchTool)['inputSchema']>;
export type GetToolArgs = z.infer<(typeof getTool)['inputSchema']>;
export type CraftToolArgs = z.infer<(typeof craftTool)['inputSchema']>;
export type SmeltToolArgs = z.infer<(typeof smeltTool)['inputSchema']>;
export type InventoryToolArgs = z.infer<(typeof inventoryTool)['inputSchema']>;

export interface HandlerBindingOptions {
  /** Host-level identity used when `ToolCallContext.session` is absent. */
  readonly fallbackIdentity?: SessionIdentity;
}

export const DEFAULT_FOLLOW_DISTANCE = 3;
export const DEFAULT_FOLLOW_TOLERANCE = 2;
/** `NavigationService` bounds follow `range` to 1..32 blocks. */
export const MAX_FOLLOW_RANGE = 32;

function toolActionContext(
  tool: string,
  ctx: ToolCallContext,
  options: HandlerBindingOptions,
): ActionContext {
  return toActionContext(ctx, {
    tool,
    ...(options.fallbackIdentity !== undefined ? { fallbackIdentity: options.fallbackIdentity } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* Navigation mapping                                                         */
/* -------------------------------------------------------------------------- */

export function mapGotoTarget(target: GotoToolArgs['target']): NavigationTarget {
  switch (target.kind) {
    case 'position':
      return { kind: 'position', x: target.x, y: target.y, z: target.z };
    case 'block':
      return {
        kind: 'block',
        block: target.block,
        ...(target.radius !== undefined ? { radius: target.radius } : {}),
      };
    case 'entity':
      return {
        kind: 'entity',
        ...(target.player !== undefined ? { player: target.player } : {}),
        ...(target.entityId !== undefined ? { entityId: target.entityId } : {}),
        ...(target.type !== undefined ? { type: target.type } : {}),
      };
    case 'place':
      return {
        kind: 'place',
        ...(target.placeId !== undefined ? { placeId: target.placeId } : {}),
        ...(target.placeType !== undefined ? { placeType: target.placeType } : {}),
        ...(target.label !== undefined ? { label: target.label } : {}),
      };
    case 'waypoint':
      return { kind: 'waypoint', name: target.name };
  }
}

export function mapGotoArgs(args: GotoToolArgs): GotoArgs {
  return {
    target: mapGotoTarget(args.target),
    ...(args.range !== undefined ? { range: args.range } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.dimension !== undefined ? { dimension: args.dimension } : {}),
    allowBreak: args.allowBreak,
    allowPlace: args.allowPlace,
    allowWater: args.allowWater,
    dryOnly: args.dryOnly,
    background: args.background,
    ...(args.emergencyEscape !== undefined ? { emergencyEscape: args.emergencyEscape } : {}),
  };
}

export function mapFollowTarget(target: FollowToolArgs['target']): FollowTarget {
  if (target.kind === 'player') return { kind: 'entity', player: target.player };
  return {
    kind: 'entity',
    ...(target.entityId !== undefined ? { entityId: target.entityId } : {}),
    ...(target.player !== undefined ? { player: target.player } : {}),
    ...(target.type !== undefined ? { type: target.type } : {}),
  };
}

export function mapFollowArgs(args: FollowToolArgs): FollowArgs {
  const preferred = args.distance ?? DEFAULT_FOLLOW_DISTANCE;
  const tolerance = args.range ?? DEFAULT_FOLLOW_TOLERANCE;
  const stopDistance = Math.min(MAX_FOLLOW_RANGE, Math.max(1, preferred + tolerance));
  return {
    target: mapFollowTarget(args.target),
    distance: preferred,
    range: stopDistance,
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    background: args.background,
  };
}

export function createGotoHandler(
  service: NavigationToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<GotoToolArgs, NavigationTaskResult> {
  const handler: ToolHandler<GotoToolArgs, NavigationTaskResult> = async (args, ctx) => {
    if (service === null || service === undefined) throw bindingUnavailable('mc_goto', 'navigation service');
    return await service.goto(mapGotoArgs(args), toolActionContext('mc_goto', ctx, options));
  };
  return handler;
}

export function createFollowHandler(
  service: NavigationToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<FollowToolArgs, NavigationTaskResult> {
  const handler: ToolHandler<FollowToolArgs, NavigationTaskResult> = async (args, ctx) => {
    if (service === null || service === undefined) throw bindingUnavailable('mc_follow', 'navigation service');
    return await service.follow(mapFollowArgs(args), toolActionContext('mc_follow', ctx, options));
  };
  return handler;
}

/* -------------------------------------------------------------------------- */
/* Search / get mapping                                                       */
/* -------------------------------------------------------------------------- */

export function mapSearchArgs(args: SearchToolArgs): Readonly<Record<string, unknown>> {
  return {
    item: args.item,
    count: args.count,
    ...(args.near !== undefined ? { near: { x: args.near.x, y: args.near.y, z: args.near.z } } : {}),
    ...(args.radius !== undefined ? { radius: args.radius } : {}),
    includeUnloaded: args.includeUnloaded,
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
  };
}

export type GetArgsMapping =
  | { readonly ok: true; readonly serviceArgs: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly failure: GetResult };

const GET_UNSUPPORTED_SOURCE: GetResult = Object.freeze({
  ok: false,
  action: 'get',
  item: '',
  requested: 1,
  withdrawn: 0,
  verified: false,
  reason: 'UNSUPPORTED_SOURCE',
  error: CODES.UNSUPPORTED_BY_MODE,
  message: '',
});

export function mapGetArgs(args: GetToolArgs): GetArgsMapping {
  const serviceArgs: Record<string, unknown> = { count: args.count };
  if (args.id !== undefined) serviceArgs['id'] = typeof args.id === 'number' ? String(args.id) : args.id;
  if (args.item !== undefined) serviceArgs['item'] = args.item;
  if (args.id === undefined && args.from !== undefined) {
    if (typeof args.from === 'string') {
      if (args.from === 'inventory') {
        return {
          ok: false,
          failure: {
            ...GET_UNSUPPORTED_SOURCE,
            item: args.item ?? '',
            requested: args.count,
            message:
              'mc_get cannot withdraw directly from the inventory (from="inventory"); use mc_inventory, or omit "from" to take from a container',
          },
        };
      }
      // "auto" and "containers" both delegate container resolution to the search service.
    } else {
      serviceArgs['from'] = { x: args.from.x, y: args.from.y, z: args.from.z };
    }
  }
  return { ok: true, serviceArgs };
}

export function createSearchHandler(
  service: SearchToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<SearchToolArgs, SearchResult> {
  const handler: ToolHandler<SearchToolArgs, SearchResult> = async (args, ctx) => {
    if (service === null || service === undefined) throw bindingUnavailable('mc_search', 'search service');
    return await service.search(mapSearchArgs(args), toolActionContext('mc_search', ctx, options));
  };
  return handler;
}

export function createGetHandler(
  service: SearchToolService | null | undefined,
  options: HandlerBindingOptions & { readonly dropPickup?: DropPickupService | null } = {},
): ToolHandler<GetToolArgs> {
  const dropPickup = options.dropPickup ?? null;
  const handler: ToolHandler<GetToolArgs> = async (args, ctx) => {
    const actionCtx = toolActionContext('mc_get', ctx, options);
    if (args.from === 'drops') {
      if (dropPickup === null) {
        throw bindingUnavailable('mc_get', 'drop pickup service');
      }
      return await dropPickup.collectDrops(
        {
          ...(args.item !== undefined ? { item: args.item } : {}),
          ...(args.item !== undefined ? { count: args.count } : {}),
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
          ...(args.allowWaterPickup === true ? { allowWaterPickup: true } : {}),
        },
        actionCtx,
      );
    }
    const isAutoItemLookup = (args.from === undefined || args.from === 'auto')
      && args.id === undefined
      && args.item !== undefined;
    let pickedFromDrops: Record<string, unknown> | null = null;
    let remainingCount = args.count;
    if (isAutoItemLookup && dropPickup !== null && args.item !== undefined) {
      try {
        const listed = await dropPickup.listDrops(
          { item: args.item, radius: args.radius ?? 16, limit: 16 },
          actionCtx,
        );
        if (listed.total > 0) {
          pickedFromDrops = await dropPickup.collectDrops(
            { item: args.item, count: args.count, radius: args.radius ?? 16 },
            actionCtx,
          );
          if (typeof pickedFromDrops['movementStopped'] === 'string') return pickedFromDrops;
          const got = typeof pickedFromDrops['withdrawn'] === 'number' ? pickedFromDrops['withdrawn'] : 0;
          if (got >= args.count && pickedFromDrops['ok'] === true) {
            return pickedFromDrops;
          }
          remainingCount = Math.max(0, args.count - got);
        }
      } catch {
        // Fall through to container lookup when drop inspection fails.
      }
    }
    if (service === null || service === undefined) {
      if (pickedFromDrops !== null) return pickedFromDrops;
      throw bindingUnavailable('mc_get', 'search service');
    }
    const mapped = mapGetArgs({ ...args, count: Math.max(1, remainingCount) });
    if (!mapped.ok) return mapped.failure;
    // SearchService.get returns structured failures (never throws for expected
    // outcomes); the tool runtime surfaces them as a normal JSON result.
    const containerRes = await service.get(mapped.serviceArgs, actionCtx);
    if (pickedFromDrops !== null) {
      const fromDropsCount = typeof pickedFromDrops['withdrawn'] === 'number' ? pickedFromDrops['withdrawn'] : 0;
      if (fromDropsCount > 0) {
        const totalGot = fromDropsCount + containerRes.withdrawn;
        return {
          ...containerRes,
          ok: totalGot >= args.count,
          requested: args.count,
          withdrawn: totalGot,
          verified: containerRes.verified || pickedFromDrops['verified'] === true,
          dropsPickup: pickedFromDrops,
        };
      }
      return { ...containerRes, dropsPickup: pickedFromDrops };
    }
    return containerRes;
  };
  return handler;
}

/* -------------------------------------------------------------------------- */
/* Craft / smelt mapping                                                      */
/* -------------------------------------------------------------------------- */

export function mapCraftArgs(args: CraftToolArgs): Readonly<Record<string, unknown>> {
  return {
    item: args.item,
    count: args.count,
    mode: args.mode,
    ...(args.strategy !== undefined ? { strategy: args.strategy } : {}),
    ...(args.recipeIndex !== undefined ? { recipeIndex: args.recipeIndex } : {}),
    inspectChests: args.inspectChests,
    ...(args.searchRadius !== undefined ? { searchRadius: args.searchRadius } : {}),
    ...(args.allowSubCraft !== undefined ? { allowSubCraft: args.allowSubCraft } : {}),
    ...(args.allowPlaceCraftingTable !== undefined
      ? { allowPlaceCraftingTable: args.allowPlaceCraftingTable }
      : {}),
  };
}

export function mapSmeltArgs(args: SmeltToolArgs): Readonly<Record<string, unknown>> {
  return {
    action: args.action,
    ...(args.input !== undefined ? { input: args.input } : {}),
    ...(args.item !== undefined ? { item: args.item } : {}),
    ...(args.count !== undefined ? { count: args.count } : {}),
    ...(args.fuel !== undefined ? { fuel: args.fuel } : {}),
    ...(args.fuelCount !== undefined ? { fuelCount: args.fuelCount } : {}),
    ...(args.pos !== undefined ? { x: args.pos.x, y: args.pos.y, z: args.pos.z } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
  };
}

export function createCraftHandler(
  service: CraftToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<CraftToolArgs> {
  const handler: ToolHandler<CraftToolArgs> = async (args, ctx) => {
    if (service === null || service === undefined) throw bindingUnavailable('mc_craft', 'craft service');
    return await service.craft(mapCraftArgs(args), toolActionContext('mc_craft', ctx, options));
  };
  return handler;
}

export function createSmeltHandler(
  service: SmeltToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<SmeltToolArgs> {
  const handler: ToolHandler<SmeltToolArgs> = async (args, ctx) => {
    if (service === null || service === undefined) throw bindingUnavailable('mc_smelt', 'smelt service');
    return await service.smelt(mapSmeltArgs(args), toolActionContext('mc_smelt', ctx, options));
  };
  return handler;
}

/* -------------------------------------------------------------------------- */
/* Inventory adapter                                                          */
/* -------------------------------------------------------------------------- */

export function createInventoryHandler(
  service: InventoryToolService | null | undefined,
  options: HandlerBindingOptions = {},
): ToolHandler<InventoryToolArgs> {
  const handler: ToolHandler<InventoryToolArgs> = async (args, ctx) => {
    if (service === null || service === undefined) {
      throw bindingUnavailable('mc_inventory', 'inventory service');
    }
    return await service.inventory(args, toolActionContext('mc_inventory', ctx, options));
  };
  return handler;
}

/* -------------------------------------------------------------------------- */
/* Preset tool invoker backed by the tool runtime                             */
/* -------------------------------------------------------------------------- */

export interface RuntimePresetInvokerOptions {
  /** Audience applied to nested tool calls; defaults to `worker` (never chat/connect). */
  readonly audience?: ToolAudience;
  readonly caller?: ToolCaller;
}

/**
 * Builds a `PresetToolInvoker` that routes allowlisted preset tool calls back
 * through the `ToolRuntime` (the sandbox gateway still enforces the category
 * allowlist, call budget and cancellation). Nested calls default to the
 * `worker` audience, so a preset script can never reach `mc_chat`,
 * `mc_connect` or `mc_disconnect` even if a category manifest listed them.
 * Returns the handler's `structured` payload (plain JSON) to scripts.
 */
export function createRuntimePresetToolInvoker(
  runtime: ToolRuntime,
  options: RuntimePresetInvokerOptions = {},
): PresetToolInvoker {
  return {
    async invoke(toolName, args, ctx): Promise<unknown> {
      const result = await runtime.invoke(toolName, args, {
        audience: options.audience ?? 'worker',
        ...(options.caller !== undefined ? { caller: options.caller } : {}),
        session: ctx.identity,
        ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(ctx.deadlineMs !== undefined ? { deadlineMs: ctx.deadlineMs } : {}),
      });
      return result.structured !== undefined ? result.structured : result;
    },
  };
}

/** Re-exported for callers that want a plain `AgentError` around mapping problems. */
export function invalidBindingArgs(message: string, details?: unknown): AgentError {
  return new AgentError(CODES.INVALID_ARGS, message, details);
}
