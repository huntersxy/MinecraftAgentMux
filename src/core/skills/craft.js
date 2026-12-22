import { failureReason } from '../memory/learning.js';
import { scopeFromAgent, sameScope } from '../memory/scope.js';
import { getBackendTraits } from '../backend-registry.js';
import { AgentError, CODES } from '../errors.js';
import { clampInt, sleep } from '../util.js';
import { posKey } from './chest-memory.js';
import { buildAcquirePlan } from './craft-planner.js';
import { normalizeItemName } from '../smelting-data.js';
import { inventoryCountOf, MAX_INVENTORY_COUNT } from './skill-data.js';

export async function ensureCraftOutputCapacity(backend, item, requiredCount) {
  const name = normalizeItemName(item);
  const need = Math.max(0, Number(requiredCount) || 0);
  if (!name || need <= 0) return { ok: true, item: name, required: need };
  const inv = await backend.inventory();
  const stackSize = Number(backend.bot?.registry?.itemsByName?.[name]?.stackSize)
    || Number(backend.bot?._moddedRegistry?.items?.[name]?.stackSize)
    || 64;
  const mergeRoom = (inv.items || [])
    .filter((entry) => normalizeItemName(entry.name) === name)
    .reduce((sum, entry) => sum + Math.max(0, stackSize - (Number(entry.count) || 0)), 0);
  const emptySlots = Math.max(0, Number(inv.emptySlots) || 0);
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
  return { ok: true, item: name, required: need, capacity, emptySlots, mergeRoom };
}

export async function craft(skills, args = {}) {
  const targetItem = normalizeItemName(args.item);
  if (!targetItem) throw new AgentError(CODES.INVALID_ARGS, 'item is required (e.g. "golden_apple", "iron_pickaxe")');
  const count = clampInt(args.count, 1, MAX_INVENTORY_COUNT, 1);
  const mode = String(args.mode || (args.strategy && args.strategy !== 'plan' ? 'execute' : 'plan')).toLowerCase();
  const strategy = String(args.strategy || 'auto').toLowerCase();
  const radius = clampInt(args.searchRadius ?? args.radius, 4, 48, 24);
  const inspectUnindexedChests = args.inspectUnindexedChests === true || args.inspectChests === true;
  const maxChestsToInspect = clampInt(args.maxChestsToInspect, 1, 12, 4);
  const allowSubCraft = args.allowSubCraft !== false;
  const allowPlaceCraftingTable = args.allowPlaceCraftingTable !== false;

  if (mode === 'execute' && strategy === 'cancel') {
    return { ok: true, mode: 'execute', strategy: 'cancel', item: targetItem, cancelled: true };
  }

  const ctx = await skills._gatherCraftContext({ item: targetItem, radius, inspectUnindexedChests, maxChestsToInspect });
  const plan = buildAcquirePlan({
    item: targetItem,
    count,
    inventoryCounts: ctx.inv.counts || {},
    containerEntries: ctx.knownContainers,
    unindexedContainers: ctx.unindexedContainers,
    craftingRecipes: ctx.recRes.crafting || [],
    smeltingRecipes: ctx.recRes.smelting || [],
    nearbyWorkstations: ctx.nearbyWorkstations,
    allowSubCraft,
    allowPlaceCraftingTable,
  });

  const learning = skills.agent?.memoryHub?.learning;
  const scope = ctx.scope || scopeFromAgent(skills.agent);
  // Starting a furnace is not equivalent to acquiring the finished output.
  // Rank only complete, immediately executable choices, never a planner hint.
  const available = plan.options.filter((o) => o.feasible && !o.partial &&
    ['take_ready', 'craft_direct', 'withdraw_and_craft'].includes(o.id)).map((o) => o.id);
  const auto = strategy === 'auto' && args.recipeIndex === undefined;
  const decision = auto && available.includes(plan.recommendedOption)
    ? learning?.choose(scope, 'craft', targetItem, available) : null;
  if (decision) {
    plan.recommendedOption = decision.selected;
    plan.strategyDecision = decision;
  }

  if (!available.length) {
    const hints = skills.agent?.serverMods?.hints(targetItem);
    if (hints) plan.modHints = hints;
  }
  if (mode === 'plan') {
    return {
      ...plan,
      inspectedChestsNow: ctx.inspectedNow.length,
    };
  }

  // EXECUTE mode
  const chosenStrategy = strategy === 'auto' ? plan.recommendedOption : strategy;
  const attempt = learning?.begin(scope, 'craft', targetItem, chosenStrategy, { backend: ctx.backend.name, decision });
  const scored = available.includes(chosenStrategy);
  try {
    if (learning && (skills.agent.backend !== ctx.backend || !sameScope(scopeFromAgent(skills.agent), scope))) {
      throw new AgentError(CODES.ACTION_FAILED, 'Session changed during craft planning', { reason: 'SCOPE_CHANGED' });
    }
    const result = await executeCraft(skills, args, ctx, plan, { chosenStrategy, targetItem, count, allowPlaceCraftingTable, radius });
    const achieved = result.acquiredCount ?? 0;
    if (chosenStrategy === 'smelt') {
      // The furnace and collection are separate operations.
      attempt?.finish(result.ok ? 'unverified' : 'failed', {
        requested: count, achieved, reason: result.ok ? 'SMELT_STARTED' : 'SMELT_START_FAILED', scored: false,
      });
    } else if (result.acquiredCount == null) {
      attempt?.finish('blocked', { requested: count, reason: 'PLAN_INFEASIBLE' });
    } else {
      const completed = achieved >= count && result.ok;
      attempt?.finish(completed ? 'completed' : achieved > 0 ? 'partial' : 'failed', {
        scored, requested: count, achieved, remaining: result.remaining, reason: completed ? undefined : 'OUTPUT_SHORTFALL',
      });
    }
    return decision ? { ...result, strategyDecision: decision } : result;
  } catch (error) {
    attempt?.finish(scored ? 'failed' : 'blocked', { requested: count, reason: failureReason(error) });
    throw error;
  }
}

async function executeCraft(skills, args, ctx, plan, { chosenStrategy, targetItem, count, allowPlaceCraftingTable, radius }) {
  const steps = [];
  const beforeCount = ctx.inv.counts?.[targetItem] || 0;

  if (chosenStrategy === 'already_have') {
    return {
      ok: true,
      mode: 'execute',
      strategy: 'already_have',
      item: targetItem,
      requestedCount: count,
      beforeCount,
      afterCount: beforeCount,
      acquiredCount: 0,
      remaining: count,
      alreadyHadEnough: true,
      steps,
    };
  }

  if (chosenStrategy === 'take_ready') {
    if (!plan.containers.readyMatches.length) {
      throw new AgentError(CODES.ACTION_FAILED, `No ready-made ${targetItem} found in nearby known chests`, { plan });
    }
    let remaining = count;
    for (const m of plan.containers.readyMatches) {
      if (remaining <= 0) break;
      const takeN = Math.min(remaining, m.count);
      const w = await skills.container({ action: 'withdraw', x: m.pos.x, y: m.pos.y, z: m.pos.z, item: targetItem, count: takeN });
      const got = w.withdrawn?.[targetItem] || 0;
      steps.push({ step: 'withdraw_ready', pos: m.pos, requested: takeN, got });
      remaining -= got;
    }
    const afterInv = await ctx.backend.inventory();
    const afterCount = afterInv.counts?.[targetItem] || 0;
    return {
      ok: afterCount - beforeCount >= count,
      remaining: Math.max(0, count - (afterCount - beforeCount)),
      mode: 'execute',
      strategy: 'take_ready',
      item: targetItem,
      requestedCount: count,
      beforeCount,
      afterCount,
      acquiredCount: Math.max(0, afterCount - beforeCount),
      steps,
      inventory: afterInv,
    };
  }

  if (chosenStrategy === 'smelt') {
    const smelt = plan.smeltPlan;
    if (!smelt?.hasEnoughInput || !smelt.hasFuel || !smelt.nearestFurnace) {
      throw new AgentError(CODES.ACTION_FAILED, 'Smelting requires enough input, fuel and a compatible furnace', { smelt });
    }
    for (const wp of smelt.withdrawPlan) {
      const w = await skills.container({ action: 'withdraw', ...wp.pos, items: wp.items });
      steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
    }
    const { input, count: inputs, fuel, fuelCount, nearestFurnace: { x, y, z } } = smelt;
    const sm = await skills.smelt({ action: 'start', item: targetItem, input, count: inputs, fuel, fuelCount, x, y, z });
    steps.push({ step: 'smelt_start', result: sm });
    const afterInv = await ctx.backend.inventory().catch(() => null);
    const afterCount = inventoryCountOf(afterInv, targetItem) ?? beforeCount;
    const acquiredCount = Math.max(0, afterCount - beforeCount);
    return {
      ok: sm.ok,
      mode: 'execute',
      strategy: 'smelt',
      item: targetItem,
      requestedCount: count,
      beforeCount,
      afterCount,
      acquiredCount,
      remaining: Math.max(0, count - acquiredCount),
      steps,
      smelt: sm,
    };
  }

  if (chosenStrategy === 'craft_direct' || chosenStrategy === 'withdraw_and_craft') {
    const recipe = args.recipeIndex !== undefined
      ? plan.recipes.find((r) => r.recipeIndex === Number(args.recipeIndex))
      : plan.bestRecipe;
    if (!recipe) {
      throw new AgentError(CODES.ACTION_FAILED, `No crafting recipe found for "${targetItem}"`, { plan });
    }
    if (recipe.processing) {
      throw new AgentError(CODES.ACTION_FAILED, 'Recipe requires processing at ' + (recipe.station || 'a machine'),
        { reason: 'PROCESSING_REQUIRED', station: recipe.station, recipeId: recipe.id });
    }
    if (chosenStrategy === 'withdraw_and_craft' && recipe.withdrawPlan?.length) {
      for (const wp of recipe.withdrawPlan) {
        const w = await skills.container({ action: 'withdraw', x: wp.pos.x, y: wp.pos.y, z: wp.pos.z, items: wp.items });
        steps.push({ step: 'withdraw_materials', pos: wp.pos, requested: wp.items, withdrawn: w.withdrawn });
      }
    }
    const needsTable = recipe.requiresTable || (recipe.subCraftSteps || []).some((s) => s.requiresTable);
    // Run intermediate sub-crafts first (e.g., gold_block -> gold_ingot, log -> planks -> stick).
    // An inventory table is a safer local workstation than walking to a stale
    // table found in another vertical layer or across a hostile route. Place
    // it beside the player first when one is available.
    let tablePos = null;
    let tableCandidates = [];
    if (needsTable && allowPlaceCraftingTable && (ctx.inv.counts?.crafting_table || 0) > 0) {
      tablePos = await skills._placeWorkstationNearby(ctx.backend, 'crafting_table');
      steps.push({ step: 'place_crafting_table', pos: tablePos });
      tableCandidates = [tablePos];
    } else {
      tablePos = ctx.nearbyWorkstations.craftingTable;
      tableCandidates = [...(ctx.nearbyWorkstations.craftingTables || [])];
      if (tablePos && !tableCandidates.some((candidate) => posKey(candidate) === posKey(tablePos))) tableCandidates.unshift(tablePos);
    }
    if (needsTable && !tablePos) {
      throw new AgentError(CODES.ACTION_FAILED, `Crafting "${targetItem}" requires a crafting_table, but none was found within ${radius} blocks or in inventory`, { plan });
    }

    const executeCraftOp = async (craftItem, craftOps, needsTbl, recipeId = null, outputTarget = null, yieldCount = 1) => {
      const requestedOps = Math.max(1, Number(craftOps) || 1);
      const expectedOutput = outputTarget === null || outputTarget === undefined
        ? requestedOps * Math.max(1, Number(yieldCount) || 1)
        : Math.max(0, Number(outputTarget) || 0);
      await skills._ensureCraftOutputCapacity(ctx.backend, craftItem, expectedOutput);
      const beforeInv = await ctx.backend.inventory();
      const beforeItemCount = beforeInv.counts?.[normalizeItemName(craftItem)] || 0;
      let remainingOps = requestedOps;
      let producedTotal = 0;
      let actualOps = 0;
      let attempts = 0;
      let lastResult = null;
      const maxAttempts = Math.min(64, Math.max(8, Math.ceil(requestedOps / 64) + 2));
      while (remainingOps > 0 && attempts < maxAttempts && (expectedOutput <= 0 || producedTotal < expectedOutput)) {
        if (needsTbl && tablePos) {
          let approached = false;
          let lastApproachError = null;
          const candidates = tableCandidates.length ? tableCandidates : [tablePos];
          for (const candidate of candidates) {
            try {
              await skills._approachBlock(ctx.backend, candidate, {
                reach: 3.8,
                allowPlace: true,
                scaffoldMin: 8,
                scaffoldBudgetMs: 6000,
              });
              tablePos = candidate;
              approached = true;
              break;
            } catch (error) {
              lastApproachError = error;
              steps.push({
                step: 'skip_unreachable_workstation',
                pos: candidate,
                reason: error?.details?.reason || error?.details?.navResult?.error?.reason || error?.code || 'NAVIGATION_FAILED',
                message: error?.message || String(error),
              });
            }
          }
          if (!approached) throw lastApproachError || new AgentError(CODES.ACTION_FAILED, 'No reachable crafting table found', { reason: 'NO_REACHABLE_WORKSTATION' });
          if (getBackendTraits(ctx.backend).requiresManualWorkstationMenu) {
            await ctx.backend.closeContainer().catch(() => {});
            await ctx.backend.interact({ action: 'use_block', x: tablePos.x, y: tablePos.y, z: tablePos.z });
            await sleep(200);
          }
        }
        try {
          lastResult = needsTbl && tablePos
            ? await skills._withLineOfSightRetry(ctx.backend, tablePos, () => ctx.backend.craftAtMenu({ item: craftItem, count: remainingOps, tablePos, recipeId }))
            : await ctx.backend.craftAtMenu({ item: craftItem, count: remainingOps, tablePos: needsTbl ? tablePos : null, recipeId });
        } finally {
          if (needsTbl && getBackendTraits(ctx.backend).requiresManualWorkstationMenu) {
            await ctx.backend.closeContainer().catch(() => {});
          }
        }
        const afterInv = await ctx.backend.inventory();
        const afterItemCount = afterInv.counts?.[normalizeItemName(craftItem)] || 0;
        producedTotal = Math.max(0, afterItemCount - beforeItemCount);
        const reportedOps = Number(lastResult?.craftOperations);
        const observedOps = Number.isFinite(reportedOps) && reportedOps > 0
          ? Math.floor(reportedOps)
          : Math.floor(producedTotal / Math.max(1, Number(yieldCount) || 1));
        if (observedOps <= 0) break;
        const completed = Math.min(remainingOps, observedOps);
        actualOps += completed;
        remainingOps -= completed;
        attempts += 1;
      }
      return {
        ...(lastResult || {}),
        craftedCount: producedTotal,
        craftOperations: actualOps,
        requestedCraftOperations: requestedOps,
        craftAttempts: attempts,
        craftComplete: expectedOutput <= 0 || producedTotal >= expectedOutput,
      };
    };

    for (const sub of recipe.subCraftSteps || []) {
      const subYield = Math.max(1, Math.ceil(Number(sub.produces || 1) / Math.max(1, Number(sub.craftOps) || 1)));
      const subRes = await executeCraftOp(sub.item, sub.craftOps, sub.requiresTable, null, sub.produces, subYield);
      steps.push({ step: 'sub_craft', item: sub.item, ops: sub.craftOps, actualOps: subRes.craftOperations, craftedCount: subRes.craftedCount, attempts: subRes.craftAttempts });
      if (subRes.craftedCount < sub.produces) throw new AgentError(CODES.ACTION_FAILED, `Incomplete sub-craft of ${sub.item}`, { steps });
    }

    // `count` is the incremental amount requested for this call, even when
    // the inventory already holds that many (or more) of the target item.
    const requiredTargetOutput = Math.max(0, count);
    const mainRes = await executeCraftOp(targetItem, recipe.craftOps, recipe.requiresTable, recipe.id, requiredTargetOutput, recipe.resultCount || 1);
    steps.push({ step: 'craft', item: targetItem, ops: recipe.craftOps, actualOps: mainRes.craftOperations, craftedCount: mainRes.craftedCount, attempts: mainRes.craftAttempts, tablePos: recipe.requiresTable ? tablePos : null });

    const afterInv = await ctx.backend.inventory();
    const afterCount = afterInv.counts?.[targetItem] || 0;
    const acquiredCount = Math.max(0, afterCount - beforeCount);
    return {
      ok: acquiredCount >= count,
      remaining: Math.max(0, count - acquiredCount),
      mode: 'execute',
      strategy: chosenStrategy,
      item: targetItem,
      requestedCount: count,
      beforeCount,
      afterCount,
      acquiredCount,
      steps,
      inventory: afterInv,
    };
  }

  // Fallback when strategy is gather_missing / inspect_more_chests / unfeasible
  return {
    ok: false,
    mode: 'execute',
    strategy: chosenStrategy,
    item: targetItem,
    message: `Cannot automatically complete "${targetItem}" with strategy="${chosenStrategy}". Inspect the returned plan/options to gather missing materials or inspect unindexed chests.`,
    plan,
  };
}
