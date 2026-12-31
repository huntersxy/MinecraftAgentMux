/**
 * Crafting execution service (plan / execute).
 *
 * Reuses the pure `buildAcquirePlan` planner and `gatherCraftContext`
 * orchestrator behind injected ports:
 *  - `CraftBackendPort` for inventories, recipes, block scans and menu crafts
 *  - `MemoryPort` for chest stock and remembered workstation placements
 *  - `ContainerWithdrawPort` for chest withdrawals
 *  - `WorkstationPort` for approaching/placing crafting tables
 *  - `CraftSmeltPort` for the legacy `smelt` craft strategy
 *  - `WaitPort`, optional logger/events and clock for deadlines/cancellation
 *
 * No legacy skill/backend/agent object is referenced. Results keep the legacy
 * field names (`ok`, `mode`, `strategy`, `beforeCount`, `afterCount`,
 * `acquiredCount`, `remaining`, `steps`, ...) with additive `action`/
 * `shortfall` fields and honest verification from the final inventory read.
 */
import type { ActionContext } from '../../ports/session.ts';
import { CODES, AgentError } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import {
  posKey,
} from './craft-context.ts';
import { buildAcquirePlan } from './craft-planner.ts';
import { gatherContextForItem } from './context.ts';
import {
  approachFailureReason,
  asRecord,
  clampInt,
  errorMessageOf,
  inventoryCount,
  inventorySnapshot,
  isRecord,
  parseInventory,
  parseRecipeLookup,
  parseWithdrawn,
  parseWorkstationName,
  parseWorkstationPosition,
  readOk,
  textOf,
  toActionError,
  type ParsedInventoryView,
} from './guards.ts';
import type {
  CraftDeps,
  CraftSmeltRequest,
  ContainerWithdrawPort,
} from './ports.ts';
import type {
  AcquirePlan,
  EvaluatedRecipe,
  MaterialUse,
  Vec3,
} from './types.ts';

/** Inventory delta hard cap mirroring the legacy craft request bound. */
export const MAX_CRAFT_COUNT = 36 * 64;

export type CraftStepRecord = Readonly<Record<string, unknown>>;

export interface CraftPlanResult extends AcquirePlan {
  readonly action: 'plan';
  readonly inspectedChestsNow: number;
  readonly strategyDecision?: unknown;
  readonly modHints?: unknown;
}

export interface CraftExecuteResult {
  readonly ok: boolean;
  readonly action: 'execute';
  readonly mode: 'execute';
  readonly strategy: string;
  readonly item: string;
  readonly requestedCount?: number | undefined;
  readonly beforeCount?: number | undefined;
  readonly afterCount?: number | undefined;
  readonly acquiredCount?: number | undefined;
  readonly remaining?: number | undefined;
  readonly shortfall?: number | undefined;
  readonly steps: readonly CraftStepRecord[];
  readonly inventory?: unknown;
  readonly smelt?: unknown;
  readonly plan?: AcquirePlan | undefined;
  readonly cancelled?: boolean | undefined;
  readonly alreadyHadEnough?: boolean | undefined;
  readonly message?: string | undefined;
  readonly strategyDecision?: unknown;
}

export type CraftResult = CraftPlanResult | CraftExecuteResult;

export interface CraftService {
  craft(args: unknown, ctx: ActionContext): Promise<CraftResult>;
}

interface CraftOpOutcome {
  readonly craftedCount: number;
  readonly craftOperations: number;
  readonly requestedCraftOperations: number;
  readonly craftAttempts: number;
  readonly craftComplete: boolean;
}

function requireContainer(deps: CraftDeps): ContainerWithdrawPort {
  const container = deps.container;
  if (!container) {
    throw new AgentError(CODES.ACTION_FAILED, 'Container withdrawal port is not configured', {
      reason: 'CONTAINER_PORT_MISSING',
    });
  }
  return container;
}

function recipeLabel(recipe: EvaluatedRecipe): string {
  return recipe.id ?? recipe.result;
}

class DefaultCraftService implements CraftService {
  private readonly deps: CraftDeps;

  constructor(deps: CraftDeps) {
    this.deps = deps;
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Crafting operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Crafting operation exceeded its deadline');
    }
  }

  private emit(data: Readonly<Record<string, unknown>>, ctx: ActionContext): void {
    try {
      this.deps.events?.emit({ type: 'craft_progress', data }, ctx);
    } catch (error) {
      this.deps.logger?.debug('acquisition: craft event emit failed', {
        message: errorMessageOf(error),
      });
    }
  }

  private async closeContainerQuietly(ctx: ActionContext): Promise<void> {
    const backend = this.deps.backend;
    if (!backend.closeContainer) return;
    try {
      await backend.closeContainer(ctx);
    } catch (error) {
      this.deps.logger?.debug('acquisition: closeContainer failed', {
        message: errorMessageOf(error),
      });
    }
  }

  private async readInventory(ctx: ActionContext): Promise<ParsedInventoryView> {
    return parseInventory(await this.deps.backend.inventory(ctx));
  }

  private async resolveStackSize(item: string, ctx: ActionContext): Promise<number> {
    const backend = this.deps.backend;
    if (!backend.stackSize) return 64;
    try {
      const raw = await backend.stackSize(item, ctx);
      const size = Number(raw);
      return Number.isFinite(size) && size > 0 ? Math.floor(size) : 64;
    } catch (error) {
      this.deps.logger?.debug('acquisition: stack size lookup failed; assuming 64', {
        message: errorMessageOf(error),
      });
      return 64;
    }
  }

  private async ensureCraftOutputCapacity(
    item: string,
    requiredCount: number,
    ctx: ActionContext,
  ): Promise<void> {
    const name = normalizeItemName(item);
    const need = Math.max(0, requiredCount);
    if (!name || need <= 0) return;
    const inv = await this.readInventory(ctx);
    // A snapshot without slot/item information cannot prove the inventory is
    // full; skip the capacity gate rather than rejecting a valid craft.
    if (inv.emptySlots === null && inv.items.length === 0) return;
    const stackSize = await this.resolveStackSize(name, ctx);
    const mergeRoom = inv.items
      .filter((entry) => entry.name === name)
      .reduce((sum, entry) => sum + Math.max(0, stackSize - entry.count), 0);
    const emptySlots = inv.emptySlots ?? Math.max(0, 36 - inv.items.length);
    const capacity = mergeRoom + emptySlots * stackSize;
    if (capacity < need) {
      throw new AgentError(CODES.ACTION_FAILED, `Inventory has no room for crafted ${name}`, {
        reason: 'INVENTORY_FULL_FOR_CRAFT',
        item: name,
        required: need,
        capacity,
        emptySlots,
        mergeRoom,
      });
    }
  }

  async craft(args: unknown, ctx: ActionContext): Promise<CraftResult> {
    try {
      return await this.craftImpl(args, ctx);
    } catch (error) {
      throw toActionError(error);
    }
  }

  private async craftImpl(args: unknown, ctx: ActionContext): Promise<CraftResult> {
    this.assertActive(ctx);
    const raw = asRecord(args);
    const targetItem = normalizeItemName(raw['item']);
    if (!targetItem) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'item is required (e.g. "golden_apple", "iron_pickaxe")',
      );
    }
    const count = clampInt(raw['count'], 1, MAX_CRAFT_COUNT, 1);
    const recipeIndex = raw['recipeIndex'] === undefined ? undefined : Number(raw['recipeIndex']);
    if (recipeIndex !== undefined && (!Number.isSafeInteger(recipeIndex) || recipeIndex < 0)) {
      throw new AgentError(CODES.INVALID_ARGS, 'recipeIndex must be a non-negative integer');
    }
    const rawMode = textOf(raw['mode'], '');
    const mode = (
      rawMode
      || (raw['strategy'] && raw['strategy'] !== 'plan' ? 'execute' : 'plan')
    ).toLowerCase();
    const rawStrategy = textOf(raw['strategy'], '');
    const strategy = rawStrategy ? rawStrategy.toLowerCase() : 'auto';
    const radius = clampInt(raw['searchRadius'] ?? raw['radius'], 4, 48, 24);
    const inspectUnindexedChests = raw['inspectUnindexedChests'] === true
      || raw['inspectChests'] === true;
    const maxChestsToInspect = clampInt(raw['maxChestsToInspect'], 1, 12, 4);
    const allowSubCraft = raw['allowSubCraft'] !== false;
    const allowPlaceCraftingTable = raw['allowPlaceCraftingTable'] !== false;

    if (mode === 'execute' && strategy === 'cancel') {
      return {
        ok: true,
        action: 'execute',
        mode: 'execute',
        strategy: 'cancel',
        item: targetItem,
        cancelled: true,
        steps: [],
      };
    }

    const craftCtx = await gatherContextForItem(
      {
        backend: this.deps.backend,
        memory: this.deps.memory,
        openContainer: this.deps.openContainer,
        logger: this.deps.logger,
      },
      {
        item: targetItem,
        radius,
        inspectUnindexedChests,
        maxChestsToInspect,
      },
      ctx,
    );
    this.assertActive(ctx);

    const planInput = {
      item: targetItem,
      count,
      recipeIndex,
      allowDirectCombination: strategy === 'auto' || strategy === 'craft_direct',
      inventoryCounts: craftCtx.inv.counts ?? {},
      containerEntries: craftCtx.knownContainers,
      unindexedContainers: craftCtx.unindexedContainers,
      craftingRecipes: craftCtx.recRes.crafting ?? [],
      smeltingRecipes: craftCtx.recRes.smelting ?? [],
      nearbyWorkstations: craftCtx.nearbyWorkstations,
      allowPlaceCraftingTable,
    };
    let plan = await buildAcquirePlan({ ...planInput, allowSubCraft: false });
    const directReady = plan.options.some((option) => option.feasible && !option.partial
      && (option.id === 'craft_direct' || option.id === 'withdraw_and_craft'
          || (recipeIndex === undefined && option.id === 'take_ready')));
    if (allowSubCraft && !directReady && (strategy === 'auto' || strategy === 'craft_direct' || strategy === 'withdraw_and_craft')) {
      plan = await buildAcquirePlan({
        ...planInput, allowSubCraft: true, prioritizeRecipeIndex: plan.bestRecipe?.recipeIndex,
        recipeProvider: async (item) => {
          this.assertActive(ctx);
          try {
            const lookup = parseRecipeLookup(await this.deps.backend.recipes({item}, ctx));
            this.assertActive(ctx);
            return lookup;
          } catch (error) {
            this.assertActive(ctx);
            this.deps.logger?.debug('acquisition: sub-recipe lookup failed', {item, message:errorMessageOf(error)});
            return null;
          }
        },
      });
    }

    if (recipeIndex !== undefined && plan.bestRecipe === null) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown recipeIndex ${recipeIndex} for ${targetItem}`);
    }
    if (mode === 'plan') {
      this.emit(
        { stage: 'plan', item: targetItem, recommendedOption: plan.recommendedOption },
        ctx,
      );
      return {
        ...plan,
        action: 'plan',
        inspectedChestsNow: craftCtx.inspectedNow.length,
      };
    }

    const chosenStrategy = strategy === 'auto'
      ? recipeIndex !== undefined
        ? plan.bestRecipe?.withdrawPlan.length ? 'withdraw_and_craft' : 'craft_direct'
        : plan.recommendedOption
      : strategy;
    const initialInv = parseInventory(craftCtx.inv);
    const beforeCount = initialInv.counts[targetItem] ?? 0;
    const steps: CraftStepRecord[] = [];
    this.emit(
      {
        stage: 'execute_start',
        item: targetItem,
        strategy: chosenStrategy,
        requestedCount: count,
      },
      ctx,
    );

    if (chosenStrategy === 'already_have') {
      return {
        ok: true,
        action: 'execute',
        mode: 'execute',
        strategy: 'already_have',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount: beforeCount,
        acquiredCount: 0,
        remaining: count,
        shortfall: count,
        alreadyHadEnough: true,
        steps,
        plan,
      };
    }

    if (chosenStrategy === 'take_ready') {
      const readyMatches = plan.containers.readyMatches;
      if (readyMatches.length === 0) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `No ready-made ${targetItem} found in nearby known chests`,
          { plan },
        );
      }
      const container = requireContainer(this.deps);
      let remaining = count;
      for (const match of readyMatches) {
        if (remaining <= 0) break;
        this.assertActive(ctx);
        const takeN = Math.min(remaining, match.count);
        const result = await container.withdraw(
          { pos: match.pos, items: [{ item: targetItem, count: takeN }] },
          ctx,
        );
        const got = parseWithdrawn(result)[targetItem] ?? 0;
        steps.push({
          step: 'withdraw_ready',
          pos: match.pos,
          requested: takeN,
          got,
        });
        remaining -= got;
      }
      const afterInv = await this.readInventory(ctx);
      const afterCount = inventoryCount(afterInv, targetItem);
      const acquiredCount = Math.max(0, afterCount - beforeCount);
      const shortfall = Math.max(0, count - acquiredCount);
      return {
        ok: acquiredCount >= count,
        action: 'execute',
        mode: 'execute',
        strategy: 'take_ready',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount,
        remaining: shortfall,
        shortfall,
        steps,
        inventory: inventorySnapshot(afterInv),
        plan,
      };
    }

    if (chosenStrategy === 'smelt') {
      const smeltPlan = plan.smeltPlan;
      if (!smeltPlan?.hasEnoughInput || !smeltPlan.hasFuel || !smeltPlan.nearestFurnace) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          'Smelting requires enough input, fuel and a compatible furnace',
          { smelt: smeltPlan },
        );
      }
      if (smeltPlan.withdrawPlan.length > 0) {
        const container = requireContainer(this.deps);
        for (const withdraw of smeltPlan.withdrawPlan) {
          this.assertActive(ctx);
          const result = await container.withdraw(
            { pos: withdraw.pos, items: withdraw.items },
            ctx,
          );
          steps.push({
            step: 'withdraw_materials',
            pos: withdraw.pos,
            requested: withdraw.items,
            withdrawn: parseWithdrawn(result),
          });
        }
      }
      const smeltPort = this.deps.smelt;
      if (!smeltPort) {
        throw new AgentError(CODES.ACTION_FAILED, 'Smelting service port is not configured', {
          reason: 'SMELT_PORT_MISSING',
        });
      }
      const furnace = smeltPlan.nearestFurnace;
      const request: CraftSmeltRequest = {
        item: targetItem,
        input: smeltPlan.input,
        count: smeltPlan.count,
        fuel: smeltPlan.fuel,
        fuelCount: smeltPlan.fuelCount,
        x: furnace.x,
        y: furnace.y,
        z: furnace.z,
      };
      const smeltResult = await smeltPort.start(request, ctx);
      steps.push({ step: 'smelt_start', result: smeltResult });
      let afterInv: ParsedInventoryView | null = null;
      try {
        afterInv = await this.readInventory(ctx);
      } catch (error) {
        this.deps.logger?.debug('acquisition: inventory read after smelt start failed', {
          message: errorMessageOf(error),
        });
      }
      const afterCount = afterInv === null ? beforeCount : inventoryCount(afterInv, targetItem);
      const acquiredCount = Math.max(0, afterCount - beforeCount);
      const shortfall = Math.max(0, count - acquiredCount);
      return {
        ok: readOk(smeltResult) === true,
        action: 'execute',
        mode: 'execute',
        strategy: 'smelt',
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount,
        remaining: shortfall,
        shortfall,
        steps,
        smelt: smeltResult,
        ...(afterInv !== null ? { inventory: inventorySnapshot(afterInv) } : {}),
        plan,
      };
    }

    if (chosenStrategy === 'craft_direct' || chosenStrategy === 'withdraw_and_craft') {
      const recipe = plan.bestRecipe;
      const combination = chosenStrategy === 'craft_direct' && recipeIndex === undefined
        ? plan.combinationPlan : undefined;
      if (!recipe && !combination) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `No crafting recipe found for "${targetItem}"`,
          { plan },
        );
      }
      if (!combination && recipe?.processing) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Recipe requires processing at ${recipe.station ?? 'a machine'}`,
          {
            reason: 'PROCESSING_REQUIRED',
            station: recipe.station,
            recipeId: recipe.id,
          },
        );
      }
      if (!combination && recipe && recipe.missingMaterials.length > 0) {
        const missingText = recipe.missingMaterials
          .map((entry) => `${entry.item} x${String(entry.missing)}`)
          .join(', ');
        throw new AgentError(
          CODES.ACTION_FAILED,
          plan.combinationSearchLimited
            ? `Direct combination search reached its bound; selected single recipe lacks ${missingText}`
            : recipe.subCraftSearchLimited
              ? `Sub-craft search reached its bound; unresolved materials for ${targetItem}: ${missingText}`
              : `Missing materials for ${targetItem}: ${missingText}`,
          {
            reason: plan.combinationSearchLimited ? 'COMBINATION_SEARCH_LIMITED'
              : recipe.subCraftSearchLimited ? 'SUB_CRAFT_SEARCH_LIMITED' : 'MISSING_MATERIALS',
            item: targetItem,
            missingMaterials: recipe.missingMaterials,
            recipe: recipeLabel(recipe),
            plan,
          },
        );
      }
      if (chosenStrategy === 'withdraw_and_craft' && recipe && recipe.withdrawPlan.length > 0) {
        const container = requireContainer(this.deps);
        for (const withdraw of recipe.withdrawPlan) {
          this.assertActive(ctx);
          const result = await container.withdraw(
            { pos: withdraw.pos, items: withdraw.items },
            ctx,
          );
          steps.push({
            step: 'withdraw_materials',
            pos: withdraw.pos,
            requested: withdraw.items,
            withdrawn: parseWithdrawn(result),
          });
        }
      }

      const needsTable = combination?.requiresTable ?? (recipe?.requiresTable === true
        || recipe?.subCraftSteps.some((step) => step.requiresTable) === true);
      let tablePos: Vec3 | null = null;
      let tableCandidates: Vec3[] = [];
      const wantsPlacement = combination === undefined && needsTable
        && allowPlaceCraftingTable
        && (initialInv.counts['crafting_table'] ?? 0) > 0;
      const workstationPort = this.deps.workstations;
      if (wantsPlacement && workstationPort) {
        const placedRaw = await workstationPort.placeNearby('crafting_table', ctx);
        const placed = parseWorkstationPosition(placedRaw);
        const placedName = parseWorkstationName(placedRaw, 'crafting_table');
        if (!placed || placedName !== 'crafting_table') {
          throw new AgentError(
            CODES.ACTION_FAILED,
            'Crafting table placement did not return a valid position',
            { reason: 'WORKSTATION_PLACEMENT_FAILED', placed: placedRaw },
          );
        }
        tablePos = placed;
        steps.push({ step: 'place_crafting_table', pos: tablePos });
        tableCandidates = [tablePos];
      } else {
        const nearby = craftCtx.nearbyWorkstations.craftingTable;
        const nearbyPos = nearby
          ? { x: Math.floor(nearby.x), y: Math.floor(nearby.y), z: Math.floor(nearby.z) }
          : null;
        tablePos = nearbyPos;
        tableCandidates = craftCtx.nearbyWorkstations.craftingTables.map((entry) => ({
          x: Math.floor(entry.x),
          y: Math.floor(entry.y),
          z: Math.floor(entry.z),
        }));
        if (nearbyPos !== null && !tableCandidates.some((candidate) => posKey(candidate) === posKey(nearbyPos))) {
          tableCandidates.unshift(nearbyPos);
        }
      }
      if (needsTable && tablePos === null) {
        const reason = allowPlaceCraftingTable
          && (initialInv.counts['crafting_table'] ?? 0) > 0
          && this.deps.workstations === undefined
          ? 'WORKSTATION_PORT_MISSING'
          : 'CRAFTING_TABLE_REQUIRED';
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Crafting "${targetItem}" requires a crafting_table, but none was found within ${String(radius)} blocks or in inventory`,
          { reason, plan },
        );
      }

      const executeCraftOp = async (
        craftItem: string,
        craftOps: number,
        needsTbl: boolean,
        recipeId: string | null,
        outputTarget: number | null,
        yieldCount: number,
        preferredIngredients?: readonly string[],
        strictAllocation?: {
          readonly perOp: readonly MaterialUse[];
          readonly remaining: Map<string, number>;
          readonly batchLabel?: string | undefined;
        },
      ): Promise<CraftOpOutcome> => {
        const requestedOps = Math.max(1, craftOps > 0 ? craftOps : 1);
        const expectedOutput = outputTarget === null
          ? requestedOps * Math.max(1, yieldCount > 0 ? yieldCount : 1)
          : Math.max(0, outputTarget > 0 ? outputTarget : 0);
        await this.ensureCraftOutputCapacity(craftItem, expectedOutput, ctx);
        const beforeInv = await this.readInventory(ctx);
        const beforeItemCount = inventoryCount(beforeInv, craftItem);
        let remainingOps = requestedOps;
        let producedTotal = 0;
        let actualOps = 0;
        let attempts = 0;
        let lastResult: unknown = null;
        const maxAttempts = Math.min(64, Math.max(8, Math.ceil(requestedOps / 64) + 2));
        while (
          remainingOps > 0
          && attempts < maxAttempts
          && (expectedOutput <= 0 || producedTotal < expectedOutput)
        ) {
          this.assertActive(ctx);
          let activeTable: Vec3 | null = null;
          if (needsTbl) {
            const fallbackCandidates = tablePos !== null ? [tablePos] : [];
            const candidates = tableCandidates.length > 0 ? tableCandidates : fallbackCandidates;
            let approached = false;
            let lastApproachError: unknown = null;
            const workstationPort = this.deps.workstations;
            for (const candidate of candidates) {
              this.assertActive(ctx);
              if (!workstationPort?.approachBlock) {
                tablePos = candidate;
                activeTable = candidate;
                approached = true;
                break;
              }
              try {
                await workstationPort.approachBlock(
                  candidate,
                  {
                    reach: 3.8,
                    allowPlace: strictAllocation === undefined,
                    scaffoldMin: 8,
                    scaffoldBudgetMs: 6000,
                  },
                  ctx,
                );
                tablePos = candidate;
                activeTable = candidate;
                approached = true;
                break;
              } catch (error) {
                lastApproachError = error;
                steps.push({
                  step: 'skip_unreachable_workstation',
                  pos: candidate,
                  reason: approachFailureReason(error),
                  message: errorMessageOf(error),
                });
              }
            }
            if (!approached) {
              if (lastApproachError !== null) throw toActionError(lastApproachError);
              throw new AgentError(CODES.ACTION_FAILED, 'No reachable crafting table found', {
                reason: 'NO_REACHABLE_WORKSTATION',
              });
            }
          }
          const batchOps = strictAllocation === undefined ? remainingOps : Math.min(64, remainingOps);
          const batchBefore = strictAllocation === undefined ? null : await this.readInventory(ctx);
          if (strictAllocation !== undefined && batchBefore !== null) {
            for (const [name, need] of strictAllocation.remaining) {
              if (inventoryCount(batchBefore, name) < need) {
                throw new AgentError(CODES.ACTION_FAILED, `Reserved combination materials changed: ${name}`, {
                  reason: strictAllocation.batchLabel === 'sub_craft_batch' ? 'SUB_CRAFT_STOCK_CHANGED' : 'COMBINATION_STOCK_CHANGED', item: name, need,
                  have: inventoryCount(batchBefore, name), recipeId,
                });
              }
            }
          }
          const backend = this.deps.backend;
          if (
            needsTbl
            && activeTable !== null
            && backend.requiresManualWorkstationMenu === true
          ) {
            await this.closeContainerQuietly(ctx);
            if (backend.interact) {
              await backend.interact(
                { action: 'use_block', x: activeTable.x, y: activeTable.y, z: activeTable.z },
                ctx,
              );
            }
            if (this.deps.wait) await this.deps.wait.sleep(200);
          }
          try {
            const tableForCall = needsTbl ? activeTable : null;
            const interact = async (): Promise<unknown> => await backend.craftAtMenu(
              {
                item: craftItem,
                count: batchOps,
                tablePos: tableForCall,
                recipeId,
                expectedResultCount: Math.max(1, yieldCount > 0 ? yieldCount : 1),
                ...(preferredIngredients !== undefined && preferredIngredients.length > 0
                  ? { preferredIngredients }
                  : {}),
              },
              ctx,
            );
            const workstationPort = this.deps.workstations;
            if (strictAllocation === undefined && needsTbl && tableForCall !== null && workstationPort?.withLineOfSightRetry) {
              lastResult = await workstationPort.withLineOfSightRetry(
                tableForCall,
                interact,
                ctx,
              );
            } else {
              lastResult = await interact();
            }
          } finally {
            if (
              needsTbl
              && activeTable !== null
              && backend.requiresManualWorkstationMenu === true
            ) {
              await this.closeContainerQuietly(ctx);
            }
          }
          const afterInv = await this.readInventory(ctx);
          const afterItemCount = inventoryCount(afterInv, craftItem);
          producedTotal = Math.max(0, afterItemCount - beforeItemCount);
          if (strictAllocation !== undefined && batchBefore !== null) {
            const actualOutput = afterItemCount - inventoryCount(batchBefore, craftItem);
            const batchCompleted = actualOutput / yieldCount;
            const monitored = new Set(strictAllocation.remaining.keys());
            for (const name of Object.keys(batchBefore.counts)) {
              if (name !== craftItem && inventoryCount(batchBefore, name) > inventoryCount(afterInv, name)) monitored.add(name);
            }
            const materialDeltas = [...monitored].map((name) => ({
              item: name,
              consumed: inventoryCount(batchBefore, name) - inventoryCount(afterInv, name),
              reservedUpperBound: (strictAllocation.perOp.find((m) => m.item === name)?.count ?? 0) * batchCompleted,
            }));
            const valid = Number.isInteger(batchCompleted) && batchCompleted > 0 && batchCompleted <= batchOps
              && materialDeltas.every((delta) => delta.consumed <= delta.reservedUpperBound)
              && readRecordField(lastResult, 'recipeId') === recipeId
              && readOk(lastResult) !== false;
            steps.push({
              step: strictAllocation.batchLabel ?? 'combination_batch', item: craftItem, recipeId, requestedOps: batchOps,
              actualOps: batchCompleted, craftedCount: actualOutput, materialDeltas, verified: valid,
            });
            if (!valid) {
              throw new AgentError(CODES.ACTION_FAILED, 'Combination craft did not match the reserved recipe allocation', {
                reason: strictAllocation.batchLabel === 'sub_craft_batch' ? 'SUB_CRAFT_RECIPE_MISMATCH' : 'COMBINATION_RECIPE_MISMATCH', recipeId, expectedResultCount: yieldCount, actualOutput, materialDeltas,
              });
            }
            // This ledger represents required stock for *future* operations,
            // not claimed consumption. Release the completed allotment; the
            // actual next inventory read proves any remaining reservation.
            // A same-item crafting remainder may reduce net consumption.
            for (const material of strictAllocation.perOp) {
              strictAllocation.remaining.set(material.item,
                (strictAllocation.remaining.get(material.item) ?? 0) - material.count * batchCompleted);
            }
            actualOps += batchCompleted;
            remainingOps -= batchCompleted;
            attempts += 1;
            continue;
          }
          const reportedOps = readFiniteNumber(readRecordField(lastResult, 'craftOperations'));
          const observedOps = reportedOps !== null && reportedOps > 0
            ? Math.floor(reportedOps)
            : Math.floor(producedTotal / Math.max(1, yieldCount > 0 ? yieldCount : 1));
          if (observedOps <= 0) break;
          const completed = Math.min(remainingOps, observedOps);
          actualOps += completed;
          remainingOps -= completed;
          attempts += 1;
        }
        return {
          craftedCount: producedTotal,
          craftOperations: actualOps,
          requestedCraftOperations: requestedOps,
          craftAttempts: attempts,
          craftComplete: expectedOutput <= 0 || producedTotal >= expectedOutput,
        };
      };

      if (combination !== undefined) {
        const reserved = new Map(combination.materials.map((m) => [m.item, m.count]));
        let failure: string | undefined;
        for (const step of combination.steps) {
          let beforeStep: ParsedInventoryView | null = null;
          try {
            beforeStep = await this.readInventory(ctx);
            const result = await executeCraftOp(targetItem, step.craftOps, step.requiresTable, step.recipeId,
              step.produces, step.resultCount, step.materialsPerOperation.map((m) => m.item),
              { perOp: step.materialsPerOperation, remaining: reserved });
            if (!result.craftComplete || result.craftedCount !== step.produces) {
              throw new AgentError(CODES.ACTION_FAILED, 'Combination step did not complete exactly', {
                reason: 'COMBINATION_STEP_INCOMPLETE', recipeId: step.recipeId, result,
              });
            }
          } catch (error) {
            failure = errorMessageOf(error);
            // Never silently retry a different recipe or erase prior progress.
            // Read the authoritative inventory even if the backend threw after
            // completing some operations (a cancelled read may itself fail).
            let observed: ParsedInventoryView;
            try {
              observed = await this.readInventory(ctx);
            } catch {
              throw new AgentError(CODES.ACTION_FAILED, failure, {
                reason: 'COMBINATION_INVENTORY_UNVERIFIED', recipeId: step.recipeId, steps,
              });
            }
            const start = beforeStep;
            steps.push({
              step: 'combination_stopped', recipeId: step.recipeId, reason: failure,
              craftedCount: start === null ? null : inventoryCount(observed, targetItem) - inventoryCount(start, targetItem),
              materialDeltas: start === null ? null : [...reserved.keys()].map((name) => ({
                item: name,
                consumed: inventoryCount(start, name) - inventoryCount(observed, name),
              })),
            });
            break;
          }
        }
        const afterInv = await this.readInventory(ctx);
        const afterCount = inventoryCount(afterInv, targetItem);
        const acquiredCount = Math.max(0, afterCount - beforeCount);
        const shortfall = Math.max(0, count - acquiredCount);
        return {
          ok: failure === undefined && shortfall === 0,
          action: 'execute', mode: 'execute', strategy: chosenStrategy, item: targetItem,
          requestedCount: count, beforeCount, afterCount, acquiredCount, remaining: shortfall, shortfall,
          steps, inventory: inventorySnapshot(afterInv), plan,
          ...(failure !== undefined ? { message: failure } : {}),
        };
      }
      if (!recipe) throw new AgentError(CODES.ACTION_FAILED, 'No selected crafting recipe');
      const exactSubsteps = recipe.subCraftSteps.some((step) => step.recipeId !== undefined);
      let activeSub: typeof recipe.subCraftSteps[number] | null = null;
      let activeBefore: ParsedInventoryView | null = null;
      try {
        for (const sub of recipe.subCraftSteps) {
          activeSub = sub;
          activeBefore = sub.recipeId !== undefined ? await this.readInventory(ctx) : null;
          const subYield = Math.max(
            1,
            Math.ceil(
              (sub.produces > 0 ? sub.produces : 1)
                / Math.max(1, sub.craftOps > 0 ? sub.craftOps : 1),
            ),
          );
          const subResult = await executeCraftOp(
            sub.item,
            sub.craftOps,
            sub.requiresTable,
            sub.recipeId ?? null,
            sub.produces,
            sub.resultCount ?? subYield,
            sub.preferredIngredients,
            sub.recipeId !== undefined && sub.materialsPerOperation !== undefined
              ? {perOp:sub.materialsPerOperation, remaining:new Map(sub.materialsPerOperation.map((m)=>[m.item,m.count*sub.craftOps])),
                batchLabel:'sub_craft_batch'}
              : undefined,
          );
          steps.push({
            step: 'sub_craft',
            recipeId: sub.recipeId ?? null,
            item: sub.item,
            ops: sub.craftOps,
            actualOps: subResult.craftOperations,
            craftedCount: subResult.craftedCount,
            attempts: subResult.craftAttempts,
          });
          if (subResult.craftedCount < sub.produces || (sub.recipeId !== undefined && subResult.craftedCount !== sub.produces)) {
            throw new AgentError(CODES.ACTION_FAILED, `Incomplete sub-craft of ${sub.item}`, {
              steps,
            });
          }
        }

        activeSub = null;
        activeBefore = null;
        const mainPreferredIngredients = [...new Set(
          recipe.ingredients
            .flatMap((ing) => [ing.item, ...ing.choices])
            .map((name) => normalizeItemName(name))
            .filter((name) => name !== ''),
        )];
        const mainResult = await executeCraftOp(
          targetItem,
          recipe.craftOps,
          recipe.requiresTable,
          recipe.id,
          Math.max(0, count),
          recipe.resultCount || 1,
          mainPreferredIngredients,
        );
        steps.push({
          step: 'craft',
          item: targetItem,
          recipeId: recipe.id,
          expectedResultCount: recipe.resultCount || 1,
          ops: recipe.craftOps,
          actualOps: mainResult.craftOperations,
          craftedCount: mainResult.craftedCount,
          attempts: mainResult.craftAttempts,
          tablePos: recipe.requiresTable ? tablePos : null,
        });

      } catch (error) {
        if (!exactSubsteps) throw error;
        const message = errorMessageOf(error);
        let observed: ParsedInventoryView;
        try { observed = await this.readInventory(ctx); }
        catch { throw new AgentError(CODES.ACTION_FAILED, message, {reason:'SUB_CRAFT_INVENTORY_UNVERIFIED',steps}); }
        const afterCount = inventoryCount(observed,targetItem);
        const acquiredCount=Math.max(0,afterCount-beforeCount);
        const shortfall=Math.max(0,count-acquiredCount);
        const started = activeBefore;
        steps.push({step:'sub_craft_stopped',reason:message,recipeId:activeSub?.recipeId ?? recipe.id,
          craftedCount:started !== null && activeSub !== null ? inventoryCount(observed,activeSub.item)-inventoryCount(started,activeSub.item) : null,
          materialDeltas:started === null ? null : [...new Set([...Object.keys(started.counts),...Object.keys(observed.counts)])]
            .flatMap((item)=>{const count=inventoryCount(observed,item)-inventoryCount(started,item); return count===0?[]:[{item,count}];}),
        });
        return {ok:false,action:'execute',mode:'execute',strategy:chosenStrategy,item:targetItem,
          requestedCount:count,beforeCount,afterCount,acquiredCount,remaining:shortfall,shortfall,
          steps,inventory:inventorySnapshot(observed),plan,message};
      }
      const afterInv = await this.readInventory(ctx);
      const afterCount = inventoryCount(afterInv, targetItem);
      const acquiredCount = Math.max(0, afterCount - beforeCount);
      const shortfall = Math.max(0, count - acquiredCount);
      return {
        ok: acquiredCount >= count,
        action: 'execute',
        mode: 'execute',
        strategy: chosenStrategy,
        item: targetItem,
        requestedCount: count,
        beforeCount,
        afterCount,
        acquiredCount,
        remaining: shortfall,
        shortfall,
        steps,
        inventory: inventorySnapshot(afterInv),
        plan,
      };
    }

    return {
      ok: false,
      action: 'execute',
      mode: 'execute',
      strategy: chosenStrategy,
      item: targetItem,
      requestedCount: count,
      beforeCount,
      steps,
      plan,
      message: `Cannot automatically complete "${targetItem}" with strategy="${chosenStrategy}". Inspect the returned plan/options to gather missing materials or inspect unindexed chests.`,
    };
  }
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readRecordField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export function createCraftService(deps: CraftDeps): CraftService {
  return new DefaultCraftService(deps);
}
