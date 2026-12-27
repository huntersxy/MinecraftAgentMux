/**
 * Loaded-section block search (TypeScript migration of
 * `backends/block-search.js`).
 *
 * Pure spatial logic over injected world views: no `vec3`, mineflayer or
 * backend import. Callers provide the bot-like source (entity position,
 * registry state ids, 16^3 world columns and optional fallback `findBlocks`);
 * results are plain `{ x, y, z }` coordinates. `surveyLoadedBlocks` yields
 * through an injected scheduler so large surveys can stay cooperative without
 * this module touching timers.
 */
export interface BlockSearchPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BlockSearchHit extends BlockSearchPosition {
  readonly d2: number;
}

export interface BlockSearchAxisSection {
  readonly base: number;
  readonly d2: number;
}

export interface BlockSearchStateRef {
  readonly id?: number | undefined;
}

export interface BlockSearchRegistry {
  readonly blocksByStateId?: readonly (BlockSearchStateRef | null | undefined)[] | null | undefined;
}

export interface BlockSearchColumnSection {
  readonly palette?: readonly number[] | null | undefined;
  readonly get?: ((local: BlockSearchPosition) => number) | undefined;
}

export interface BlockSearchColumn {
  readonly minY?: unknown;
  readonly sections?: readonly (BlockSearchColumnSection | null | undefined)[] | null | undefined;
}

export interface BlockSearchWorld {
  getColumn?(chunkX: number, chunkZ: number): BlockSearchColumn | null | undefined;
}

export interface BlockSearchPositionLike extends BlockSearchPosition {
  floored?(): BlockSearchPosition;
}

export interface BlockSearchEntity {
  readonly position?: BlockSearchPositionLike | null | undefined;
}

export interface BlockSearchFindQuery {
  readonly matching: readonly number[];
  readonly maxDistance: number;
  readonly count: number;
}

export interface BlockSearchBotLike {
  readonly entity?: BlockSearchEntity | null | undefined;
  readonly registry?: BlockSearchRegistry | null | undefined;
  readonly world?: BlockSearchWorld | null | undefined;
  findBlocks?(query: BlockSearchFindQuery): readonly BlockSearchPosition[] | null | undefined;
}

export interface BlockSearchOptions {
  readonly exactTotal?: boolean | undefined;
}

export interface BlockSearchCoverage {
  readonly loaded: number;
  readonly requested: number;
  readonly complete: boolean;
}

export interface BlockSearchResult {
  readonly total: number;
  readonly positions: BlockSearchPosition[];
  readonly coverage?: BlockSearchCoverage;
}

/**
 * Scheduling port used by `surveyLoadedBlocks`. Callers that want cooperative
 * yielding inject a clock + event-loop yield; the default never yields.
 */
export interface BlockSearchScheduler {
  nowMs(): number;
  scheduleYield(): Promise<void>;
}

const DEFAULT_SCHEDULER: BlockSearchScheduler = Object.freeze({
  nowMs: (): number => 0,
  scheduleYield: (): Promise<void> => Promise.resolve(),
});

/** Distance to the closest coordinate of a 16-block section on one axis. */
export function axisSections(center: number, radius: number): BlockSearchAxisSection[] {
  const sections: BlockSearchAxisSection[] = [];
  for (let base = Math.floor((center - radius) / 16) * 16; base <= center + radius; base += 16) {
    const d = Math.max(base - center, center - base - 15, 0);
    sections.push({ base, d2: d * d });
  }
  return sections.sort((a, b) => a.d2 - b.d2);
}

/** Deterministic candidate ordering: squared distance, then x, y, z. */
export function compareBlockSearchHits(a: BlockSearchHit, b: BlockSearchHit): number {
  return a.d2 - b.d2 || a.x - b.x || a.y - b.y || a.z - b.z;
}

function floorSearchPosition(pos: BlockSearchPositionLike): BlockSearchPosition {
  if (typeof pos.floored === 'function') {
    const floored = pos.floored();
    return {
      x: Math.floor(floored.x),
      y: Math.floor(floored.y),
      z: Math.floor(floored.z),
    };
  }
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

function* iterateLoadedSections(
  bot: BlockSearchBotLike,
  ids: readonly number[],
  radius: number,
  limit: number,
  options: BlockSearchOptions,
): Generator<undefined, BlockSearchResult, undefined> {
  const exactTotal = options.exactTotal === true;
  const fallback = (): BlockSearchResult => {
    const found = typeof bot.findBlocks === 'function'
      ? bot.findBlocks({ matching: ids, maxDistance: radius, count: limit + 1 })
      : null;
    const normalized: BlockSearchPosition[] = [];
    if (found) {
      for (const pos of found) {
        normalized.push({ x: pos.x, y: pos.y, z: pos.z });
      }
    }
    return { positions: normalized.slice(0, limit), total: normalized.length };
  };
  const world = bot.world;
  const states = bot.registry?.blocksByStateId;
  const position = bot.entity?.position;
  if (!world?.getColumn || !states || !position) return fallback();
  const getColumn = world.getColumn.bind(world);
  const origin = floorSearchPosition(position);
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) return fallback();
  const wanted = new Set(ids);
  const match = (stateId: number): boolean => {
    const state = states[stateId];
    return state?.id !== undefined && wanted.has(state.id);
  };
  const xs = axisSections(origin.x, radius);
  const ys = axisSections(origin.y, radius);
  const zs = axisSections(origin.z, radius);
  const local = { x: 0, y: 0, z: 0 };
  const hits: BlockSearchHit[] = [];
  let total = 0;
  const r2 = radius * radius;
  let farthest = r2;
  let loaded = 0;
  let requested = 0;
  for (const x of xs) {
    for (const z of zs) {
      const xz2 = x.d2 + z.d2;
      if (xz2 > (exactTotal ? r2 : farthest)) break;
      requested++;
      const column = getColumn(x.base / 16, z.base / 16);
      if (!column) continue;
      loaded++;
      const minY = column.minY;
      const columnSections = column.sections;
      if (typeof minY !== 'number' || !Number.isInteger(minY) || !columnSections) return fallback();
      for (const y of ys) {
        if (xz2 + y.d2 > (exactTotal ? r2 : farthest)) break;
        const section = columnSections[(y.base - minY) / 16];
        if (!section) continue;
        const readSection = section.get;
        if (typeof readSection !== 'function') return fallback();
        const palette = section.palette;
        if (palette && !palette.some(match)) continue;
        yield undefined;
        for (local.x = 0; local.x < 16; local.x++) {
          const bx = x.base + local.x;
          const dx2 = (bx - origin.x) ** 2;
          for (local.y = 0; local.y < 16; local.y++) {
            const by = y.base + local.y;
            const xy2 = dx2 + (by - origin.y) ** 2;
            const bound = exactTotal ? r2 : farthest;
            if (xy2 + z.d2 > bound) continue;
            const extent = Math.floor(Math.sqrt(bound - xy2));
            const end = Math.min(15, origin.z + extent - z.base);
            for (local.z = Math.max(0, origin.z - extent - z.base); local.z <= end; local.z++) {
              if (!match(readSection.call(section, local))) continue;
              total++;
              const bz = z.base + local.z;
              const d2 = xy2 + (bz - origin.z) ** 2;
              if (d2 > farthest) continue;
              hits.push({ x: bx, y: by, z: bz, d2 });
              if (hits.length >= limit * 2) {
                hits.sort(compareBlockSearchHits);
                hits.length = limit;
                const cutoff = hits[limit - 1];
                if (cutoff) farthest = cutoff.d2;
              }
            }
          }
        }
      }
    }
  }
  const positions = hits.sort(compareBlockSearchHits).slice(0, limit).map(({ x, y, z }) => ({ x, y, z }));
  return {
    total,
    ...(exactTotal ? { coverage: { loaded, requested, complete: loaded === requested } } : {}),
    positions,
  };
}

/** Synchronous compatibility for local, bounded callers. */
export function searchLoadedBlocks(
  bot: BlockSearchBotLike,
  ids: readonly number[],
  radius: number,
  limit: number,
  options: BlockSearchOptions = {},
): BlockSearchResult {
  const iterator = iterateLoadedSections(bot, ids, radius, limit, options);
  for (;;) {
    const step = iterator.next();
    if (step.done) return step.value;
  }
}

/**
 * Large surveys must not starve network keepalives when a common material
 * appears in many sections. The optional scheduler decides when to yield;
 * only columns the player has already received are inspected.
 */
export async function surveyLoadedBlocks(
  bot: BlockSearchBotLike,
  ids: readonly number[],
  radius: number,
  limit: number,
  options: BlockSearchOptions = {},
  scheduler: BlockSearchScheduler = DEFAULT_SCHEDULER,
): Promise<BlockSearchResult> {
  const iterator = iterateLoadedSections(bot, ids, radius, limit, options);
  let deadline = scheduler.nowMs() + 12;
  for (;;) {
    const step = iterator.next();
    if (step.done) return step.value;
    if (scheduler.nowMs() >= deadline) {
      await scheduler.scheduleYield();
      deadline = scheduler.nowMs() + 12;
    }
  }
}
