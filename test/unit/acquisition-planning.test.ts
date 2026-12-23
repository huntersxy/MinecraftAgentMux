import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FALLING_BLOCK,
  MINING_SKIP_BLOCKS,
  blockKey,
  buildAcquirePlan,
  buildObtainPlan,
  buildSmeltPlan,
  buildUnindexedContainers,
  collectedItems,
  countHeld,
  filterKnownContainers,
  filterUnindexedContainers,
  gatherCraftContext,
  mergeRememberedStationBlocks,
  mergeRememberedStations,
  miningSpec,
  posKey,
  regionPositions,
  resumeMining,
  selectContainersToInspect,
  selectSmeltInput,
  selectSmeltRecipes,
  smeltStations,
} from '../../src/modules/acquisition/index.ts';
import type {
  ContainerEntry,
  CraftContextBackendPort,
  CraftContextBlock,
  CraftContextChestMemoryPort,
  CraftContextPlacementMemoryPort,
  CraftingRecipe,
  MiningResumeArgs,
  MiningResumeStore,
  MiningResumeTask,
  MiningSpecArgs,
  UnindexedContainer,
  Vec3,
  WorkstationRef,
} from '../../src/modules/acquisition/index.ts';
import {
  clearDynamicModdedMetadata,
  setDynamicModdedMetadata,
  smeltingRecipesFor,
} from '../../src/modules/knowledge/index.ts';
import { AgentError } from '../../src/shared/errors.ts';

function expectInvalidArgs(fn: () => void): void {
  assert.throws(fn, (error: unknown): boolean => error instanceof AgentError && error.code === 'INVALID_ARGS');
}

const GOLDEN_APPLE_RECIPE: CraftingRecipe = {
  id: 'minecraft:golden_apple',
  result: 'golden_apple',
  resultCount: 1,
  requiresTable: true,
  ingredients: [
    { choices: ['apple'], count: 1 },
    { choices: ['gold_ingot'], count: 8 },
  ],
};

const FURNACE: WorkstationRef = { name: 'furnace', x: 1, y: 2, z: 3, distance: 4 };

/* ------------------------------ craft planner ----------------------------- */

void test('craft planner: direct inventory craft uses delta count semantics and reports options', () => {
  const recipe: CraftingRecipe = {
    id: 'stick_recipe',
    result: 'stick',
    resultCount: 4,
    requiresTable: false,
    ingredients: [{ choices: ['oak_planks', 'spruce_planks'], count: 2 }],
  };
  const plan = buildAcquirePlan({
    item: 'stick',
    count: 4,
    inventoryCounts: { oak_planks: 2, stick: 8 },
    craftingRecipes: [recipe],
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.item, 'stick');
  assert.equal(plan.requestedCount, 4);
  assert.equal(plan.inventory.readyCount, 8);
  assert.equal(plan.inventory.shortfall, 4);
  assert.equal(plan.inventory.countMode, 'delta');
  assert.equal(plan.recommendedOption, 'craft_direct');

  const best = plan.bestRecipe;
  assert.ok(best);
  assert.equal(best.id, 'stick_recipe');
  assert.equal(best.result, 'stick');
  assert.equal(best.recipeIndex, 0);
  assert.equal(best.resultCount, 4);
  assert.equal(best.craftOps, 1);
  assert.equal(best.willProduce, 4);
  assert.equal(best.processing, false);
  assert.equal(best.requiresTable, false);
  assert.equal(best.canCraftFromInventory, true);
  assert.equal(best.canCraftWithContainers, true);
  assert.deepEqual(best.withdrawPlan, []);
  assert.deepEqual(best.subCraftSteps, []);
  assert.deepEqual(best.missingMaterials, []);
  assert.deepEqual(best.ingredients, [{
    item: 'oak_planks',
    choices: ['oak_planks', 'spruce_planks'],
    need: 2,
    fromInventory: 2,
    fromContainers: 0,
    missing: 0,
  }]);

  assert.deepEqual(plan.options.map((option) => option.id), ['craft_direct', 'cancel']);
  const direct = plan.options[0];
  assert.ok(direct);
  assert.equal(direct.feasible, true);
  assert.match(direct.summary, /2x2 inventory grid/);
  assert.deepEqual(direct.suggestedCall, {
    tool: 'mc_craft',
    args: { item: 'stick', count: 4, mode: 'execute', strategy: 'craft_direct', recipeIndex: 0 },
  });
  assert.equal(plan.recipes.length, 1);
  assert.equal(plan.smeltPlan, null);
});

void test('craft planner: table requirements gate feasibility across nearby, placeable and missing cases', () => {
  const recipe: CraftingRecipe = {
    result: 'torch',
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['stick'], count: 1 }],
  };
  const base = {
    item: 'torch',
    count: 1,
    inventoryCounts: { stick: 2 },
    craftingRecipes: [recipe],
  };

  const missing = buildAcquirePlan(base);
  const missingBest = missing.bestRecipe;
  assert.ok(missingBest);
  assert.equal(missingBest.requiresTable, true);
  const missingDirect = missing.options.find((option) => option.id === 'craft_direct');
  assert.ok(missingDirect);
  assert.equal(missingDirect.feasible, false);
  assert.match(missingDirect.summary, /none nearby or in inventory/);
  assert.equal(missing.recommendedOption, 'cancel');

  const placeable = buildAcquirePlan({ ...base, inventoryCounts: { stick: 2, crafting_table: 1 } });
  const placeableDirect = placeable.options.find((option) => option.id === 'craft_direct');
  assert.ok(placeableDirect);
  assert.equal(placeableDirect.feasible, true);
  assert.match(placeableDirect.summary, /place crafting_table from inventory/);
  assert.equal(placeable.recommendedOption, 'craft_direct');
  assert.equal(placeable.workstations.hasCraftingTableInInventory, true);

  const blockedPlace = buildAcquirePlan({
    ...base,
    inventoryCounts: { stick: 2, crafting_table: 1 },
    allowPlaceCraftingTable: false,
  });
  const blockedDirect = blockedPlace.options.find((option) => option.id === 'craft_direct');
  assert.ok(blockedDirect);
  assert.equal(blockedDirect.feasible, false);
  assert.equal(blockedPlace.recommendedOption, 'cancel');

  const nearby = buildAcquirePlan({
    ...base,
    nearbyWorkstations: { craftingTable: { x: 5, y: 64, z: 2, distance: 4 } },
  });
  const nearbyDirect = nearby.options.find((option) => option.id === 'craft_direct');
  assert.ok(nearbyDirect);
  assert.equal(nearbyDirect.feasible, true);
  assert.match(nearbyDirect.summary, /nearby crafting_table \(5,64,2\)/);
  assert.equal(nearby.recommendedOption, 'craft_direct');
  assert.deepEqual(nearby.workstations.nearestCraftingTable, { x: 5, y: 64, z: 2, distance: 4 });
});

void test('craft planner: sub-crafts reserve constrained ingredients first, reuse leftovers and withdraw blocks', () => {
  const recipe: CraftingRecipe = {
    result: 'test',
    ingredients: [
      { choices: ['oak_planks', 'birch_planks'], count: 2 },
      { choices: ['oak_planks'], count: 1 },
      { choices: ['oak_planks'], count: 3 },
    ],
  };
  const plan = buildAcquirePlan({
    item: 'test',
    craftingRecipes: [recipe],
    inventoryCounts: { oak_log: 1, birch_planks: 2 },
    containerEntries: [{ pos: { x: 1, y: 1, z: 1 }, counts: { oak_planks: 4 } }],
  });

  assert.equal(plan.recommendedOption, 'craft_direct');
  const best = plan.bestRecipe;
  assert.ok(best);
  assert.deepEqual(best.withdrawPlan, []);
  assert.deepEqual(best.subCraftSteps, [
    { item: 'oak_planks', craftOps: 1, produces: 4, requiresTable: false },
  ]);
  assert.deepEqual(best.missingMaterials, []);
  assert.deepEqual(best.ingredients.map((ing) => ing.need), [2, 1, 3]);
  assert.deepEqual(best.ingredients.map((ing) => ing.missing), [0, 0, 0]);

  const apple = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_ingot: 2 },
    containerEntries: [{ pos: { x: 8, y: 64, z: -2 }, block: 'chest', distance: 6.2, counts: { gold_block: 1 } }],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 6, y: 64, z: 0, distance: 4.5 } },
  });

  assert.equal(apple.recommendedOption, 'withdraw_and_craft');
  const appleBest = apple.bestRecipe;
  assert.ok(appleBest);
  assert.equal(appleBest.canCraftFromInventory, false);
  assert.equal(appleBest.canCraftWithContainers, true);
  assert.equal(appleBest.requiresTable, true);
  assert.deepEqual(appleBest.subCraftSteps, [
    { item: 'gold_ingot', craftOps: 1, produces: 9, requiresTable: false },
  ]);
  assert.deepEqual(appleBest.withdrawPlan, [{
    pos: { x: 8, y: 64, z: -2 },
    block: 'chest',
    distance: 6.2,
    items: [{ item: 'gold_block', count: 1 }],
  }]);

  const withdraw = apple.options.find((option) => option.id === 'withdraw_and_craft');
  assert.ok(withdraw);
  assert.equal(withdraw.feasible, true);
  assert.equal(withdraw.label, 'Withdraw materials from 1 chest(s) and craft 1x golden_apple');
  assert.match(withdraw.summary, /craft at crafting_table \(6,64,0\)/);
  assert.deepEqual(withdraw.withdrawPlan, appleBest.withdrawPlan);
  assert.deepEqual(withdraw.suggestedCall, {
    tool: 'mc_craft',
    args: {
      item: 'golden_apple',
      count: 1,
      mode: 'execute',
      strategy: 'withdraw_and_craft',
      recipeIndex: 0,
    },
  });
});

void test('craft planner: missing materials produce gather hints, mine suggestions and inspect-more option', () => {
  const plan = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_ingot: 3 },
    containerEntries: [],
    unindexedContainers: [
      { x: 12, y: 64, z: 4, block: 'chest', distance: 9 },
      { x: 13, y: 64, z: 4, block: 'barrel', distance: 10 },
    ],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: {},
  });

  const best = plan.bestRecipe;
  assert.ok(best);
  assert.equal(best.canCraftFromInventory, false);
  assert.equal(best.canCraftWithContainers, false);
  const missing = best.missingMaterials[0];
  assert.ok(missing);
  assert.equal(missing.item, 'gold_ingot');
  assert.equal(missing.need, 8);
  assert.equal(missing.haveInInventory, 3);
  assert.equal(missing.haveInContainers, 0);
  assert.equal(missing.missing, 5);
  assert.ok(missing.gatherHint.mineBlocks.includes('gold_ore'));

  assert.deepEqual(plan.options.map((option) => option.id), ['inspect_more_chests', 'gather_missing', 'cancel']);
  assert.equal(plan.recommendedOption, 'inspect_more_chests');
  const inspect = plan.options[0];
  assert.ok(inspect);
  assert.deepEqual(inspect.suggestedCall, { tool: 'mc_container', args: { action: 'inspect', limit: 2 } });
  assert.equal(
    inspect.summary,
    '2 nearby container(s) have not been opened yet; inspecting them may reveal ready golden_apple or ingredients.',
  );
  const gather = plan.options[1];
  assert.ok(gather);
  assert.equal(gather.label, 'Gather missing materials (5x gold_ingot)');
  assert.deepEqual(gather.suggestedCall, {
    tool: 'mc_mine',
    args: { block: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'], count: 5 },
  });
  assert.deepEqual(plan.containers.unindexedPositions, [
    { x: 12, y: 64, z: 4, block: 'chest', distance: 9 },
    { x: 13, y: 64, z: 4, block: 'barrel', distance: 10 },
  ]);
  assert.equal(plan.containers.knownCount, 0);
  assert.equal(plan.containers.unindexedCount, 2);
  assert.equal(plan.containers.readyTotalCount, 0);
  assert.deepEqual(plan.containers.readyMatches, []);

  const noUnindexed = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_ingot: 3 },
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
  });
  assert.deepEqual(noUnindexed.options.map((option) => option.id), ['gather_missing', 'cancel']);
  assert.equal(noUnindexed.recommendedOption, 'gather_missing');
});

void test('craft planner: ranks usable recipes first and honors allowSubCraft toggling', () => {
  const base: CraftingRecipe = {
    result: 'test',
    ingredients: [{ choices: ['stick'], count: 1 }],
  };
  const ranked = buildAcquirePlan({
    item: 'test',
    count: 2,
    inventoryCounts: { stick: 2, crafting_table: 1 },
    allowPlaceCraftingTable: false,
    craftingRecipes: [{ ...base, requiresTable: true }, base],
    containerEntries: [{ pos: { x: 0, y: 63, z: 0 }, counts: { test: 1 } }],
  });
  assert.equal(ranked.recommendedOption, 'craft_direct');
  const best = ranked.bestRecipe;
  assert.ok(best);
  assert.equal(best.recipeIndex, 1);
  assert.equal(ranked.recipes.length, 2);
  assert.equal(ranked.recipes[0]?.recipeIndex, 1);
  const tableBlocked = ranked.recipes[1];
  assert.ok(tableBlocked);
  assert.equal(tableBlocked.recipeIndex, 0);
  assert.equal(tableBlocked.canCraftFromInventory, true);
  assert.equal(tableBlocked.requiresTable, true);

  const withSub = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_block: 1 },
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 0, y: 64, z: 0 } },
  });
  assert.equal(withSub.recommendedOption, 'craft_direct');
  const withSubBest = withSub.bestRecipe;
  assert.ok(withSubBest);
  assert.deepEqual(withSubBest.subCraftSteps, [
    { item: 'gold_ingot', craftOps: 1, produces: 9, requiresTable: false },
  ]);

  const disabled = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1, gold_block: 1 },
    allowSubCraft: false,
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 0, y: 64, z: 0 } },
  });
  assert.deepEqual(disabled.options.map((option) => option.id), ['gather_missing', 'cancel']);
  assert.equal(disabled.recommendedOption, 'gather_missing');
  const disabledBest = disabled.bestRecipe;
  assert.ok(disabledBest);
  assert.equal(disabledBest.canCraftFromInventory, false);
  assert.equal(disabledBest.canCraftWithContainers, false);
  assert.equal(disabledBest.requiresTable, true);
  assert.deepEqual(disabledBest.subCraftSteps, []);
  const disabledMissing = disabledBest.missingMaterials[0];
  assert.ok(disabledMissing);
  assert.equal(disabledMissing.item, 'gold_ingot');
  assert.equal(disabledMissing.missing, 8);
});

void test('craft planner: flexible modded ingredients and dynamic wood metadata are handled', () => {
  const modPlan = buildAcquirePlan({
    item: 'test_tool',
    count: 1,
    inventoryCounts: { stick: 1 },
    craftingRecipes: [{
      result: 'test_tool',
      resultCount: 1,
      requiresTable: true,
      ingredients: [{ choices: ['immersiveengineering:stick_treated', 'stick'], count: 2 }],
    }],
    nearbyWorkstations: { craftingTable: { x: 0, y: 64, z: 0 } },
  });
  const modBest = modPlan.bestRecipe;
  assert.ok(modBest);
  assert.equal(modBest.canCraftWithContainers, false);
  assert.equal(modBest.requiresTable, true);
  const missing = modBest.missingMaterials[0];
  assert.ok(missing);
  assert.equal(missing.item, 'stick');
  assert.equal(missing.missing, 1);
  assert.ok(missing.gatherHint.mineBlocks.includes('oak_log'));
  assert.equal(modPlan.recommendedOption, 'gather_missing');

  setDynamicModdedMetadata({ logs: ['maple_log'], planks: ['maple_planks'] });
  try {
    const expanded = buildAcquirePlan({
      item: 'test_tool',
      count: 2,
      inventoryCounts: { maple_planks: 4 },
      craftingRecipes: [{
        result: 'test_tool',
        resultCount: 1,
        ingredients: [{ choices: ['oak_planks', 'spruce_planks', 'birch_planks'], count: 2 }],
      }],
    });
    const expandedBest = expanded.bestRecipe;
    assert.ok(expandedBest);
    assert.ok(expandedBest.ingredients[0]?.choices.includes('maple_planks'));
    assert.equal(expandedBest.canCraftFromInventory, true);
    assert.equal(expanded.recommendedOption, 'craft_direct');

    const dynamicSub = buildAcquirePlan({
      item: 'maple_sticks_demo',
      count: 2,
      inventoryCounts: { maple_log: 1 },
      craftingRecipes: [{
        result: 'maple_sticks_demo',
        resultCount: 1,
        ingredients: [{ choices: ['maple_planks'], count: 2 }],
      }],
    });
    const subBest = dynamicSub.bestRecipe;
    assert.ok(subBest);
    assert.equal(subBest.canCraftFromInventory, true);
    assert.deepEqual(subBest.subCraftSteps, [
      { item: 'maple_planks', craftOps: 1, produces: 4, requiresTable: false },
    ]);
  } finally {
    clearDynamicModdedMetadata();
  }
});

void test('craft planner: processing recipes are flagged and never recommended', () => {
  const plan = buildAcquirePlan({
    item: 'steel_ingot',
    count: 1,
    inventoryCounts: { iron_ingot: 1 },
    nearbyWorkstations: { craftingTable: { x: 0, y: 64, z: 0 } },
    craftingRecipes: [{
      id: 'mod:steel',
      result: 'steel_ingot',
      resultCount: 1,
      processing: true,
      station: 'blast_furnace',
      requiresTable: true,
      ingredients: [{ choices: ['iron_ingot'], count: 1 }],
    }],
  });
  const best = plan.bestRecipe;
  assert.ok(best);
  assert.equal(best.processing, true);
  assert.equal(best.station, 'blast_furnace');
  assert.equal(best.canCraftFromInventory, true);
  assert.equal(best.canCraftWithContainers, true);
  assert.deepEqual(plan.options.map((option) => option.id), ['processing', 'cancel']);
  const processing = plan.options[0];
  assert.ok(processing);
  assert.equal(processing.feasible, false);
  assert.equal(processing.station, 'blast_furnace');
  assert.equal(processing.label, 'Use blast_furnace');
  assert.equal(processing.suggestedCall, undefined);
  assert.equal(plan.recommendedOption, 'cancel');
});

void test('craft planner: ready chest stock, partial ready stock and smelting strategies rank consistently', () => {
  const take = buildAcquirePlan({
    item: 'golden_apple',
    count: 1,
    inventoryCounts: { apple: 1 },
    containerEntries: [{
      pos: { x: 4, y: 64, z: 2 },
      block: 'chest',
      title: 'Food',
      lastInspectedAt: 123,
      distance: 3.5,
      counts: { golden_apple: 2, gold_ingot: 10 },
    }],
    craftingRecipes: [GOLDEN_APPLE_RECIPE],
    nearbyWorkstations: { craftingTable: { x: 5, y: 64, z: 2, distance: 4 } },
  });
  assert.equal(take.recommendedOption, 'take_ready');
  assert.equal(take.containers.readyTotalCount, 2);
  assert.deepEqual(take.containers.readyMatches, [{
    pos: { x: 4, y: 64, z: 2 },
    block: 'chest',
    title: 'Food',
    count: 2,
    distance: 3.5,
    lastInspectedAt: 123,
  }]);
  assert.deepEqual(take.options.map((option) => option.id), ['take_ready', 'withdraw_and_craft', 'cancel']);
  const ready = take.options[0];
  assert.ok(ready);
  assert.equal(ready.partial, false);
  assert.equal(ready.label, 'Take ready-made golden_apple (1/1) from nearby chest');
  assert.equal(ready.summary, 'Found 2x ready golden_apple across 1 chest(s); nearest at (4,64,2).');
  assert.deepEqual(ready.suggestedCall, {
    tool: 'mc_craft',
    args: { item: 'golden_apple', count: 1, mode: 'execute', strategy: 'take_ready' },
  });

  const partial = buildAcquirePlan({
    item: 'torch',
    count: 3,
    containerEntries: [{ pos: { x: 1, y: 64, z: 1 }, block: 'barrel', distance: 2, counts: { torch: 2 } }],
  });
  const partialReady = partial.options.find((option) => option.id === 'take_ready');
  assert.ok(partialReady);
  assert.equal(partialReady.partial, true);
  assert.equal(partialReady.label, 'Take ready-made torch (2/3) from nearby chest');
  assert.equal(partial.recommendedOption, 'take_ready');

  const args = {
    item: 'iron_ingot',
    count: 9,
    smeltingRecipes: smeltingRecipesFor('iron_ingot'),
    nearbyWorkstations: {
      furnaces: [{ name: 'smoker', x: 0, y: 0, z: 0, distance: 1 }, FURNACE],
    },
  };
  const insufficient = buildAcquirePlan({ ...args, inventoryCounts: { raw_iron: 9, coal: 1 } });
  assert.equal(insufficient.smeltPlan?.hasFuel, false);
  assert.notEqual(insufficient.recommendedOption, 'smelt');
  assert.ok(!insufficient.options.some((option) => option.id === 'smelt'));

  const mixed = buildAcquirePlan({ ...args, inventoryCounts: { raw_iron: 5, iron_ore: 4, coal: 2 } });
  assert.equal(mixed.smeltPlan?.hasEnoughInput, false);

  const enough = buildAcquirePlan({
    ...args,
    inventoryCounts: { raw_iron: 9, coal: 1 },
    containerEntries: [{ pos: { x: 5, y: 2, z: 2 }, counts: { coal: 1 } }],
  });
  const smeltPlan = enough.smeltPlan;
  assert.ok(smeltPlan);
  assert.equal(smeltPlan.input, 'raw_iron');
  assert.equal(smeltPlan.count, 9);
  assert.equal(smeltPlan.station, 'furnace');
  assert.equal(smeltPlan.fuel, 'coal');
  assert.equal(smeltPlan.fuelCount, 2);
  assert.equal(smeltPlan.hasEnoughInput, true);
  assert.equal(smeltPlan.hasFuel, true);
  assert.equal(smeltPlan.hasNearbyFurnace, true);
  assert.deepEqual(smeltPlan.nearestFurnace, FURNACE);
  assert.deepEqual(smeltPlan.withdrawPlan, [{
    pos: { x: 5, y: 2, z: 2 },
    block: 'chest',
    distance: null,
    items: [{ item: 'coal', count: 1 }],
  }]);
  assert.equal(enough.recommendedOption, 'smelt');
  const smeltOption = enough.options.find((option) => option.id === 'smelt');
  assert.ok(smeltOption);
  assert.equal(smeltOption.feasible, true);
  assert.equal(smeltOption.label, 'Smelt 9x iron_ingot in furnace');
  assert.equal(smeltOption.summary, 'Inputs and fuel available; smelt at furnace (1,2,3).');
  assert.deepEqual(smeltOption.suggestedCall, {
    tool: 'mc_craft',
    args: { mode: 'execute', strategy: 'smelt', item: 'iron_ingot', count: 9 },
  });

  const noFurnace = buildAcquirePlan({
    ...args,
    inventoryCounts: { raw_iron: 9, coal: 2 },
    nearbyWorkstations: { furnaces: [] },
  });
  const noFurnacePlan = noFurnace.smeltPlan;
  assert.ok(noFurnacePlan);
  assert.equal(noFurnacePlan.hasNearbyFurnace, false);
  assert.equal(noFurnacePlan.nearestFurnace, null);
  const noFurnaceOption = noFurnace.options.find((option) => option.id === 'smelt');
  assert.ok(noFurnaceOption);
  assert.equal(noFurnaceOption.feasible, false);
  assert.equal(noFurnaceOption.summary, 'Inputs and fuel available, but no nearby furnace found.');
  assert.equal(noFurnace.recommendedOption, 'cancel');
});

/* ------------------------------ obtain planner ---------------------------- */

void test('obtain planner: furnace from zero resources resolves logs, table, pickaxe and stone chain', async () => {
  const plan = await buildObtainPlan({ item: 'minecraft:furnace', count: 1 });
  assert.equal(plan.ok, true);
  assert.equal(plan.feasible, true);
  assert.equal(plan.alreadyHave, false);
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.item, 'furnace');
  assert.equal(plan.requestedCount, 1);
  assert.equal(plan.stepCount, 11);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.steps.map((step) => step.label), [
    'Mine 1x oak_log for oak_log',
    'Craft 4x oak_planks',
    'Craft 1x crafting_table',
    'Mine 1x oak_log for oak_log',
    'Craft 4x oak_planks',
    'Mine 1x oak_log for oak_log',
    'Craft 4x oak_planks',
    'Craft 4x stick',
    'Craft 1x wooden_pickaxe',
    'Mine 8x stone/cobblestone for cobblestone',
    'Craft 1x furnace',
  ]);
  assert.deepEqual(plan.steps.map((step) => step.id), [
    'obtain_1_mine',
    'obtain_2_craft',
    'obtain_3_craft',
    'obtain_4_mine',
    'obtain_5_craft',
    'obtain_6_mine',
    'obtain_7_craft',
    'obtain_8_craft',
    'obtain_9_craft',
    'obtain_10_mine',
    'obtain_11_craft',
  ]);
  const mineStone = plan.steps.find((step) => step.tool === 'mine' && step.label.includes('cobblestone'));
  assert.ok(mineStone);
  assert.deepEqual(mineStone.args, {
    block: ['stone', 'cobblestone'],
    count: 8,
    countMode: 'delta',
    radius: 32,
    collect: true,
  });
  const last = plan.steps.at(-1);
  assert.ok(last);
  assert.equal(last.label, 'Craft 1x furnace');
  assert.deepEqual(last.args, {
    item: 'furnace',
    count: 1,
    mode: 'execute',
    strategy: 'craft_direct',
    allowPlaceCraftingTable: true,
  });
  assert.equal(
    plan.summary,
    `Planned 11 step(s) to obtain 1x furnace: ${plan.steps.map((step) => step.label).join(' -> ')}`,
  );
  assert.ok(plan.steps.every((step) => !step.tool.startsWith('smelt')));

  // Wood species consistency: only oak planks/logs are ever used in this chain.
  const craftedItems = plan.steps
    .filter((step) => step.tool === 'craft')
    .map((step) => step.args['item'])
    .filter((value): value is string => typeof value === 'string');
  assert.deepEqual([...new Set(craftedItems)].sort(), [
    'crafting_table',
    'furnace',
    'oak_planks',
    'stick',
    'wooden_pickaxe',
  ]);
  const minedBlocks = plan.steps
    .filter((step) => step.tool === 'mine')
    .map((step) => step.args['block']);
  assert.deepEqual(minedBlocks, ['oak_log', 'oak_log', 'oak_log', ['stone', 'cobblestone']]);
});

void test('obtain planner: existing stock/table is reused and already sufficient targets are skipped', async () => {
  const already = await buildObtainPlan({ item: 'iron_ingot', count: 2, inventoryCounts: { iron_ingot: 5 } });
  assert.equal(already.ok, true);
  assert.equal(already.feasible, true);
  assert.equal(already.alreadyHave, true);
  assert.deepEqual(already.steps, []);
  assert.deepEqual(already.blockers, []);
  assert.equal(already.stepCount, 0);
  assert.equal(already.summary, 'Already have 5x iron_ingot in inventory.');

  const tableReady = await buildObtainPlan({
    item: 'furnace',
    count: 1,
    inventoryCounts: { cobblestone: 8, crafting_table: 1 },
  });
  assert.equal(tableReady.feasible, true);
  assert.equal(tableReady.stepCount, 1);
  assert.deepEqual(tableReady.steps, [{
    id: 'obtain_1_craft',
    label: 'Craft 1x furnace',
    tool: 'craft',
    args: {
      item: 'furnace',
      count: 1,
      mode: 'execute',
      strategy: 'craft_direct',
      allowPlaceCraftingTable: true,
    },
  }]);

  const smeltReady = await buildObtainPlan({
    item: 'iron_ingot',
    count: 2,
    inventoryCounts: { raw_iron: 2, coal: 1, furnace: 1 },
  });
  assert.equal(smeltReady.feasible, true);
  assert.deepEqual(smeltReady.steps.map((step) => step.tool), ['smelt', 'wait', 'smelt']);
  const start = smeltReady.steps[0];
  assert.ok(start);
  assert.deepEqual(start.args, {
    action: 'start',
    item: 'iron_ingot',
    input: 'raw_iron',
    count: 2,
    fuel: 'coal',
    fuelCount: 1,
    allowPlaceFurnace: true,
  });
});

void test('obtain planner: caches provider lookups, reserves fuel and waits the full batch', async () => {
  const calls = new Map<string, number>();
  const plan = await buildObtainPlan({
    item: 'iron_ingot',
    count: 12,
    inventoryCounts: { raw_iron: 12, coal: 2, furnace: 1 },
    recipeProvider: (name) => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      return { smelting: smeltingRecipesFor(name) };
    },
  });
  assert.equal(plan.feasible, true);
  assert.equal(calls.get('iron_ingot'), 1);
  assert.equal(calls.size, 1);

  const start = plan.steps[0];
  assert.ok(start);
  assert.equal(start.tool, 'smelt');
  assert.equal(start.label, 'Smelt 12x iron_ingot');
  assert.deepEqual(start.args, {
    action: 'start',
    item: 'iron_ingot',
    input: 'raw_iron',
    count: 12,
    fuel: 'coal',
    fuelCount: 2,
    allowPlaceFurnace: true,
  });

  const waits = plan.steps.filter((step) => step.tool === 'wait');
  assert.equal(waits.length, 3);
  const waitMs = waits.map((step) => step.args['ms']);
  assert.ok(waitMs.every((ms) => typeof ms === 'number' && ms > 0 && ms <= 60000));
  assert.equal(waitMs.reduce<number>((sum, ms) => sum + (typeof ms === 'number' ? ms : 0), 0), 126000);

  const collect = plan.steps.at(-1);
  assert.ok(collect);
  assert.equal(collect.tool, 'smelt');
  assert.deepEqual(collect.args, {
    action: 'collect',
    item: 'iron_ingot',
    x: `$steps.${start.id}.pos.x`,
    y: `$steps.${start.id}.pos.y`,
    z: `$steps.${start.id}.pos.z`,
  });
});

void test('obtain planner: smelting uses an existing nearby furnace station coordinates', async () => {
  const plan = await buildObtainPlan({
    item: 'iron_ingot',
    count: 3,
    inventoryCounts: { raw_iron: 3, coal: 1 },
    nearbyWorkstations: { furnace: { x: 2, y: 64, z: 2, distance: 2 } },
  });
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.steps.map((step) => step.tool), ['smelt', 'wait', 'smelt']);
  const start = plan.steps[0];
  assert.ok(start);
  assert.deepEqual(start.args, {
    action: 'start',
    item: 'iron_ingot',
    input: 'raw_iron',
    count: 3,
    fuel: 'coal',
    fuelCount: 1,
    allowPlaceFurnace: false,
    x: 2,
    y: 64,
    z: 2,
  });
  const wait = plan.steps[1];
  assert.ok(wait);
  assert.deepEqual(wait.args, { ms: 31500 });
  assert.ok(!plan.steps.some((step) => step.label.includes('furnace')));
});

void test('obtain planner: single wood species, modded plank fallback and dynamic tag expansion', async () => {
  const birch = await buildObtainPlan({ item: 'crafting_table', count: 1, inventoryCounts: { birch_log: 1 } });
  assert.equal(birch.feasible, true);
  assert.deepEqual(birch.steps, [
    {
      id: 'obtain_1_craft',
      label: 'Craft 4x birch_planks',
      tool: 'craft',
      args: {
        item: 'birch_planks',
        count: 4,
        mode: 'execute',
        strategy: 'craft_direct',
        allowPlaceCraftingTable: true,
      },
    },
    {
      id: 'obtain_2_craft',
      label: 'Craft 1x crafting_table',
      tool: 'craft',
      args: {
        item: 'crafting_table',
        count: 1,
        mode: 'execute',
        strategy: 'craft_direct',
        allowPlaceCraftingTable: true,
      },
    },
  ]);

  const maple = await buildObtainPlan({ item: 'maple_planks', count: 4, inventoryCounts: { maple_log: 1 } });
  assert.equal(maple.feasible, true);
  assert.deepEqual(maple.steps.map((step) => step.label), ['Craft 4x maple_planks']);
  assert.equal(maple.steps[0]?.args['item'], 'maple_planks');

  const fromChest = await buildObtainPlan({
    item: 'maple_planks',
    count: 4,
    inventoryCounts: {},
    containerEntries: [{ pos: { x: 2, y: 64, z: 2 }, counts: { 'minecraft:maple_log': 1 } }],
  });
  assert.equal(fromChest.feasible, true);
  assert.deepEqual(fromChest.steps.map((step) => step.tool), ['container', 'craft']);
  assert.deepEqual(fromChest.steps[0]?.args, {
    action: 'withdraw',
    x: 2,
    y: 64,
    z: 2,
    item: 'maple_log',
    count: 1,
  });

  setDynamicModdedMetadata({ logs: ['maple_log'], planks: ['maple_planks'] });
  try {
    const providerCalls: string[] = [];
    const expanded = await buildObtainPlan({
      item: 'modded_panel',
      count: 1,
      inventoryCounts: { maple_log: 1 },
      recipeProvider: (name) => {
        providerCalls.push(name);
        if (name !== 'modded_panel') return null;
        return {
          crafting: [{
            id: 'mod:panel',
            result: 'modded_panel',
            resultCount: 1,
            requiresTable: false,
            ingredients: [{ choices: ['oak_planks', 'spruce_planks'], count: 4 }],
          }],
          smelting: [],
        };
      },
    });
    assert.equal(expanded.feasible, true);
    assert.deepEqual(expanded.steps.map((step) => step.label), [
      'Craft 4x maple_planks',
      'Craft 1x modded_panel',
    ]);
    assert.deepEqual(providerCalls, ['modded_panel', 'maple_planks']);
  } finally {
    clearDynamicModdedMetadata();
  }
});

void test('obtain planner: rolls back failed alternatives, falls back on provider errors and reports blockers', async () => {
  const widget = await buildObtainPlan({
    item: 'test_widget',
    count: 1,
    inventoryCounts: {},
    recipeProvider: (name) => {
      if (name === 'test_widget') {
        return {
          crafting: [{
            id: 'widget',
            result: 'test_widget',
            resultCount: 1,
            requiresTable: false,
            ingredients: [{ choices: ['steel_ingot', 'oak_log'], count: 1 }],
          }],
          smelting: [],
        };
      }
      if (name === 'steel_ingot') {
        return {
          crafting: [{ id: 'steel_recipe', result: 'steel_ingot', processing: true, station: 'blast_furnace', ingredients: [] }],
          smelting: [],
        };
      }
      return null;
    },
  });
  assert.equal(widget.feasible, true);
  assert.deepEqual(widget.blockers, []);
  assert.deepEqual(widget.steps.map((step) => step.tool), ['mine', 'craft']);
  assert.deepEqual(widget.steps.map((step) => step.label), [
    'Mine 1x oak_log for oak_log',
    'Craft 1x test_widget',
  ]);

  const fallback = await buildObtainPlan({
    item: 'oak_planks',
    count: 4,
    inventoryCounts: {},
    recipeProvider: () => {
      throw new Error('registry unavailable');
    },
  });
  assert.equal(fallback.feasible, true);
  assert.deepEqual(fallback.steps.map((step) => step.tool), ['mine', 'craft']);
  assert.deepEqual(fallback.steps.map((step) => step.label), ['Mine 1x oak_log for oak_log', 'Craft 4x oak_planks']);

  const unobtainable = await buildObtainPlan({ item: 'unobtainable_thing', count: 1, inventoryCounts: {} });
  assert.equal(unobtainable.ok, false);
  assert.equal(unobtainable.feasible, false);
  assert.equal(unobtainable.alreadyHave, false);
  assert.deepEqual(unobtainable.steps, []);
  assert.deepEqual(unobtainable.blockers, [{
    item: 'unobtainable_thing',
    reason: 'NO_SOURCE',
    message: 'No known chest stock, mine source, crafting recipe, or smelting recipe for "unobtainable_thing"',
  }]);
  assert.equal(
    unobtainable.summary,
    'Cannot fully plan 1x unobtainable_thing: No known chest stock, mine source, crafting recipe, or smelting recipe for "unobtainable_thing"',
  );

  const processing = await buildObtainPlan({
    item: 'steel_block',
    count: 1,
    inventoryCounts: {},
    recipeProvider: (name) => name === 'steel_block'
      ? {
          crafting: [{
            id: 'compressor_steel',
            result: 'steel_block',
            processing: true,
            station: 'compressor',
            ingredients: [{ choices: ['iron_block'], count: 1 }],
          }],
          smelting: [],
        }
      : null,
  });
  assert.equal(processing.feasible, false);
  assert.deepEqual(processing.blockers, [{
    item: 'steel_block',
    reason: 'PROCESSING_REQUIRED',
    stations: ['compressor'],
    recipes: ['compressor_steel'],
    message: 'steel_block requires machine processing: compressor',
  }]);
});

/* ------------------------------ craft context ----------------------------- */

void test('craft-context helpers: posKey, unindexed dedupe, inspection clamping and container filters', () => {
  assert.equal(posKey({ x: 1.9, y: -0.2, z: 3 }), '1,-1,3');

  const blocks: CraftContextBlock[] = [
    { x: 1.2, y: 64.7, z: 3, name: 'chest', distance: 2 },
    { x: 1, y: 64, z: 3, name: 'barrel', distance: 1 },
    { x: 2, y: 64, z: 3, name: 'chest', distance: 4 },
    { x: 3, y: 64, z: 3, name: 'barrel', distance: 5 },
  ];
  const indexed = new Set(['2,64,3']);
  const checked: Vec3[] = [];
  const { seenKeys, unindexed } = buildUnindexedContainers(blocks, (pos) => {
    checked.push(pos);
    return indexed.has(posKey(pos));
  });
  assert.deepEqual([...seenKeys], ['1,64,3', '2,64,3', '3,64,3']);
  assert.equal(checked.length, 3);
  assert.deepEqual(unindexed, [
    { x: 1.2, y: 64.7, z: 3, block: 'chest', distance: 2 },
    { x: 3, y: 64, z: 3, block: 'barrel', distance: 5 },
  ]);

  const fifteen: UnindexedContainer[] = Array.from({ length: 15 }, (_, index) => ({
    x: index,
    y: 64,
    z: 0,
    block: 'chest',
    distance: index,
  }));
  assert.equal(selectContainersToInspect(fifteen, 100).length, 12);
  assert.equal(selectContainersToInspect(fifteen, 0).length, 1);
  assert.equal(selectContainersToInspect(fifteen, Number.NaN).length, 4);
  assert.equal(selectContainersToInspect(fifteen, undefined).length, 4);
  assert.deepEqual(selectContainersToInspect(unindexed, 1).map((entry) => entry.x), [1.2]);

  const remaining = filterUnindexedContainers(unindexed, (pos) => posKey(pos) === '1,64,3');
  assert.deepEqual(remaining.map((entry) => entry.x), [3]);

  const candidates: ContainerEntry[] = [
    { pos: { x: 1, y: 64, z: 3 }, block: 'chest', counts: { apple: 1 } },
    { pos: { x: 9, y: 64, z: 9 }, block: 'chest', counts: { apple: 2 } },
  ];
  assert.deepEqual(filterKnownContainers(candidates, false, seenKeys).map((entry) => posKey(entry.pos)), ['1,64,3']);
  assert.equal(filterKnownContainers(candidates, true, seenKeys).length, 2);
});

void test('craft-context helpers: remembered station blocks merge, prune mismatches and sort by distance', () => {
  const live: CraftContextBlock[] = [{ x: 0, y: 64, z: 0, name: 'crafting_table', distance: 2 }];
  const remembered: CraftContextBlock[] = [
    { x: 0, y: 64, z: 0, name: 'crafting_table', distance: 1 },
    { x: 5, y: 64, z: 0, name: 'crafting_table', distance: 6 },
    { x: 6, y: 64, z: 0, name: 'crafting_table', distance: 3 },
    { x: 7, y: 64, z: 0, name: 'crafting_table', distance: 8 },
    { x: 8, y: 64, z: 0, name: 'crafting_table', distance: 9 },
  ];
  const checked: CraftContextBlock[] = [
    { x: 5, y: 64, z: 0, name: 'crafting_table', loaded: true },
    { x: 6, y: 64, z: 0, name: 'furnace', loaded: true },
    { x: 7, y: 64, z: 0, name: 'air', missing: true },
    { x: 8, y: 64, z: 0, name: 'crafting_table', loaded: false },
  ];
  const merged = mergeRememberedStationBlocks({
    liveBlocks: live,
    remembered,
    checkedBlocks: checked,
    names: ['crafting_table'],
  });
  assert.deepEqual(merged.forgotten, [remembered[2]]);
  assert.deepEqual(
    merged.blocks.map((block) => [block.x, block.distance ?? null, block.remembered === true]),
    [
      [0, 2, false],
      [5, 6, true],
      [7, 8, true],
      [8, 9, true],
    ],
  );
  assert.deepEqual(
    mergeRememberedStationBlocks({ liveBlocks: live, remembered: [], checkedBlocks: [], names: ['crafting_table'] }),
    { blocks: live, forgotten: [] },
  );
  const allKept = mergeRememberedStationBlocks({
    liveBlocks: [],
    remembered,
    checkedBlocks: null,
    names: ['crafting_table'],
  });
  assert.equal(allKept.blocks.length, 5);
  assert.deepEqual(allKept.blocks.map((block) => block.x), [0, 6, 5, 7, 8]);
  assert.ok(allKept.blocks.every((block) => block.remembered === true));
});

void test('craft-context: injected station merge verifies placements and forgets stale blocks', async () => {
  const scope = { serverKey: 'srv', dimension: 'overworld', worldId: 'w' };
  const remembered: CraftContextBlock[] = [
    { x: 5, y: 64, z: 0, name: 'crafting_table', distance: 6 },
    { x: 6, y: 64, z: 0, name: 'crafting_table', distance: 3 },
  ];
  const forgotten: unknown[] = [];
  const queriedPositions: (readonly Vec3[])[] = [];
  const blocks = await mergeRememberedStations({
    backend: {
      blocksAt: ({ positions }) => {
        queriedPositions.push(positions);
        return Promise.resolve({
          blocks: [
            { x: positions[0]?.x ?? 0, y: 64, z: 0, name: 'crafting_table', loaded: true },
            { x: positions[1]?.x ?? 0, y: 64, z: 0, name: 'furnace', loaded: true },
          ],
        });
      },
    },
    placementMemory: {
      findPlacements: ({ names, maxDistance, near }) => {
        assert.deepEqual(names, ['crafting_table']);
        assert.equal(maxDistance, 64);
        assert.deepEqual(near, { x: 0, y: 64, z: 0 });
        return remembered;
      },
      forgetPlacementAt: (input) => {
        forgotten.push(input);
      },
    },
  }, {
    scope,
    liveBlocks: [],
    names: ['crafting_table'],
    near: { x: 0, y: 64, z: 0 },
    maxDistance: 64,
  });
  assert.deepEqual(queriedPositions, [[{ x: 5, y: 64, z: 0 }, { x: 6, y: 64, z: 0 }]]);
  assert.deepEqual(blocks, [
    { x: 5, y: 64, z: 0, name: 'crafting_table', distance: 6, remembered: true },
  ]);
  assert.deepEqual(forgotten, [{ scope, pos: remembered[1], blockName: 'crafting_table' }]);
});

void test('craft-context: injected gather merges ports, inspects unindexed chests and re-reads inventory', async () => {
  const findCalls: { readonly blocks: readonly string[]; readonly radius: number; readonly maxCount: number }[] = [];
  const closeCalls: number[] = [];
  const blocksAtCalls: { readonly positions: readonly Vec3[] }[] = [];
  let inventoryReads = 0;
  const indexed = new Set(['1,64,1']);
  const opened: { readonly x: number; readonly y: number; readonly z: number; readonly block: string | undefined }[] = [];
  const placementNames: string[][] = [];
  const placementMemory: CraftContextPlacementMemoryPort = {
    findPlacements: ({ names }) => {
      placementNames.push([...names]);
      return names.includes('crafting_table')
        ? [{ x: 7, y: 64, z: 7, name: 'crafting_table', distance: 9 }]
        : [];
    },
  };
  const backend: CraftContextBackendPort = {
    inventory: () => {
      inventoryReads += 1;
      return Promise.resolve(inventoryReads === 1
        ? { counts: { oak_log: 1 } }
        : { counts: { oak_log: 1, apple: 2 } });
    },
    recipes: ({ item }) => Promise.resolve({ item, crafting: [GOLDEN_APPLE_RECIPE], smelting: [] }),
    findBlocks: (input) => {
      findCalls.push({ blocks: input.blocks, radius: input.radius, maxCount: input.maxCount });
      if (input.blocks.includes('crafting_table')) {
        return Promise.resolve({ blocks: [{ x: 3, y: 64, z: 3, name: 'crafting_table', distance: 4 }] });
      }
      if (input.blocks.includes('furnace')) {
        return Promise.resolve({ blocks: [{ x: 4, y: 64, z: 4, name: 'furnace', distance: 5 }] });
      }
      return Promise.resolve({
        blocks: [
          { x: 1, y: 64, z: 1, name: 'chest', distance: 2 },
          { x: 2, y: 64, z: 2, name: 'barrel', distance: 3 },
          { x: 1, y: 64, z: 1, name: 'chest', distance: 2 },
        ],
      });
    },
    blocksAt: (input) => {
      blocksAtCalls.push({ positions: input.positions });
      return Promise.resolve({
        blocks: input.positions.map((position): CraftContextBlock => ({
          x: position.x,
          y: position.y,
          z: position.z,
          name: 'crafting_table',
          loaded: true,
        })),
      });
    },
    closeContainer: () => {
      closeCalls.push(closeCalls.length + 1);
      return Promise.resolve({ ok: true });
    },
  };
  const chestMemory: CraftContextChestMemoryPort = {
    get: ({ pos }) => indexed.has(posKey(pos)),
    listNearby: () => [
      { pos: { x: 1, y: 64, z: 1 }, block: 'chest', distance: 2, counts: { apple: 1 } },
      { pos: { x: 2, y: 64, z: 2 }, block: 'barrel', distance: 3, counts: { gold_ingot: 2 } },
      { pos: { x: 9, y: 9, z: 9 }, block: 'chest', distance: 50, counts: { diamond: 1 } },
    ],
  };
  const context = await gatherCraftContext({
    backend,
    chestMemory,
    placementMemory,
    openContainerAt: (container) => {
      opened.push({ x: container.x, y: container.y, z: container.z, block: container.block });
      indexed.add(posKey(container));
      return {
        recorded: {
          pos: { x: container.x, y: container.y, z: container.z },
          block: container.block,
          items: [{ item: 'gold_ingot', count: 2 }],
        },
      };
    },
  }, {
    item: 'minecraft:golden_apple',
    radius: 24,
    inspectUnindexedChests: true,
    maxChestsToInspect: 4,
    serverKey: 'srv',
    dimension: 'overworld',
    worldId: 'w1',
    origin: { x: 0, y: 64, z: 0 },
  });

  assert.deepEqual(context.scope, { serverKey: 'srv', dimension: 'overworld', worldId: 'w1' });
  assert.equal(context.backend, backend);
  assert.equal(context.recRes.item, 'golden_apple');
  assert.equal(context.recRes.crafting?.[0], GOLDEN_APPLE_RECIPE);
  assert.equal(inventoryReads, 2);
  const invCounts = context.inv.counts;
  assert.ok(invCounts);
  assert.equal(invCounts['apple'], 2);
  assert.equal(invCounts['oak_log'], 1);
  assert.deepEqual(opened, [{ x: 2, y: 64, z: 2, block: 'barrel' }]);
  assert.deepEqual(context.inspectedNow, [{
    pos: { x: 2, y: 64, z: 2 },
    block: 'barrel',
    items: [{ item: 'gold_ingot', count: 2 }],
  }]);
  assert.equal(closeCalls.length, 1);
  assert.deepEqual(context.unindexedContainers, []);
  assert.deepEqual(context.knownContainers.map((entry) => posKey(entry.pos)), ['1,64,1', '2,64,2']);
  assert.deepEqual(context.nearbyWorkstations, {
    craftingTable: { x: 3, y: 64, z: 3, name: 'crafting_table', distance: 4 },
    craftingTables: [
      { x: 3, y: 64, z: 3, name: 'crafting_table', distance: 4 },
      { x: 7, y: 64, z: 7, name: 'crafting_table', distance: 9, remembered: true },
    ],
    furnace: { x: 4, y: 64, z: 4, name: 'furnace', distance: 5 },
    furnaces: [{ x: 4, y: 64, z: 4, name: 'furnace', distance: 5 }],
  });
  assert.deepEqual(placementNames, [['crafting_table'], ['furnace', 'blast_furnace', 'smoker']]);
  assert.deepEqual(blocksAtCalls, [{ positions: [{ x: 7, y: 64, z: 7 }] }]);
  assert.deepEqual(findCalls.map((call) => call.maxCount), [32, 16, 16]);
  assert.deepEqual(findCalls.map((call) => call.radius), [24, 24, 24]);
  assert.deepEqual(findCalls[0]?.blocks.slice(0, 3), ['chest', 'trapped_chest', 'barrel']);
  assert.deepEqual(findCalls[1]?.blocks, ['crafting_table']);
  assert.deepEqual(findCalls[2]?.blocks, ['furnace', 'blast_furnace', 'smoker']);

  const secondOpened: number[] = [];
  const second = await gatherCraftContext({
    backend,
    chestMemory: {
      get: () => false,
      listNearby: () => [
        { pos: { x: 1, y: 64, z: 1 }, block: 'chest', distance: 2, counts: { apple: 1 } },
        { pos: { x: 9, y: 9, z: 9 }, block: 'chest', distance: 50, counts: { diamond: 1 } },
      ],
    },
    openContainerAt: (container) => {
      secondOpened.push(container.x);
      return null;
    },
  }, {
    item: 'apple',
    radius: 16,
    inspectUnindexedChests: false,
    maxChestsToInspect: 4,
    serverKey: 'srv',
    dimension: 'overworld',
    origin: { x: 0, y: 64, z: 0 },
  });
  assert.equal(secondOpened.length, 0);
  assert.equal(closeCalls.length, 1);
  assert.deepEqual(second.inspectedNow, []);
  assert.deepEqual(second.unindexedContainers.map((entry) => entry.block), ['chest', 'barrel']);
  assert.deepEqual(second.knownContainers.map((entry) => posKey(entry.pos)), ['1,64,1']);
  assert.equal(second.inv.counts?.['apple'], 2);
  assert.equal(second.scope.worldId, undefined);
});

/* ------------------------------- smelt plan ------------------------------- */

void test('smelt plan: recipe, station, input selection and plan payload are pure', () => {
  const recipes = { smelting: smeltingRecipesFor('iron_ingot') };
  assert.equal(selectSmeltRecipes(recipes, 'raw_iron').length, 2);
  assert.deepEqual(selectSmeltRecipes(recipes, 'coal'), []);
  assert.deepEqual(selectSmeltRecipes(null), []);
  assert.deepEqual(smeltStations(recipes, 'raw_iron'), ['furnace', 'blast_furnace']);
  assert.deepEqual(smeltStations(recipes, 'coal'), ['furnace', 'blast_furnace', 'smoker']);
  assert.deepEqual(smeltStations(null), ['furnace', 'blast_furnace', 'smoker']);

  const inputRecipes = { smelting: [{ inputs: ['raw_iron', 'iron_ore'], station: 'furnace' }] };
  assert.equal(selectSmeltInput({
    recipes: inputRecipes,
    station: 'furnace',
    inventoryCounts: { raw_iron: 2, iron_ore: 5 },
  }), 'iron_ore');
  assert.equal(selectSmeltInput({
    recipes: inputRecipes,
    station: 'furnace',
    inventoryCounts: { raw_iron: 5, iron_ore: 2 },
  }), 'raw_iron');
  assert.equal(selectSmeltInput({
    recipes: inputRecipes,
    input: 'raw_iron',
    station: 'furnace',
    inventoryCounts: { iron_ore: 5 },
  }), 'raw_iron');
  assert.equal(selectSmeltInput({
    recipes: inputRecipes,
    station: 'blast_furnace',
    inventoryCounts: { raw_iron: 5 },
  }), null);
  assert.equal(selectSmeltInput({ recipes: inputRecipes, station: 'furnace' }), 'raw_iron');

  const furnace: WorkstationRef = { name: 'furnace', x: 1, y: 2, z: 3, distance: 2 };
  const plan = buildSmeltPlan({
    item: 'minecraft:iron_ingot',
    input: 'raw_iron',
    recipes,
    furnaces: [furnace],
    inventoryCounts: { coal: 3, oak_log: 2, stone: 5 },
  });
  assert.deepEqual(plan, {
    ok: true,
    action: 'plan',
    item: 'iron_ingot',
    furnacesFound: 1,
    nearestFurnace: furnace,
    smeltingRecipes: recipes.smelting,
    fuelsInInventory: [{ item: 'coal', count: 3 }, { item: 'oak_log', count: 2 }],
  });

  const empty = buildSmeltPlan({ inventoryCounts: { coal: 1 } });
  assert.deepEqual(empty, {
    ok: true,
    action: 'plan',
    item: null,
    furnacesFound: 0,
    nearestFurnace: null,
    smeltingRecipes: [],
    fuelsInInventory: [{ item: 'coal', count: 1 }],
  });
  const noItem = buildSmeltPlan({ recipes, inventoryCounts: {} });
  assert.equal(noItem.item, null);
  assert.deepEqual(noItem.smeltingRecipes, []);
});

/* ------------------------------- mining plan ------------------------------ */

void test('mining plan: validates selections, normalizes blocks and parses coordinates/regions', () => {
  const from: Vec3 = { x: 1, y: 60, z: 0 };
  const to: Vec3 = { x: 5, y: 62, z: 1 };
  const badInputs: MiningSpecArgs[] = [
    { block: 'stone', from },
    { x: 1, block: 'stone' },
    { ...from, from, to },
    { from, to, blocks: [] },
    { block: 'stone', count: 0.5 },
    { from, to: { x: 200000, y: 61, z: 1 } },
    { x: null, y: 60, z: 5 },
    { block: 5 },
    { block: 'stone', count: 0, countMode: 'total' },
    { block: 'stone', countMode: 'sideways' },
  ];
  for (const bad of badInputs) {
    expectInvalidArgs(() => {
      miningSpec(bad);
    });
  }
  expectInvalidArgs(() => {
    miningSpec();
  });
  expectInvalidArgs(() => {
    miningSpec({ block: 'Stone!', count: 1 });
  });
  expectInvalidArgs(() => {
    miningSpec({ from, to, blocks: ['stone'], countMode: 'total' });
  });

  assert.deepEqual(miningSpec({ block: 'minecraft:stone, cobblestone', count: 4 }), {
    blocks: ['stone', 'cobblestone'],
    coords: null,
    region: null,
    all: false,
    want: 4,
    countMode: 'delta',
    radius: 32,
    collect: true,
    legitMine: undefined,
    allowPlace: undefined,
  });
  assert.deepEqual(
    miningSpec({ from, to, all: true, max: 6, legitMine: true, blocks: ['minecraft:stone', 'stone'], allowPlace: false }),
    {
      blocks: ['stone'],
      coords: null,
      region: { from, to },
      all: true,
      want: 6,
      countMode: 'delta',
      radius: 32,
      collect: true,
      legitMine: true,
      allowPlace: false,
    },
  );

  const alias = miningSpec({
    region: { min: { x: 3, y: 64, z: 3 }, max: { x: 3, y: 64, z: 3 } },
    radius: 500,
    collect: false,
  });
  assert.deepEqual(alias.region, { from: { x: 3, y: 64, z: 3 }, to: { x: 3, y: 64, z: 3 } });
  assert.equal(alias.all, true);
  assert.equal(alias.want, 64);
  assert.equal(alias.radius, 128);
  assert.equal(alias.collect, false);

  const countZero = miningSpec({ block: 'stone', count: 0, limit: 5, all: false });
  assert.equal(countZero.all, true);
  assert.equal(countZero.want, 5);
  const total = miningSpec({ block: 'stone', count: 2, countMode: 'total', quantity: 9 });
  assert.equal(total.countMode, 'total');
  assert.equal(total.want, 2);
  assert.equal(total.all, false);
  const quantity = miningSpec({ block: 'stone', quantity: 7 });
  assert.equal(quantity.want, 7);
  assert.equal(quantity.countMode, 'delta');

  const coordinate = miningSpec({ x: 1.9, y: 60.2, z: -0.2, count: 1 });
  assert.deepEqual(coordinate.coords, { x: 1, y: 60, z: -1 });
  assert.equal(coordinate.region, null);
  assert.equal(coordinate.blocks.length, 0);
});

void test('mining plan: regionPositions ordering, resume merging and collection helpers', () => {
  assert.deepEqual([...regionPositions({
    from: { x: 2, y: 3, z: 1 },
    to: { x: 1, y: 2, z: 0 },
  })], [
    { x: 1, y: 2, z: 0 },
    { x: 1, y: 2, z: 1 },
    { x: 2, y: 2, z: 0 },
    { x: 2, y: 2, z: 1 },
    { x: 1, y: 3, z: 0 },
    { x: 1, y: 3, z: 1 },
    { x: 2, y: 3, z: 0 },
    { x: 2, y: 3, z: 1 },
  ]);

  const tasks = new Map<string, MiningResumeTask>();
  const store: MiningResumeStore = {
    find: (taskId) => typeof taskId === 'string' ? tasks.get(taskId) : undefined,
  };
  const args: MiningResumeArgs = { block: 'coal', blocks: ['coal'], count: 9, legitMine: true };
  const noId = resumeMining(args, store);
  assert.equal(noId.args, args);
  assert.equal(noId.blacklist.size, 0);
  assert.deepEqual(resumeMining({ ...args, all: true }, store).blacklist.size, 0);

  expectInvalidArgs(() => {
    resumeMining({ resumeTaskId: 'missing' }, store);
  });
  tasks.set('active', { type: 'mine', state: 'active', args });
  expectInvalidArgs(() => {
    resumeMining({ resumeTaskId: 'active' }, store);
  });
  tasks.set('other', { type: 'goto', state: 'failed', args, result: { resumeState: { remaining: 3 } } });
  expectInvalidArgs(() => {
    resumeMining({ resumeTaskId: 'other' }, store);
  });
  tasks.set('empty', { type: 'mine', state: 'failed', args, result: { resumeState: { remaining: 0 } } });
  expectInvalidArgs(() => {
    resumeMining({ resumeTaskId: 'empty' }, store);
  });

  tasks.set('cancelled', {
    type: 'mine',
    state: 'cancelled',
    args,
    progress: { resumeState: { remaining: 3, blacklist: ['1,60,0'] } },
  });
  const resumed = resumeMining({ resumeTaskId: 'cancelled', count: 2, blocks: ['stone'] }, store);
  assert.deepEqual(resumed.args, {
    blocks: ['stone'],
    count: 2,
    legitMine: true,
    resumeTaskId: 'cancelled',
    all: false,
    countMode: 'delta',
  });
  assert.deepEqual([...resumed.blacklist], ['1,60,0']);

  tasks.set('failed', {
    type: 'mine',
    state: 'failed',
    args: { block: 'coal', count: 9 },
    error: { details: { resumeState: { remaining: 4, blacklist: ['0,0,0'] } } },
  });
  const fromFailed = resumeMining({ resumeTaskId: 'failed' }, store);
  assert.deepEqual(fromFailed.args, {
    block: 'coal',
    count: 4,
    all: false,
    countMode: 'delta',
    resumeTaskId: 'failed',
  });
  assert.deepEqual([...fromFailed.blacklist], ['0,0,0']);

  assert.ok(MINING_SKIP_BLOCKS.has('bedrock'));
  assert.ok(MINING_SKIP_BLOCKS.has('barrier'));
  assert.ok(!MINING_SKIP_BLOCKS.has('stone'));
  for (const name of [
    'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
    'anvil', 'chipped_anvil', 'damaged_anvil', 'white_concrete_powder', 'purple_concrete_powder',
  ]) {
    assert.ok(FALLING_BLOCK.test(name), name);
  }
  for (const name of ['stone', 'dirt', 'concrete', 'sandstone']) {
    assert.ok(!FALLING_BLOCK.test(name), name);
  }
  assert.equal(blockKey({ x: 1, y: 2, z: -3 }), '1,2,-3');
  assert.equal(countHeld(['stone', 'cobblestone', 'stone'], { stone: 2, cobblestone: 3 }), 7);
  assert.equal(countHeld(['stone'], null), 0);
  assert.equal(countHeld(['stone'], undefined), 0);
  assert.deepEqual(
    collectedItems({ apple: 1, coal: 2, dirt: 5 }, { apple: 3, coal: 2, dirt: 1, stick: 4 }),
    { apple: 2, stick: 4 },
  );
  assert.deepEqual(collectedItems(null, { apple: 2 }), { apple: 2 });
  assert.deepEqual(collectedItems({ apple: 2 }, null), {});
});
