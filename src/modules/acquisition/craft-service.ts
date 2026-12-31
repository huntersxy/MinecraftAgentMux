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

    const plan = buildAcquirePlan({
      item: targetItem,
      count,
      inventoryCounts: craftCtx.inv.counts ?? {},
      containerEntries: craftCtx.knownContainers,
      unindexedContainers: craftCtx.unindexedContainers,
      craftingRecipes: craftCtx.recRes.crafting ?? [],
      smeltingRecipes: craftCtx.recRes.smelting ?? [],
      nearbyWorkstations: craftCtx.nearbyWorkstations,
      allowSubCraft,
      allowPlaceCraftingTable,
    });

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

    const chosenStrategy = strategy === 'auto' ? plan.recommendedOption : strategy;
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
      const recipeIndexArg = raw['recipeIndex'];
      const recipe = recipeIndexArg !== undefined
        ? plan.recipes.find((entry) => entry.recipeIndex === Number(recipeIndexArg))
        : plan.bestRecipe;
      if (!recipe) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `No crafting recipe found for "${targetItem}"`,
          { plan },
        );
      }
      if (recipe.processing) {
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
      if (recipe.missingMaterials.length > 0) {
        const missingText = recipe.missingMaterials
          .map((entry) => `${entry.item} x${String(entry.missing)}`)
          .join(', ');
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Missing materials for ${targetItem}: ${missingText}`,
          {
            reason: 'MISSING_MATERIALS',
            item: targetItem,
            missingMaterials: recipe.missingMaterials,
            recipe: recipeLabel(recipe),
            plan,
          },
        );
      }
      if (chosenStrategy === 'withdraw_and_craft' && recipe.withdrawPlan.length > 0) {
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

      const needsTable = recipe.requiresTable
        || recipe.subCraftSteps.some((step) => step.requiresTable);
      let tablePos: Vec3 | null = null;
      let tableCandidates: Vec3[] = [];
      const wantsPlacement = needsTable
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
                    allowPlace: true,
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
                count: remainingOps,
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
            if (needsTbl && tableForCall !== null && workstationPort?.withLineOfSightRetry) {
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

      for (const sub of recipe.subCraftSteps) {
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
          null,
          sub.produces,
          subYield,
          sub.preferredIngredients,
        );
        steps.push({
          step: 'sub_craft',
          item: sub.item,
          ops: sub.craftOps,
          actualOps: subResult.craftOperations,
          craftedCount: subResult.craftedCount,
          attempts: subResult.craftAttempts,
        });
        if (subResult.craftedCount < sub.produces) {
          throw new AgentError(CODES.ACTION_FAILED, `Incomplete sub-craft of ${sub.item}`, {
            steps,
          });
        }
      }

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
