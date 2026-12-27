/**
 * Port-bound craft-context gathering shared by craft and obtain services.
 *
 * Adapts the narrow injected world/memory/open-container ports (which take an
 * ActionContext) to the session-bound port shapes expected by the pure
 * `gatherCraftContext` orchestrator, validating every dynamic payload.
 */
import type { LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import {
  gatherCraftContext,
  type BlocksAtResult,
  type BlockSearchResult,
  type CraftContext,
  type CraftContextBackendPort,
  type CraftContextChestMemoryPort,
  type CraftContextDeps,
  type CraftContextInventory,
  type CraftContextPlacementMemoryPort,
  type CraftContextRecipeResult,
  type CraftContextScope,
  type OpenedContainerRecord,
  type UnindexedContainer,
} from './craft-context.ts';
import {
  asRecord,
  errorMessageOf,
  floorVec3,
  isRecord,
  parseCraftContextBlocks,
  parseInventory,
  parseRecipeLookup,
  toVec3,
} from './guards.ts';
import type {
  AcquisitionWorldPort,
  MemoryPort,
  OpenContainerPort,
} from './ports.ts';
import type { Vec3 } from './types.ts';

export interface WorldStatePort {
  state?(ctx: ActionContext): Promise<unknown>;
}

export interface CraftContextSourceDeps {
  readonly backend: AcquisitionWorldPort & WorldStatePort;
  readonly memory?: MemoryPort | undefined;
  readonly openContainer?: OpenContainerPort | undefined;
  readonly logger?: LoggerPort | undefined;
}

export interface GatherContextInputs {
  readonly item: string;
  readonly radius: number;
  readonly inspectUnindexedChests?: boolean | undefined;
  readonly maxChestsToInspect?: number | undefined;
}

export function scopeOfIdentity(ctx: ActionContext): CraftContextScope {
  const { serverKey, dimension, worldId } = ctx.identity;
  return { serverKey, dimension, worldId };
}

export async function resolveOrigin(
  backend: WorldStatePort,
  ctx: ActionContext,
  logger?: LoggerPort,
): Promise<Vec3> {
  if (!backend.state) return { x: 0, y: 0, z: 0 };
  try {
    const state = await backend.state(ctx);
    const record = asRecord(state);
    const pos = toVec3(record['blockPosition']) ?? toVec3(record['position']);
    if (pos !== null) return floorVec3(pos);
  } catch (error) {
    logger?.debug('acquisition: state read failed while resolving origin', {
      message: errorMessageOf(error),
    });
  }
  return { x: 0, y: 0, z: 0 };
}

export async function gatherContextForItem(
  deps: CraftContextSourceDeps,
  inputs: GatherContextInputs,
  ctx: ActionContext,
): Promise<CraftContext> {
  const world = deps.backend;
  const backend: CraftContextBackendPort = {
    inventory: async (): Promise<CraftContextInventory> => {
      const parsed = parseInventory(await world.inventory(ctx));
      return {
        counts: parsed.counts,
        items: parsed.items,
        ...(parsed.emptySlots !== null ? { emptySlots: parsed.emptySlots } : {}),
        ...(isRecord(parsed.raw) ? { raw: parsed.raw } : {}),
      };
    },
    recipes: async (input): Promise<CraftContextRecipeResult> => {
      const lookup = parseRecipeLookup(await world.recipes({ item: input.item }, ctx));
      return {
        crafting: lookup.crafting ?? [],
        smelting: lookup.smelting ?? [],
        item: input.item,
      };
    },
    findBlocks: async (input): Promise<BlockSearchResult> => {
      const raw = await world.findBlocks(
        { blocks: input.blocks, radius: input.radius, maxCount: input.maxCount },
        ctx,
      );
      return {
        blocks: parseCraftContextBlocks(raw),
        truncated: isRecord(raw) && raw['truncated'] === true,
      };
    },
    blocksAt: async (input): Promise<BlocksAtResult | null> => {
      if (!world.blocksAt) return null;
      const raw = await world.blocksAt({ positions: input.positions }, ctx);
      if (raw === null || raw === undefined) return null;
      return { blocks: parseCraftContextBlocks(raw, input.positions) };
    },
    closeContainer: async (): Promise<unknown> => {
      if (!world.closeContainer) return undefined;
      return await world.closeContainer(ctx);
    },
  };

  const memory = deps.memory;
  const chestMemory: CraftContextChestMemoryPort = {
    get: (query) => memory?.get(query, ctx),
    listNearby: (query) => memory?.listNearby(query, ctx) ?? [],
  };
  const placementMemory: CraftContextPlacementMemoryPort = {
    findPlacements: (query) => memory?.findPlacements?.(query, ctx),
    forgetPlacementAt: (query) => {
      memory?.forgetPlacementAt?.(query, ctx);
    },
  };

  const open = deps.openContainer;
  const contextDeps: CraftContextDeps = {
    backend,
    chestMemory,
    placementMemory,
    ...(open
      ? {
          openContainerAt: async (
            container: UnindexedContainer,
          ): Promise<OpenedContainerRecord | null> => {
            const raw = await open.openContainerAt(
              {
                pos: { x: container.x, y: container.y, z: container.z },
                block: container.block,
                timeoutMs: 30000,
              },
              ctx,
            );
            return { recorded: raw };
          },
        }
      : {}),
  };

  const origin = await resolveOrigin(deps.backend, ctx, deps.logger);
  const scope = scopeOfIdentity(ctx);
  return await gatherCraftContext(contextDeps, {
    ...scope,
    origin,
    item: inputs.item,
    radius: inputs.radius,
    inspectUnindexedChests: inputs.inspectUnindexedChests === true,
    maxChestsToInspect: inputs.maxChestsToInspect,
  });
}
