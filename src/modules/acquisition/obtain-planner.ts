/**
 * Recursive Multi-Step Tech-Tree Obtain Planner (`buildObtainPlan`).
 *
 * Given any target item (e.g. "furnace", "iron_pickaxe", "golden_apple",
 * "torch"), recursively resolves inventory stock, nearby/remembered chest
 * stock (withdrawals), crafting-table prerequisites, tool tiers for mining,
 * sub-crafting (logs -> planks -> sticks -> tools) and smelting chains.
 *
 * The planner is pure apart from the optional async `recipeProvider`; it
 * never touches a backend or session directly.
 */
import {
  chooseFuel,
  getDynamicModdedLogs,
  getDynamicModdedPlanks,
  normalizeItemName,
  smeltingRecipesFor,
} from '../knowledge/index.ts';
import { isAutomaticSmeltRecipe } from './smelt-plan.ts';
import type {
  ContainerEntry,
  CountMap,
  CraftingRecipe,
  NearbyWorkstations,
  RecipeIngredient,
  RecipeLookup,
  SmeltingRecipeInput,
  Vec3,
  WorkstationRef,
} from './types.ts';

export type ObtainRecipeProvider = (
  itemName: string,
) => RecipeLookup | null | undefined | Promise<RecipeLookup | null | undefined>;

export interface BuildObtainPlanInput {
  readonly item?: string | null | undefined;
  readonly count?: number | null | undefined;
  readonly inventoryCounts?: CountMap | null | undefined;
  readonly containerEntries?: readonly ContainerEntry[] | null | undefined;
  readonly nearbyWorkstations?: NearbyWorkstations | null | undefined;
  readonly recipeProvider?: ObtainRecipeProvider | null | undefined;
  readonly maxDepth?: number | null | undefined;
}

export interface ObtainStep {
  readonly id: string;
  readonly label: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export type ObtainBlockerReason = 'MAX_DEPTH' | 'CYCLE' | 'PROCESSING_REQUIRED' | 'NO_SOURCE';

export interface ObtainBlocker {
  readonly item: string;
  readonly reason: ObtainBlockerReason;
  readonly message: string;
  readonly stations?: string[];
  readonly recipes?: readonly (string | null | undefined)[];
}

export interface ObtainPlan {
  readonly ok: boolean;
  readonly mode: 'plan';
  readonly item: string;
  readonly requestedCount: number;
  readonly alreadyHave: boolean;
  readonly feasible: boolean;
  readonly stepCount: number;
  readonly steps: ObtainStep[];
  readonly blockers: ObtainBlocker[];
  readonly summary: string;
}

const VANILLA_LOG_TYPES: readonly string[] = [
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
];
const VANILLA_PLANK_TYPES: readonly string[] = [
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
  'dark_oak_planks', 'mangrove_planks', 'cherry_planks',
];

const PICKAXE_TIERS: readonly string[] = [
  'wooden_pickaxe', 'golden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe',
];

/** Minimum pickaxe tier needed to harvest drops from a block. */
const BLOCK_MIN_PICKAXE: Readonly<Record<string, string>> = {
  stone: 'wooden_pickaxe',
  cobblestone: 'wooden_pickaxe',
  deepslate: 'wooden_pickaxe',
  cobbled_deepslate: 'wooden_pickaxe',
  coal_ore: 'wooden_pickaxe',
  deepslate_coal_ore: 'wooden_pickaxe',
  iron_ore: 'stone_pickaxe',
  deepslate_iron_ore: 'stone_pickaxe',
  copper_ore: 'stone_pickaxe',
  deepslate_copper_ore: 'stone_pickaxe',
  lapis_ore: 'stone_pickaxe',
  deepslate_lapis_ore: 'stone_pickaxe',
  gold_ore: 'iron_pickaxe',
  deepslate_gold_ore: 'iron_pickaxe',
  diamond_ore: 'iron_pickaxe',
  deepslate_diamond_ore: 'iron_pickaxe',
  redstone_ore: 'iron_pickaxe',
  deepslate_redstone_ore: 'iron_pickaxe',
  emerald_ore: 'iron_pickaxe',
  deepslate_emerald_ore: 'iron_pickaxe',
  obsidian: 'diamond_pickaxe',
  ancient_debris: 'diamond_pickaxe',
};

/** Raw item -> mineable block sources. */
const MINE_SOURCES: Readonly<Record<string, readonly string[]>> = {
  cobblestone: ['stone', 'cobblestone'],
  cobbled_deepslate: ['deepslate', 'cobbled_deepslate'],
  stone: ['stone'],
  coal: ['coal_ore', 'deepslate_coal_ore'],
  raw_iron: ['iron_ore', 'deepslate_iron_ore'],
  raw_gold: ['gold_ore', 'deepslate_gold_ore'],
  raw_copper: ['copper_ore', 'deepslate_copper_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  lapis_lazuli: ['lapis_ore', 'deepslate_lapis_ore'],
  sand: ['sand', 'red_sand'],
  dirt: ['dirt', 'grass_block'],
  gravel: ['gravel'],
  oak_log: ['oak_log'],
  spruce_log: ['spruce_log'],
  birch_log: ['birch_log'],
  jungle_log: ['jungle_log'],
  acacia_log: ['acacia_log'],
  dark_oak_log: ['dark_oak_log'],
  mangrove_log: ['mangrove_log'],
  cherry_log: ['cherry_log'],
  any_log: VANILLA_LOG_TYPES,
  apple: ['oak_leaves', 'dark_oak_leaves'],
};

interface BuiltinRecipeBody {
  readonly resultCount: number;
  readonly requiresTable: boolean;
  readonly ingredients: readonly RecipeIngredient[];
}

/** Built-in survival tech-tree crafting recipes used as fallback or for generic wood choices. */
const BUILTIN_RECIPES: Readonly<Record<string, BuiltinRecipeBody>> = {
  oak_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['oak_log'], count: 1 }] },
  spruce_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['spruce_log'], count: 1 }] },
  birch_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['birch_log'], count: 1 }] },
  jungle_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['jungle_log'], count: 1 }] },
  acacia_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['acacia_log'], count: 1 }] },
  dark_oak_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['dark_oak_log'], count: 1 }] },
  mangrove_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['mangrove_log'], count: 1 }] },
  cherry_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: ['cherry_log'], count: 1 }] },
  any_planks: { resultCount: 4, requiresTable: false, ingredients: [{ choices: VANILLA_LOG_TYPES, count: 1 }] },
  stick: { resultCount: 4, requiresTable: false, ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 2 }] },
  crafting_table: { resultCount: 1, requiresTable: false, ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 4 }] },
  chest: { resultCount: 1, requiresTable: true, ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 8 }] },
  furnace: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['cobblestone', 'cobbled_deepslate'], count: 8 }],
  },
  torch: {
    resultCount: 4,
    requiresTable: false,
    ingredients: [{ choices: ['coal', 'charcoal'], count: 1 }, { choices: ['stick'], count: 1 }],
  },
  wooden_pickaxe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 3 }, { choices: ['stick'], count: 2 }],
  },
  stone_pickaxe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['cobblestone', 'cobbled_deepslate'], count: 3 }, { choices: ['stick'], count: 2 }],
  },
  iron_pickaxe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['iron_ingot'], count: 3 }, { choices: ['stick'], count: 2 }],
  },
  diamond_pickaxe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['diamond'], count: 3 }, { choices: ['stick'], count: 2 }],
  },
  wooden_sword: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 2 }, { choices: ['stick'], count: 1 }],
  },
  stone_sword: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['cobblestone', 'cobbled_deepslate'], count: 2 }, { choices: ['stick'], count: 1 }],
  },
  iron_sword: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['iron_ingot'], count: 2 }, { choices: ['stick'], count: 1 }],
  },
  wooden_axe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 3 }, { choices: ['stick'], count: 2 }],
  },
  stone_axe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['cobblestone', 'cobbled_deepslate'], count: 3 }, { choices: ['stick'], count: 2 }],
  },
  iron_axe: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['iron_ingot'], count: 3 }, { choices: ['stick'], count: 2 }],
  },
  golden_apple: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: ['apple'], count: 1 }, { choices: ['gold_ingot'], count: 8 }],
  },
  iron_helmet: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_ingot'], count: 5 }] },
  iron_chestplate: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_ingot'], count: 8 }] },
  iron_leggings: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_ingot'], count: 7 }] },
  iron_boots: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_ingot'], count: 4 }] },
  bucket: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['iron_ingot'], count: 3 }] },
  shield: {
    resultCount: 1,
    requiresTable: true,
    ingredients: [{ choices: VANILLA_PLANK_TYPES, count: 6 }, { choices: ['iron_ingot'], count: 1 }],
  },
  bread: { resultCount: 1, requiresTable: true, ingredients: [{ choices: ['wheat'], count: 3 }] },
};

interface ObtainContainer {
  readonly pos: Vec3;
  readonly block: string;
  readonly distance: number | null;
  counts: Record<string, number>;
}

interface ResolvedRecipes {
  readonly crafting: CraftingRecipe[];
  readonly smelting?: readonly SmeltingRecipeInput[] | null | undefined;
}

interface SmeltChoice {
  readonly input: string;
  readonly station: string;
  readonly existing: WorkstationRef | undefined;
  readonly count: number;
  readonly missing: number;
}

function firstNonEmpty(value: string | null | undefined, fallback: string): string {
  if (value) return value;
  return fallback;
}

function resolveWoodLists(
  inv: CountMap,
  containers: readonly ObtainContainer[],
): { readonly LOG_TYPES: string[]; readonly PLANK_TYPES: string[] } {
  const logs = new Set<string>([...VANILLA_LOG_TYPES, ...getDynamicModdedLogs()]);
  const planks = new Set<string>([...VANILLA_PLANK_TYPES, ...getDynamicModdedPlanks()]);
  const scan = (counts: CountMap | null | undefined): void => {
    for (const raw of Object.keys(counts ?? {})) {
      const n = normalizeItemName(raw);
      if (n.endsWith('_planks')) planks.add(n);
      if (n.endsWith('_log') || n.endsWith('_stem')) logs.add(n);
    }
  };
  scan(inv);
  for (const c of containers) scan(c.counts);
  return { LOG_TYPES: [...logs], PLANK_TYPES: [...planks] };
}

function tierIndex(pickaxe: string): number {
  return PICKAXE_TIERS.indexOf(normalizeItemName(pickaxe));
}

function hasPickaxeOfTier(inv: Record<string, number>, minTier: string): boolean {
  const minIdx = tierIndex(minTier);
  if (minIdx < 0) return true;
  for (const name of PICKAXE_TIERS.slice(minIdx)) {
    if ((inv[name] ?? 0) > 0) return true;
  }
  return false;
}

function findPickaxeInContainers(
  containers: readonly ObtainContainer[],
  minTier: string,
): { readonly container: ObtainContainer; readonly item: string } | null {
  const minIdx = tierIndex(minTier);
  if (minIdx < 0) return null;
  for (let i = PICKAXE_TIERS.length - 1; i >= minIdx; i--) {
    const name = PICKAXE_TIERS[i];
    if (name === undefined) continue;
    for (const c of containers) {
      if ((c.counts[name] ?? 0) > 0) return { container: c, item: name };
    }
  }
  return null;
}

export async function buildObtainPlan(input: BuildObtainPlanInput = {}): Promise<ObtainPlan> {
  const targetItem = normalizeItemName(input.item);
  const targetCount = Math.max(1, Math.floor((input.count ?? 1) || 1));

  // Working simulation state so earlier steps' produced items are accounted for in later steps
  const inv: Record<string, number> = {};
  for (const [key, value] of Object.entries(input.inventoryCounts ?? {})) {
    const n = Number(value) || 0;
    if (n > 0) inv[normalizeItemName(key)] = n;
  }
  const containers: ObtainContainer[] = (input.containerEntries ?? []).map((c) => ({
    pos: { x: Math.floor(c.pos.x), y: Math.floor(c.pos.y), z: Math.floor(c.pos.z) },
    block: normalizeItemName(firstNonEmpty(c.block, 'chest')),
    distance: c.distance ?? null,
    counts: Object.fromEntries(
      Object.entries(c.counts ?? {}).map(([k, v]) => [normalizeItemName(k), Number(v) || 0]),
    ),
  }));

  const nearbyWorkstations = input.nearbyWorkstations ?? {};
  let hasTableNearby = Boolean(nearbyWorkstations.craftingTable);
  const stations = nearbyWorkstations.furnaces ?? (nearbyWorkstations.furnace ? [nearbyWorkstations.furnace] : []);
  let hasFurnaceNearby = stations.some((f) => firstNonEmpty(f.name, 'furnace') === 'furnace');
  const steps: ObtainStep[] = [];
  const blockers: ObtainBlocker[] = [];
  let stepSeq = 0;
  let alternativesLeft = 256;
  const maxDepth = input.maxDepth ?? 12;
  const provider = input.recipeProvider ?? null;

  const pushStep = (label: string, tool: string, args: Readonly<Record<string, unknown>>): string => {
    const id = `obtain_${++stepSeq}_${tool}`;
    steps.push({ id, label, tool, args });
    return id;
  };

  // Dynamic wood lists include modded planks/logs from compat-mod + anything held in inventory/chests!
  const { LOG_TYPES: dynamicLogs, PLANK_TYPES: dynamicPlanks } = resolveWoodLists(inv, containers);

  function expandWoodChoices(recipe: CraftingRecipe): CraftingRecipe {
    if (!recipe.ingredients) return recipe;
    return {
      ...recipe,
      ingredients: recipe.ingredients.map((ing): RecipeIngredient => {
        const ch = (ing.choices ?? []).map(normalizeItemName);
        if (ch.includes('oak_planks') && ch.includes('spruce_planks')) {
          return { ...ing, choices: [...new Set([...ch, ...dynamicPlanks])] };
        }
        if (ch.includes('oak_log') && ch.includes('spruce_log')) {
          return { ...ing, choices: [...new Set([...ch, ...dynamicLogs])] };
        }
        return ing;
      }),
    };
  }

  // Per-plan only: rollback can revisit the same ingredient many times, but
  // a new server or a new request must always read its own live registry.
  const recipes = new Map<string, ResolvedRecipes>();
  async function lookupRecipe(rawName: string): Promise<ResolvedRecipes> {
    const norm = normalizeItemName(rawName);
    const cached = recipes.get(norm);
    if (cached) return cached;
    if (provider) {
      try {
        const res = await provider(norm);
        if (res && ((res.crafting?.length ?? 0) > 0 || (res.smelting?.length ?? 0) > 0)) {
          const liveCrafting = (res.crafting ?? []).map(expandWoodChoices);
          // Keep a generic survival recipe beside server-provided variants.
          // Dynamic registries often expose one wood species first, while the
          // world may only contain another species. The generic recipe lets
          // planning choose a locally available log or plank family.
          const builtinBody = BUILTIN_RECIPES[norm];
          const builtin = builtinBody
            ? [expandWoodChoices({ result: norm, ...builtinBody })]
            : [];
          const enriched: ResolvedRecipes = { ...res, crafting: [...liveCrafting, ...builtin] };
          recipes.set(norm, enriched);
          return enriched;
        }
      } catch {
        /* fallback to built-in */
      }
    }
    const crafting: CraftingRecipe[] = [];
    const builtinBody = BUILTIN_RECIPES[norm];
    if (builtinBody) {
      crafting.push(expandWoodChoices({ result: norm, ...builtinBody }));
    } else if (norm.endsWith('_planks')) {
      const log = norm === 'crimson_planks'
        ? 'crimson_stem'
        : norm === 'warped_planks'
          ? 'warped_stem'
          : norm === 'bamboo_planks'
            ? 'bamboo_block'
            : norm.replace(/_planks$/, '_log');
      crafting.push({
        result: norm,
        resultCount: 4,
        requiresTable: false,
        ingredients: [{ choices: [log], count: 1 }],
      });
    }
    const smelting = smeltingRecipesFor(norm);
    const fallback: ResolvedRecipes = { crafting, smelting };
    recipes.set(norm, fallback);
    return fallback;
  }

  async function ensureCraftingTable(visiting: ReadonlySet<string>, depth: number): Promise<boolean> {
    if (hasTableNearby) return true;
    if ((inv['crafting_table'] ?? 0) > 0) {
      hasTableNearby = true;
      return true;
    }
    // Check chests for crafting_table
    for (const c of containers) {
      const have = c.counts['crafting_table'] ?? 0;
      if (have > 0) {
        c.counts['crafting_table'] = have - 1;
        inv['crafting_table'] = (inv['crafting_table'] ?? 0) + 1;
        pushStep('Withdraw crafting_table from nearby chest', 'container', {
          action: 'withdraw',
          x: c.pos.x,
          y: c.pos.y,
          z: c.pos.z,
          item: 'crafting_table',
          count: 1,
        });
        hasTableNearby = true;
        return true;
      }
    }
    // Recursively craft a crafting_table
    const ok = await acquire('crafting_table', 1, visiting, depth + 1);
    if (ok) hasTableNearby = true;
    return ok;
  }

  async function ensurePickaxe(minTier: string | null, visiting: ReadonlySet<string>, depth: number): Promise<boolean> {
    if (!minTier) return true;
    if (hasPickaxeOfTier(inv, minTier)) return true;
    const fromChest = findPickaxeInContainers(containers, minTier);
    if (fromChest) {
      const have = fromChest.container.counts[fromChest.item] ?? 0;
      fromChest.container.counts[fromChest.item] = have - 1;
      inv[fromChest.item] = (inv[fromChest.item] ?? 0) + 1;
      pushStep(`Withdraw ${fromChest.item} from chest`, 'container', {
        action: 'withdraw',
        x: fromChest.container.pos.x,
        y: fromChest.container.pos.y,
        z: fromChest.container.pos.z,
        item: fromChest.item,
        count: 1,
      });
      return true;
    }
    return acquire(minTier, 1, visiting, depth + 1);
  }

  // Recipe and tag alternatives share one reversible simulation. Snapshot
  // quantities, not registry data, and bound the number of speculative paths.
  function checkpoint(): () => void {
    const before = { ...inv };
    const counts = containers.map((c) => ({ ...c.counts }));
    const mark = { steps: steps.length, stepSeq, blockers: blockers.length, hasTableNearby, hasFurnaceNearby };
    return (): void => {
      for (const key of Object.keys(inv)) Reflect.deleteProperty(inv, key);
      Object.assign(inv, before);
      containers.forEach((c, i) => {
        const saved = counts[i];
        if (saved !== undefined) c.counts = saved;
      });
      steps.length = mark.steps;
      blockers.length = mark.blockers;
      stepSeq = mark.stepSeq;
      hasTableNearby = mark.hasTableNearby;
      hasFurnaceNearby = mark.hasFurnaceNearby;
    };
  }

  async function acquireChoice(
    choices: readonly string[],
    need: number,
    visiting: ReadonlySet<string>,
    depth: number,
  ): Promise<boolean> {
    // 1) Spend from inventory across any acceptable choice
    let remaining = need;
    for (const ch of choices) {
      if (remaining <= 0) break;
      const have = inv[ch] ?? 0;
      if (have > 0) {
        const take = Math.min(have, remaining);
        inv[ch] = have - take;
        remaining -= take;
      }
    }
    if (remaining <= 0) return true;

    // 2) Spend from nearby chests across any acceptable choice
    for (const c of containers) {
      if (remaining <= 0) break;
      for (const ch of choices) {
        if (remaining <= 0) break;
        const have = c.counts[ch] ?? 0;
        if (have > 0) {
          const take = Math.min(have, remaining);
          c.counts[ch] = have - take;
          pushStep(`Withdraw ${take}x ${ch} from ${c.block} (${c.pos.x},${c.pos.y},${c.pos.z})`, 'container', {
            action: 'withdraw',
            x: c.pos.x,
            y: c.pos.y,
            z: c.pos.z,
            item: ch,
            count: take,
          });
          remaining -= take;
        }
      }
    }
    if (remaining <= 0) return true;

    // A mod tag can put an expensive intermediate before a simple material
    // whose precursors we already have. Don't commit to the first registry id.
    const priority = (name: string): number => {
      if (name.endsWith('_planks')) {
        const log = name.replace(/_planks$/, '_log');
        if ((inv[log] ?? 0) > 0 || containers.some((c) => (c.counts[log] ?? 0) > 0)) return 0;
      }
      return Object.hasOwn(BUILTIN_RECIPES, name) ? 1 : 2;
    };
    const candidates = [...new Set(choices)].sort((a, b) => priority(a) - priority(b));
    for (const [index, chosen] of candidates.entries()) {
      if (index > 0 && alternativesLeft-- <= 0) break;
      const undo = checkpoint();
      if (await acquire(chosen, remaining, visiting, depth)) {
        inv[chosen] = Math.max(0, (inv[chosen] ?? 0) - remaining);
        return true;
      }
      undo();
    }
    return false;
  }

  async function acquire(
    rawName: string,
    need: number,
    visiting: ReadonlySet<string>,
    depth: number,
  ): Promise<boolean> {
    const name = normalizeItemName(rawName);
    if (depth > maxDepth) {
      blockers.push({ item: name, reason: 'MAX_DEPTH', message: `Dependency depth exceeded while planning ${name}` });
      return false;
    }
    if (visiting.has(name)) {
      blockers.push({ item: name, reason: 'CYCLE', message: `Cyclic dependency detected for ${name}` });
      return false;
    }

    // Check existing inventory
    let remaining = need;
    const haveInv = inv[name] ?? 0;
    if (haveInv >= remaining) return true;
    remaining -= haveInv;

    // Check nearby chests for ready items
    for (const c of containers) {
      if (remaining <= 0) break;
      const have = c.counts[name] ?? 0;
      if (have > 0) {
        const take = Math.min(have, remaining);
        c.counts[name] = have - take;
        inv[name] = (inv[name] ?? 0) + take;
        pushStep(`Take ready ${take}x ${name} from ${c.block} (${c.pos.x},${c.pos.y},${c.pos.z})`, 'container', {
          action: 'withdraw',
          x: c.pos.x,
          y: c.pos.y,
          z: c.pos.z,
          item: name,
          count: take,
        });
        remaining -= take;
      }
    }
    if (remaining <= 0) return true;

    const nextVisiting = new Set(visiting);
    nextVisiting.add(name);

    // 1) Is it directly mineable? (e.g. logs, cobblestone, coal, raw_iron, raw_gold)
    const explicitMine = MINE_SOURCES[name];
    const mineBlocks = explicitMine ?? (name.endsWith('_log') ? [name] : null);
    if (mineBlocks && mineBlocks.length > 0) {
      const firstBlock = mineBlocks[0];
      const minPick = firstBlock !== undefined ? (BLOCK_MIN_PICKAXE[firstBlock] ?? null) : null;
      if (minPick) {
        const hasTool = await ensurePickaxe(minPick, nextVisiting, depth + 1);
        if (!hasTool) return false;
      }
      const onlyBlock = mineBlocks.length === 1 ? mineBlocks[0] : undefined;
      pushStep(`Mine ${remaining}x ${mineBlocks.join('/')} for ${name}`, 'mine', {
        block: onlyBlock ?? [...mineBlocks],
        count: remaining,
        countMode: 'delta',
        radius: 32,
        collect: true,
      });
      inv[name] = (inv[name] ?? 0) + remaining;
      return true;
    }

    // 2) Try crafting recipes (score by existing inventory/chest match first, try alternatives with rollback)
    const rec = await lookupRecipe(name);
    if (rec.crafting.length > 0) {
      const scoreRecipe = (recipe: CraftingRecipe): number => {
        let score = (recipe.requiresTable ? 10 : 0) + (recipe.ingredients?.length ?? 0);
        for (const ing of recipe.ingredients ?? []) {
          const choices = (ing.choices ?? []).map(normalizeItemName);
          const inInv = choices.some((choice) => (inv[choice] ?? 0) > 0);
          const inChest = choices.some((choice) => containers.some((ct) => (ct.counts[choice] ?? 0) > 0));
          const isCommon = choices.some((choice) =>
            choice === 'cobblestone' || choice === 'oak_planks' || choice === 'stick'
            || choice === 'iron_ingot' || choice === 'gold_ingot');
          const isRare = choices.some((choice) =>
            choice === 'blackstone' || choice === 'cobbled_deepslate'
            || choice.startsWith('warped_') || choice.startsWith('crimson_'));
          if (inInv) score -= 20;
          else if (inChest) score -= 10;
          if (isCommon) score -= 5;
          if (isRare) score += 25;
        }
        return score;
      };
      const ranked = rec.crafting
        .filter((recipe) => !recipe.processing)
        .map((recipe) => ({ recipe, score: scoreRecipe(recipe) }))
        .sort((a, b) => a.score - b.score)
        .map((entry) => entry.recipe);

      for (const [index, chosenRecipe] of ranked.entries()) {
        if (index > 0 && alternativesLeft-- <= 0) break;
        const recipeIngredients = chosenRecipe.ingredients;
        if (!recipeIngredients?.length) continue;
        const undo = checkpoint();
        const resultCount = Math.max(1, Number(chosenRecipe.resultCount) || 1);
        const ops = Math.ceil(remaining / resultCount);
        let ok = true;

        if (chosenRecipe.requiresTable) {
          ok = await ensureCraftingTable(nextVisiting, depth + 1);
        }
        if (ok) {
          for (const ing of recipeIngredients) {
            const choices = (ing.choices ?? []).map(normalizeItemName).filter(Boolean);
            const ingNeed = (Number(ing.count) || 1) * ops;
            if (!(await acquireChoice(choices, ingNeed, nextVisiting, depth + 1))) {
              ok = false;
              break;
            }
          }
        }
        if (ok) {
          pushStep(`Craft ${ops * resultCount}x ${name}`, 'craft', {
            item: name,
            count: remaining,
            mode: 'execute',
            strategy: 'craft_direct',
            allowPlaceCraftingTable: true,
          });
          inv[name] = (inv[name] ?? 0) + ops * resultCount;
          return true;
        }
        undo();
      }
    }

    // 3) Try smelting recipes (e.g. iron_ingot, gold_ingot, glass, charcoal)
    if (rec.smelting?.length) {
      const stock = (itemName: string): number =>
        (inv[itemName] ?? 0) + containers.reduce((sum, c) => sum + (c.counts[itemName] ?? 0), 0);
      const smeltChoices: SmeltChoice[] = rec.smelting.flatMap((recipe): SmeltChoice[] => {
        if (!isAutomaticSmeltRecipe(recipe)) return [];
        const station = firstNonEmpty(recipe.station, 'furnace');
        const existing = stations.find((f) => firstNonEmpty(f.name, 'furnace') === station);
        if (!existing && station !== 'furnace') return [];
        const count = Math.ceil(remaining / Math.max(1, Number(recipe.resultCount) || 1));
        return (recipe.inputs ?? []).map(normalizeItemName).filter(Boolean).map((input) => ({
          input,
          station,
          existing,
          count,
          missing: Math.max(0, count - stock(input)),
        }));
      });
      smeltChoices.sort((a, b) => a.missing - b.missing || Number(Boolean(b.existing)) - Number(Boolean(a.existing)));
      const chosen = smeltChoices[0];
      if (chosen) {
        const { input, count, station, existing } = chosen;
        if (!existing && !hasFurnaceNearby) {
          if (!(await acquire('furnace', 1, nextVisiting, depth + 1))) return false;
          inv['furnace'] = (inv['furnace'] ?? 0) - 1;
          hasFurnaceNearby = true;
        }
        if (!(await acquireChoice([input], count, nextVisiting, depth + 1))) return false;
        const fuel = chooseFuel(count, inv, containers) ?? { fuel: 'coal', fuelCount: Math.ceil(count / 8) };
        if (!(await acquireChoice([fuel.fuel], fuel.fuelCount, nextVisiting, depth + 1))) return false;
        const start = pushStep(`Smelt ${remaining}x ${name}`, 'smelt', {
          action: 'start',
          item: name,
          input,
          count,
          fuel: fuel.fuel,
          fuelCount: fuel.fuelCount,
          allowPlaceFurnace: !existing,
          ...(existing ? { x: existing.x, y: existing.y, z: existing.z } : {}),
        });
        // mc_wait is capped per call. Keep long batches in the queue for their
        // full cooking time and collect from the actual furnace used by start.
        let wait = count * (station === 'furnace' ? 10500 : 5500);
        while (wait > 0) {
          const ms = Math.min(60000, wait);
          pushStep(`Wait for ${name} smelting`, 'wait', { ms });
          wait -= ms;
        }
        pushStep(`Collect smelted ${name}`, 'smelt', {
          action: 'collect',
          item: name,
          x: `$steps.${start}.pos.x`,
          y: `$steps.${start}.pos.y`,
          z: `$steps.${start}.pos.z`,
        });
        inv[name] = (inv[name] ?? 0) + remaining;
        return true;
      }
    }

    const processing = rec.crafting.filter((recipe) => Boolean(recipe.processing));
    if (processing.length > 0) {
      const stationList = [...new Set(processing.map((recipe) => firstNonEmpty(recipe.station, 'processing')))];
      blockers.push({
        item: name,
        reason: 'PROCESSING_REQUIRED',
        stations: stationList,
        recipes: processing.map((recipe) => recipe.id),
        message: name + ' requires machine processing: ' + stationList.join(', '),
      });
      return false;
    }
    blockers.push({
      item: name,
      reason: 'NO_SOURCE',
      message: `No known chest stock, mine source, crafting recipe, or smelting recipe for "${name}"`,
    });
    return false;
  }

  const feasible = await acquire(targetItem, targetCount, new Set<string>(), 0);
  const originalTargetCount = input.inventoryCounts?.[targetItem] ?? 0;
  const alreadyHave = originalTargetCount >= targetCount;

  return {
    ok: feasible,
    mode: 'plan',
    item: targetItem,
    requestedCount: targetCount,
    alreadyHave,
    feasible,
    stepCount: steps.length,
    steps,
    blockers,
    summary: alreadyHave
      ? `Already have ${originalTargetCount}x ${targetItem} in inventory.`
      : feasible
        ? `Planned ${steps.length} step(s) to obtain ${targetCount}x ${targetItem}: ${steps.map((s) => s.label).join(' -> ')}`
        : `Cannot fully plan ${targetCount}x ${targetItem}: ${blockers.map((b) => b.message).join('; ')}`,
  };
}
