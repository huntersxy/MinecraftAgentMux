/**
 * Craft-context assembly: pure dedupe/filter/merge helpers plus an injected
 * I/O orchestrator mirroring the legacy `gatherCraftContext`.
 *
 * All live reads (inventory, recipes, nearby blocks, placement/chest memory,
 * optional index-on-open callback) are narrow ports supplied by the caller.
 * The module never sees a backend object, session or agent instance.
 */
import { CONTAINER_BLOCKS, FURNACE_BLOCKS, normalizeItemName } from '../knowledge/index.ts';
import type { ContainerEntry, CountMap, RecipeLookup, Vec3 } from './types.ts';

export interface CraftContextBlock extends Vec3 {
  readonly name?: string | undefined;
  readonly distance?: number | null | undefined;
  readonly loaded?: boolean | undefined;
  readonly missing?: boolean | undefined;
  readonly remembered?: boolean | undefined;
  readonly [key: string]: unknown;
}

export interface UnindexedContainer extends Vec3 {
  readonly block: string | undefined;
  readonly distance?: number | null | undefined;
}

export interface CraftContextScope {
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string | null | undefined;
}

export interface CraftContextIdentity extends CraftContextScope {
  readonly origin: Vec3;
}

export interface BlockSearchResult {
  readonly blocks?: readonly CraftContextBlock[] | null | undefined;
  readonly truncated?: boolean | undefined;
  readonly [key: string]: unknown;
}

export interface BlocksAtResult {
  readonly blocks?: readonly CraftContextBlock[] | null | undefined;
  readonly [key: string]: unknown;
}

export interface CraftContextInventory {
  readonly counts?: CountMap | null | undefined;
  readonly [key: string]: unknown;
}

export interface CraftContextRecipeResult extends RecipeLookup {
  readonly item?: string | undefined;
  readonly [key: string]: unknown;
}

/** Narrow snapshot backend port required to assemble a craft context. */
export interface CraftContextBackendPort {
  inventory(): Promise<CraftContextInventory>;
  recipes(input: { readonly item: string }): Promise<CraftContextRecipeResult>;
  findBlocks(input: {
    readonly blocks: readonly string[];
    readonly radius: number;
    readonly maxCount: number;
  }): Promise<BlockSearchResult>;
  blocksAt?(input: { readonly positions: readonly Vec3[] }): Promise<BlocksAtResult | null | undefined>;
  closeContainer?(): Promise<unknown>;
}

/** Indexed container lookup port (persistent chest memory). */
export interface CraftContextChestMemoryPort {
  get(query: CraftContextScope & { readonly pos: Vec3 }): unknown;
  listNearby(
    query: CraftContextScope & { readonly origin: Vec3; readonly radius: number },
  ): readonly ContainerEntry[];
}

/** Remembered workstation lookup port (world memory placements). */
export interface CraftContextPlacementMemoryPort {
  findPlacements?(query: {
    readonly scope: CraftContextScope;
    readonly names: readonly string[];
    readonly near: Vec3;
    readonly maxDistance: number;
  }): readonly CraftContextBlock[] | null | undefined;
  forgetPlacementAt?(input: {
    readonly scope: CraftContextScope;
    readonly pos: Vec3;
    readonly blockName?: string | undefined;
  }): void;
}

export interface OpenedContainerRecord {
  readonly recorded?: unknown;
}

/** Callback equivalent of `skills._openContainerAt(backend, container, ...)`. */
export type OpenContainerAtPort = (
  container: UnindexedContainer,
) => OpenedContainerRecord | null | undefined | Promise<OpenedContainerRecord | null | undefined>;

export interface CraftContextDeps {
  readonly backend: CraftContextBackendPort;
  readonly chestMemory: CraftContextChestMemoryPort;
  readonly placementMemory?: CraftContextPlacementMemoryPort | null | undefined;
  readonly openContainerAt?: OpenContainerAtPort | null | undefined;
}

export interface GatherCraftContextParams extends CraftContextIdentity {
  readonly item: string;
  readonly radius: number;
  readonly inspectUnindexedChests?: boolean | undefined;
  readonly maxChestsToInspect?: unknown;
}

export interface CraftContextWorkstations {
  readonly craftingTable: CraftContextBlock | null;
  readonly craftingTables: CraftContextBlock[];
  readonly furnace: CraftContextBlock | null;
  readonly furnaces: CraftContextBlock[];
}

export interface CraftContext {
  readonly backend: CraftContextBackendPort;
  readonly scope: CraftContextScope;
  readonly serverKey: string;
  readonly dimension: string;
  readonly origin: Vec3;
  readonly inv: CraftContextInventory;
  readonly recRes: CraftContextRecipeResult;
  readonly knownContainers: ContainerEntry[];
  readonly unindexedContainers: UnindexedContainer[];
  readonly inspectedNow: unknown[];
  readonly nearbyWorkstations: CraftContextWorkstations;
}

export interface MergeRememberedStationBlocksInput {
  readonly liveBlocks: readonly CraftContextBlock[];
  readonly remembered: readonly CraftContextBlock[];
  readonly checkedBlocks?: readonly CraftContextBlock[] | null | undefined;
  readonly names: readonly string[];
}

export interface MergeRememberedStationBlocksResult {
  readonly blocks: CraftContextBlock[];
  readonly forgotten: CraftContextBlock[];
}

export interface MergeRememberedStationsInput {
  readonly scope: CraftContextScope;
  readonly liveBlocks: readonly CraftContextBlock[];
  readonly names: readonly string[];
  readonly near: Vec3;
  readonly maxDistance: number;
}

export interface MergeRememberedStationsDeps {
  readonly backend: Pick<CraftContextBackendPort, 'blocksAt'>;
  readonly placementMemory?: CraftContextPlacementMemoryPort | null | undefined;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Stable position key matching chest memory (`floor(x),floor(y),floor(z)`). */
export function posKey(pos: Vec3): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

/**
 * Deduplicate nearby container blocks by position, record every seen key and
 * return unindexed containers as `{ x, y, z, block, distance }`.
 */
export function buildUnindexedContainers(
  nearbyBlocks: readonly CraftContextBlock[],
  isIndexed: (pos: Vec3) => unknown,
): { readonly seenKeys: Set<string>; readonly unindexed: UnindexedContainer[] } {
  const seenKeys = new Set<string>();
  const unindexed: UnindexedContainer[] = [];
  for (const b of nearbyBlocks) {
    const key = posKey(b);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!isIndexed(b)) {
      unindexed.push({ x: b.x, y: b.y, z: b.z, block: b.name, distance: b.distance });
    }
  }
  return { seenKeys, unindexed };
}

/** Clamp `maxChestsToInspect` to 1..12 (default 4) and take the prefix to open. */
export function selectContainersToInspect(
  unindexed: readonly UnindexedContainer[],
  maxChestsToInspect: unknown,
): UnindexedContainer[] {
  return unindexed.slice(0, clampInt(maxChestsToInspect, 1, 12, 4));
}

/** Re-check which inspected-but-still-unknown containers remain unindexed. */
export function filterUnindexedContainers(
  unindexed: readonly UnindexedContainer[],
  isIndexed: (pos: Vec3) => unknown,
): UnindexedContainer[] {
  return unindexed.filter((u) => !isIndexed(u));
}

/** Keep remembered containers seen by the live scan unless it was truncated. */
export function filterKnownContainers(
  candidates: readonly ContainerEntry[],
  truncated: boolean,
  seenKeys: ReadonlySet<string>,
): ContainerEntry[] {
  return candidates.filter((c) => truncated || seenKeys.has(posKey(c.pos)));
}

/**
 * Merge remembered station placements with live blocks. Remembered entries
 * already present in the live scan are ignored; unseen entries are checked
 * against `checkedBlocks` when available and forgotten when the block at that
 * position is loaded and no longer matches the requested station names.
 */
export function mergeRememberedStationBlocks(
  input: MergeRememberedStationBlocksInput,
): MergeRememberedStationBlocksResult {
  const merged: CraftContextBlock[] = [...input.liveBlocks];
  if (input.remembered.length === 0) return { blocks: merged, forgotten: [] };
  const seen = new Set(merged.map((b) => posKey(b)));
  const toCheck = input.remembered.filter((r) => !seen.has(posKey(r)));
  if (toCheck.length === 0) return { blocks: merged, forgotten: [] };
  const checkedBlocks = input.checkedBlocks ?? null;
  const nameSet = new Set(input.names.map(normalizeItemName));
  const forgotten: CraftContextBlock[] = [];
  for (const [i, r] of toCheck.entries()) {
    const actual = checkedBlocks?.[i] ?? null;
    if (actual && actual.loaded !== false && actual.missing !== true) {
      const actualName = normalizeItemName(actual.name ?? '');
      if (!nameSet.has(actualName)) {
        forgotten.push(r);
        continue;
      }
    }
    seen.add(posKey(r));
    merged.push({
      x: r.x,
      y: r.y,
      z: r.z,
      name: r.name,
      distance: r.distance,
      remembered: true,
    });
  }
  merged.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));
  return { blocks: merged, forgotten };
}

/**
 * Port-injected remembered-station merge: queries placement memory, verifies
 * unseen placements through `backend.blocksAt` when available, reports stale
 * placements to `forgetPlacementAt` and returns the sorted station list.
 */
export async function mergeRememberedStations(
  deps: MergeRememberedStationsDeps,
  input: MergeRememberedStationsInput,
): Promise<CraftContextBlock[]> {
  const memory = deps.placementMemory;
  const remembered = memory?.findPlacements?.({
    scope: input.scope,
    names: input.names,
    near: input.near,
    maxDistance: input.maxDistance,
  }) ?? [];
  if (remembered.length === 0) return [...input.liveBlocks];
  const seenLive = new Set(input.liveBlocks.map((b) => posKey(b)));
  const toCheck = remembered.filter((r) => !seenLive.has(posKey(r)));
  if (toCheck.length === 0) return [...input.liveBlocks];
  let checkedBlocks: readonly CraftContextBlock[] | null = null;
  if (deps.backend.blocksAt) {
    try {
      const checked = await deps.backend.blocksAt({
        positions: toCheck.map((r) => ({ x: r.x, y: r.y, z: r.z })),
      });
      checkedBlocks = checked?.blocks ?? null;
    } catch {
      checkedBlocks = null;
    }
  }
  const merged = mergeRememberedStationBlocks({
    liveBlocks: input.liveBlocks,
    remembered,
    checkedBlocks,
    names: input.names,
  });
  for (const entry of merged.forgotten) {
    memory?.forgetPlacementAt?.({
      scope: input.scope,
      pos: entry,
      blockName: entry.name,
    });
  }
  return merged.blocks;
}

/**
 * Gather the complete craft context snapshot through injected ports.
 *
 * Mirrors the legacy `gatherCraftContext`: independent parallel reads with
 * separate limits for containers, tables and furnaces; dedupe/unindexed
 * detection; optional bounded inspection of unindexed chests; remembered
 * workstation merge with stale-placement pruning; and a re-read of inventory
 * if any chest was opened.
 */
export async function gatherCraftContext(
  deps: CraftContextDeps,
  params: GatherCraftContextParams,
): Promise<CraftContext> {
  const { backend, chestMemory } = deps;
  const targetItem = normalizeItemName(params.item);
  const { radius, origin } = params;
  const scope: CraftContextScope = {
    serverKey: params.serverKey,
    dimension: params.dimension,
    worldId: params.worldId,
  };
  const isIndexed = (pos: Vec3): unknown => chestMemory.get({
    serverKey: scope.serverKey,
    dimension: scope.dimension,
    worldId: scope.worldId,
    pos,
  });

  // Independent reads. Keep separate result limits so a large chest wall
  // cannot crowd a crafting table or furnace out of the nearest hits.
  const [inv, recRes, nearbyContRes, nearbyTableRes, nearbyFurnaceRes] = await Promise.all([
    backend.inventory(),
    backend.recipes({ item: targetItem }),
    backend.findBlocks({ blocks: CONTAINER_BLOCKS, radius, maxCount: 32 }),
    backend.findBlocks({ blocks: ['crafting_table'], radius, maxCount: 16 }),
    backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 16 }),
  ]);

  const { seenKeys, unindexed } = buildUnindexedContainers(nearbyContRes.blocks ?? [], isIndexed);
  const inspectedNow: unknown[] = [];
  const closeContainer = async (): Promise<void> => {
    try {
      await backend.closeContainer?.();
    } catch {
      /* best effort */
    }
  };
  if (params.inspectUnindexedChests === true && unindexed.length > 0) {
    for (const u of selectContainersToInspect(unindexed, params.maxChestsToInspect)) {
      try {
        const opened = deps.openContainerAt ? await deps.openContainerAt(u) : null;
        if (opened) inspectedNow.push(opened.recorded);
        await closeContainer();
      } catch {
        await closeContainer();
      }
    }
  }

  const remainingUnindexed = filterUnindexedContainers(unindexed, isIndexed);
  const knownContainers = filterKnownContainers(
    chestMemory.listNearby({
      serverKey: scope.serverKey,
      dimension: scope.dimension,
      worldId: scope.worldId,
      origin,
      radius,
    }),
    nearbyContRes.truncated === true,
    seenKeys,
  );

  const mergeDeps: MergeRememberedStationsDeps = {
    backend,
    placementMemory: deps.placementMemory,
  };
  const maxRememberedDistance = Math.max(radius, 64);
  const allTables = await mergeRememberedStations(mergeDeps, {
    scope,
    liveBlocks: nearbyTableRes.blocks ?? [],
    names: ['crafting_table'],
    near: origin,
    maxDistance: maxRememberedDistance,
  });
  const allFurnaces = await mergeRememberedStations(mergeDeps, {
    scope,
    liveBlocks: nearbyFurnaceRes.blocks ?? [],
    names: FURNACE_BLOCKS,
    near: origin,
    maxDistance: maxRememberedDistance,
  });

  const finalInv = inspectedNow.length > 0 ? await backend.inventory() : inv;
  return {
    backend,
    scope,
    serverKey: params.serverKey,
    dimension: params.dimension,
    origin,
    inv: finalInv,
    recRes,
    knownContainers,
    unindexedContainers: remainingUnindexed,
    inspectedNow,
    nearbyWorkstations: {
      craftingTable: allTables[0] ?? null,
      craftingTables: allTables,
      furnace: allFurnaces[0] ?? null,
      furnaces: allFurnaces,
    },
  };
}
