/**
 * Shared, registry-aware block classification helpers.
 *
 * Centralizes air, liquid, hazard, unbreakable, replaceable, openable, crop,
 * building-block, and structure-block predicates so navigation, perception,
 * idle autonomy, building, and rendering share one consistent, general model
 * without per-mod or per-case hardcoding.
 */

export const AIR_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set(['air', 'cave_air', 'void_air']));
export const LAVA_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set(['lava', 'flowing_lava']));
export const WATER_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set(['water', 'flowing_water', 'bubble_column']));
export const LIQUID_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set([...LAVA_BLOCK_NAMES, ...WATER_BLOCK_NAMES]));

export const HAZARD_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'cactus',
  'magma_block',
  'sweet_berry_bush',
  'powder_snow',
  'pointed_dripstone',
  'wither_rose',
  'cobweb',
  'tnt',
]));

export const UNBREAKABLE_BLOCK_NAMES: ReadonlySet<string> = Object.freeze(new Set([
  'bedrock',
  'barrier',
  'command_block',
  'chain_command_block',
  'repeating_command_block',
  'structure_block',
  'structure_void',
  'jigsaw',
  'light',
  'end_portal',
  'end_portal_frame',
  'end_gateway',
  'nether_portal',
  'reinforced_deepslate',
]));

const FALLING_BLOCK_RE = /(?:^|:)(?:sand|red_sand|gravel|suspicious_sand|suspicious_gravel|anvil|chipped_anvil|damaged_anvil|dragon_egg|pointed_dripstone|.+_concrete_powder)$/;
const OPENABLE_NAME_RE = /(?:_door|_trapdoor|_fence_gate)$/;
const STRUCTURE_NAME_RE = /(?:_planks|_door|_trapdoor|_fence|_fence_gate|_stairs|_slab|_wall|_button|_pressure_plate|_sign|_hanging_sign|_bed|_wool|_carpet|_banner|_stained_glass|_stained_glass_pane|_terracotta|_concrete|_bricks|_tiles|_lantern|_chest|_shulker_box)$|^(?:glass|glass_pane|tinted_glass|chest|trapped_chest|ender_chest|barrel|furnace|blast_furnace|smoker|crafting_table|cartography_table|fletching_table|smithing_table|loom|stonecutter|grindstone|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|composter|lectern|bookshelf|chiseled_bookshelf|jukebox|note_block|beacon|bell|torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|ladder|scaffolding|iron_bars|chain|flower_pot|painting|item_frame|glow_item_frame|armor_stand|hopper|dropper|dispenser|observer|piston|sticky_piston|redstone_lamp|repeater|comparator)$/;
const CONTAINER_WITH_LID_RE = /(?:^|:)(?:(?:trapped_|ender_)?chest|(?:.+_)?shulker_box)$/;
const INTERACTIVE_BLOCK_EXTRA_RE = /(?:^|:)(?:hopper|dispenser|dropper|crafter|chiseled_bookshelf|decorated_pot|jukebox|note_block|repeater|comparator|lever|.+_button|daylight_detector|bell|respawn_anchor|flower_pot|cauldron|.+_cauldron)$/;
const WORKSTATION_NAME_RE = /(?:^|:)(?:crafting_table|.+_crafting_table|.+_workbench|furnace|blast_furnace|smoker|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|loom|stonecutter|grindstone|cartography_table|fletching_table|smithing_table|composter|lectern|beacon|chest|trapped_chest|ender_chest|barrel|.+_shulker_box|.+_bed)$/;
const BED_NAME_RE = /(?:^|:)(?:.+_)?bed$/;
const LIGHT_SOURCE_NAME_RE = /(?:^|:)(?:torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|glowstone|sea_lantern|shroomlight|jack_o_lantern|redstone_lamp|ochre_froglight|verdant_froglight|pearlescent_froglight|end_rod|campfire|soul_campfire|beacon|.+_lantern|.+_torch)$/;
const REPLACEABLE_NAME_RE = /^(?:air|cave_air|void_air|water|flowing_water|lava|flowing_lava|bubble_column|snow|short_grass|tall_grass|grass|short_dry_grass|tall_dry_grass|bush|firefly_bush|fern|large_fern|dead_bush|vine|seagrass|tall_seagrass|kelp|kelp_plant|glow_lichen|hanging_roots|crimson_roots|warped_roots|nether_sprouts|fire|soul_fire|structure_void|light)$/;
const MODDED_REPLACEABLE_SUFFIX_RE = /(?:^|_)(?:short_grass|tall_grass|dry_grass|wild_grass|meadow_grass|beach_grass|sea_grass|seagrass|fern|dead_bush|vine|vines|sprouts|roots|lichen)$/;
const SOFT_GROUND_COVER_NAME_RE = /^(?:snow|moss_carpet|pale_moss_carpet|pale_hanging_moss|leaf_litter|pink_petals|wildflowers|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|sunflower|lilac|rose_bush|peony|pitcher_plant|spore_blossom|open_eyeblossom|closed_eyeblossom|brown_mushroom|red_mushroom|crimson_fungus|warped_fungus|sugar_cane|bamboo_sapling|small_dripleaf|big_dripleaf|big_dripleaf_stem|lily_pad|frogspawn|sculk_vein|cave_vines|cave_vines_plant|twisting_vines|twisting_vines_plant|weeping_vines|weeping_vines_plant)$|(?:_tulip|_flower|_flowers|_sapling|_mushroom|_fungus|_petals|_clover|_weed|_weeds|_sprout|_sprouts|_bush|_fern|_grass|_reeds|_cattail|_moss_carpet)$/;
const SOLID_BLOCK_SUFFIX_RE = /(?:_block|_planks|_bricks|_log|_wood|_stone|_soil|_dirt|_ore|_terracotta|_concrete|_wool|_slab|_stairs|_wall|_fence|_glass)$/;
const NON_CLUTTER_EMPTY_RE = /(?:^|_)(?:rail|button|lever|pressure_plate|redstone|repeater|comparator|tripwire|hook|sign|banner|ladder|scaffolding|cobweb|portal|fire|torch|lantern|candle|carpet|string|web|head|skull|frame|painting|pot|glass|pane|bars|chain|rod|bell|wire|conduit|beacon|spawner)$/;
const CROP_NAME_RE = /(?:^|:)(?:wheat|carrots|potatoes|beetroots|nether_wart|torchflower_crop|pitcher_crop|melon_stem|pumpkin_stem|sweet_berry_bush|cocoa|.+_crop)$/;
const HAZARD_TOKEN_RE = /(?:^|_)(?:lava|fire|campfire|cactus|magma|berry_bush|powder_snow|dripstone|wither_rose|thorn|thorns|bramble|spike|spikes|barbed|acid|poison|venom|toxic)(?:$|_)/;

/** Options for hazard classification. */
export interface HazardBlockOptions {
  includeWater?: boolean;
  includeTnt?: boolean;
}

/** Options for solid-support classification. */
export interface SolidSupportOptions {
  allowHazards?: boolean;
}

/** Options for structure-block classification. */
export interface StructureBlockOptions {
  extraPatterns?: readonly (string | RegExp | null | undefined)[] | null;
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

function stringifyObject(value: object): string {
  const toStringValue: unknown = Reflect.get(value, 'toString');
  if (typeof toStringValue === 'function') {
    const text: unknown = toStringValue.call(value);
    if (typeof text === 'string') return text;
  }
  return Object.prototype.toString.call(value);
}

function readField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return undefined;
  const result: unknown = Reflect.get(value, key);
  return result;
}

function firstTruthy(primary: unknown, fallback: unknown): unknown {
  if (primary) return primary;
  return fallback;
}

/**
 * Normalize a block or item ID by lowercasing and stripping only the default
 * `minecraft:` namespace, preserving third-party mod namespaces (`modid:name`).
 */
export function stripMinecraftNamespace(name: unknown): string {
  return stringifyTruthy(name).trim().toLowerCase().replace(/^minecraft:/, '');
}

/**
 * Extract the path segment (after `:`) for generic suffix/token matching while
 * keeping `stripMinecraftNamespace` for identity comparisons.
 */
export function blockPathName(name: unknown): string {
  const norm = stripMinecraftNamespace(name);
  const idx = norm.indexOf(':');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function blockNameOf(blockOrName: unknown): string {
  if (!blockOrName) return '';
  if (typeof blockOrName === 'string') return stripMinecraftNamespace(blockOrName);
  const name = readField(blockOrName, 'name') ?? readField(blockOrName, 'block') ?? readField(blockOrName, 'type') ?? '';
  return stripMinecraftNamespace(name);
}

export function isAirBlockName(blockOrName: unknown): boolean {
  if (blockOrName && typeof blockOrName === 'object' && readField(blockOrName, 'isAir') === true) return true;
  const name = blockNameOf(blockOrName);
  return !name || AIR_BLOCK_NAMES.has(name);
}

export function isLavaBlockName(blockOrName: unknown): boolean {
  return LAVA_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

export function isWaterBlockName(blockOrName: unknown): boolean {
  return WATER_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

export function isLiquidBlockName(blockOrName: unknown): boolean {
  return LIQUID_BLOCK_NAMES.has(blockNameOf(blockOrName));
}

/**
 * Determine whether a block is an environmental hazard.
 * Avoids naive `.includes()` false positives (e.g. `fire_coral`, `lavastone`).
 */
export function isHazardBlockName(blockOrName: unknown, { includeWater = false, includeTnt = false }: HazardBlockOptions = {}): boolean {
  const name = blockNameOf(blockOrName);
  if (!name) return false;
  if (includeWater && WATER_BLOCK_NAMES.has(name)) return true;
  if (name === 'tnt') return includeTnt;
  if (HAZARD_BLOCK_NAMES.has(name)) return true;
  const path = blockPathName(name);
  if (HAZARD_BLOCK_NAMES.has(path)) return true;
  // Avoid false positives on decorative/mineral blocks like fire_coral, magma_cream, etc.
  if (/(?:coral|ore|brick|bricks|plank|planks|slab|stairs|wall|lamp|lantern|glass|carpet|banner|wool|bed|door|sign|glazed|terracotta|concrete)$/.test(path)) {
    return false;
  }
  return HAZARD_TOKEN_RE.test(path);
}

export function isUnbreakableBlock(blockOrName: unknown): boolean {
  if (!blockOrName) return false;
  if (typeof blockOrName === 'object') {
    const hardness = readField(blockOrName, 'hardness');
    if (typeof hardness === 'number' && hardness < 0) return true;
  }
  const name = blockNameOf(blockOrName);
  return UNBREAKABLE_BLOCK_NAMES.has(name) || UNBREAKABLE_BLOCK_NAMES.has(blockPathName(name));
}

export function isFallingBlockName(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  return Boolean(name) && FALLING_BLOCK_RE.test(name);
}

export function isOpenableBlock(blockOrName: unknown): boolean {
  if (!blockOrName) return false;
  if (typeof blockOrName === 'object') {
    const properties = readField(blockOrName, 'properties');
    if (properties && readField(properties, 'open') !== undefined) {
      return true;
    }
  }
  const path = blockPathName(blockNameOf(blockOrName));
  return OPENABLE_NAME_RE.test(path);
}

/** True when a block's `open` state property is currently truthy. */
export function isBlockOpen(blockOrName: unknown): boolean {
  const properties = blockPropertiesOf(blockOrName);
  if (!properties) return false;
  const open = properties['open'];
  return open === true || open === 'true';
}

/**
 * True when a block is a hand-openable passage (door, fence gate, or trapdoor)
 * from vanilla or mods. Excludes redstone-only iron doors/trapdoors and
 * unrelated blocks that merely carry an `open` property (such as barrels).
 */
export function isHandOpenablePassage(blockOrName: unknown): boolean {
  if (!blockOrName) return false;
  const path = blockPathName(blockNameOf(blockOrName));
  if (!OPENABLE_NAME_RE.test(path)) return false;
  if (/^iron_(?:door|trapdoor)$/.test(path)) return false;
  return true;
}

export function isCropBlock(blockOrName: unknown): boolean {
  if (!blockOrName) return false;
  const name = blockNameOf(blockOrName);
  if (typeof blockOrName === 'object') {
    const properties = readField(blockOrName, 'properties');
    if (properties && readField(properties, 'age') !== undefined) {
      // Exclude fire / kelp / ice / non-crop aged blocks where possible, keep all aged flora/crops
      if (!isHazardBlockName(name) && !isLiquidBlockName(name) && !/(?:^|_)(?:fire|frosted_ice|tnt|sculk|chorus|bamboo|cactus|sugar_cane)(?:$|_)/.test(blockPathName(name))) {
        return true;
      }
    }
  }
  return CROP_NAME_RE.test(name);
}

function blockPropertiesOf(block: unknown): Record<string, unknown> | null {
  if (!block || typeof block !== 'object') return null;
  const record = block as Record<string, unknown>;
  const properties = record['properties'];
  if (properties && typeof properties === 'object') return properties as Record<string, unknown>;
  const getProperties = record['getProperties'];
  if (typeof getProperties === 'function') {
    try {
      const props: unknown = getProperties.call(block);
      if (props && typeof props === 'object') return props as Record<string, unknown>;
    } catch {
      /* ignore property lookup failure */
    }
  }
  const internal = record['_properties'];
  return internal && typeof internal === 'object' ? (internal as Record<string, unknown>) : null;
}

/**
 * Whether Minecraft natively replaces this block in-place when right-clicking
 * with a block item (`BlockState.canBeReplaced()`), without digging it first.
 */
export function isReplaceableBlock(blockOrName: unknown): boolean {
  if (!blockOrName) return true;
  if (typeof blockOrName === 'object') {
    if (readField(blockOrName, 'isAir') === true || readField(blockOrName, 'replaceable') === true) return true;
    if (readField(blockOrName, 'replaceable') === false) return false;
  }
  const name = blockNameOf(blockOrName);
  const path = blockPathName(name);
  if (!path || AIR_BLOCK_NAMES.has(path)) return true;
  if (path === 'snow') {
    const props = blockPropertiesOf(blockOrName);
    const layers = props?.['layers'];
    if (layers !== undefined && Number.isFinite(Number(layers)) && Number(layers) > 1) return false;
    return true;
  }
  if (REPLACEABLE_NAME_RE.test(path)) return true;
  if (typeof blockOrName === 'object' && (readField(blockOrName, 'solid') === true || readField(blockOrName, 'boundingBox') === 'block')) {
    return false;
  }
  if (!SOLID_BLOCK_SUFFIX_RE.test(path) && MODDED_REPLACEABLE_SUFFIX_RE.test(path)) {
    return true;
  }
  return false;
}

/**
 * Whether a non-air block is soft/non-structural natural ground cover or clutter
 * (grass, tall grass, ferns, flowers, snow layers, dead bushes, vines, mushrooms,
 * saplings, moss carpets, water, or modded non-solid flora) that should be
 * replaced or cleared automatically during construction rather than treated as
 * an existing solid floor/wall/structure.
 */
export function isSoftObstructionBlock(blockOrName: unknown): boolean {
  if (!blockOrName || isAirBlockName(blockOrName)) return false;
  if (
    isUnbreakableBlock(blockOrName)
    || isStructureBlockName(blockOrName)
    || isWorkstationBlockName(blockOrName)
    || isContainerWithLid(blockOrName)
    || isBedBlockName(blockOrName)
    || isLightSourceBlockName(blockOrName)
    || isOpenableBlock(blockOrName)
    || isCropBlock(blockOrName)
    || isHazardBlockName(blockOrName, { includeWater: false, includeTnt: true })
  ) {
    return false;
  }
  if (isReplaceableBlock(blockOrName)) return true;
  const path = blockPathName(blockNameOf(blockOrName));
  if (!path) return false;
  if (!SOLID_BLOCK_SUFFIX_RE.test(path) && SOFT_GROUND_COVER_NAME_RE.test(path)) {
    return true;
  }
  if (
    typeof blockOrName === 'object'
    && (readField(blockOrName, 'solid') === false || readField(blockOrName, 'boundingBox') === 'empty')
    && readField(blockOrName, 'solid') !== true
    && readField(blockOrName, 'boundingBox') !== 'block'
    && !NON_CLUTTER_EMPTY_RE.test(path)
  ) {
    return true;
  }
  return false;
}

/**
 * Whether a block is a real solid floor/support block capable of supporting
 * standing players or newly placed blocks (never air, liquids, grass, flowers,
 * snow layers, or other soft ground cover).
 */
export function isSolidSupportBlock(blockOrName: unknown, { allowHazards = false }: SolidSupportOptions = {}): boolean {
  if (!blockOrName) return false;
  if (typeof blockOrName === 'object') {
    if (readField(blockOrName, 'missing') === true || readField(blockOrName, 'loaded') === false) return false;
    if (readField(blockOrName, 'isAir') === true || readField(blockOrName, 'replaceable') === true) return false;
    if (readField(blockOrName, 'solid') === false || readField(blockOrName, 'boundingBox') === 'empty') return false;
    const boundingBox = readField(blockOrName, 'boundingBox');
    if (boundingBox !== undefined && boundingBox !== 'block') return false;
  }
  if (isAirBlockName(blockOrName) || isLiquidBlockName(blockOrName) || isReplaceableBlock(blockOrName)) {
    return false;
  }
  if (!allowHazards && isHazardBlockName(blockOrName, { includeWater: true })) {
    return false;
  }
  if (isSoftObstructionBlock(blockOrName)) {
    return false;
  }
  if (typeof blockOrName === 'object') {
    if (readField(blockOrName, 'solid') === true || readField(blockOrName, 'boundingBox') === 'block') return true;
  }
  return true;
}

export function isContainerWithLid(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  return Boolean(name) && CONTAINER_WITH_LID_RE.test(name);
}

/**
 * Whether placing a block against this target block requires holding sneak
 * (Shift) so the server places the held block instead of opening a GUI or
 * triggering the target block's right-click interaction.
 */
export function isSneakPlaceTargetBlock(blockOrName: unknown): boolean {
  if (!blockOrName) return false;
  if (
    isContainerWithLid(blockOrName)
    || isOpenableBlock(blockOrName)
    || isWorkstationBlockName(blockOrName)
    || isBedBlockName(blockOrName)
  ) {
    return true;
  }
  const name = blockNameOf(blockOrName);
  if (name && INTERACTIVE_BLOCK_EXTRA_RE.test(name)) return true;
  if (typeof blockOrName === 'object') {
    if (readField(blockOrName, 'isBlockEntity') || readField(blockOrName, 'blockEntity')) return true;
  }
  return false;
}

export function isWorkstationBlockName(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  return Boolean(name) && WORKSTATION_NAME_RE.test(name);
}

export function isBedBlockName(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  return Boolean(name) && BED_NAME_RE.test(name);
}

export function isLightSourceBlockName(blockOrName: unknown): boolean {
  const name = blockNameOf(blockOrName);
  return Boolean(name) && LIGHT_SOURCE_NAME_RE.test(name);
}

export function isStructureBlockName(blockOrName: unknown, { extraPatterns = [] }: StructureBlockOptions = {}): boolean {
  const name = blockNameOf(blockOrName);
  if (!name) return false;
  const path = blockPathName(name);
  if (path === 'moss_carpet' || path === 'pale_moss_carpet') return false;
  if (STRUCTURE_NAME_RE.test(path)) return true;
  if (typeof blockOrName === 'object') {
    if (readField(blockOrName, 'isBlockEntity') || readField(blockOrName, 'blockEntity')) return true;
    if (isOpenableBlock(blockOrName)) return true;
  }
  for (const pat of extraPatterns ?? []) {
    if (!pat) continue;
    if (pat instanceof RegExp && (pat.test(name) || pat.test(path))) return true;
    if (typeof pat === 'string' && (name === pat || path === pat)) return true;
  }
  return false;
}

/**
 * Determine whether an inventory item is a safe, solid full-cube building block
 * suitable for scaffolding or emergency cover (works for both vanilla and modded blocks).
 */
export function isSafeBuildingBlockItem(item: unknown, registry: unknown = null): boolean {
  const name = blockNameOf(item);
  if (!name) return false;
  if (isAirBlockName(name) || isLiquidBlockName(name) || isHazardBlockName(name, { includeTnt: true }) || isFallingBlockName(name) || isUnbreakableBlock(name)) {
    return false;
  }
  const path = blockPathName(name);
  if (/(?:_door|_trapdoor|_fence|_fence_gate|_slab|_stairs|_wall|_button|_pressure_plate|_sign|_bed|_carpet|_pane|_bars|_torch|_lantern|_sapling|_leaves|_flower|_seed|_seeds|_chest|_shulker_box|_ore|glass|ice|spawner|tnt|hopper|piston)$/.test(path)) {
    return false;
  }
  const blocksByName = readField(registry, 'blocksByName');
  const blockDef = firstTruthy(readField(blocksByName, name), readField(blocksByName, path));
  if (blockDef) {
    const boundingBox = readField(blockDef, 'boundingBox');
    const diggable = readField(blockDef, 'diggable');
    const hardness = readField(blockDef, 'hardness');
    return boundingBox === 'block' && diggable !== false && (hardness === undefined || Number(hardness) >= 0);
  }
  // Fallback when registry is unavailable: recognize common solid terrain/building suffixes
  return /^(?:dirt|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|netherrack|blackstone|basalt|end_stone|sandstone|red_sandstone|terracotta|clay|mud|packed_mud|bricks|stone_bricks|deepslate_bricks)$/.test(path)
    || /(?:_planks|_bricks|_terracotta|_concrete|_wool|_stone|cobblestone|deepslate)$/.test(path);
}
