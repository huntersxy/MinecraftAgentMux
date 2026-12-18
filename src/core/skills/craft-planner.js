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
import { FUEL_ITEMS, gatherHintFor, normalizeItemName } from '../smelting-data.js';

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

function evaluateOneRecipe({ recipe, desiredCount, inventoryCounts, containerEntries, allowSubCraft = true, subRecipesMap = null }) {
  const resultCount = Math.max(1, Number(recipe.resultCount) || 1);
  const craftOps = Math.ceil(desiredCount / resultCount);

  // Pass 1: inventory only (no containers)
  const invOnly = cloneCounts(inventoryCounts);
  let canCraftFromInventory = true;
  const invOnlySubCrafts = [];

  for (const ing of recipe.ingredients || []) {
    const choices = (ing.choices || []).map(normalizeItemName).filter(Boolean);
    const totalNeed = (Number(ing.count) || 1) * craftOps;
    const alloc = allocateMaterial(choices, totalNeed, invOnly, null, []);
    if (alloc.remaining > 0 && allowSubCraft) {
      let rem = alloc.remaining;
      for (const ch of choices) {
        if (rem <= 0) break;
        const subs = (subRecipesMap?.[ch] || BUILTIN_SUB_RECIPES[ch] || []);
        for (const sub of subs) {
          const ops = Math.ceil(rem / (sub.resultCount || 1));
          const testInv = cloneCounts(invOnly);
          let ok = true;
          for (const si of sub.ingredients) {
            const sa = allocateMaterial(si.choices, si.count * ops, testInv, null, []);
            if (sa.remaining > 0) {
              ok = false;
              break;
            }
          }
          if (ok) {
            Object.assign(invOnly, testInv);
            invOnlySubCrafts.push({ item: ch, craftOps: ops, produces: ops * (sub.resultCount || 1), requiresTable: !!sub.requiresTable });
            rem = 0;
            break;
          }
        }
      }
      if (rem > 0) canCraftFromInventory = false;
    } else if (alloc.remaining > 0) {
      canCraftFromInventory = false;
    }
  }

  // Pass 2: inventory + containers
  const workInv = cloneCounts(inventoryCounts);
  const workContainers = cloneContainers(containerEntries);
  const rawWithdrawals = [];
  const subCraftSteps = [];
  const missingMaterials = [];
  const ingredientBreakdown = [];

  for (const ing of recipe.ingredients || []) {
    const choices = (ing.choices || []).map(normalizeItemName).filter(Boolean);
    const primary = choices[0] || 'unknown';
    const totalNeed = (Number(ing.count) || 1) * craftOps;
    const alloc = allocateMaterial(choices, totalNeed, workInv, workContainers, rawWithdrawals);
    let rem = alloc.remaining;

    if (rem > 0 && allowSubCraft) {
      for (const ch of choices) {
        if (rem <= 0) break;
        const subs = (subRecipesMap?.[ch] || BUILTIN_SUB_RECIPES[ch] || []);
        for (const sub of subs) {
          const ops = Math.ceil(rem / (sub.resultCount || 1));
          const testInv = cloneCounts(workInv);
          const testCont = cloneContainers(workContainers);
          const testWithdraws = [];
          let ok = true;
          for (const si of sub.ingredients) {
            const sa = allocateMaterial(si.choices, si.count * ops, testInv, testCont, testWithdraws);
            if (sa.remaining > 0) {
              ok = false;
              break;
            }
          }
          if (ok) {
            // commit sub-craft allocation
            for (const k of Object.keys(workInv)) delete workInv[k];
            Object.assign(workInv, testInv);
            for (let i = 0; i < workContainers.length; i++) workContainers[i] = testCont[i];
            rawWithdrawals.push(...testWithdraws);
            subCraftSteps.push({ item: ch, craftOps: ops, produces: ops * (sub.resultCount || 1), requiresTable: !!sub.requiresTable });
            rem = 0;
            break;
          }
        }
      }
    }

    const haveInInv = alloc.usedFromInv.reduce((s, u) => s + u.count, 0);
    const haveInCont = alloc.usedFromContainers.reduce((s, u) => s + u.count, 0);
    ingredientBreakdown.push({
      item: primary,
      choices,
      need: totalNeed,
      fromInventory: haveInInv,
      fromContainers: haveInCont,
      missing: rem,
    });
    if (rem > 0) {
      missingMaterials.push({
        item: primary,
        choices,
        need: totalNeed,
        haveInInventory: haveInInv,
        haveInContainers: haveInCont,
        missing: rem,
        gatherHint: gatherHintFor(primary),
      });
    }
  }

  const withdrawPlan = groupWithdrawals(rawWithdrawals);
  const canCraftWithContainers = missingMaterials.length === 0;
  const requiresTable = !!recipe.requiresTable || subCraftSteps.some((s) => s.requiresTable);

  return {
    id: recipe.id || null,
    result: normalizeItemName(recipe.result),
    resultCount,
    craftOps,
    willProduce: craftOps * resultCount,
    requiresTable,
    canCraftFromInventory,
    canCraftWithContainers,
    withdrawPlan,
    subCraftSteps: canCraftFromInventory ? invOnlySubCrafts : subCraftSteps,
    ingredients: ingredientBreakdown,
    missingMaterials,
  };
}

/**
 * Build a complete acquisition & crafting decision plan for `item` x `count`.
 */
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

  // 3) Evaluate all crafting recipes
  const evaluatedRecipes = (craftingRecipes || []).map((recipe, index) => ({
    recipeIndex: index,
    ...evaluateOneRecipe({ recipe, desiredCount, inventoryCounts: inv, containerEntries, allowSubCraft, subRecipesMap }),
  }));

  // Rank recipes: direct craftable first -> container craftable -> fewest missing -> doesn't need table
  evaluatedRecipes.sort((a, b) => {
    if (a.canCraftFromInventory !== b.canCraftFromInventory) return a.canCraftFromInventory ? -1 : 1;
    if (a.canCraftWithContainers !== b.canCraftWithContainers) return a.canCraftWithContainers ? -1 : 1;
    const missA = a.missingMaterials.reduce((s, m) => s + m.missing, 0);
    const missB = b.missingMaterials.reduce((s, m) => s + m.missing, 0);
    if (missA !== missB) return missA - missB;
    return Number(a.requiresTable) - Number(b.requiresTable);
  });

  const bestRecipe = evaluatedRecipes[0] || null;

  // 4) Evaluate smelting availability
  let smeltPlan = null;
  if (smeltingRecipes && smeltingRecipes.length) {
    const workInv = cloneCounts(inv);
    const workCont = cloneContainers(containerEntries);
    const smeltWithdrawals = [];
    let bestSmelt = null;
    for (const sr of smeltingRecipes) {
      const inputs = (sr.inputs || []).map(normalizeItemName);
      const testInv = cloneCounts(workInv);
      const testCont = cloneContainers(workCont);
      const w = [];
      const alloc = allocateMaterial(inputs, desiredCount, testInv, testCont, w);
      const fuelChoices = Object.keys(FUEL_ITEMS);
      const fuelAlloc = allocateMaterial(fuelChoices, 1, testInv, testCont, w);
      const candidate = {
        station: sr.station || 'furnace',
        inputs,
        hasEnoughInput: alloc.remaining === 0,
        inputMissing: alloc.remaining,
        hasFuel: fuelAlloc.remaining === 0,
        hasNearbyFurnace: !!nearestFurnace,
        nearestFurnace,
        withdrawPlan: groupWithdrawals(w),
      };
      if (!bestSmelt || (candidate.hasEnoughInput && !bestSmelt.hasEnoughInput)) {
        bestSmelt = candidate;
      }
    }
    smeltPlan = bestSmelt;
  }

  // 5) Build structured actionable options for the AI
  const options = [];

  if (alreadyInInventory >= desiredCount) {
    options.push({
      id: 'already_have',
      label: `Already have ${alreadyInInventory}x ${targetItem} in inventory`,
      feasible: true,
      summary: `No action needed: inventory already contains ${alreadyInInventory}x ${targetItem}.`,
      suggestedCall: null,
    });
  }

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

  if (bestRecipe?.canCraftFromInventory) {
    const tableReady = !bestRecipe.requiresTable || !!nearestCraftingTable || hasCraftingTableInInventory;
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

  if (bestRecipe?.canCraftWithContainers && !bestRecipe.canCraftFromInventory) {
    const tableReady = !bestRecipe.requiresTable || !!nearestCraftingTable || hasCraftingTableInInventory;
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
        tool: 'mc_smelt',
        args: { action: 'start', item: targetItem, count: desiredCount },
      },
    });
  }

  if ((unindexedContainers || []).length > 0 && !options.some((o) => o.feasible && o.id !== 'already_have')) {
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

  const recommended = options.find((o) => o.feasible && o.id !== 'cancel' && o.id !== 'gather_missing')?.id
    || options.find((o) => o.feasible && o.id !== 'cancel')?.id
    || 'cancel';

  return {
    ok: true,
    mode: 'plan',
    item: targetItem,
    requestedCount: desiredCount,
    inventory: {
      readyCount: alreadyInInventory,
      shortfall: Math.max(0, desiredCount - alreadyInInventory),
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
