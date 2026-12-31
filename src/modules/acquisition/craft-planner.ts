/**
 * Pure, deterministic Recipe / Bill-of-Materials / Acquire Decision Planner.
 *
 * Migrated from the legacy craft planner with identical candidate evaluation,
 * sub-craft allocation, smelting feasibility and option ranking. All inputs
 * are snapshots (inventory counts, indexed containers, recipes, workstations)
 * and every result is plain JSON-serializable data; there is no I/O here.
 */
import {
  chooseFuel,
  gatherHintFor,
  getDynamicModdedLogs,
  getDynamicModdedPlanks,
  normalizeItemName,
} from '../knowledge/index.ts';
import { isAutomaticSmeltRecipe } from './smelt-plan.ts';
import { findDirectCombination, type FixedGridCandidate } from './direct-combination.ts';
import { MAX_REAL_SUB_RECIPE_CHOICES, MAX_REAL_SUB_RECIPES_PER_ITEM, RealSubRecipeResolver } from './real-subrecipes.ts';
import type {
  AcquirePlan,
  AcquireOption,
  BuildAcquirePlanInput,
  ContainerEntry,
  ContainerMaterialUse,
  CountMap,
  CraftingRecipe,
  EvaluatedRecipe,
  IngredientBreakdown,
  MaterialUse,
  MissingMaterial,
  ReadyContainerMatch,
  RecipeEvaluation,
  RecipeIngredient,
  SmeltingOption,
  SmeltingRecipeInput,
  SubCraftStep,
  SubRecipe,
  SubRecipesMap,
  Vec3,
  WithdrawPlanEntry,
  WorkstationRef,
} from './types.ts';

const OVERWORLD_WOODS: readonly string[] = [
  'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry',
];

const VANILLA_PLANKS: readonly string[] = Object.freeze([
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
  'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'bamboo_planks',
  'crimson_planks', 'warped_planks',
]);

const VANILLA_PLANK_SET: ReadonlySet<string> = new Set(VANILLA_PLANKS);

const STICK_PLANK_CHOICES: readonly string[] = [...VANILLA_PLANKS];

function buildBuiltinSubRecipes(): Record<string, readonly SubRecipe[]> {
  const recipes: Record<string, readonly SubRecipe[]> = {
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
        ingredients: [{ choices: STICK_PLANK_CHOICES, count: 2 }],
      },
    ],
  };
  for (const wood of OVERWORLD_WOODS) {
    recipes[`${wood}_planks`] = [
      {
        resultCount: 4,
        requiresTable: false,
        ingredients: [{ choices: [`${wood}_log`, `stripped_${wood}_log`, `${wood}_wood`], count: 1 }],
      },
    ];
  }
  return recipes;
}

const BUILTIN_SUB_RECIPES: Readonly<Record<string, readonly SubRecipe[]>> = buildBuiltinSubRecipes();

interface WorkingContainer {
  readonly pos: Vec3;
  readonly block: string;
  readonly distance: number | null;
  counts: Record<string, number>;
}

interface MaterialAllocation {
  readonly remaining: number;
  readonly usedFromInv: MaterialUse[];
  readonly usedFromContainers: ContainerMaterialUse[];
}

interface AllocationPlan {
  readonly withdrawPlan: WithdrawPlanEntry[];
  readonly subCraftSteps: SubCraftStep[];
  readonly ingredients: IngredientBreakdown[];
  readonly missingMaterials: MissingMaterial[];
  readonly subCraftSearchLimited?: boolean;
}

interface EvaluateRecipeArgs {
  readonly recipe: CraftingRecipe;
  readonly desiredCount: number;
  readonly inventoryCounts: CountMap;
  readonly containerEntries: readonly ContainerEntry[];
  readonly allowSubCraft: boolean;
  readonly subRecipesMap: SubRecipesMap | null | undefined;
  readonly realResolver?: RealSubRecipeResolver | undefined;
  readonly sharedBudget?: { remaining: number; limited: boolean } | undefined;
}

/** First truthy string, matching legacy `value || fallback` without coercing non-strings. */
function truthyString(value: string | null | undefined, fallback: string): string {
  if (value) return value;
  return fallback;
}

/** Legacy `value || null` for optional text fields. */
function truthyTextOrNull(value: string | null | undefined): string | null {
  if (value) return value;
  return null;
}

/** Legacy `value || null` for optional timestamps. */
function truthyTimestampOrNull(value: string | number | null | undefined): string | number | null {
  if (value) return value;
  return null;
}

function cloneCounts(obj: CountMap | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(obj ?? {})) {
    const n = Number(value) || 0;
    if (n > 0) out[normalizeItemName(key)] = n;
  }
  return out;
}

function cloneContainers(list: readonly ContainerEntry[] | null | undefined): WorkingContainer[] {
  return (list ?? []).map((c) => ({
    pos: { x: Math.floor(c.pos.x), y: Math.floor(c.pos.y), z: Math.floor(c.pos.z) },
    block: normalizeItemName(truthyString(c.block, 'chest')),
    distance: c.distance ?? null,
    counts: cloneCounts(c.counts),
  }));
}

/**
 * Allocate `need` units of any item in `choices` from `inv` first, then from
 * `containers`. Mutates `inv`, `containers` and appends to `withdrawals`.
 */
function allocateMaterial(
  choices: readonly string[],
  need: number,
  inv: Record<string, number>,
  containers: readonly WorkingContainer[] | null | undefined,
  withdrawals: ContainerMaterialUse[],
): MaterialAllocation {
  let remaining = need;
  const usedFromInv: MaterialUse[] = [];
  const usedFromContainers: ContainerMaterialUse[] = [];

  for (const choice of choices) {
    if (remaining <= 0) break;
    const have = inv[choice] ?? 0;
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
        const have = c.counts[choice] ?? 0;
        if (have > 0) {
          const take = Math.min(have, remaining);
          c.counts[choice] = have - take;
          remaining -= take;
          usedFromContainers.push({
            item: choice,
            count: take,
            pos: c.pos,
            block: c.block,
            distance: c.distance,
          });
          withdrawals.push({
            pos: c.pos,
            block: c.block,
            distance: c.distance,
            item: choice,
            count: take,
          });
        }
      }
    }
  }

  return { remaining, usedFromInv, usedFromContainers };
}

function groupWithdrawals(list: readonly ContainerMaterialUse[]): WithdrawPlanEntry[] {
  const byPos = new Map<
    string,
    { readonly pos: Vec3; readonly block: string; readonly distance: number | null; readonly items: Record<string, number> }
  >();
  for (const w of list) {
    const key = `${w.pos.x},${w.pos.y},${w.pos.z}`;
    let bucket = byPos.get(key);
    if (!bucket) {
      bucket = { pos: w.pos, block: w.block, distance: w.distance, items: {} };
      byPos.set(key, bucket);
    }
    bucket.items[w.item] = (bucket.items[w.item] ?? 0) + w.count;
  }
  return [...byPos.values()].map((b) => ({
    pos: b.pos,
    block: b.block,
    distance: b.distance,
    items: Object.entries(b.items).map(([item, count]) => ({ item, count })),
  }));
}

function collectDynamicWoodSets(
  inventoryCounts: CountMap,
  containerEntries: readonly ContainerEntry[] | null | undefined,
): { readonly planks: string[]; readonly logs: string[] } {
  const planks = new Set<string>([...VANILLA_PLANKS, ...getDynamicModdedPlanks()]);
  const logs = new Set<string>(getDynamicModdedLogs());
  const scan = (counts: CountMap | null | undefined): void => {
    for (const raw of Object.keys(counts ?? {})) {
      const n = normalizeItemName(raw);
      if (n.endsWith('_planks')) planks.add(n);
      if (n.endsWith('_log') || n.endsWith('_stem')) logs.add(n);
    }
  };
  scan(inventoryCounts);
  for (const c of containerEntries ?? []) scan(c.counts);
  return { planks: [...planks], logs: [...logs] };
}

function logSourcesForPlank(plankName: string): string[] {
  if (plankName === 'crimson_planks') return ['crimson_stem', 'stripped_crimson_stem', 'crimson_hyphae'];
  if (plankName === 'warped_planks') return ['warped_stem', 'stripped_warped_stem', 'warped_hyphae'];
  if (plankName === 'bamboo_planks') return ['bamboo_block', 'stripped_bamboo_block'];
  const log = plankName.replace(/_planks$/, '_log');
  const wood = plankName.replace(/_planks$/, '_wood');
  const namespaceIndex = plankName.indexOf(':');
  const stripped = namespaceIndex >= 0
    ? `${plankName.slice(0, namespaceIndex + 1)}stripped_${plankName.slice(namespaceIndex + 1).replace(/_planks$/, '_log')}`
    : `stripped_${log}`;
  return [log, stripped, wood];
}

function buildDynamicSubRecipes(
  subRecipesMap: SubRecipesMap | null | undefined,
  inventoryCounts: CountMap,
  containerEntries: readonly ContainerEntry[] | null | undefined,
): { readonly subRecipes: SubRecipesMap; readonly planks: string[]; readonly logs: string[] } {
  const { planks, logs } = collectDynamicWoodSets(inventoryCounts, containerEntries);
  const out: Record<string, readonly SubRecipe[] | undefined> = {
    ...BUILTIN_SUB_RECIPES,
    ...(subRecipesMap ?? {}),
  };
  if (!subRecipesMap?.['stick']) {
    out['stick'] = [
      { resultCount: 4, requiresTable: false, ingredients: [{ choices: planks, count: 2 }] },
    ];
  }
  for (const p of planks) {
    if (!out[p] && p.endsWith('_planks')) {
      out[p] = [
        { resultCount: 4, requiresTable: false, ingredients: [{ choices: logSourcesForPlank(p), count: 1 }] },
      ];
    }
  }
  return { subRecipes: out, planks, logs };
}

function isRecipeIngredientArray(value: unknown): value is readonly RecipeIngredient[] {
  return Array.isArray(value);
}

function expandIngredientWoodChoices(
  ing: RecipeIngredient,
  allPlanks: readonly string[],
  allLogs: readonly string[],
): { readonly ingredient: RecipeIngredient; readonly changed: boolean } {
  const ch = (ing.choices ?? []).map(normalizeItemName).filter(Boolean);
  const vanillaPlankHits = ch.filter((c) => VANILLA_PLANK_SET.has(c)).length;
  if (vanillaPlankHits >= 3) {
    return { ingredient: { ...ing, choices: [...new Set([...ch, ...allPlanks])] }, changed: true };
  }
  const logHits = ch.filter((c) => c.endsWith('_log')).length;
  if (logHits >= 3 && allLogs.length > 0) {
    return { ingredient: { ...ing, choices: [...new Set([...ch, ...allLogs])] }, changed: true };
  }
  return { ingredient: ing, changed: false };
}

function expandRecipeWoodChoices(
  recipe: CraftingRecipe,
  allPlanks: readonly string[],
  allLogs: readonly string[],
): CraftingRecipe {
  // A real backend recipe describes actual choices; do not infer tag
  // membership from an item name when a concrete recipe ID is present.
  if (recipe.id?.startsWith('modded:') || recipe.id?.startsWith('mineflayer:')) return recipe;
  const rawIngredients = recipe.ingredients;
  if (!isRecipeIngredientArray(rawIngredients)) return recipe;
  const expanded = rawIngredients.map((ing) => expandIngredientWoodChoices(ing, allPlanks, allLogs));
  if (!expanded.some((entry) => entry.changed)) return recipe;
  return { ...recipe, ingredients: expanded.map((entry) => entry.ingredient) };
}

// Intermediate recipes are deliberately bounded: recipe graphs may contain
// reversible compression recipes, and broad modded tags can branch widely.
const MAX_SUB_CRAFT_DEPTH = 6;
const MAX_SUB_CRAFT_TRIALS = 512;

interface CraftAllocationState {
  inv: Record<string, number>;
  containers: WorkingContainer[];
  readonly withdrawals: ContainerMaterialUse[];
  readonly steps: SubCraftStep[];
}

interface RecursiveAllocation extends MaterialAllocation {
  readonly selectedItems: string[];
}

function allocateWithSubCraft(
  choices: readonly string[],
  need: number,
  state: CraftAllocationState,
  recipes: SubRecipesMap | null | undefined,
  allowSubCraft: boolean,
  ancestors: ReadonlySet<string>,
  budget: { remaining: number; limited: boolean },
): RecursiveAllocation {
  const direct = allocateMaterial(choices, need, state.inv, state.containers, state.withdrawals);
  const selectedItems = [...direct.usedFromInv, ...direct.usedFromContainers].map((use) => use.item);
  let missing = direct.remaining;
  if (!allowSubCraft || missing <= 0) return { ...direct, selectedItems };
  const hasCandidate = (choice: string): boolean => !ancestors.has(choice)
    && (recipes?.[choice] ?? BUILTIN_SUB_RECIPES[choice] ?? []).length > 0;
  if (ancestors.size > MAX_SUB_CRAFT_DEPTH || budget.remaining <= 0) {
    if (choices.some(hasCandidate)) budget.limited = true;
    return { ...direct, selectedItems };
  }

  for (const choice of choices) {
    if (missing <= 0) break;
    if (ancestors.has(choice)) continue;
    if (budget.remaining <= 0) {
      if (hasCandidate(choice)) budget.limited = true;
      continue;
    }
    const nestedAncestors = new Set([...ancestors, choice]);
    for (const sub of recipes?.[choice] ?? BUILTIN_SUB_RECIPES[choice] ?? []) {
      if (missing <= 0) break;
      if (!sub.ingredients?.length) continue;
      if (budget.remaining <= 0) {
        budget.limited = true;
        break;
      }
      const yieldCount = Math.max(1, Number(sub.resultCount) || 1);
      const subIngredients = sub.ingredients.map((ingredient) => ({
        choices: [...new Set(ingredient.choices.map(normalizeItemName).filter(Boolean))],
        count: Number(ingredient.count) || 1,
      })).sort((a, b) => a.choices.length - b.choices.length);

      const tryOps = (ops: number): boolean => {
        if (budget.remaining <= 0) {
          budget.limited = true;
          return false;
        }
        budget.remaining -= 1;
        const trial: CraftAllocationState = {
          inv: cloneCounts(state.inv),
          containers: cloneContainers(state.containers),
          withdrawals: [],
          steps: [],
        };
        const usedItems: string[] = [];
        for (const ingredient of subIngredients) {
          const allocated = allocateWithSubCraft(
            ingredient.choices, ingredient.count * ops, trial, recipes,
            allowSubCraft, nestedAncestors, budget,
          );
          if (allocated.remaining !== 0) return false;
          usedItems.push(...allocated.selectedItems);
        }
        // Any dependency was appended first. Failed trials never consume
        // stock, schedule a withdrawal, or leave an executable partial step.
        state.inv = trial.inv;
        state.containers = trial.containers;
        state.withdrawals.push(...trial.withdrawals);
        state.steps.push(...trial.steps);
        const produces = ops * yieldCount;
        state.steps.push({
          item: choice,
          craftOps: ops,
          produces,
          requiresTable: Boolean(sub.requiresTable),
          preferredIngredients: [...new Set(usedItems)],
        });
        if (produces > missing) state.inv[choice] = (state.inv[choice] ?? 0) + produces - missing;
        missing = Math.max(0, missing - produces);
        selectedItems.push(choice);
        return true;
      };

      // Try the complete recursive bill first. If it cannot be met, retain
      // the previous direct-stock partial allocation rather than losing it.
      const desiredOps = Math.ceil(missing / yieldCount);
      if (tryOps(desiredOps)) continue;
      let directOps = desiredOps;
      for (const ingredient of subIngredients) {
        let available = 0;
        for (const key of ingredient.choices) {
          available += state.inv[key] ?? 0;
          for (const c of state.containers) available += c.counts[key] ?? 0;
        }
        directOps = Math.min(directOps, Math.floor(available / ingredient.count));
      }
      if (directOps > 0 && directOps !== desiredOps) tryOps(directOps);
    }
  }
  return { ...direct, remaining: missing, selectedItems };
}

interface RealRoute {
  item: string;
  trial: CraftAllocationState;
  used: number;
  excess: number;
  ops: number;
  units: number;
  index: number;
}

function stockFor(state: CraftAllocationState, item: string): number {
  return (state.inv[item] ?? 0) + state.containers.reduce((n, c) => n + (c.counts[item] ?? 0), 0);
}

function fixedCapacity(candidate: FixedGridCandidate, state: CraftAllocationState): number {
  return candidate.materials.reduce((n, m) => Math.min(n, Math.floor(stockFor(state, m.item) / m.count)), Infinity);
}

// Names only rank *already legal* choices for lookup; never infer membership.
function rankRealChoices(choices: readonly string[], state: CraftAllocationState): string[] {
  const family = (name: string): string => name.lastIndexOf('_') > 0 ? name.slice(0, name.lastIndexOf('_')) : name;
  const affinity = new Map<string, number>();
  for (const counts of [state.inv, ...state.containers.map((c) => c.counts)]) {
    for (const [name, quantity] of Object.entries(counts)) {
      if (quantity > 0) affinity.set(family(name), (affinity.get(family(name)) ?? 0) + quantity);
    }
  }
  return [...new Set(choices)].map((item, index) => ({ item, index, score: affinity.get(family(item)) ?? 0 }))
    .sort((a,b) => b.score - a.score || a.index - b.index).map((row) => row.item);
}

async function allocateWithRealSubCraft(
  choices: readonly string[], need: number, state: CraftAllocationState, resolver: RealSubRecipeResolver,
  ancestors: ReadonlySet<string>, budget: {remaining: number; limited: boolean},
): Promise<RecursiveAllocation> {
  const direct = allocateMaterial(choices, need, state.inv, state.containers, state.withdrawals);
  const selectedItems = [...direct.usedFromInv, ...direct.usedFromContainers].map((m) => m.item);
  let missing = direct.remaining;
  if (missing <= 0) return { ...direct, selectedItems };
  const ranked = rankRealChoices(choices.filter((choice) => !ancestors.has(choice)), state);
  if (ancestors.size >= MAX_SUB_CRAFT_DEPTH || budget.remaining <= 0) {
    if (ranked.length > 0) budget.limited = true;
    return { ...direct, selectedItems };
  }
  if (ranked.length > MAX_REAL_SUB_RECIPE_CHOICES) budget.limited = true;
  const candidates: {item: string; candidate: FixedGridCandidate}[] = [];
  for (const item of ranked.slice(0, MAX_REAL_SUB_RECIPE_CHOICES)) {
    const partlyAvailable = (candidate: FixedGridCandidate): number =>
      candidate.materials.reduce((sum, material) => sum + Math.min(material.count, stockFor(state, material.item)), 0);
    const found = [...await resolver.lookup(item)].sort((a,b) => fixedCapacity(b,state)-fixedCapacity(a,state)
      || partlyAvailable(b)-partlyAvailable(a) || b.resultCount-a.resultCount || a.unitsPerOperation-b.unitsPerOperation || a.recipeIndex-b.recipeIndex);
    if (found.length > MAX_REAL_SUB_RECIPES_PER_ITEM) budget.limited = true;
    for (const candidate of found.slice(0, MAX_REAL_SUB_RECIPES_PER_ITEM)) {
      if (!candidate.materials.some((m) => ancestors.has(m.item))) candidates.push({item,candidate});
    }
  }
  const tryRoute = async (item: string, candidate: FixedGridCandidate, ops: number, recursive: boolean): Promise<RealRoute|null> => {
    if (ops <= 0) return null;
    if (budget.remaining <= 0) { budget.limited = true; return null; }
    budget.remaining -= 1;
    const trial: CraftAllocationState = { inv: cloneCounts(state.inv), containers: cloneContainers(state.containers), withdrawals: [], steps: [] };
    const visiting = new Set([...ancestors,item]);
    for (const m of candidate.materials) {
      const allocation = recursive
        ? await allocateWithRealSubCraft([m.item], m.count*ops, trial, resolver, visiting, budget)
        : allocateMaterial([m.item], m.count*ops, trial.inv, trial.containers, trial.withdrawals);
      if (allocation.remaining > 0) return null;
    }
    const produces = ops*candidate.resultCount;
    const used = Math.min(missing,produces);
    trial.steps.push({item, recipeId:candidate.recipeId, resultCount:candidate.resultCount, craftOps:ops, produces,
      requiresTable:candidate.requiresTable, materialsPerOperation:candidate.materials, preferredIngredients:candidate.materials.map((m)=>m.item)});
    const excess = produces-used;
    if (excess>0) trial.inv[item]=(trial.inv[item]??0)+excess;
    return {item,trial,used,excess,ops:trial.steps.reduce((n,step)=>n+step.craftOps,0),
      units:trial.steps.reduce((n,step)=>n+(step.materialsPerOperation??[]).reduce((u,m)=>u+m.count*step.craftOps,0),0),
      index:candidate.recipeIndex};
  };
  const compare = (a:RealRoute,b:RealRoute):number => b.used-a.used || a.ops-b.ops || a.excess-b.excess || a.units-b.units
    || a.trial.withdrawals.length-b.trial.withdrawals.length || a.item.localeCompare(b.item) || a.index-b.index;
  let parts = 0;
  // Batch-count search, direct funded routes first; every trial is reversible.
  while (missing>0 && candidates.length>0 && budget.remaining>0 && parts<MAX_REAL_SUB_RECIPE_CHOICES) {
    let best:RealRoute|null=null;
    for (const {item,candidate} of candidates) {
      const cap=Math.min(Math.ceil(missing/candidate.resultCount),fixedCapacity(candidate,state));
      if (cap<=0) continue;
      const route=await tryRoute(item,candidate,cap,false);
      if (route!==null && (best===null || compare(route,best)<0)) best=route;
    }
    if (best===null) {
      for (const {item,candidate} of candidates) {
        if (budget.remaining<=0) break;
        const route=await tryRoute(item,candidate,Math.ceil(missing/candidate.resultCount),true);
        if (route!==null && (best===null || compare(route,best)<0)) best=route;
      }
    }
    if (best===null) break;
    state.inv=best.trial.inv;
    state.containers=best.trial.containers;
    state.withdrawals.push(...best.trial.withdrawals);
    state.steps.push(...best.trial.steps);
    missing-=best.used;
    selectedItems.push(best.item);
    parts+=1;
  }
  if (missing>0 && (parts>0 || budget.remaining<=0)) budget.limited=true;
  return {...direct,remaining:missing,selectedItems};
}

async function evaluateOneRecipe({
  recipe,
  desiredCount,
  inventoryCounts,
  containerEntries,
  allowSubCraft,
  subRecipesMap, realResolver, sharedBudget,
}: EvaluateRecipeArgs): Promise<RecipeEvaluation> {
  const resultCount = Math.max(1, Number(recipe.resultCount) || 1);
  const craftOps = Math.ceil(desiredCount / resultCount);
  const ingredients = (recipe.ingredients ?? []).map((ing, index) => ({
    index,
    choices: [...new Set((ing.choices ?? []).map(normalizeItemName).filter(Boolean))],
    need: (Number(ing.count) || 1) * craftOps,
  }));
  // Reserve constrained ingredients before flexible tags (e.g. oak + any planks).
  ingredients.sort((a, b) => a.choices.length - b.choices.length);

  const allocate = async (entries: readonly ContainerEntry[]): Promise<AllocationPlan> => {
    const state: CraftAllocationState = {
      inv: cloneCounts(inventoryCounts),
      containers: cloneContainers(entries),
      withdrawals: [],
      steps: [],
    };
    const budget = realResolver !== undefined && sharedBudget !== undefined ? sharedBudget : { remaining: MAX_SUB_CRAFT_TRIALS, limited: false };
    const ancestors = new Set([normalizeItemName(recipe.result)]);
    const missingMaterials: MissingMaterial[] = [];
    const breakdown: IngredientBreakdown[] = [];

    for (const { index, choices, need } of ingredients) {
      // Flexible modded ingredients often list a namespaced substitute before
      // the vanilla item. Report the choice actually allocated when possible.
      const item = choices.find((choice) => !choice.includes(':')) ?? choices[0] ?? 'unknown';
      const alloc = allowSubCraft && realResolver !== undefined
        ? await allocateWithRealSubCraft(choices, need, state, realResolver, ancestors, budget)
        : allocateWithSubCraft(choices, need, state, subRecipesMap, allowSubCraft, ancestors, budget);
      const missing = alloc.remaining;
      const fromInventory = alloc.usedFromInv.reduce((sum, use) => sum + use.count, 0);
      const fromContainers = alloc.usedFromContainers.reduce((sum, use) => sum + use.count, 0);
      const reportedItem = alloc.selectedItems[0] ?? item;
      breakdown[index] = {
        item: reportedItem,
        choices,
        need,
        fromInventory,
        fromContainers,
        missing,
      };
      if (missing > 0) {
        missingMaterials.push({
          item: reportedItem,
          choices,
          need,
          haveInInventory: fromInventory,
          haveInContainers: fromContainers,
          missing,
          gatherHint: gatherHintFor(reportedItem),
        });
      }
    }
    return {
      withdrawPlan: groupWithdrawals(state.withdrawals),
      subCraftSteps: state.steps,
      ingredients: breakdown,
      missingMaterials,
      ...(missingMaterials.length > 0 && (budget.limited || realResolver?.limited) ? { subCraftSearchLimited: true } : {}),
    };
  };

  let plan = await allocate([]);
  const canCraftFromInventory = ingredients.length > 0 && plan.missingMaterials.length === 0;
  if (!canCraftFromInventory && containerEntries.length > 0) plan = await allocate(containerEntries);
  return {
    id: truthyTextOrNull(recipe.id),
    result: normalizeItemName(recipe.result),
    resultCount,
    craftOps,
    station: truthyTextOrNull(recipe.station),
    processing: recipe.processing === true,
    willProduce: craftOps * resultCount,
    requiresTable: Boolean(recipe.requiresTable) || plan.subCraftSteps.some((step) => step.requiresTable),
    canCraftFromInventory,
    canCraftWithContainers: ingredients.length > 0 && plan.missingMaterials.length === 0,
    ...plan,
  };
}

function evaluateSmelting(
  recipes: readonly SmeltingRecipeInput[] | null | undefined,
  desiredCount: number,
  inventory: CountMap,
  entries: readonly ContainerEntry[],
  furnaces: readonly WorkstationRef[],
): SmeltingOption | null {
  const options: SmeltingOption[] = [];
  for (const recipe of recipes ?? []) {
    if (!isAutomaticSmeltRecipe(recipe)) continue;
    const inputs = [...new Set((recipe.inputs ?? []).map(normalizeItemName).filter(Boolean))];
    const station = truthyString(recipe.station, 'furnace');
    const nearestFurnace = furnaces.find((f) => truthyString(f.name, 'furnace') === station) ?? null;
    const count = Math.ceil(desiredCount / Math.max(1, Number(recipe.resultCount) || 1));
    for (const input of inputs) {
      // Never combine different smelting inputs in the same slot, or
      // count the same log as both input and fuel.
      const inv = cloneCounts(inventory);
      const containers = cloneContainers(entries);
      const take: ContainerMaterialUse[] = [];
      const { remaining } = allocateMaterial([input], count, inv, containers, take);
      const fuel = chooseFuel(count, inv, containers);
      if (fuel) allocateMaterial([fuel.fuel], fuel.fuelCount, inv, containers, take);
      options.push({
        station,
        inputs,
        input,
        count,
        ...(fuel ? { fuel: fuel.fuel, fuelCount: fuel.fuelCount } : {}),
        hasEnoughInput: remaining === 0,
        inputMissing: remaining,
        hasFuel: fuel !== null,
        hasNearbyFurnace: nearestFurnace !== null,
        nearestFurnace,
        withdrawPlan: groupWithdrawals(take),
      });
    }
  }
  const ready = (option: SmeltingOption): boolean =>
    option.hasEnoughInput && option.hasFuel && option.hasNearbyFurnace;
  options.sort((a, b): number =>
    Number(ready(b)) - Number(ready(a))
    || a.inputMissing - b.inputMissing
    || Number(b.hasFuel) - Number(a.hasFuel)
    || a.withdrawPlan.length - b.withdrawPlan.length
    || (a.nearestFurnace?.distance ?? Infinity) - (b.nearestFurnace?.distance ?? Infinity));
  return options[0] ?? null;
}

/**
 * Build a complete acquisition & crafting decision plan for acquiring `count`
 * additional units of `item` (delta semantics). Existing inventory does not
 * suppress the plan: asking for 64 planks while holding 128 planks still plans
 * and executes crafting 64 more instead of returning already_have.
 */
export async function buildAcquirePlan(input: BuildAcquirePlanInput): Promise<AcquirePlan> {
  const targetItem = normalizeItemName(input.item);
  const desiredCount = Math.max(1, Math.floor((input.count ?? 1) || 1));
  const inv = cloneCounts(input.inventoryCounts);
  const alreadyInInventory = inv[targetItem] ?? 0;
  const containerEntries = input.containerEntries ?? [];
  const unindexedContainers = input.unindexedContainers ?? [];
  const craftingRecipes = input.craftingRecipes ?? [];
  const smeltingRecipes = input.smeltingRecipes ?? [];
  const nearbyWorkstations = input.nearbyWorkstations ?? {};
  const allowSubCraft = input.allowSubCraft === undefined ? true : Boolean(input.allowSubCraft);
  const allowPlaceCraftingTable = input.allowPlaceCraftingTable === undefined
    ? true
    : Boolean(input.allowPlaceCraftingTable);
  const subRecipesMap = input.subRecipesMap ?? null;

  // 1) Ready-made items in known nearby containers
  const readyMatches: ReadyContainerMatch[] = [];
  let readyTotalInContainers = 0;
  for (const c of containerEntries) {
    const have = c.counts?.[targetItem] ?? 0;
    if (have > 0) {
      readyTotalInContainers += have;
      readyMatches.push({
        pos: c.pos,
        block: c.block,
        title: truthyTextOrNull(c.title),
        count: have,
        distance: c.distance ?? null,
        lastInspectedAt: truthyTimestampOrNull(c.lastInspectedAt),
      });
    }
  }
  readyMatches.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));

  // 2) Crafting table & furnace availability
  const nearestCraftingTable = nearbyWorkstations.craftingTable ?? null;
  const hasCraftingTableInInventory = (inv['crafting_table'] ?? 0) > 0;
  const nearestFurnace = nearbyWorkstations.furnace ?? null;

  // 3) Evaluate all crafting recipes (with dynamic modded planks/logs support)
  const {
    subRecipes: dynSubRecipes,
    planks: allPlanks,
    logs: allLogs,
  } = buildDynamicSubRecipes(subRecipesMap, inv, containerEntries);
  const resolver = allowSubCraft && input.recipeProvider !== undefined
    ? new RealSubRecipeResolver(input.recipeProvider, nearestCraftingTable !== null || (allowPlaceCraftingTable && hasCraftingTableInInventory))
    : undefined;
  const sharedBudget = { remaining: MAX_SUB_CRAFT_TRIALS, limited: false };
  const exactRoot = craftingRecipes.some((recipe) => recipe.id?.startsWith('mineflayer:') === true || recipe.id?.startsWith('modded:') === true);
  const prioritized = input.recipeIndex ?? input.prioritizeRecipeIndex;
  const order = craftingRecipes.map((rawRecipe,index)=>({rawRecipe,index}));
  if (prioritized !== undefined) order.sort((a,b)=>Number(b.index===prioritized)-Number(a.index===prioritized));
  const evaluatedRecipes: EvaluatedRecipe[] = [];
  for (const {rawRecipe,index} of order) {
    const recipe=expandRecipeWoodChoices(rawRecipe,allPlanks,allLogs);
    const isReal=recipe.id?.startsWith('mineflayer:')===true || recipe.id?.startsWith('modded:')===true;
    evaluatedRecipes.push({recipeIndex:index,...await evaluateOneRecipe({
      recipe,desiredCount,inventoryCounts:inv,containerEntries,
      allowSubCraft:allowSubCraft && !recipe.processing && (resolver === undefined || !exactRoot || isReal)
        && (input.recipeIndex===undefined || input.recipeIndex===index),
      subRecipesMap:dynSubRecipes,realResolver:isReal ? resolver : undefined,sharedBudget,
    })});
  }

  const ready = (recipe: EvaluatedRecipe): boolean =>
    !recipe.processing
    && recipe.canCraftWithContainers
    && (!recipe.requiresTable
      || nearestCraftingTable !== null
      || (allowPlaceCraftingTable && hasCraftingTableInInventory));
  const excessOutput = (recipe: EvaluatedRecipe): number => Math.max(0, recipe.willProduce - desiredCount);
  const heavyOverproduction = (recipe: EvaluatedRecipe): boolean =>
    recipe.willProduce > desiredCount && excessOutput(recipe) >= desiredCount;
  evaluatedRecipes.sort((a, b): number => {
    if (ready(a) !== ready(b)) return ready(a) ? -1 : 1;
    if (a.canCraftFromInventory !== b.canCraftFromInventory) return a.canCraftFromInventory ? -1 : 1;
    if (a.canCraftWithContainers !== b.canCraftWithContainers) return a.canCraftWithContainers ? -1 : 1;
    const missA = a.missingMaterials.reduce((sum, m) => sum + m.missing, 0);
    const missB = b.missingMaterials.reduce((sum, m) => sum + m.missing, 0);
    if (missA !== missB) return missA - missB;
    if (a.withdrawPlan.length !== b.withdrawPlan.length) return a.withdrawPlan.length - b.withdrawPlan.length;
    // Avoid picking bulk shortcut recipes (e.g. Quark 2 logs -> 16 sticks) when only a few items
    // were requested and a low-waste recipe (e.g. 1 log -> 4 planks -> 4 sticks) is available.
    const heavyA = heavyOverproduction(a);
    const heavyB = heavyOverproduction(b);
    if (heavyA !== heavyB) return heavyA ? 1 : -1;
    const wasteDiff = excessOutput(a) - excessOutput(b);
    if (wasteDiff !== 0) return wasteDiff;
    return a.subCraftSteps.reduce((sum,step)=>sum+step.craftOps,0) - b.subCraftSteps.reduce((sum,step)=>sum+step.craftOps,0)
      || a.subCraftSteps.length - b.subCraftSteps.length
      || Number(a.requiresTable) - Number(b.requiresTable) || a.recipeIndex - b.recipeIndex;
  });

  if (resolver?.limited || sharedBudget.limited) {
    for (let i=0; i<evaluatedRecipes.length; i++) {
      const row=evaluatedRecipes[i];
      if(row && row.missingMaterials.length>0) evaluatedRecipes[i]={...row,subCraftSearchLimited:true};
    }
  }
  const bestRecipe = input.recipeIndex === undefined
    ? evaluatedRecipes[0] ?? null
    : evaluatedRecipes.find((entry) => entry.recipeIndex === input.recipeIndex) ?? null;
  const combination = input.recipeIndex === undefined && input.allowDirectCombination !== false
    ? findDirectCombination(craftingRecipes, targetItem, desiredCount, inv, nearestCraftingTable !== null,
      evaluatedRecipes.filter((entry) => ready(entry) && entry.canCraftFromInventory && entry.subCraftSteps.length === 0))
    : { plan: null, searchLimited: false };
  const combinationPlan = combination.plan;

  // 4) Evaluate smelting availability
  const smeltPlan = evaluateSmelting(
    smeltingRecipes,
    desiredCount,
    inv,
    containerEntries,
    nearbyWorkstations.furnaces ?? (nearestFurnace ? [nearestFurnace] : []),
  );

  // 5) Build structured actionable options for the AI. `count` is the
  // incremental quantity to acquire in this request, so a stocked inventory
  // does not short-circuit the plan with "already_have".
  const options: AcquireOption[] = [];

  if (readyTotalInContainers > 0) {
    const nearestReady = readyMatches[0];
    if (nearestReady) {
      const takeCount = Math.min(desiredCount, readyTotalInContainers);
      options.push({
        id: 'take_ready',
        label: `Take ready-made ${targetItem} (${takeCount}/${desiredCount}) from nearby chest`,
        feasible: true,
        partial: readyTotalInContainers < desiredCount,
        summary: `Found ${readyTotalInContainers}x ready ${targetItem} across ${readyMatches.length} chest(s); nearest at (${nearestReady.pos.x},${nearestReady.pos.y},${nearestReady.pos.z}).`,
        suggestedCall: {
          tool: 'mc_craft',
          args: { item: targetItem, count: takeCount, mode: 'execute', strategy: 'take_ready' },
        },
      });
    }
  }

  if (bestRecipe?.processing) {
    const station = truthyString(bestRecipe.station, 'machine');
    options.push({
      id: 'processing',
      feasible: false,
      station,
      label: 'Use ' + station,
      summary: 'Machine processing required. Inspect the station and mod guide before handling ingredients.',
    });
  }
  if (combinationPlan !== null) {
    options.push({
      id: 'craft_direct',
      label: `Combine ${combinationPlan.steps.length} stocked recipes to craft ${desiredCount}x ${targetItem}`,
      feasible: true,
      summary: `Inventory-only shared allocation: ${combinationPlan.craftOps} operation(s), producing ${combinationPlan.willProduce}x ${targetItem}.`,
      suggestedCall: {
        tool: 'mc_craft',
        args: { item: targetItem, count: desiredCount, mode: 'execute', strategy: 'craft_direct' },
      },
    });
  } else if (bestRecipe?.canCraftFromInventory && !bestRecipe.processing) {
    const tableReady = ready(bestRecipe);
    const summary = bestRecipe.requiresTable
      ? (nearestCraftingTable
          ? `All ingredients in inventory; craft at nearby crafting_table (${nearestCraftingTable.x},${nearestCraftingTable.y},${nearestCraftingTable.z}).`
          : hasCraftingTableInInventory
            ? 'All ingredients in inventory; place crafting_table from inventory and craft.'
            : 'All ingredients in inventory, but a crafting_table is required (none nearby or in inventory).')
      : 'All ingredients in inventory; craft in 2x2 inventory grid.';
    options.push({
      id: 'craft_direct',
      label: `Craft ${desiredCount}x ${targetItem} directly from inventory`,
      feasible: tableReady,
      summary,
      suggestedCall: {
        tool: 'mc_craft',
        args: {
          item: targetItem,
          count: desiredCount,
          mode: 'execute',
          strategy: 'craft_direct',
          recipeIndex: bestRecipe.recipeIndex,
        },
      },
    });
  }

  if (combinationPlan === null && bestRecipe?.canCraftWithContainers && !bestRecipe.canCraftFromInventory && !bestRecipe.processing) {
    const tableReady = ready(bestRecipe);
    const tableSuffix = bestRecipe.requiresTable
      ? (nearestCraftingTable
          ? ` and craft at crafting_table (${nearestCraftingTable.x},${nearestCraftingTable.y},${nearestCraftingTable.z})`
          : ' (needs a crafting_table)')
      : '';
    options.push({
      id: 'withdraw_and_craft',
      label: `Withdraw materials from ${bestRecipe.withdrawPlan.length} chest(s) and craft ${desiredCount}x ${targetItem}`,
      feasible: tableReady,
      summary: `Withdraw needed materials from nearby container(s)${tableSuffix}.`,
      withdrawPlan: bestRecipe.withdrawPlan,
      suggestedCall: {
        tool: 'mc_craft',
        args: {
          item: targetItem,
          count: desiredCount,
          mode: 'execute',
          strategy: 'withdraw_and_craft',
          recipeIndex: bestRecipe.recipeIndex,
        },
      },
    });
  }

  if (smeltPlan?.hasEnoughInput && smeltPlan.hasFuel) {
    const furnacePos = smeltPlan.nearestFurnace;
    const summary = smeltPlan.hasNearbyFurnace && furnacePos
      ? `Inputs and fuel available; smelt at furnace (${furnacePos.x},${furnacePos.y},${furnacePos.z}).`
      : 'Inputs and fuel available, but no nearby furnace found.';
    options.push({
      id: 'smelt',
      label: `Smelt ${desiredCount}x ${targetItem} in ${smeltPlan.station}`,
      feasible: smeltPlan.hasNearbyFurnace,
      summary,
      suggestedCall: {
        tool: 'mc_craft',
        args: { mode: 'execute', strategy: 'smelt', item: targetItem, count: desiredCount },
      },
    });
  }

  if (unindexedContainers.length > 0 && !options.some((option) => option.feasible)) {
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

  if (combinationPlan === null && bestRecipe && !bestRecipe.canCraftWithContainers) {
    const missingSummary = bestRecipe.missingMaterials.map((m) => `${m.missing}x ${m.item}`).join(', ');
    const firstMissing = bestRecipe.missingMaterials[0];
    let suggestedCall: AcquireOption['suggestedCall'] = null;
    if (firstMissing && firstMissing.gatherHint.mineBlocks.length > 0) {
      suggestedCall = {
        tool: 'mc_observe',
        args: { action: 'blocks', blockTypes: firstMissing.gatherHint.mineBlocks, radius: 16 },
      };
    }
    options.push({
      id: 'gather_missing',
      label: bestRecipe.subCraftSearchLimited
        ? `Resolve unplanned materials (${missingSummary})`
        : `Gather missing materials (${missingSummary})`,
      feasible: true,
      summary: combination.searchLimited
        ? `Direct combination search reached its bound. The selected single recipe lacks ${missingSummary}; this does not rule out another combination.`
        : bestRecipe.subCraftSearchLimited
          ? `Could not plan ${missingSummary} within the sub-craft search bounds. A different recipe or explicit intermediate craft may be feasible.`
          : `Missing ${missingSummary}. Follow gatherHints (mine / smelt / collect) then re-run mc_craft.`,
      missingMaterials: bestRecipe.missingMaterials,
      suggestedCall,
    });
  }

  options.push({
    id: 'cancel',
    label: `Cancel acquiring ${targetItem}`,
    feasible: true,
    summary: 'Do nothing and keep current state.',
    suggestedCall: null,
  });

  const recommended = input.recipeIndex !== undefined
    ? options.find((option) => option.feasible && (option.id === 'craft_direct' || option.id === 'withdraw_and_craft'))?.id
      ?? options.find((option) => option.id === 'gather_missing')?.id ?? 'cancel'
    : options.find(
      (option) => option.feasible && !option.partial && option.id !== 'cancel' && option.id !== 'gather_missing',
    )?.id ?? options.find((option) => option.feasible && option.id !== 'cancel')?.id ?? 'cancel';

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
      knownCount: containerEntries.length,
      unindexedCount: unindexedContainers.length,
      unindexedPositions: unindexedContainers.slice(0, 12),
      readyTotalCount: readyTotalInContainers,
      readyMatches,
    },
    workstations: {
      nearestCraftingTable,
      hasCraftingTableInInventory,
      nearestFurnace,
    },
    bestRecipe,
    ...(combinationPlan === null ? {} : { combinationPlan }),
    ...(combination.searchLimited ? { combinationSearchLimited: true } : {}),
    recipes: bestRecipe !== null && !evaluatedRecipes.slice(0, 5).includes(bestRecipe)
      ? [...evaluatedRecipes.slice(0, 4), bestRecipe]
      : evaluatedRecipes.slice(0, 5),
    smeltPlan,
    recommendedOption: recommended,
    options,
  };
}
