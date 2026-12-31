/**
 * Smelting execution service (`plan` / `start` / `status` / `collect`).
 *
 * Discovery and station selection reuse the pure smelt-plan helpers. Furnace
 * menus, slot movement, world scans and dropped-item recovery are injected
 * through narrow ports; the service never references a backend, bot or agent.
 * Missing furnaces, unavailable fuel/input and unverified loads surface as
 * structured `AgentError`s or `ok:false` results instead of false success.
 */
import type { ActionContext } from '../../ports/session.ts';
import { CODES, AgentError } from '../../shared/errors.ts';
import {
  FUEL_ITEMS,
  chooseFuel,
  normalizeItemName,
} from '../knowledge/index.ts';
import type { CraftContextBlock } from './craft-context.ts';
import { scopeOfIdentity, resolveOrigin } from './context.ts';
import {
  asRecord,
  clampInt,
  errorMessageOf,
  inventorySnapshot,
  parseContainerView,
  parseCountMap,
  parseCraftContextBlocks,
  parseInventory,
  parseMovedCount,
  parseRecipeLookup,
  parseWorkstationName,
  parseWorkstationPosition,
  textOf,
  toActionError,
} from './guards.ts';
import { collectedItems } from './mining-plan.ts';
import type { SmeltDeps } from './ports.ts';
import {
  buildSmeltPlan,
  selectSmeltRecipes,
  isAutomaticSmeltRecipe,
  smeltStations,
  type SmeltPlanResult,
} from './smelt-plan.ts';
import type {
  ContainerEntry,
  RecipeLookup,
  Vec3,
  WorkstationRef,
} from './types.ts';

export interface SmeltStartResult {
  readonly ok: boolean;
  readonly action: 'start';
  readonly pos: WorkstationRef;
  readonly inputItem?: string | undefined;
  readonly fuelItem?: string | undefined;
  readonly loadedInput?: boolean | undefined;
  readonly loadedFuel?: boolean | undefined;
  readonly inputLoaded?: number | undefined;
  readonly fuelLoaded?: number | undefined;
  readonly furnace?: {
    readonly input: unknown;
    readonly fuel: unknown;
    readonly output: unknown;
  } | undefined;
}

export interface SmeltStatusResult {
  readonly ok: true;
  readonly action: 'status';
  readonly pos: WorkstationRef;
  readonly input: unknown;
  readonly fuel: unknown;
  readonly output: unknown;
}

export interface SmeltCollectResult {
  readonly ok: boolean;
  readonly action: 'collect';
  readonly pos: WorkstationRef | null;
  readonly collected: Readonly<Record<string, number>>;
  readonly inventory?: unknown;
  readonly recoveredFromDroppedStation?: boolean | undefined;
  readonly stationMissing?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly message?: string | undefined;
  readonly checked?: readonly WorkstationRef[] | undefined;
}

export type SmeltResult =
  | SmeltPlanResult
  | SmeltStartResult
  | SmeltStatusResult
  | SmeltCollectResult;

export interface SmeltService {
  smelt(args: unknown, ctx: ActionContext): Promise<SmeltResult>;
}

function toWorkstationRef(block: CraftContextBlock): WorkstationRef {
  return {
    x: block.x,
    y: block.y,
    z: block.z,
    name: block.name ?? null,
    ...(block.distance !== undefined ? { distance: block.distance } : {}),
  };
}

function parseExplicitPosition(raw: Readonly<Record<string, unknown>>): Vec3 | null {
  const hasExplicit = raw['x'] !== undefined || raw['y'] !== undefined || raw['z'] !== undefined;
  if (!hasExplicit) return null;
  const x = raw['x'];
  const y = raw['y'];
  const z = raw['z'];
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof z !== 'number' || !Number.isFinite(z)
  ) {
    throw new AgentError(CODES.INVALID_ARGS, 'Furnace selection requires x,y,z');
  }
  return { x, y, z };
}

class DefaultSmeltService implements SmeltService {
  private readonly deps: SmeltDeps;
  private lastFurnacePos: Vec3 | null = null;

  constructor(deps: SmeltDeps) {
    this.deps = deps;
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Smelting operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Smelting operation exceeded its deadline');
    }
  }

  private emit(data: Readonly<Record<string, unknown>>, ctx: ActionContext): void {
    try {
      this.deps.events?.emit({ type: 'smelt_progress', data }, ctx);
    } catch (error) {
      this.deps.logger?.debug('acquisition: smelt event emit failed', {
        message: errorMessageOf(error),
      });
    }
  }

  private async closeQuietly(ctx: ActionContext): Promise<void> {
    try {
      await this.deps.backend.closeContainer(ctx);
    } catch (error) {
      this.deps.logger?.debug('acquisition: closeContainer failed', {
        message: errorMessageOf(error),
      });
    }
  }

  private async openFurnace(furnace: WorkstationRef, ctx: ActionContext): Promise<void> {
    await this.deps.backend.openContainerAt(
      { x: furnace.x, y: furnace.y, z: furnace.z },
      { block: furnace.name ?? undefined },
      ctx,
    );
  }

  private async findRememberedFurnace(
    stations: readonly string[],
    radius: number,
    ctx: ActionContext,
  ): Promise<ContainerEntry | null> {
    const memory = this.deps.memory;
    if (!memory) return null;
    const origin = await resolveOrigin(this.deps.backend, ctx, this.deps.logger);
    const nearby = memory.listNearby(
      { ...scopeOfIdentity(ctx), origin, radius },
      ctx,
    );
    const matches = nearby
      .filter((entry) => typeof entry.block === 'string' && stations.includes(entry.block))
      .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
    return matches[0] ?? null;
  }

  async smelt(args: unknown, ctx: ActionContext): Promise<SmeltResult> {
    try {
      return await this.smeltImpl(args, ctx);
    } catch (error) {
      throw toActionError(error);
    }
  }

  private async smeltImpl(args: unknown, ctx: ActionContext): Promise<SmeltResult> {
    this.assertActive(ctx);
    const raw = asRecord(args);
    const rawAction = textOf(raw['action'], '');
    const action = (rawAction || 'plan').toLowerCase();
    if (action !== 'plan' && action !== 'start' && action !== 'status' && action !== 'collect') {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Unknown smelt action "${action}". Supported: plan, start, status, collect`,
      );
    }
    const radius = clampInt(raw['radius'], 4, 48, 24);
    const explicitPos = parseExplicitPosition(raw);
    const rawItem = raw['item'];
    const item = rawItem ? normalizeItemName(rawItem) : null;
    const input = normalizeItemName(raw['input']);
    const backend = this.deps.backend;

    let recipes: RecipeLookup | null = null;
    if (item && (action === 'start' || action === 'plan')) {
      recipes = parseRecipeLookup(await backend.recipes({ item }, ctx));
    } else if (action === 'start' && input) {
      // An explicit input-only request still cannot choose blindly between
      // state variants if the server catalog describes a same-ID transform.
      // Unknown recipes remain eligible for explicit staging as before.
      try {
        recipes = parseRecipeLookup(await backend.recipes({ item: input }, ctx));
      } catch {
        this.assertActive(ctx);
      }
    }
    const knownRecipes = selectSmeltRecipes(recipes, input);
    const compatible = knownRecipes.filter(isAutomaticSmeltRecipe);
    if (action === 'start' && ((item !== null && input === item)
      || (item === null && knownRecipes.some((recipe) => !isAutomaticSmeltRecipe(recipe)))
      || (knownRecipes.length > 0 && compatible.length === 0))) {
      throw new AgentError(CODES.ACTION_FAILED,
        'Cannot safely start this recipe using item IDs alone; inspect the actual station menu and select the known input stack',
        { reason: 'RECIPE_REQUIRES_MANUAL_SELECTION', recipes: knownRecipes });
    }
    const stations = smeltStations(recipes, input);

    let foundBlocks: CraftContextBlock[];
    if (explicitPos !== null) {
      foundBlocks = parseCraftContextBlocks(
        await backend.blocksAt({ positions: [explicitPos] }, ctx),
        [explicitPos],
      ).filter((block) => block.name !== undefined && stations.includes(block.name));
    } else {
      foundBlocks = parseCraftContextBlocks(
        await backend.findBlocks({ blocks: stations, radius, maxCount: 16 }, ctx),
      ).filter((block) => block.name !== undefined && block.name !== '');
    }
    const furnaces = foundBlocks.map(toWorkstationRef);
    let furnacePos: WorkstationRef | null = furnaces[0] ?? null;

    if (action === 'plan') {
      const inv = parseInventory(await backend.inventory(ctx));
      this.emit({ action, stage: 'plan' }, ctx);
      return buildSmeltPlan({
        item,
        input,
        recipes,
        furnaces,
        inventoryCounts: inv.counts,
      });
    }

    this.assertActive(ctx);

    // Remembered furnaces may have been broken while cooking: recover nearby
    // drops first and prune stale ChestMemory entries instead of claiming the
    // station is simply missing.
    let rememberedFurnace: ContainerEntry | null = null;
    if (furnacePos === null && action === 'collect') {
      rememberedFurnace = await this.findRememberedFurnace(stations, radius, ctx);
      if (rememberedFurnace !== null) {
        let actual: WorkstationRef | null = null;
        try {
          const blocks = parseCraftContextBlocks(
            await backend.blocksAt({ positions: [rememberedFurnace.pos] }, ctx),
            [rememberedFurnace.pos],
          );
          const first = blocks[0];
          const firstName = first?.name;
          if (first !== undefined && firstName !== undefined && stations.includes(firstName)) {
            actual = toWorkstationRef(first);
          }
        } catch (error) {
          this.deps.logger?.debug('acquisition: remembered furnace verification failed', {
            message: errorMessageOf(error),
          });
        }
        if (actual !== null) {
          furnacePos = actual;
        } else {
          try {
            await Promise.resolve(
              this.deps.memory?.remove?.(
                { ...scopeOfIdentity(ctx), pos: rememberedFurnace.pos },
                ctx,
              ),
            );
          } catch (error) {
            this.deps.logger?.debug('acquisition: stale furnace memory removal failed', {
              message: errorMessageOf(error),
            });
          }
        }
      }
      if (furnacePos === null && this.deps.collectDrops) {
        let recovered: Readonly<Record<string, unknown>> | null = null;
        try {
          recovered = asRecord(
            await this.deps.collectDrops.collectDropped(
              { radius: Math.min(radius, 16), max: 16 },
              ctx,
            ),
          );
        } catch (error) {
          this.deps.logger?.debug('acquisition: dropped item recovery failed', {
            message: errorMessageOf(error),
          });
        }
        if (recovered !== null) {
          const collected = parseCountMap(recovered['collected']);
          const wanted = item;
          const matched = !wanted || Object.hasOwn(collected, wanted);
          if (Object.keys(collected).length > 0 && matched) {
            return {
              ok: true,
              action: 'collect',
              pos: rememberedFurnace?.pos ?? null,
              collected,
              recoveredFromDroppedStation: true,
              stationMissing: true,
              inventory: recovered['inventory'],
            };
          }
        }
      }
    }

    if (
      furnacePos === null
      && explicitPos === null
      && action === 'start'
      && raw['allowPlaceFurnace'] === true
      && stations.includes('furnace')
    ) {
      const workstationPort = this.deps.workstations;
      if (!workstationPort) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          'Cannot place a furnace: workstation placement port is not configured',
          { reason: 'WORKSTATION_PORT_MISSING' },
        );
      }
      const placedRaw = await workstationPort.placeNearby('furnace', ctx);
      const placedPos = parseWorkstationPosition(placedRaw);
      if (placedPos === null) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          'Furnace placement did not return a valid position',
          { reason: 'WORKSTATION_PLACEMENT_FAILED', placed: placedRaw },
        );
      }
      const placedName = parseWorkstationName(placedRaw, 'furnace');
      furnacePos = {
        x: placedPos.x,
        y: placedPos.y,
        z: placedPos.z,
        name: placedName,
      };
    }

    if (furnacePos === null) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        explicitPos !== null
          ? 'No compatible furnace at the specified coordinates'
          : `No compatible furnace within ${String(radius)} blocks`,
        { stations },
      );
    }
    // Without an explicit position, prefer the last used furnace and scan a few
    // nearby furnaces for active work / ready output instead of a random empty one.
    const orderedFurnaces: WorkstationRef[] = [];
    if (explicitPos === null) {
      if (this.lastFurnacePos !== null) {
        const lp = this.lastFurnacePos;
        const remembered = furnaces.find((f) => f.x === lp.x && f.y === lp.y && f.z === lp.z)
          ?? { x: lp.x, y: lp.y, z: lp.z, name: stations[0] ?? 'furnace' };
        orderedFurnaces.push(remembered);
      }
      for (const f of furnaces) {
        if (!orderedFurnaces.some((o) => o.x === f.x && o.y === f.y && o.z === f.z)) orderedFurnaces.push(f);
      }
    } else {
      orderedFurnaces.push(furnacePos);
    }

    if (action === 'status') {
      const toCheck = orderedFurnaces.slice(0, 4);
      let fallback: SmeltStatusResult | null = null;
      for (const candidate of toCheck) {
        await this.openFurnace(candidate, ctx);
        try {
          const cont = parseContainerView(await backend.container(ctx));
          const input = cont.slots[0]?.item?.raw ?? null;
          const fuel = cont.slots[1]?.item?.raw ?? null;
          const output = cont.slots[2]?.item?.raw ?? null;
          const result: SmeltStatusResult = { ok: true, action: 'status', pos: candidate, input, fuel, output };
          fallback ??= result;
          if (input !== null || fuel !== null || output !== null) {
            this.lastFurnacePos = { x: candidate.x, y: candidate.y, z: candidate.z };
            this.emit({ action, stage: 'status' }, ctx);
            return result;
          }
        } finally {
          await this.closeQuietly(ctx);
        }
      }
      if (fallback !== null) return fallback;
    }

    if (action === 'collect') {
      const checked: WorkstationRef[] = [];
      for (const candidate of orderedFurnaces.slice(0, 4)) {
        checked.push(candidate);
        const invBefore = parseInventory(await backend.inventory(ctx));
        try {
          await this.openFurnace(candidate, ctx);
        } catch {
          await this.closeQuietly(ctx);
          continue;
        }
        try {
          const cont = parseContainerView(await backend.container(ctx));
          const outputItem = cont.slots[2]?.item;
          if (outputItem && (!item || outputItem.name === item)) {
            await backend.takeOutput({ slot: 2, ...(item ? { item } : {}) }, ctx);
          }
        } finally {
          await this.closeQuietly(ctx);
        }
        const invAfter = parseInventory(await backend.inventory(ctx));
        const collected = collectedItems(invBefore.counts, invAfter.counts);
        if (Object.keys(collected).length > 0) {
          this.lastFurnacePos = { x: candidate.x, y: candidate.y, z: candidate.z };
          this.emit({ action, stage: 'collect', collectedCount: Object.keys(collected).length }, ctx);
          return { ok: true, action: 'collect', pos: candidate, collected, inventory: inventorySnapshot(invAfter) };
        }
      }
      this.emit({ action, stage: 'collect', collectedCount: 0 }, ctx);
      return {
        ok: false,
        action: 'collect',
        pos: checked[0] ?? furnacePos,
        collected: {},
        reason: 'NO_SMELTED_OUTPUT_READY',
        message: `Checked ${checked.length} nearby furnace(s) but none had matching smelted output ready`,
        checked,
      };
    }

    const targetFurnace: WorkstationRef = orderedFurnaces[0] ?? furnacePos;

    // At this point the validated action can only be `start`.
    const inv = parseInventory(await backend.inventory(ctx));
    const inputs: string[] = compatible
      .filter((recipe) => (recipe.station ?? 'furnace') === targetFurnace.name)
      .flatMap((recipe) =>
        (recipe.inputs ?? []).filter((value): value is string => typeof value === 'string'),
      );
    let inputItem: string | undefined = input || undefined;
    if (!inputItem) {
      const sorted = [...inputs].sort(
        (a, b) => (inv.counts[b] ?? 0) - (inv.counts[a] ?? 0),
      );
      inputItem = sorted[0];
    }
    if (!inputItem) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'start requires input or an item with a known smelting recipe',
      );
    }
    const available = inv.counts[inputItem] ?? 0;
    if (available <= 0) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        `Input "${inputItem}" not found in inventory`,
      );
    }
    const count = Math.min(available, clampInt(raw['count'], 1, 64, 64));
    const spare: Record<string, number> = { ...inv.counts, [inputItem]: available - count };
    const fuelChoice = chooseFuel(count, spare);
    const explicitFuelText = normalizeItemName(raw['fuel']);
    const explicitFuel = explicitFuelText ? explicitFuelText : undefined;
    const fuelFromInventory = Object.keys(FUEL_ITEMS).find(
      (fuel) => (spare[fuel] ?? 0) > 0,
    );
    const fuelItem: string | undefined = explicitFuel ?? fuelChoice?.fuel ?? fuelFromInventory;
    const fuelCapacity = (fuelItem ? FUEL_ITEMS[fuelItem] : undefined) ?? 1;
    const fuelCount = clampInt(
      raw['fuelCount'],
      1,
      64,
      Math.ceil(count / fuelCapacity),
    );

    await this.openFurnace(targetFurnace, ctx);
    this.lastFurnacePos = { x: targetFurnace.x, y: targetFurnace.y, z: targetFurnace.z };
    try {
      let cont = parseContainerView(await backend.container(ctx));
      const load = async (
        loadItem: string,
        slot: 0 | 1,
        amount: number,
      ): Promise<number> => {
        let moved = 0;
        while (moved < amount) {
          this.assertActive(ctx);
          const hasPlayerItem = cont.slots.some(
            (entry) => entry.isPlayerSlot && entry.item?.name === loadItem,
          );
          if (!hasPlayerItem) break;
          const rawMoved = await backend.moveToSlot(
            { slot, item: loadItem, count: amount - moved },
            ctx,
          );
          const movedNow = Math.min(parseMovedCount(rawMoved), amount - moved);
          if (movedNow <= 0) break;
          moved += movedNow;
          cont = parseContainerView(await backend.container(ctx));
        }
        return moved;
      };
      const fuelOnHand = fuelItem !== undefined ? (spare[fuelItem] ?? 0) : 0;
      if (!cont.slots[1]?.item && fuelOnHand <= 0) {
        throw new AgentError(CODES.ACTION_FAILED, 'No available fuel in inventory or furnace');
      }
      const inputLoaded = await load(inputItem, 0, count);
      const existingFuel = Boolean(cont.slots[1]?.item);
      const fuelLoaded = inputLoaded > 0
        && fuelItem !== undefined
        && (!existingFuel || raw['fuelCount'] !== undefined || Boolean(raw['fuel']))
        ? await load(fuelItem, 1, fuelCount)
        : 0;
      const loadedInput = inputLoaded === count;
      const loadedFuel = existingFuel || fuelLoaded > 0;
      this.emit(
        { action, stage: 'start', inputItem, fuelItem, loadedInput, loadedFuel },
        ctx,
      );
      return {
        ok: loadedInput && loadedFuel,
        action: 'start',
        pos: targetFurnace,
        inputItem,
        fuelItem,
        loadedInput,
        loadedFuel,
        inputLoaded,
        fuelLoaded,
        furnace: {
          input: cont.slots[0]?.item?.raw ?? null,
          fuel: cont.slots[1]?.item?.raw ?? null,
          output: cont.slots[2]?.item?.raw ?? null,
        },
      };
    } finally {
      await this.closeQuietly(ctx);
    }
  }
}

export function createSmeltService(deps: SmeltDeps): SmeltService {
  return new DefaultSmeltService(deps);
}
