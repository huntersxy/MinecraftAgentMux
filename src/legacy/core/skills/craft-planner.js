/**
 * Pure, deterministic Recipe / Bill-of-Materials / Acquire Decision Planner.
 *
 * Given a target item & count plus snapshots of player inventory, nearby known
 * containers (chests/barrels/shulkers), nearby workstations (crafting tables,
 * furnaces), and recipe definitions, computes all actionable options so an AI
 * agent can inspect the situation in one call and decide whether to:
 *   - take ready-made items from a nearby chest (`take_ready`)
 *   - craft directly from current inventory (`craft_direct`)
 *   - withdraw materials from chests and craft at nearest crafting table (`withdraw_and_craft`)
 *   - smelt from raw materials in a furnace (`smelt`)
 *   - gather missing materials (`gather_missing`, with concrete mining/smelting hints)
 *   - inspect unindexed nearby chests first (`inspect_more_chests`)
 *   - cancel (`cancel`)
 */
import { chooseFuel, gatherHintFor, getDynamicModdedLogs, getDynamicModdedPlanks, normalizeItemName } from '../smelting-data.js';

/**
 * Common lightweight intermediate decomposition recipes used for 1-level sub-craft
 * reasoning when a direct ingredient is missing but its precursor is available
 * (e.g. gold_block -> 9 gold_ingot, oak_log -> 4 oak_planks, planks -> 4 stick).
 */
const BUILTIN_SUB_RECIPES = {
  gold_ingot: [
    { resultCount: 9, requiresTable: false, ingredients: [{ choices: ['gold_block'], count: 1 }] },
    { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['gold_nugget'], count: 9 }] },
  ],
  iron_ingot: [
    { resultCount: 9, requiresTable: false, ingredients: [{ choices: ['iron_block'], count: 1 }] },
    { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_nugget'], count: 9 }] },
  ],
  diamond: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['diamond_block'], count: 1 }] }],
  emerald: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['emerald_block'], count: 1 }] }],
  coal: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['coal_block'], count: 1 }] }],
  redstone: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['redstone_block'], count: 1 }] }],
  lapis_lazuli: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['lapis_block'], count: 1 }] }],
  copper_ingot: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['copper_block'], count: 1 }] }],
  wheat: [{ resultCount: 9, requiresTable: false, ingredients: [{ choices: ['hay_block'], count: 1 }] }],
  stick: [
    {
      resultCount: 4,
      requiresTable: false,
      ingredients: [
        {
          choices: [
            'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
            'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'bamboo_planks',
            'crimson_planks', 'warped_planks',
          ],
          count: 2,
        },
      ],
    },
  ],
};

for (const wood of ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry']) {
  BUILTIN_SUB_RECIPES[`${wood}_planks`] = [
    { resultCount: 4, requiresTable: false, ingredients: [{ choices: [`${wood}_log`, `stripped_${wood}_log`, `${wood}_wood`], count: 1 }] },
  ];
}

function cloneCounts(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const n = Number(v) || 0;
    if (n > 0) out[normalizeItemName(k)] = n;
  }
  return out;
}

function cloneContainers(list) {
  return (list || []).map((c) => ({
    pos: { x: Math.floor(c.pos.x), y: Math.floor(c.pos.y), z: Math.floor(c.pos.z) },
    block: normalizeItemName(c.block || 'chest'),
    distance: c.distance ?? null,
    counts: cloneCounts(c.counts),
  }));
}

/**
 * Allocate `need` units of any item in `choices` from `inv` first, then `containers`.
 * Mutates the working copies `inv`, `containers`, and appends to `withdrawals`.
 */
function allocateMaterial(choices, need, inv, containers, withdrawals) {
  let remaining = need;
  const usedFromInv = [];
  const usedFromContainers = [];

  for (const choice of choices) {
    if (remaining <= 0) break;
    const have = inv[choice] || 0;
    if (have > 0) {
      const take = Math.min(have, remaining);
      inv[choice] = have - take;
      remaining -= take;
      usedFromInv.push({ item: choice, count: take });
    }
  }

  if (remaining > 0 && containers) {
    for (const c of containers) {
      if (remaining <= 0) break;
      for (const choice of choices) {
        if (remaining <= 0) break;
        const have = c.counts[choice] || 0;
        if (have > 0) {
          const take = Math.min(have, remaining);
          c.counts[choice] = have - take;
          remaining -= take;
          usedFromContainers.push({ item: choice, count: take, pos: c.pos, block: c.block, distance: c.distance });
          withdrawals.push({ pos: c.pos, block: c.block, distance: c.distance, item: choice, count: take });
        }
      }
    }
  }

  return { remaining, usedFromInv, usedFromContainers };
}

function groupWithdrawals(list) {
  const byPos = new Map();
  for (const w of list) {
    const key = `${w.pos.x},${w.pos.y},${w.pos.z}`;
    if (!byPos.has(key)) {
      byPos.set(key, { pos: w.pos, block: w.block, distance: w.distance, items: {} });
    }
    const bucket = byPos.get(key);
    bucket.items[w.item] = (bucket.items[w.item] || 0) + w.count;
  }
  return [...byPos.values()].map((b) => ({
    pos: b.pos,
    block: b.block,
    distance: b.distance,
    items: Object.entries(b.items).map(([item, count]) => ({ item, count })),
  }));
}

// Try the inventory first, then retry with chests only if needed. Keep one
// consistent allocation for feasibility, sub-crafts, withdrawals and diagnostics.
function evaluateOneRecipe({ recipe, desiredCount, inventoryCounts, containerEntries, allowSubCraft, subRecipesMap }) {
  const resultCount = Math.max(1, Number(recipe.resultCount) || 1);
  const craftOps = Math.ceil(desiredCount / resultCount);
  const ingredients = (recipe.ingredients || []).map((ing, index) => ({
    index, choices: [...new Set((ing.choices || []).map(normalizeItemName).filter(Boolean))],
    need: (Number(ing.count) || 1) * craftOps,
  }));
  // Reserve constrained ingredients before flexible tags (e.g. oak + any planks).
  ingredients.sort((a, b) => a.choices.length - b.choices.length);

  function allocate(entries) {
    let inv = cloneCounts(inventoryCounts);
    let containers = cloneContainers(entries);
    const withdrawals = [], subCraftSteps = [], missingMaterials = [], breakdown = [];
    for (const { index, choices, need } of ingredients) {
      // Flexible modded ingredients often list a namespaced substitute before
      // the vanilla item. Report the choice that was actually available, then
      // fall back to the vanilla-looking choice for a useful gather hint.
      const item = choices.find((choice) => !choice.includes(':')) || choices[0] || 'unknown';
      const alloc = allocateMaterial(choices, need, inv, containers, withdrawals);
      let missing = alloc.remaining;
      if (missing && allowSubCraft) {
        for (const choice of choices) {
          if (!missing) break;
          for (const sub of subRecipesMap?.[choice] ?? BUILTIN_SUB_RECIPES[choice] ?? []) {
            if (!missing || !sub.ingredients?.length) break;
            const yieldCount = Math.max(1, sub.resultCount || 1);
            let ops = Math.ceil(missing / yieldCount);
            // Bound the trial by available stock. Several wood types can
            // contribute to one flexible ingredient without claiming the same log twice.
            for (const si of sub.ingredients) {
              let available = 0;
              for (const key of si.choices.map(normalizeItemName)) {
                available += inv[key] || 0;
                for (const c of containers) available += c.counts[key] || 0;
              }
              ops = Math.min(ops, Math.floor(available / (si.count || 1)));
              if (!ops) break;
            }
            if (!ops) continue;
            const trial = cloneCounts(inv), chests = cloneContainers(containers), take = [];
            const possible = sub.ingredients.every((si) =>
              allocateMaterial(si.choices.map(normalizeItemName), (si.count || 1) * ops, trial, chests, take).remaining === 0);
            if (!possible) continue;
            inv = trial;
            containers = chests;
            withdrawals.push(...take);
            const produces = ops * yieldCount;
            subCraftSteps.push({ item: choice, craftOps: ops, produces, requiresTable: !!sub.requiresTable });
            if (produces > missing) inv[choice] = (inv[choice] || 0) + produces - missing;
            missing = Math.max(0, missing - produces);
          }
        }
      }
      const fromInventory = alloc.usedFromInv.reduce((s, u) => s + u.count, 0);
      const fromContainers = alloc.usedFromContainers.reduce((s, u) => s + u.count, 0);
      const reportedItem = alloc.usedFromInv[0]?.item || alloc.usedFromContainers[0]?.item || item;
      breakdown[index] = { item: reportedItem, choices, need, fromInventory, fromContainers, missing };
      if (missing) missingMaterials.push({
        item: reportedItem, choices, need, haveInInventory: fromInventory, haveInContainers: fromContainers,
        missing, gatherHint: gatherHintFor(reportedItem),
      });
    }
    return { withdrawPlan: groupWithdrawals(withdrawals), subCraftSteps, ingredients: breakdown, missingMaterials };
  }

  let plan = allocate([]);
  const canCraftFromInventory = ingredients.length > 0 && !plan.missingMaterials.length;
  if (!canCraftFromInventory && containerEntries.length) plan = allocate(containerEntries);
  return {
    id: recipe.id || null, result: normalizeItemName(recipe.result), resultCount, craftOps,
    station: recipe.station || null,
    processing: recipe.processing === true,
    willProduce: craftOps * resultCount,
    requiresTable: !!recipe.requiresTable || plan.subCraftSteps.some((s) => s.requiresTable),
    canCraftFromInventory,
    canCraftWithContainers: ingredients.length > 0 && !plan.missingMaterials.length,
    ...plan,
  };
}

function evaluateSmelting(recipes, desiredCount, inventory, entries, furnaces) {
  const options = [];
  for (const recipe of recipes || []) {
    const inputs = [...new Set((recipe.inputs || []).map(normalizeItemName).filter(Boolean))];
    const station = recipe.station || 'furnace';
    const nearestFurnace = furnaces.find((f) => (f.name || 'furnace') === station) || null;
    const count = Math.ceil(desiredCount / Math.max(1, recipe.resultCount || 1));
    for (const input of inputs) {
      // Never combine different smelting inputs in the same slot, or
      // count the same log as both input and fuel.
      const inv = cloneCounts(inventory), containers = cloneContainers(entries), take = [];
      const { remaining } = allocateMaterial([input], count, inv, containers, take);
      const fuel = chooseFuel(count, inv, containers);
      if (fuel) allocateMaterial([fuel.fuel], fuel.fuelCount, inv, containers, take);
      options.push({
        station, inputs, input, count, ...fuel,
        hasEnoughInput: remaining === 0, inputMissing: remaining, hasFuel: !!fuel,
        hasNearbyFurnace: !!nearestFurnace, nearestFurnace, withdrawPlan: groupWithdrawals(take),
      });
    }
  }
  const ready = (o) => o.hasEnoughInput && o.hasFuel && o.hasNearbyFurnace;
  options.sort((a, b) => Number(ready(b)) - Number(ready(a)) || a.inputMissing - b.inputMissing
    || Number(b.hasFuel) - Number(a.hasFuel) || a.withdrawPlan.length - b.withdrawPlan.length
    || (a.nearestFurnace?.distance ?? Infinity) - (b.nearestFurnace?.distance ?? Infinity));
  return options[0] || null;
}

/**
 * Build a complete acquisition & crafting decision plan for acquiring `count`
 * additional units of `item` (delta semantics). Existing inventory does not
 * suppress the plan: asking for 64 planks while holding 128 planks still plans
 * and executes crafting 64 more instead of returning already_have.
 */
const VANILLA_PLANKS = new Set([
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
  'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'bamboo_planks',
  'crimson_planks', 'warped_planks',
]);

function collectDynamicWoodSets(inventoryCounts, containerEntries) {
  const planks = new Set([...VANILLA_PLANKS, ...getDynamicModdedPlanks()]);
  const logs = new Set(getDynamicModdedLogs());
  const scan = (counts) => {
    for (const raw of Object.keys(counts || {})) {
      const n = normalizeItemName(raw);
      if (/_planks$/.test(n)) planks.add(n);
      if (/_log$|_stem$/.test(n)) logs.add(n);
    }
  };
  scan(inventoryCounts);
  for (const c of containerEntries || []) scan(c?.counts);
  return { planks: [...planks], logs: [...logs] };
}

function logSourcesForPlank(plankName) {
  if (plankName === 'crimson_planks') return ['crimson_stem', 'stripped_crimson_stem', 'crimson_hyphae'];
  if (plankName === 'warped_planks') return ['warped_stem', 'stripped_warped_stem', 'warped_hyphae'];
  if (plankName === 'bamboo_planks') return ['bamboo_block', 'stripped_bamboo_block'];
  const log = plankName.replace(/_planks$/, '_log');
  const wood = plankName.replace(/_planks$/, '_wood');
  const stripped = plankName.includes(':')
    ? `${plankName.slice(0, plankName.indexOf(':') + 1)}stripped_${plankName.slice(plankName.indexOf(':') + 1).replace(/_planks$/, '_log')}`
    : `stripped_${log}`;
  return [log, stripped, wood];
}

function buildDynamicSubRecipes(subRecipesMap, inventoryCounts, containerEntries) {
  const { planks, logs } = collectDynamicWoodSets(inventoryCounts, containerEntries);
  const out = { ...BUILTIN_SUB_RECIPES, ...(subRecipesMap || {}) };
  out.stick = [{ resultCount: 4, requiresTable: false, ingredients: [{ choices: planks, count: 2 }] }];
  for (const p of planks) {
    if (!out[p] && p.endsWith('_planks')) {
      out[p] = [{ resultCount: 4, requiresTable: false, ingredients: [{ choices: logSourcesForPlank(p), count: 1 }] }];
    }
  }
  return { subRecipes: out, planks, logs };
}

function expandRecipeWoodChoices(recipe, allPlanks, allLogs) {
  if (!recipe || !Array.isArray(recipe.ingredients)) return recipe;
  let changed = false;
  const ingredients = recipe.ingredients.map((ing) => {
    const ch = (ing.choices || []).map(normalizeItemName).filter(Boolean);
    const vanillaPlankHits = ch.filter((c) => VANILLA_PLANKS.has(c)).length;
    if (vanillaPlankHits >= 3) {
      changed = true;
      return { ...ing, choices: [...new Set([...ch, ...allPlanks])] };
    }
    const logHits = ch.filter((c) => /_log$/.test(c)).length;
    if (logHits >= 3 && allLogs.length) {
      changed = true;
      return { ...ing, choices: [...new Set([...ch, ...allLogs])] };
    }
    return ing;
  });
  return changed ? { ...recipe, ingredients } : recipe;
}

export function buildAcquirePlan({
  item,
  count = 1,
  inventoryCounts = {},
  containerEntries = [],
  unindexedContainers = [],
  craftingRecipes = [],
  smeltingRecipes = [],
  nearbyWorkstations = {},
  allowSubCraft = true,
  allowPlaceCraftingTable = true,
  subRecipesMap = null,
}) {
  const targetItem = normalizeItemName(item);
  const desiredCount = Math.max(1, Math.floor(Number(count) || 1));
  const inv = cloneCounts(inventoryCounts);
  const alreadyInInventory = inv[targetItem] || 0;

  // 1) Ready-made items in known nearby containers
  const readyMatches = [];
  let readyTotalInContainers = 0;
  for (const c of containerEntries || []) {
    const have = c.counts?.[targetItem] || 0;
    if (have > 0) {
      readyTotalInContainers += have;
      readyMatches.push({
        pos: c.pos,
        block: c.block,
        title: c.title || null,
        count: have,
        distance: c.distance ?? null,
        lastInspectedAt: c.lastInspectedAt || null,
      });
    }
  }
  readyMatches.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));

  // 2) Crafting table & furnace availability
  const nearestCraftingTable = nearbyWorkstations.craftingTable || null;
  const hasCraftingTableInInventory = (inv.crafting_table || 0) > 0;
  const nearestFurnace = nearbyWorkstations.furnace || null;

  // 3) Evaluate all crafting recipes (with dynamic modded planks/logs support)
  const { subRecipes: dynSubRecipes, planks: allPlanks, logs: allLogs } = buildDynamicSubRecipes(subRecipesMap, inv, containerEntries);
  const evaluatedRecipes = (craftingRecipes || []).map((rawRecipe, index) => {
    const recipe = expandRecipeWoodChoices(rawRecipe, allPlanks, allLogs);
    return {
      recipeIndex: index,
      ...evaluateOneRecipe({ recipe, desiredCount, inventoryCounts: inv, containerEntries, allowSubCraft, subRecipesMap: dynSubRecipes }),
    };
  });

  const ready = (r) => !r.processing && r.canCraftWithContainers
    && (!r.requiresTable || !!nearestCraftingTable || (allowPlaceCraftingTable && hasCraftingTableInInventory));
  evaluatedRecipes.sort((a, b) => {
    if (ready(a) !== ready(b)) return ready(a) ? -1 : 1;
    if (a.canCraftFromInventory !== b.canCraftFromInventory) return a.canCraftFromInventory ? -1 : 1;
    if (a.canCraftWithContainers !== b.canCraftWithContainers) return a.canCraftWithContainers ? -1 : 1;
    const missA = a.missingMaterials.reduce((s, m) => s + m.missing, 0);
    const missB = b.missingMaterials.reduce((s, m) => s + m.missing, 0);
    if (missA !== missB) return missA - missB;
    return a.withdrawPlan.length - b.withdrawPlan.length || a.subCraftSteps.length - b.subCraftSteps.length
      || Number(a.requiresTable) - Number(b.requiresTable);
  });

  const bestRecipe = evaluatedRecipes[0] || null;

  // 4) Evaluate smelting availability
  const smeltPlan = evaluateSmelting(smeltingRecipes, desiredCount, inv, containerEntries,
    nearbyWorkstations.furnaces ?? (nearestFurnace ? [nearestFurnace] : []));

  // 5) Build structured actionable options for the AI. `count` is the
  // incremental quantity to acquire in this request, so a stocked inventory
  // does not short-circuit the plan with "already_have".
  const options = [];

  if (readyTotalInContainers > 0) {
    const takeCount = Math.min(desiredCount, readyTotalInContainers);
    options.push({
      id: 'take_ready',
      label: `Take ready-made ${targetItem} (${takeCount}/${desiredCount}) from nearby chest`,
      feasible: true,
      partial: readyTotalInContainers < desiredCount,
      summary: `Found ${readyTotalInContainers}x ready ${targetItem} across ${readyMatches.length} chest(s); nearest at (${readyMatches[0].pos.x},${readyMatches[0].pos.y},${readyMatches[0].pos.z}).`,
      suggestedCall: {
        tool: 'mc_craft',
        args: { item: targetItem, count: takeCount, mode: 'execute', strategy: 'take_ready' },
      },
    });
  }

  if (bestRecipe?.processing) {
    const station = bestRecipe.station || 'machine';
    options.push({ id: 'processing', feasible: false, station, label: 'Use ' + station,
      summary: 'Machine processing required. Inspect the station and mod guide before handling ingredients.' });
  }
  if (bestRecipe?.canCraftFromInventory && !bestRecipe.processing) {
    const tableReady = ready(bestRecipe);
    options.push({
      id: 'craft_direct',
      label: `Craft ${desiredCount}x ${targetItem} directly from inventory`,
      feasible: tableReady,
      summary: bestRecipe.requiresTable
        ? (nearestCraftingTable
            ? `All ingredients in inventory; craft at nearby crafting_table (${nearestCraftingTable.x},${nearestCraftingTable.y},${nearestCraftingTable.z}).`
            : hasCraftingTableInInventory
              ? 'All ingredients in inventory; place crafting_table from inventory and craft.'
              : 'All ingredients in inventory, but a crafting_table is required (none nearby or in inventory).')
        : 'All ingredients in inventory; craft in 2x2 inventory grid.',
      suggestedCall: {
        tool: 'mc_craft',
        args: { item: targetItem, count: desiredCount, mode: 'execute', strategy: 'craft_direct', recipeIndex: bestRecipe.recipeIndex },
      },
    });
  }

  if (bestRecipe?.canCraftWithContainers && !bestRecipe.canCraftFromInventory && !bestRecipe.processing) {
    const tableReady = ready(bestRecipe);
    options.push({
      id: 'withdraw_and_craft',
      label: `Withdraw materials from ${bestRecipe.withdrawPlan.length} chest(s) and craft ${desiredCount}x ${targetItem}`,
      feasible: tableReady,
      summary: `Withdraw needed materials from nearby container(s)${bestRecipe.requiresTable ? (nearestCraftingTable ? ` and craft at crafting_table (${nearestCraftingTable.x},${nearestCraftingTable.y},${nearestCraftingTable.z})` : ' (needs a crafting_table)') : ''}.`,
      withdrawPlan: bestRecipe.withdrawPlan,
      suggestedCall: {
        tool: 'mc_craft',
        args: { item: targetItem, count: desiredCount, mode: 'execute', strategy: 'withdraw_and_craft', recipeIndex: bestRecipe.recipeIndex },
      },
    });
  }

  if (smeltPlan?.hasEnoughInput && smeltPlan?.hasFuel) {
    options.push({
      id: 'smelt',
      label: `Smelt ${desiredCount}x ${targetItem} in ${smeltPlan.station}`,
      feasible: smeltPlan.hasNearbyFurnace,
      summary: smeltPlan.hasNearbyFurnace
        ? `Inputs and fuel available; smelt at furnace (${smeltPlan.nearestFurnace.x},${smeltPlan.nearestFurnace.y},${smeltPlan.nearestFurnace.z}).`
        : 'Inputs and fuel available, but no nearby furnace found.',
      suggestedCall: {
        tool: 'mc_craft',
        args: { mode: 'execute', strategy: 'smelt', item: targetItem, count: desiredCount },
      },
    });
  }

  if ((unindexedContainers || []).length > 0 && !options.some((o) => o.feasible)) {
    options.push({
      id: 'inspect_more_chests',
      label: `Inspect ${unindexedContainers.length} unindexed nearby container(s)`,
      feasible: true,
      summary: `${unindexedContainers.length} nearby container(s) have not been opened yet; inspecting them may reveal ready ${targetItem} or ingredients.`,
      suggestedCall: {
        tool: 'mc_container',
        args: { action: 'inspect', limit: Math.min(6, unindexedContainers.length) },
      },
    });
  }

  if (bestRecipe && !bestRecipe.canCraftWithContainers) {
    const missingSummary = bestRecipe.missingMaterials.map((m) => `${m.missing}x ${m.item}`).join(', ');
    options.push({
      id: 'gather_missing',
      label: `Gather missing materials (${missingSummary})`,
      feasible: true,
      summary: `Missing ${missingSummary}. Follow gatherHints (mine / smelt / collect) then re-run mc_craft.`,
      missingMaterials: bestRecipe.missingMaterials,
      suggestedCall: bestRecipe.missingMaterials[0]?.gatherHint?.mineBlocks?.length
        ? {
            tool: 'mc_mine',
            args: {
              block: bestRecipe.missingMaterials[0].gatherHint.mineBlocks,
              count: bestRecipe.missingMaterials[0].missing,
            },
          }
        : null,
    });
  }

  options.push({
    id: 'cancel',
    label: `Cancel acquiring ${targetItem}`,
    feasible: true,
    summary: 'Do nothing and keep current state.',
    suggestedCall: null,
  });

  const recommended = options.find((o) => o.feasible && !o.partial && o.id !== 'cancel' && o.id !== 'gather_missing')?.id
    || options.find((o) => o.feasible && o.id !== 'cancel')?.id
    || 'cancel';

  return {
    ok: true,
    mode: 'plan',
    item: targetItem,
    requestedCount: desiredCount,
    inventory: {
      readyCount: alreadyInInventory,
      shortfall: desiredCount,
      countMode: 'delta',
    },
    containers: {
      knownCount: (containerEntries || []).length,
      unindexedCount: (unindexedContainers || []).length,
      unindexedPositions: (unindexedContainers || []).slice(0, 12),
      readyTotalCount: readyTotalInContainers,
      readyMatches,
    },
    workstations: {
      nearestCraftingTable,
      hasCraftingTableInInventory,
      nearestFurnace,
    },
    bestRecipe,
    recipes: evaluatedRecipes.slice(0, 5),
    smeltPlan,
    recommendedOption: recommended,
    options,
  };
}
