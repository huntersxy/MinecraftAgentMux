/**
 * Shared Minecraft 1.21.1 domain knowledge used across both Mineflayer and
 * HeadlessMC backends for unified recipes, smelting, fuel, food, equipment
 * ranking, containers, and material gathering hints.
 */

export const CONTAINER_BLOCKS: readonly string[] = Object.freeze([
  'chest',
  'trapped_chest',
  'barrel',
  'shulker_box',
  'white_shulker_box',
  'orange_shulker_box',
  'magenta_shulker_box',
  'light_blue_shulker_box',
  'yellow_shulker_box',
  'lime_shulker_box',
  'pink_shulker_box',
  'gray_shulker_box',
  'light_gray_shulker_box',
  'cyan_shulker_box',
  'purple_shulker_box',
  'blue_shulker_box',
  'brown_shulker_box',
  'green_shulker_box',
  'red_shulker_box',
  'black_shulker_box',
]);

export const FURNACE_BLOCKS: readonly string[] = Object.freeze(['furnace', 'blast_furnace', 'smoker']);

export const WORKSTATION_BLOCKS: readonly string[] = Object.freeze([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'stonecutter',
  'smithing_table',
  'enchanting_table',
  'brewing_stand',
  'grindstone',
  'cartography_table',
  'loom',
]);

export const BED_BLOCKS: readonly string[] = Object.freeze([
  'white_bed', 'orange_bed', 'magenta_bed', 'light_blue_bed', 'yellow_bed',
  'lime_bed', 'pink_bed', 'gray_bed', 'light_gray_bed', 'cyan_bed',
  'purple_bed', 'blue_bed', 'brown_bed', 'green_bed', 'red_bed', 'black_bed',
]);

export const HOSTILE_MOBS: ReadonlySet<string> = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged',
  'creeper', 'spider', 'cave_spider', 'enderman', 'witch', 'slime', 'magma_cube',
  'phantom', 'blaze', 'ghast', 'hoglin', 'zoglin', 'piglin_brute', 'wither_skeleton',
  'pillager', 'vindicator', 'evoker', 'ravager', 'vex', 'guardian', 'elder_guardian',
  'shulker', 'silverfish', 'endermite', 'warden', 'breeze', 'wither', 'ender_dragon',
]);

export interface SmeltingInputRecipe {
  inputs: readonly string[];
  station: string;
  resultCount?: number;
  id?: string;
  cookingTime?: number;
  stackStateDependent?: boolean;
  stationVerified?: boolean;
  source?: 'compat-registry' | 'vanilla-static';
}

export interface SmeltingRecipe {
  result: string;
  resultCount: number;
  station: string;
  inputs: string[];
  id?: string;
  cookingTime?: number;
  stackStateDependent?: boolean;
  stationVerified?: boolean;
  source?: 'compat-registry' | 'vanilla-static';
}

/** Standard Minecraft 1.21.1 smelting/cooking recipes (output -> [{ input, station }]) */
export const SMELTING_BY_OUTPUT: Readonly<Record<string, readonly SmeltingInputRecipe[]>> = Object.freeze({
  iron_ingot: [
    { inputs: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'], station: 'furnace' },
    { inputs: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'], station: 'blast_furnace' },
  ],
  gold_ingot: [
    { inputs: ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'], station: 'furnace' },
    { inputs: ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'], station: 'blast_furnace' },
  ],
  copper_ingot: [
    { inputs: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'], station: 'furnace' },
    { inputs: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'], station: 'blast_furnace' },
  ],
  netherite_scrap: [
    { inputs: ['ancient_debris'], station: 'furnace' },
    { inputs: ['ancient_debris'], station: 'blast_furnace' },
  ],
  glass: [{ inputs: ['sand', 'red_sand'], station: 'furnace' }],
  stone: [{ inputs: ['cobblestone'], station: 'furnace' }],
  smooth_stone: [{ inputs: ['stone'], station: 'furnace' }],
  deepslate: [{ inputs: ['cobbled_deepslate'], station: 'furnace' }],
  brick: [{ inputs: ['clay_ball'], station: 'furnace' }],
  nether_brick: [{ inputs: ['netherrack'], station: 'furnace' }],
  terracotta: [{ inputs: ['clay'], station: 'furnace' }],
  charcoal: [{ inputs: ['oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'], station: 'furnace' }],
  cooked_beef: [{ inputs: ['beef'], station: 'furnace' }, { inputs: ['beef'], station: 'smoker' }],
  cooked_porkchop: [{ inputs: ['porkchop'], station: 'furnace' }, { inputs: ['porkchop'], station: 'smoker' }],
  cooked_chicken: [{ inputs: ['chicken'], station: 'furnace' }, { inputs: ['chicken'], station: 'smoker' }],
  cooked_mutton: [{ inputs: ['mutton'], station: 'furnace' }, { inputs: ['mutton'], station: 'smoker' }],
  cooked_rabbit: [{ inputs: ['rabbit'], station: 'furnace' }, { inputs: ['rabbit'], station: 'smoker' }],
  cooked_cod: [{ inputs: ['cod'], station: 'furnace' }, { inputs: ['cod'], station: 'smoker' }],
  cooked_salmon: [{ inputs: ['salmon'], station: 'furnace' }, { inputs: ['salmon'], station: 'smoker' }],
  baked_potato: [{ inputs: ['potato'], station: 'furnace' }, { inputs: ['potato'], station: 'smoker' }],
  dried_kelp: [{ inputs: ['kelp'], station: 'furnace' }, { inputs: ['kelp'], station: 'smoker' }],
  green_dye: [{ inputs: ['cactus'], station: 'furnace' }],
  lime_dye: [{ inputs: ['sea_pickle'], station: 'furnace' }],
  sponge: [{ inputs: ['wet_sponge'], station: 'furnace' }],
  iron_nugget: [{ inputs: ['iron_sword', 'iron_pickaxe', 'iron_axe', 'iron_shovel', 'iron_hoe'], station: 'furnace' }],
  gold_nugget: [{ inputs: ['golden_sword', 'golden_pickaxe', 'golden_axe', 'golden_shovel', 'golden_hoe'], station: 'furnace' }],
});

/** Fuel items ranked by items smelted per unit. */
export const FUEL_ITEMS: Readonly<Record<string, number>> = Object.freeze({
  lava_bucket: 100,
  coal_block: 80,
  dried_kelp_block: 20,
  blaze_rod: 12,
  coal: 8,
  charcoal: 8,
  oak_log: 1.5,
  spruce_log: 1.5,
  birch_log: 1.5,
  jungle_log: 1.5,
  acacia_log: 1.5,
  dark_oak_log: 1.5,
  mangrove_log: 1.5,
  cherry_log: 1.5,
  oak_planks: 1.5,
  spruce_planks: 1.5,
  birch_planks: 1.5,
  jungle_planks: 1.5,
  acacia_planks: 1.5,
  dark_oak_planks: 1.5,
  mangrove_planks: 1.5,
  cherry_planks: 1.5,
  bamboo_planks: 1.5,
  stick: 0.5,
  bamboo: 0.25,
});

export interface FuelCounts {
  counts: Readonly<Record<string, number | undefined>>;
}

export interface FuelChoice {
  fuel: string;
  fuelCount: number;
}

function countOrZero(value: number | undefined): number {
  if (value) return value;
  return 0;
}

/** A furnace has only one fuel slot. Prefer a sufficient stack from inventory
 * and avoid consuming rare long-burning fuel when a smaller stack will do. */
export function chooseFuel(
  operations: number,
  counts: Readonly<Record<string, number | undefined>>,
  containers: readonly FuelCounts[] = [],
): FuelChoice | null {
  let best: (FuelChoice & { score: number }) | null = null;
  for (const [fuel, capacity] of Object.entries(FUEL_ITEMS)) {
    const fuelCount = Math.ceil(operations / capacity);
    if (fuelCount > (fuel === 'lava_bucket' ? 1 : 64)) continue;
    const missing = Math.max(0, fuelCount - countOrZero(counts[fuel]));
    if (missing > 0 && containers.reduce((n, c) => n + countOrZero(c.counts[fuel]), 0) < missing) continue;
    const score = (missing > 0 ? 1000 : 0) + fuelCount * capacity - operations + fuelCount;
    if (!best || score < best.score) best = { fuel, fuelCount, score };
  }
  return best && { fuel: best.fuel, fuelCount: best.fuelCount };
}

/** Food items ranked by nutritional value (higher = better). */
export const FOOD_SCORES: Readonly<Record<string, number>> = Object.freeze({
  enchanted_golden_apple: 100,
  golden_apple: 90,
  golden_carrot: 85,
  cooked_beef: 80,
  cooked_porkchop: 80,
  cooked_mutton: 70,
  cooked_salmon: 70,
  cooked_chicken: 65,
  cooked_cod: 60,
  cooked_rabbit: 60,
  baked_potato: 58,
  bread: 55,
  pumpkin_pie: 54,
  mushroom_stew: 52,
  rabbit_stew: 75,
  beetroot_soup: 50,
  apple: 40,
  carrot: 35,
  melon_slice: 25,
  sweet_berries: 22,
  glow_berries: 22,
  cookie: 20,
  dried_kelp: 15,
  beetroot: 15,
  potato: 12,
  beef: 10,
  porkchop: 10,
  mutton: 10,
  chicken: 5,
  rotten_flesh: 1,
});

/** Material tier rankings for tools/weapons/armor (higher = better). */
export const TIER_SCORES: Readonly<Record<string, number>> = Object.freeze({
  netherite: 6,
  diamond: 5,
  iron: 4,
  golden: 3,
  chainmail: 3,
  stone: 2,
  leather: 2,
  wooden: 1,
  turtle: 3,
});

export interface GatherHint {
  mineBlocks: readonly string[];
  smeltFrom?: string | undefined;
  craftFrom?: string | undefined;
  note: string;
}

export interface GatherHintResult extends GatherHint {
  item: string;
}

/** Helpful gathering hints when a material is missing. */
export const GATHER_HINTS: Readonly<Record<string, GatherHint>> = Object.freeze({
  gold_ingot: { mineBlocks: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'], smeltFrom: 'raw_gold', note: 'Mine gold_ore/deepslate_gold_ore (Y=-64..32) and smelt raw_gold, or mine nether_gold_ore for nuggets' },
  raw_gold: { mineBlocks: ['gold_ore', 'deepslate_gold_ore'], note: 'Mine gold_ore or deepslate_gold_ore with iron+ pickaxe' },
  iron_ingot: { mineBlocks: ['iron_ore', 'deepslate_iron_ore'], smeltFrom: 'raw_iron', note: 'Mine iron_ore/deepslate_iron_ore and smelt raw_iron' },
  raw_iron: { mineBlocks: ['iron_ore', 'deepslate_iron_ore'], note: 'Mine iron_ore or deepslate_iron_ore with stone+ pickaxe' },
  copper_ingot: { mineBlocks: ['copper_ore', 'deepslate_copper_ore'], smeltFrom: 'raw_copper', note: 'Mine copper_ore and smelt raw_copper' },
  diamond: { mineBlocks: ['diamond_ore', 'deepslate_diamond_ore'], note: 'Mine diamond_ore/deepslate_diamond_ore (Y=-59) with iron+ pickaxe' },
  coal: { mineBlocks: ['coal_ore', 'deepslate_coal_ore'], note: 'Mine coal_ore or smelt logs into charcoal' },
  cobblestone: { mineBlocks: ['stone', 'cobblestone'], note: 'Mine stone with any pickaxe' },
  apple: { mineBlocks: ['oak_leaves', 'dark_oak_leaves'], note: 'Break oak_leaves/dark_oak_leaves, check village/dungeon chests, or trade with farmer villager' },
  oak_log: { mineBlocks: ['oak_log'], note: 'Mine oak_log from oak trees' },
  oak_planks: { mineBlocks: ['oak_log'], craftFrom: 'oak_log', note: 'Mine oak_log and craft oak_planks' },
  stick: { mineBlocks: ['oak_log', 'spruce_log', 'birch_log'], craftFrom: 'oak_planks', note: 'Craft sticks from planks' },
  wheat: { mineBlocks: ['wheat'], note: 'Harvest mature wheat crops or break hay_block' },
  sand: { mineBlocks: ['sand'], note: 'Mine sand near water/deserts' },
  glass: { mineBlocks: ['sand'], smeltFrom: 'sand', note: 'Smelt sand in a furnace' },
  redstone: { mineBlocks: ['redstone_ore', 'deepslate_redstone_ore'], note: 'Mine redstone_ore with iron+ pickaxe' },
  lapis_lazuli: { mineBlocks: ['lapis_ore', 'deepslate_lapis_ore'], note: 'Mine lapis_ore with stone+ pickaxe' },
  obsidian: { mineBlocks: ['obsidian'], note: 'Mine obsidian with diamond+ pickaxe' },
});

export interface DynamicArmorMeta {
  slot: string;
  defense: number;
  toughness: number;
  score: number;
}

export interface DynamicToolMeta {
  kind: string;
  speed: number;
  attackBonus: number;
  score: number;
}

export interface DynamicModdedMetadataInput {
  foods?: Readonly<Record<string, number>>;
  armor?: Readonly<Record<string, DynamicArmorMeta>>;
  tools?: Readonly<Record<string, DynamicToolMeta>>;
  hostiles?: ReadonlySet<string> | readonly string[] | null;
  smeltingByOutput?: Readonly<Record<string, readonly SmeltingInputRecipe[]>>;
  logs?: readonly string[];
  planks?: readonly string[];
  tags?: Readonly<Record<string, readonly string[]>>;
}

interface DynamicModdedState {
  foods: Record<string, number>;
  armor: Record<string, DynamicArmorMeta>;
  tools: Record<string, DynamicToolMeta>;
  hostiles: Set<string>;
  smeltingByOutput: Record<string, readonly SmeltingInputRecipe[]>;
  logs: string[];
  planks: string[];
  tags: Record<string, readonly string[]>;
}

/** Runtime overlay populated by `modded-registry.js` when connected to a modded server. */
const DYNAMIC_MODDED: DynamicModdedState = {
  foods: {},
  armor: {},
  tools: {},
  hostiles: new Set(),
  smeltingByOutput: {},
  logs: [],
  planks: [],
  tags: {},
};

function stringifyObject(value: object): string {
  const toStringValue: unknown = Reflect.get(value, 'toString');
  if (typeof toStringValue === 'function') {
    const text: unknown = toStringValue.call(value);
    if (typeof text === 'string') return text;
  }
  return Object.prototype.toString.call(value);
}

function stringifyTruthy(value: unknown): string {
  if (!value) return '';
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'object':
    case 'function':
      return stringifyObject(value);
    default:
      return '';
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function isReadonlyStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

function isReadonlyUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isReadonlyStringSet(value: unknown): value is ReadonlySet<string> {
  return value instanceof Set;
}

export function normalizeItemName(name: unknown): string {
  return stringifyTruthy(name).trim().toLowerCase().replace(/^minecraft:/, '');
}

function cloneHostileSet(hostiles: ReadonlySet<string> | readonly string[] | null): Set<string> {
  if (isReadonlyStringSet(hostiles)) return new Set<string>(hostiles);
  if (isReadonlyStringArray(hostiles)) return new Set<string>(hostiles);
  return new Set<string>();
}

function normalizeModdedNames(values: unknown): string[] {
  if (!isReadonlyUnknownArray(values)) return [];
  const names = new Set<string>();
  for (const value of values) {
    const name = normalizeItemName(value);
    if (name) names.add(name);
  }
  return [...names];
}

function cloneTagMap(tags: unknown): Record<string, readonly string[]> {
  if (!isRecord(tags)) return {};
  return { ...(tags as Readonly<Record<string, readonly string[]>>) };
}

export function setDynamicModdedMetadata({
  foods = {},
  armor = {},
  tools = {},
  hostiles = null,
  smeltingByOutput = {},
  logs = [],
  planks = [],
  tags = {},
}: DynamicModdedMetadataInput = {}): void {
  DYNAMIC_MODDED.foods = { ...foods };
  DYNAMIC_MODDED.armor = { ...armor };
  DYNAMIC_MODDED.tools = { ...tools };
  DYNAMIC_MODDED.hostiles = cloneHostileSet(hostiles);
  DYNAMIC_MODDED.smeltingByOutput = { ...smeltingByOutput };
  DYNAMIC_MODDED.logs = normalizeModdedNames(logs);
  DYNAMIC_MODDED.planks = normalizeModdedNames(planks);
  DYNAMIC_MODDED.tags = cloneTagMap(tags);
}

export function clearDynamicModdedMetadata(): void {
  DYNAMIC_MODDED.foods = {};
  DYNAMIC_MODDED.armor = {};
  DYNAMIC_MODDED.tools = {};
  DYNAMIC_MODDED.hostiles = new Set();
  DYNAMIC_MODDED.smeltingByOutput = {};
  DYNAMIC_MODDED.logs = [];
  DYNAMIC_MODDED.planks = [];
  DYNAMIC_MODDED.tags = {};
}

export function getDynamicModdedLogs(): string[] {
  return [...DYNAMIC_MODDED.logs];
}

export function getDynamicModdedPlanks(): string[] {
  return [...DYNAMIC_MODDED.planks];
}

export function getDynamicItemTag(tagName: unknown): string[] {
  const key = stringifyTruthy(tagName).trim().toLowerCase().replace(/^#/, '');
  const value: unknown = DYNAMIC_MODDED.tags[key];
  return isReadonlyStringArray(value) ? [...value] : [];
}

export function foodScore(itemName: unknown): number {
  const key = normalizeItemName(itemName);
  return FOOD_SCORES[key] ?? DYNAMIC_MODDED.foods[key] ?? 0;
}

export function isHostileEntityName(name: unknown): boolean {
  const key = normalizeItemName(name);
  return HOSTILE_MOBS.has(key) || DYNAMIC_MODDED.hostiles.has(key);
}

export function smeltingRecipesFor(
  item: unknown,
  moddedByOutput: Readonly<Record<string, readonly SmeltingInputRecipe[]>> = DYNAMIC_MODDED.smeltingByOutput,
): SmeltingRecipe[] {
  const key = normalizeItemName(item);
  const base = SMELTING_BY_OUTPUT[key] ?? [];
  const modded = moddedByOutput[key] ?? [];
  return [
    ...base.map((recipe) => ({ ...recipe, source: 'vanilla-static' as const, stationVerified: true })),
    ...modded,
  ].map((recipe) => ({
    result: key,
    resultCount: recipe.resultCount ?? 1,
    station: recipe.station,
    inputs: [...recipe.inputs],
    ...(recipe.id !== undefined ? { id: recipe.id } : {}),
    ...(recipe.cookingTime !== undefined ? { cookingTime: recipe.cookingTime } : {}),
    ...(recipe.source !== undefined ? { source: recipe.source } : {}),
    ...(recipe.stationVerified !== undefined ? { stationVerified: recipe.stationVerified } : {}),
    stackStateDependent: recipe.stackStateDependent === true || recipe.inputs.some((input) => normalizeItemName(input) === key),
  }));
}

export function gatherHintFor(item: unknown): GatherHintResult {
  const key = normalizeItemName(item);
  const hint = GATHER_HINTS[key];
  if (hint) return { item: key, ...hint };
  if (key.endsWith('_log')) return { item: key, mineBlocks: [key], note: `Mine ${key}` };
  if (key.endsWith('_planks')) {
    const log = key.replace(/_planks$/, '_log');
    return { item: key, mineBlocks: [log], craftFrom: log, note: `Mine ${log} and craft ${key}` };
  }
  return { item: key, mineBlocks: [key], note: `Check chests, craft, or mine/collect ${key}` };
}

export function scoreEquipmentItem(itemName: unknown, category: string): number {
  const name = normalizeItemName(itemName);
  if (category === 'food') return foodScore(name);
  if (category === 'shield') {
    if (name === 'shield') return 100;
    const modTool = DYNAMIC_MODDED.tools[name];
    return modTool?.kind === 'shield' ? modTool.score : 0;
  }
  if (category === 'torch') return name === 'torch' ? 100 : name === 'soul_torch' ? 90 : 0;

  // Check dynamically synced modded tools & armor metadata first
  const armorSlotMap: Readonly<Record<string, string>> = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' };
  const armorSlot = armorSlotMap[category];
  if (armorSlot) {
    const modArm = DYNAMIC_MODDED.armor[name];
    if (modArm?.slot === armorSlot) return modArm.score;
  }
  const modTool = DYNAMIC_MODDED.tools[name];
  if (modTool?.kind === category) return modTool.score;

  const suffixMap: Readonly<Record<string, string>> = {
    pickaxe: '_pickaxe',
    axe: '_axe',
    shovel: '_shovel',
    hoe: '_hoe',
    sword: '_sword',
    helmet: '_helmet',
    chestplate: '_chestplate',
    leggings: '_leggings',
    boots: '_boots',
  };
  const suffix = suffixMap[category];
  if (!suffix) return 0;
  if (category === 'helmet' && name === 'turtle_helmet') return 35;
  if (!name.endsWith(suffix)) return 0;
  const tier = name.slice(0, -suffix.length);
  return (TIER_SCORES[tier] ?? 1) * 10;
}
